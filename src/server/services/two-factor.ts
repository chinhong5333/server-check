import type { PoolConnection, ResultSetHeader } from "mysql2/promise";
import type { AppConfig } from "../config.js";
import { sha256 } from "../security/crypto.js";
import { decryptTwoFactorSecret, matchTotpStep } from "../security/two-factor.js";

export interface TwoFactorUser {
  id: string;
  public_id: string;
  two_factor_secret_encrypted: string | null;
  two_factor_last_step: string | null;
}

/**
 * Checks and uses up one code. Caller must hold the user's row lock, so one code cannot pass twice at the same moment.
 * @param {string} code Normalized by twoFactorCodeSchema: six digits from the app, or a 16-character recovery code.
 * @returns {Promise<boolean>} True when the code was valid and is now spent.
 */
export async function spendTwoFactorCode(connection: PoolConnection, config: AppConfig, user: TwoFactorUser, code: string, now: number): Promise<boolean> {
  if (code.length !== 6) {
    const [result] = await connection.execute<ResultSetHeader>(
      "UPDATE user_recovery_codes SET used_at = ?, updated_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL AND is_delete = 0",
      [now, now, user.id, sha256(code)]);
    return result.affectedRows === 1;
  }
  if (!user.two_factor_secret_encrypted) return false;
  const secret = decryptTwoFactorSecret(config.jwt.secret, user.public_id, user.two_factor_secret_encrypted);
  const step = matchTotpStep(secret, code, user.two_factor_last_step === null ? null : Number(user.two_factor_last_step), now);
  if (step === null) return false;
  await connection.execute("UPDATE internal_users SET two_factor_last_step = ?, updated_at = ? WHERE id = ?", [step, now, user.id]);
  return true;
}

/** Turns two-factor sign-in off and removes the account's recovery codes. */
export async function clearTwoFactor(connection: PoolConnection, userId: string, now: number): Promise<void> {
  await connection.execute(
    "UPDATE internal_users SET two_factor_secret_encrypted = NULL, two_factor_enabled_at = NULL, two_factor_last_step = NULL, updated_at = ? WHERE id = ?",
    [now, userId]);
  await connection.execute("UPDATE user_recovery_codes SET is_delete = 1, updated_at = ? WHERE user_id = ? AND is_delete = 0", [now, userId]);
}

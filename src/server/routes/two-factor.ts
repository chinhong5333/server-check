import { Router } from "express";
import rateLimit from "express-rate-limit";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import {
  disableTwoFactorBodySchema,
  enableTwoFactorBodySchema,
  setupTwoFactorBodySchema,
  type TwoFactorRecoveryCodes,
  type TwoFactorSetup,
  type TwoFactorStatus
} from "../../shared/contracts.js";
import type { AppConfig } from "../config.js";
import { getPool, withTransaction } from "../db.js";
import { AppError, asyncHandler } from "../errors.js";
import { authenticate } from "../middleware/auth.js";
import { requireCsrf } from "../middleware/csrf.js";
import { sha256, verifyPassword } from "../security/crypto.js";
import { encryptTwoFactorSecret, generateRecoveryCodes, generateTwoFactorSecret } from "../security/two-factor.js";
import { clearTwoFactor, spendTwoFactorCode, type TwoFactorUser } from "../services/two-factor.js";

interface AccountRow extends RowDataPacket, TwoFactorUser {
  password_hash: string;
  two_factor_enabled_at: string | null;
}

const ISSUER = "Server Monitor";
const wrongCode = () => new AppError(400, "two_factor_invalid", "That code is incorrect or was already used. Enter a new code.");

async function lockAccount(connection: PoolConnection, userId: string): Promise<AccountRow> {
  const [rows] = await connection.execute<AccountRow[]>(
    `SELECT id, public_id, password_hash, two_factor_secret_encrypted, two_factor_enabled_at, two_factor_last_step
     FROM internal_users WHERE id = ? AND is_delete = 0 FOR UPDATE`, [userId]);
  if (!rows[0]) throw new AppError(401, "invalid_session", "Your session is invalid or expired. Sign in again.");
  return rows[0];
}

async function audit(connection: PoolConnection, action: string, user: AccountRow, now: number): Promise<void> {
  await connection.execute(
    `INSERT INTO audit_events (user_id, project_id, action, entity_type, entity_id, metadata_json, created_at, updated_at, is_delete)
     VALUES (?, NULL, ?, 'internal_user', ?, '{}', ?, ?, 0)`, [user.id, action, user.public_id, now, now]);
}

/**
 * Creates the router where signed-in users manage two-factor sign-in for their own account.
 * @param {AppConfig} config Existing authentication and database configuration.
 * @returns {Router} Authenticated routes; every change also needs the CSRF token.
 */
export function createTwoFactorRouter(config: AppConfig): Router {
  const router = Router();
  router.use(authenticate(config));
  router.use((_request, response, next) => { response.setHeader("Cache-Control", "no-store"); next(); });
  const limitChanges = rateLimit({
    windowMs: 15 * 60_000, limit: 10, keyGenerator: (request) => request.auth!.userInternalId,
    standardHeaders: "draft-8", legacyHeaders: false,
    message: { error: { code: "two_factor_rate_limited", message: "Too many two-factor attempts. Try again in 15 minutes." } }
  });

  /**
   * GET /api/v1/auth/two-factor
   * Tells the signed-in user whether two-factor sign-in is on for their account.
   * @param {import("express").Request} request Query and body must be empty.
   * @param {import("express").Response<TwoFactorStatus>} response When it was turned on (null when off) and how many recovery codes are unused.
   * @returns {Promise<void>} Resolves after a read-only lookup.
   */
  router.get("/", asyncHandler(async (request, response) => {
    z.object({}).strict().parse(request.query);
    z.object({}).strict().parse(request.body ?? {});
    const [rows] = await getPool(config).execute<RowDataPacket[]>(
      `SELECT u.two_factor_enabled_at,
              (SELECT COUNT(*) FROM user_recovery_codes c WHERE c.user_id = u.id AND c.used_at IS NULL AND c.is_delete = 0) AS recovery_codes_left
       FROM internal_users u WHERE u.id = ? AND u.is_delete = 0`, [request.auth!.userInternalId]);
    const enabledAt = rows[0]?.two_factor_enabled_at;
    response.json({
      enabled_at: enabledAt == null ? null : Number(enabledAt),
      recovery_codes_left: Number(rows[0]?.recovery_codes_left ?? 0)
    } satisfies TwoFactorStatus);
  }));

  /**
   * POST /api/v1/auth/two-factor/setup
   * Starts setup with a new secret. Sign-in does not change until /enable confirms a code; starting again replaces the unconfirmed secret.
   * @param {string} request.body.current_password The user's current password, 1–1024 characters.
   * @param {import("express").Response<TwoFactorSetup>} response The secret and its otpauth:// address, shown only here.
   * @returns {Promise<void>} 400 incorrect password; 409 when two-factor sign-in is already on.
   */
  router.post("/setup", requireCsrf, limitChanges, asyncHandler(async (request, response) => {
    z.object({}).strict().parse(request.query);
    const body = setupTwoFactorBodySchema.parse(request.body);
    const secret = generateTwoFactorSecret();
    await withTransaction(config, async (connection) => {
      const user = await lockAccount(connection, request.auth!.userInternalId);
      if (!await verifyPassword(body.current_password, user.password_hash)) throw new AppError(400, "incorrect_password", "The current password is incorrect.");
      if (user.two_factor_enabled_at !== null) throw new AppError(409, "two_factor_enabled", "Two-factor sign-in is already on.");
      await connection.execute("UPDATE internal_users SET two_factor_secret_encrypted = ?, two_factor_last_step = NULL, updated_at = ? WHERE id = ?",
        [encryptTwoFactorSecret(config.jwt.secret, user.public_id, secret), Date.now(), user.id]);
    });
    const label = `${encodeURIComponent(ISSUER)}:${encodeURIComponent(request.auth!.user.email)}`;
    response.json({ secret, otpauth_url: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(ISSUER)}` } satisfies TwoFactorSetup);
  }));

  /**
   * POST /api/v1/auth/two-factor/enable
   * Turns two-factor sign-in on after one correct code, and signs the user's other devices out.
   * @param {string} request.body.two_factor_code Six digits from the authenticator app.
   * @param {import("express").Response<TwoFactorRecoveryCodes>} response Ten one-time recovery codes, shown only here.
   * @returns {Promise<void>} 400 wrong code; 409 when no setup is waiting for a code.
   */
  router.post("/enable", requireCsrf, limitChanges, asyncHandler(async (request, response) => {
    z.object({}).strict().parse(request.query);
    const body = enableTwoFactorBodySchema.parse(request.body);
    const recoveryCodes = generateRecoveryCodes();
    await withTransaction(config, async (connection) => {
      const now = Date.now();
      const user = await lockAccount(connection, request.auth!.userInternalId);
      if (user.two_factor_enabled_at !== null || !user.two_factor_secret_encrypted) throw new AppError(409, "two_factor_setup_required", "Start the two-factor setup again.");
      if (!await spendTwoFactorCode(connection, config, user, body.two_factor_code, now)) throw wrongCode();
      await connection.execute("UPDATE internal_users SET two_factor_enabled_at = ?, updated_at = ? WHERE id = ?", [now, now, user.id]);
      for (const code of recoveryCodes) {
        await connection.execute("INSERT INTO user_recovery_codes (user_id, code_hash, used_at, created_at, updated_at, is_delete) VALUES (?, ?, NULL, ?, ?, 0)",
          [user.id, sha256(code), now, now]);
      }
      await connection.execute("UPDATE user_sessions SET revoked_at = ?, updated_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL",
        [now, now, user.id, request.auth!.sessionInternalId]);
      await audit(connection, "auth.two_factor_enabled", user, now);
    });
    response.json({ recovery_codes: recoveryCodes.map((code) => code.match(/.{4}/g)!.join("-")) } satisfies TwoFactorRecoveryCodes);
  }));

  /**
   * POST /api/v1/auth/two-factor/disable
   * Turns two-factor sign-in off for the signed-in user.
   * @param {string} request.body.current_password The user's current password, 1–1024 characters.
   * @param {string} request.body.two_factor_code Six digits from the app, or an unused recovery code.
   * @param {import("express").Response<void>} response Empty success response.
   * @returns {Promise<void>} 400 incorrect password or code; 409 when it is already off.
   */
  router.post("/disable", requireCsrf, limitChanges, asyncHandler(async (request, response) => {
    z.object({}).strict().parse(request.query);
    const body = disableTwoFactorBodySchema.parse(request.body);
    await withTransaction(config, async (connection) => {
      const now = Date.now();
      const user = await lockAccount(connection, request.auth!.userInternalId);
      if (!await verifyPassword(body.current_password, user.password_hash)) throw new AppError(400, "incorrect_password", "The current password is incorrect.");
      if (user.two_factor_enabled_at === null) throw new AppError(409, "two_factor_not_enabled", "Two-factor sign-in is already off.");
      if (!await spendTwoFactorCode(connection, config, user, body.two_factor_code, now)) throw wrongCode();
      await clearTwoFactor(connection, user.id, now);
      await audit(connection, "auth.two_factor_disabled", user, now);
    });
    response.sendStatus(204);
  }));

  return router;
}

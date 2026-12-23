import type { RowDataPacket } from "mysql2/promise";
import { DEFAULT_INSTALL_LINK_MINUTES } from "../../shared/contracts.js";
import type { AppConfig } from "../config.js";
import { getPool } from "../db.js";

export const PLATFORM_SCOPE_KEY = "platform";

/** Minutes a one-time install link works; the default until someone saves the setting. */
export async function readInstallLinkMinutes(config: AppConfig): Promise<number> {
  const [rows] = await getPool(config).execute<RowDataPacket[]>(
    "SELECT install_link_ttl_minutes FROM platform_settings WHERE scope_key = ? AND is_delete = 0 LIMIT 1", [PLATFORM_SCOPE_KEY]);
  return Number(rows[0]?.install_link_ttl_minutes ?? DEFAULT_INSTALL_LINK_MINUTES);
}

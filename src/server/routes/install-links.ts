import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import rateLimit from "express-rate-limit";
import { Router, type Request } from "express";
import type { RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { createInstallLinkBodySchema, type InstallLinkResponse, type InstallLinkStatusResponse } from "../../shared/contracts.js";
import { hasPermission } from "../../shared/permissions.js";
import type { AppConfig } from "../config.js";
import { getPool, withTransaction, type ResultSetHeader } from "../db.js";
import { AppError, asyncHandler } from "../errors.js";
import { authenticate, requirePermission } from "../middleware/auth.js";
import { requireCsrf } from "../middleware/csrf.js";
import { randomToken, safeEqualHex, sha256 } from "../security/crypto.js";
import { readInstallLinkMinutes } from "../services/platform-settings.js";
import { scriptBodyForIntegrity } from "../services/security.js";

const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const emptyQuerySchema = z.object({}).strict();
const scriptKey = (token: string) => createHash("sha256").update(`install-link-script:${token}`, "utf8").digest();

/** Encrypts the script with a key made from the link's token, which is never stored: iv + auth tag + ciphertext. */
function encryptInstallScript(token: string, script: string): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", scriptKey(token), iv, { authTagLength: AUTH_TAG_BYTES });
  const ciphertext = Buffer.concat([cipher.update(script, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

function decryptInstallScript(token: string, encrypted: Buffer): string {
  const decipher = createDecipheriv("aes-256-gcm", scriptKey(token), encrypted.subarray(0, IV_BYTES), { authTagLength: AUTH_TAG_BYTES });
  decipher.setAuthTag(encrypted.subarray(IV_BYTES, IV_BYTES + AUTH_TAG_BYTES));
  return Buffer.concat([decipher.update(encrypted.subarray(IV_BYTES + AUTH_TAG_BYTES)), decipher.final()]).toString("utf8");
}

/**
 * True only for the exact script this server generated for the agent's current credential, so a link can never serve anything else.
 * The integrity text skips every line starting with AGENT_CREDENTIAL=, so that line must appear once and hold nothing but the credential.
 */
function isCurrentAgentScript(script: string, credentialHash: string, scriptBody: string | null): boolean {
  const lines = script.split("\n").filter((line) => line.startsWith("AGENT_CREDENTIAL="));
  const credential = lines.length === 1 ? /^AGENT_CREDENTIAL='(ag_[A-Za-z0-9._-]+)'$/.exec(lines[0])?.[1] : undefined;
  return credential !== undefined && !script.includes("\r") && safeEqualHex(sha256(credential), credentialHash) && scriptBodyForIntegrity(script) === scriptBody;
}

/** Dashboard side: create a one-time install link and follow what happens to it. */
export function createInstallLinksRouter(config: AppConfig): Router {
  const router = Router();
  router.use(authenticate(config));
  router.use(requirePermission("view_projects"));

  /**
   * POST /api/v1/agents/:agent_id/install-links
   * Creates a link that serves the agent's current script once, within the platform's link lifetime. An earlier unused link of the agent stops working.
   * Authorization: full admin, or a sub-admin with view_projects and either edit_agent_settings or rotate_agent_secrets.
   * @param {Request<{agent_id: string}, {}, {script: string}>} request Admin request; the script is only held by the browser that registered the agent or rotated its secret.
   * @param {string} request.params.agent_id Public identifier of the agent.
   * @param {string} request.body.script The generated script, exactly as it was returned; anything else is refused with 409.
   * @param {import("express").Response<InstallLinkResponse>} response 201 with the link, its id and its remaining lifetime.
   * @returns {Promise<void>} Resolves after the link and its audit event are saved.
   */
  router.post(
    "/:agent_id/install-links",
    requireCsrf,
    rateLimit({ windowMs: 15 * 60_000, limit: 30, keyGenerator: (request) => request.auth!.userInternalId, standardHeaders: "draft-8", legacyHeaders: false,
      message: { error: { code: "install_link_rate_limited", message: "Too many links were generated. Wait a few minutes, then try again." } } }),
    asyncHandler(async (request: Request<{ agent_id: string }>, response) => {
      const user = request.auth!.user;
      if (!hasPermission(user, "edit_agent_settings") && !hasPermission(user, "rotate_agent_secrets")) {
        throw new AppError(403, "permission_denied", "Your account cannot perform this action.");
      }
      const { script } = createInstallLinkBodySchema.parse(request.body);
      emptyQuerySchema.parse(request.query);
      const lifetime = await readInstallLinkMinutes(config) * 60_000;
      const token = randomToken();
      const linkId = randomUUID();
      const now = Date.now();
      await withTransaction(config, async (connection) => {
        const [agents] = await connection.execute<RowDataPacket[]>(
          `SELECT a.id, a.project_id, a.server_name, a.credential_hash, a.script_body
           FROM agents a INNER JOIN projects p ON p.id = a.project_id
           WHERE a.public_id = ? AND a.is_delete = 0 AND p.is_delete = 0 LIMIT 1 FOR UPDATE`, [request.params.agent_id]);
        const agent = agents[0];
        if (!agent) throw new AppError(404, "agent_not_found", "The selected agent does not exist.");
        if (!isCurrentAgentScript(script, String(agent.credential_hash), agent.script_body == null ? null : String(agent.script_body))) {
          throw new AppError(409, "install_script_outdated", "This script is no longer current. Rotate the agent secret to get a new one.");
        }
        await connection.execute(
          `UPDATE agent_install_links SET script_encrypted = NULL, is_delete = 1, updated_at = ?
           WHERE agent_id = ? AND used_at IS NULL AND is_delete = 0`, [now, agent.id]);
        await connection.execute(
          `INSERT INTO agent_install_links
            (public_id, agent_id, token_hash, credential_hash, script_encrypted, expires_at, used_at, created_by, created_at, updated_at, is_delete)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0)`,
          [linkId, agent.id, sha256(token), agent.credential_hash, encryptInstallScript(token, script), now + lifetime,
            request.auth!.userInternalId, now, now]);
        await connection.execute(
          `INSERT INTO audit_events (user_id, project_id, action, entity_type, entity_id, metadata_json, created_at, updated_at, is_delete)
           VALUES (?, ?, 'agent.install_link.create', 'agent', ?, ?, ?, ?, 0)`,
          [request.auth!.userInternalId, agent.project_id, request.params.agent_id, JSON.stringify({ server_name: agent.server_name, link_id: linkId }), now, now]);
      });
      const payload: InstallLinkResponse = { link_id: linkId, url: new URL(`/install/${token}`, config.publicBaseUrl).toString(), expires_in_ms: lifetime };
      response.setHeader("Cache-Control", "no-store");
      response.status(201).json(payload);
    })
  );

  /**
   * GET /api/v1/agents/:agent_id/install-links/:link_id
   * Tells the open setup window whether its link is still ready, was used, or expired, and when the agent reported after the download.
   * Authorization: full admin or a sub-admin with view_projects.
   * @param {Request<{agent_id: string, link_id: string}>} request Request with canonical agent and link identifiers; no query parameters.
   * @param {string} request.params.agent_id Public identifier of the agent.
   * @param {string} request.params.link_id Public identifier of the link; it is not the secret token in the URL.
   * @param {import("express").Response<InstallLinkStatusResponse>} response Link state; first_report_at stays null until a report arrives after the download.
   * @returns {Promise<void>} Resolves after a read-only lookup.
   */
  router.get(
    "/:agent_id/install-links/:link_id",
    asyncHandler(async (request: Request<{ agent_id: string; link_id: string }>, response) => {
      emptyQuerySchema.parse(request.query);
      const [rows] = await getPool(config).execute<RowDataPacket[]>(
        `SELECT l.used_at, l.expires_at, l.is_delete, l.credential_hash = a.credential_hash AS is_current, a.last_heartbeat_at
         FROM agent_install_links l INNER JOIN agents a ON a.id = l.agent_id
         WHERE l.public_id = ? AND a.public_id = ? AND a.is_delete = 0 LIMIT 1`, [request.params.link_id, request.params.agent_id]);
      const link = rows[0];
      if (!link) throw new AppError(404, "install_link_not_found", "The install link does not exist.");
      const usedAt = link.used_at === null ? null : Number(link.used_at);
      const lastReportAt = link.last_heartbeat_at === null ? null : Number(link.last_heartbeat_at);
      const payload: InstallLinkStatusResponse = {
        status: usedAt !== null ? "used"
          : Number(link.is_delete) === 1 || Number(link.is_current) !== 1 || Number(link.expires_at) <= Date.now() ? "expired" : "ready",
        first_report_at: usedAt !== null && lastReportAt !== null && lastReportAt >= usedAt ? lastReportAt : null
      };
      response.setHeader("Cache-Control", "no-store");
      response.status(200).json(payload);
    })
  );

  return router;
}

/** Server side: the public address the one-line install command downloads the script from. */
export function createInstallDownloadRouter(config: AppConfig): Router {
  const router = Router();
  const limiter = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: "draft-8", legacyHeaders: false });

  // Express answers HEAD with the GET handler; a link checker's HEAD must not use the link up.
  router.head("/:token", (_request, response) => { response.setHeader("Allow", "GET"); response.status(405).end(); });

  /**
   * GET /install/:token
   * Serves the agent script once, then removes it. Needs no sign-in: the 256-bit token in the address is the permission.
   * @param {Request<{token: string}>} request Request with the link's secret token.
   * @param {string} request.params.token One-time token from the generated link.
   * @param {import("express").Response<string>} response 200 with the script as plain text; 404 for a wrong, used, replaced or expired link, without saying which.
   * @returns {Promise<void>} Resolves after the link is marked used; two downloads at the same time can never both succeed.
   */
  router.get("/:token", limiter, asyncHandler(async (request: Request<{ token: string }>, response) => {
    const { token } = request.params;
    const now = Date.now();
    response.setHeader("Cache-Control", "no-store");
    response.type("text/plain");
    const pool = getPool(config);
    // The credential must still be the agent's: after a rotation or removal the script would install an agent that cannot report.
    const [rows] = await pool.execute<RowDataPacket[]>(
      `SELECT l.id, l.script_encrypted FROM agent_install_links l
       INNER JOIN agents a ON a.id = l.agent_id AND a.is_delete = 0 AND a.credential_hash = l.credential_hash
       WHERE l.token_hash = ? AND l.used_at IS NULL AND l.is_delete = 0 AND l.expires_at > ? LIMIT 1`, [sha256(token), now]);
    if (rows[0]) {
      const script = decryptInstallScript(token, rows[0].script_encrypted as Buffer);
      const [claimed] = await pool.execute<ResultSetHeader>(
        "UPDATE agent_install_links SET used_at = ?, script_encrypted = NULL, updated_at = ? WHERE id = ? AND used_at IS NULL AND is_delete = 0",
        [now, now, rows[0].id]);
      if (claimed.affectedRows === 1) { response.status(200).send(script); return; }
    }
    response.status(404).send("This install link does not work. It was already used, replaced or expired. Generate a new link in Server Check.\n");
  }));

  return router;
}

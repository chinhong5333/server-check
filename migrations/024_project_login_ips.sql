-- SSH login IPs: learned from each server's existing logs, new IPs raise an alert, and admins mark each IP safe or unsafe.
-- One row per project and IP; a forgotten IP is soft-deleted and revived if it logs in again.
RENAME TABLE project_trusted_ips TO project_login_ips;

ALTER TABLE project_login_ips
  ADD COLUMN status ENUM('learned', 'new', 'safe', 'unsafe') NOT NULL DEFAULT 'safe' AFTER ip_address,
  ADD COLUMN source ENUM('history', 'login', 'manual') NOT NULL DEFAULT 'manual' AFTER status,
  ADD COLUMN login_count INT UNSIGNED NOT NULL DEFAULT 0 AFTER label,
  ADD COLUMN last_user VARCHAR(64) NULL AFTER login_count,
  ADD COLUMN last_agent_id BIGINT UNSIGNED NULL AFTER last_user,
  ADD COLUMN first_seen_at BIGINT UNSIGNED NULL AFTER last_agent_id,
  ADD COLUMN last_seen_at BIGINT UNSIGNED NULL AFTER first_seen_at,
  ADD COLUMN reviewed_by BIGINT UNSIGNED NULL AFTER last_seen_at,
  ADD COLUMN reviewed_at BIGINT UNSIGNED NULL AFTER reviewed_by,
  ADD UNIQUE KEY uq_project_login_ips_ip (project_id, ip_address),
  ADD KEY idx_project_login_ips_status (project_id, is_delete, status);

ALTER TABLE project_login_ips
  DROP FOREIGN KEY fk_project_trusted_ips_project,
  DROP INDEX idx_project_trusted_ips_project,
  RENAME INDEX uq_project_trusted_ips_public_id TO uq_project_login_ips_public_id;

ALTER TABLE project_login_ips
  ADD CONSTRAINT fk_project_login_ips_project FOREIGN KEY (project_id) REFERENCES projects (id);

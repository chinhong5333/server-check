-- Agent 1.6.0 security monitoring: script integrity, security report, per-agent baselines and acknowledgement.
ALTER TABLE agents
  ADD COLUMN script_body MEDIUMTEXT NULL AFTER credential_hint,
  ADD COLUMN last_security_json JSON NULL AFTER last_service_checks_json,
  ADD COLUMN last_security_at BIGINT UNSIGNED NULL AFTER last_security_json,
  ADD COLUMN security_state_json JSON NULL AFTER last_security_at;

ALTER TABLE incidents
  ADD COLUMN acknowledged_at BIGINT UNSIGNED NULL AFTER resolved_at,
  ADD COLUMN acknowledged_by BIGINT UNSIGNED NULL AFTER acknowledged_at;

CREATE TABLE IF NOT EXISTS project_trusted_ips (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  public_id CHAR(36) NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  ip_address VARCHAR(45) NOT NULL,
  label VARCHAR(120) NOT NULL DEFAULT '',
  created_by BIGINT UNSIGNED NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  updated_at BIGINT UNSIGNED NOT NULL,
  is_delete TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  UNIQUE KEY uq_project_trusted_ips_public_id (public_id),
  KEY idx_project_trusted_ips_project (project_id, is_delete, ip_address),
  CONSTRAINT fk_project_trusted_ips_project FOREIGN KEY (project_id) REFERENCES projects (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

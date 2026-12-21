-- SSH login IPs belong to one server, not to its project: each agent keeps its own list and acknowledging an IP trusts it
-- on that server only. The list starts empty; every agent is asked for its SSH log history again on its next report, so it
-- relearns only the IPs that logged in to that server. project_login_ips is no longer read or written and is kept as it was.
CREATE TABLE IF NOT EXISTS agent_login_ips (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  public_id CHAR(36) NOT NULL,
  agent_id BIGINT UNSIGNED NOT NULL,
  ip_address VARCHAR(45) NOT NULL,
  status ENUM('learned', 'new', 'safe', 'unsafe') NOT NULL DEFAULT 'unsafe',
  source ENUM('history', 'login', 'manual') NOT NULL DEFAULT 'manual',
  label VARCHAR(120) NOT NULL DEFAULT '',
  login_count INT UNSIGNED NOT NULL DEFAULT 0,
  last_user VARCHAR(64) NULL,
  first_seen_at BIGINT UNSIGNED NULL,
  last_seen_at BIGINT UNSIGNED NULL,
  reviewed_by BIGINT UNSIGNED NULL,
  reviewed_at BIGINT UNSIGNED NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  updated_at BIGINT UNSIGNED NOT NULL,
  is_delete TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_login_ips_public_id (public_id),
  UNIQUE KEY uq_agent_login_ips_ip (agent_id, ip_address),
  KEY idx_agent_login_ips_status (agent_id, is_delete, status),
  CONSTRAINT fk_agent_login_ips_agent FOREIGN KEY (agent_id) REFERENCES agents (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

UPDATE agents
SET security_state_json = JSON_SET(security_state_json, '$.login_history_at', CAST('null' AS JSON)),
    updated_at = CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS UNSIGNED)
WHERE security_state_json IS NOT NULL AND JSON_VALID(security_state_json) AND JSON_EXTRACT(security_state_json, '$.login_history_at') IS NOT NULL;

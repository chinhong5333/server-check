-- One-time download links for the one-line agent install. A link works once and expires after platform_settings.install_link_ttl_minutes.
-- Only the hash of the link's token is stored, and the script (which holds the agent's credential) is encrypted with a key made from that
-- token, so this table alone can never reveal a credential. The script is removed as soon as the link is used or replaced.
-- credential_hash ties the link to the credential it was made for: rotating the secret or deleting the agent makes the link stop working.
CREATE TABLE IF NOT EXISTS agent_install_links (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  public_id CHAR(36) NOT NULL,
  agent_id BIGINT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL,
  credential_hash CHAR(64) NOT NULL,
  script_encrypted MEDIUMBLOB NULL,
  expires_at BIGINT UNSIGNED NOT NULL,
  used_at BIGINT UNSIGNED NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  updated_at BIGINT UNSIGNED NOT NULL,
  is_delete TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  UNIQUE KEY uq_agent_install_links_public_id (public_id),
  UNIQUE KEY uq_agent_install_links_token_hash (token_hash),
  KEY idx_agent_install_links_agent (agent_id, is_delete),
  KEY idx_agent_install_links_expiry (expires_at),
  CONSTRAINT fk_agent_install_links_agent FOREIGN KEY (agent_id) REFERENCES agents (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Platform-wide settings outside Telegram, one row per scope_key. A missing row means the defaults.
CREATE TABLE IF NOT EXISTS platform_settings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  scope_key VARCHAR(20) NOT NULL,
  install_link_ttl_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 10,
  created_at BIGINT UNSIGNED NOT NULL,
  updated_at BIGINT UNSIGNED NOT NULL,
  is_delete TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  UNIQUE KEY uq_platform_settings_scope (scope_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

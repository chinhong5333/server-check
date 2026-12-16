-- SSH logins made by this application's own deploys. scripts/update-production.sh records one row per deploy, and the
-- SSH Logins check ignores only the login from that IP in the minute before deployed_at.
CREATE TABLE IF NOT EXISTS deploy_logins (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  ip_address VARCHAR(45) NOT NULL,
  deployed_at BIGINT UNSIGNED NOT NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  updated_at BIGINT UNSIGNED NOT NULL,
  is_delete TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  KEY idx_deploy_logins_deployed_at (is_delete, deployed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

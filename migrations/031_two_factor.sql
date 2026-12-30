-- Two-factor sign-in with an authenticator app. A secret without two_factor_enabled_at is a setup that was started but not confirmed.
-- The secret is encrypted with a key derived from JWT_SECRET. two_factor_last_step stops one code from being used twice.
ALTER TABLE internal_users
  ADD COLUMN two_factor_secret_encrypted VARCHAR(255) NULL AFTER must_change_password,
  ADD COLUMN two_factor_enabled_at BIGINT UNSIGNED NULL AFTER two_factor_secret_encrypted,
  ADD COLUMN two_factor_last_step BIGINT UNSIGNED NULL AFTER two_factor_enabled_at;

-- One-time codes for signing in without the authenticator app. Only the hash is stored.
CREATE TABLE IF NOT EXISTS user_recovery_codes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  code_hash CHAR(64) NOT NULL,
  used_at BIGINT UNSIGNED NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  updated_at BIGINT UNSIGNED NOT NULL,
  is_delete TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  UNIQUE KEY uq_user_recovery_codes_hash (code_hash),
  KEY idx_user_recovery_codes_user (user_id, is_delete),
  CONSTRAINT fk_user_recovery_codes_user FOREIGN KEY (user_id) REFERENCES internal_users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

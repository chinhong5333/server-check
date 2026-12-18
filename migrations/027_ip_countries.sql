-- Countries of public IPs that the offline IPinfo Lite file did not know, as answered by an online lookup service. Kept so
-- each IP is sent to an outside service at most once per CHECK window (see src/server/services/ip-location.ts).
CREATE TABLE IF NOT EXISTS ip_countries (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  ip_address VARCHAR(45) NOT NULL,
  country_code CHAR(2) NULL,
  lookup_source VARCHAR(32) NOT NULL,
  checked_at BIGINT UNSIGNED NOT NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  updated_at BIGINT UNSIGNED NOT NULL,
  is_delete TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ip_countries_ip (ip_address)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

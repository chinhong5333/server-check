-- Per-agent on/off switches for the five security checks. NULL means every check is on, so existing agents keep alerting.
-- An off check still stores its data; only analysis (alerts and Telegram messages) is skipped.
ALTER TABLE agents
  ADD COLUMN security_checks_json JSON NULL AFTER check_configuration_json;

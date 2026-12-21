-- Login IPs moved to agent_login_ips (028), one list per server; 028 kept the old project-wide table. It is no longer read or written,
-- so it is removed instead of being kept as unused data.
DROP TABLE IF EXISTS project_login_ips;

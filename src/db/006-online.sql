-- Daily usage per app ('' subject) and per app user, for the online Gateway's budgets.
CREATE TABLE IF NOT EXISTS usage_counters (
  day date NOT NULL,
  app_id text NOT NULL,
  subject text NOT NULL,
  requests integer NOT NULL DEFAULT 0,
  tokens bigint NOT NULL DEFAULT 0,
  cost_usd numeric(18, 8) NOT NULL DEFAULT 0,
  PRIMARY KEY (day, app_id, subject)
);
-- Lets the online Portal filter request records by app ("<appId>:<subject>" callers).
CREATE INDEX IF NOT EXISTS requests_caller_prefix ON requests (caller text_pattern_ops);
INSERT INTO schema_migrations(version) VALUES (6) ON CONFLICT DO NOTHING;

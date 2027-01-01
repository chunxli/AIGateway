-- Online Gateway runtime settings, edited by the administrator in the Portal. One row per section
-- (connections, models, apps); the version increases with every change so replicas can reload.
CREATE TABLE IF NOT EXISTS gateway_settings (
  section text PRIMARY KEY,
  value jsonb NOT NULL,
  version bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL
);
-- Who changed what and when. Metadata only: no tokens, keys or request content.
CREATE TABLE IF NOT EXISTS admin_audit (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  admin text NOT NULL,
  action text NOT NULL,
  target text NOT NULL,
  summary text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS admin_audit_at ON admin_audit (at DESC);
INSERT INTO schema_migrations(version) VALUES (7) ON CONFLICT DO NOTHING;

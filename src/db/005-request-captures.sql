CREATE TABLE IF NOT EXISTS request_captures (
  attempt_id uuid PRIMARY KEY,
  caller text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  complete boolean NOT NULL,
  size_bytes integer NOT NULL,
  data bytea NOT NULL
);
CREATE INDEX IF NOT EXISTS request_captures_created_at ON request_captures (created_at DESC);
INSERT INTO schema_migrations(version) VALUES (5) ON CONFLICT DO NOTHING;

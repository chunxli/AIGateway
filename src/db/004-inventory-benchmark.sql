CREATE TABLE IF NOT EXISTS inventory_snapshots (
  snapshot_id uuid PRIMARY KEY,
  synced_at timestamptz NOT NULL DEFAULT now(),
  subscription_id text,
  status text NOT NULL CHECK (status IN ('ok', 'partial', 'failed')),
  data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS benchmark_runs (
  run_id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL,
  params jsonb NOT NULL,
  summary jsonb
);
CREATE INDEX IF NOT EXISTS attempts_created_at ON attempts (created_at DESC);
INSERT INTO schema_migrations(version) VALUES (4) ON CONFLICT DO NOTHING;

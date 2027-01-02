-- fal.ai video jobs submitted through the online Gateway: who may poll and download each one.
CREATE TABLE IF NOT EXISTS video_jobs (
  request_id text PRIMARY KEY,
  model_id text NOT NULL,
  caller text NOT NULL,
  mode text NOT NULL,
  status text NOT NULL DEFAULT 'IN_QUEUE',
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS video_jobs_caller ON video_jobs (caller, created_at DESC);
INSERT INTO schema_migrations(version) VALUES (8) ON CONFLICT DO NOTHING;

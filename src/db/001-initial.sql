CREATE TABLE IF NOT EXISTS schema_migrations (
  version integer PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS requests (
  request_id uuid PRIMARY KEY,
  caller text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS attempts (
  attempt_id uuid PRIMARY KEY,
  request_id uuid NOT NULL REFERENCES requests(request_id),
  model_id text NOT NULL,
  resource text NOT NULL,
  deployment text NOT NULL,
  model_version text,
  protocol text NOT NULL,
  status text NOT NULL,
  http_status integer,
  error_code text,
  upstream_request_id text,
  ttfb_ms double precision,
  first_content_ms double precision,
  duration_ms double precision NOT NULL,
  completeness text NOT NULL,
  usage jsonb NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('inference', 'acceptance', 'benchmark')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS response_affinity (
  response_id text PRIMARY KEY,
  caller text NOT NULL,
  model_id text NOT NULL,
  route_key text NOT NULL,
  expires_at timestamptz NOT NULL
);
INSERT INTO schema_migrations(version) VALUES (1) ON CONFLICT DO NOTHING;

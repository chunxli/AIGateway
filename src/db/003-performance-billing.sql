ALTER TABLE attempts ADD COLUMN IF NOT EXISTS last_content_ms double precision;
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS stream_stats jsonb;
ALTER TABLE attempts ADD COLUMN IF NOT EXISTS upstream_meta jsonb;
INSERT INTO schema_migrations(version) VALUES (3) ON CONFLICT DO NOTHING;

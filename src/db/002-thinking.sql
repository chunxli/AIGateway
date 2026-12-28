ALTER TABLE attempts ADD COLUMN IF NOT EXISTS thinking jsonb;
INSERT INTO schema_migrations(version) VALUES (2) ON CONFLICT DO NOTHING;

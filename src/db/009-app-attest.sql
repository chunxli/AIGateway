-- Apple App Attest for the online Gateway's mobile token service (src/mobile).
-- Single-use challenges, stored only as SHA-256 hashes.
CREATE TABLE IF NOT EXISTS attest_challenges (
  hash text PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE INDEX IF NOT EXISTS attest_challenges_expires ON attest_challenges (expires_at);
-- One row per attested app installation key. No personal data: sub is a random ID.
CREATE TABLE IF NOT EXISTS attest_keys (
  key_id text PRIMARY KEY,
  mobile_app text NOT NULL,
  environment text NOT NULL,
  public_key text NOT NULL,
  counter bigint NOT NULL,
  receipt text NOT NULL,
  sub text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  banned_at timestamptz,
  ban_reason text
);
CREATE INDEX IF NOT EXISTS attest_keys_created ON attest_keys (created_at DESC);

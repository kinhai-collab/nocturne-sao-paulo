-- Fetched verbatim (read-only) from the production migration history on 2026-11-30.
-- Applied to production on 2026-11-30 by the separate MDM backend; kept here so CLI history matches. Do not edit.
-- MDM-only Google sign-in state. No shared Auth providers or Enkai objects change.
-- Login verification and session creation run exclusively in the server function.
CREATE TABLE mdm.google_login_challenges (
 id uuid PRIMARY KEY,
 proof_hash text NOT NULL CHECK (proof_hash ~ '^[a-f0-9]{64}$'),
 nonce_hash text NOT NULL CHECK (nonce_hash ~ '^[a-f0-9]{64}$'),
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 consumed_at timestamptz,
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
 CHECK (expires_at > created_at),
 CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);
CREATE INDEX google_login_challenges_expires_at ON mdm.google_login_challenges(expires_at);

-- A Google subject and a Supabase account are each pinned to one another.
-- Email is retained only after Google verification and the explicit MDM allowlist.
CREATE TABLE mdm.google_identities (
 google_sub text PRIMARY KEY CHECK (google_sub ~ '^[0-9]{1,255}$'),
 auth_user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
 email text NOT NULL CHECK (email = lower(btrim(email)) AND email ~ '^[^[:space:]@]+@[^[:space:]@]+$'),
 created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE mdm.google_login_rate_limits (
 scope text NOT NULL CHECK (scope ~ '^[a-z][a-z0-9_:-]{0,63}$'),
 key_hash text NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
 window_start timestamptz NOT NULL,
 count integer NOT NULL DEFAULT 0 CHECK (count BETWEEN 0 AND 1000),
 PRIMARY KEY (scope, key_hash, window_start)
);
CREATE INDEX google_login_rate_limits_window_start ON mdm.google_login_rate_limits(window_start);

ALTER TABLE mdm.google_login_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm.google_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE mdm.google_login_rate_limits ENABLE ROW LEVEL SECURITY;

-- No browser role or inherited PUBLIC privilege may reach login state.
REVOKE ALL ON SCHEMA mdm FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE mdm.google_login_challenges, mdm.google_identities, mdm.google_login_rate_limits FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA mdm TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE mdm.google_login_challenges, mdm.google_identities, mdm.google_login_rate_limits TO service_role;

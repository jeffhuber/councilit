-- Council It (councilit.ai / councilit.com) — Postgres Schema (Current: 017_m13_global_leaderboard_opt_in)

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY CHECK (id ~ '^[a-z0-9](?:[a-z0-9]|_[a-z0-9])*$' AND char_length(id) <= 32),
  display_name TEXT NOT NULL,
  google_account TEXT,
  drive_folder_id TEXT,
  standing_context TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotent migration for existing databases (widens legacy enum CHECK to validated slug pattern)
ALTER TABLE workspaces DROP CONSTRAINT IF EXISTS workspaces_id_check;
ALTER TABLE workspaces ADD CONSTRAINT workspaces_id_check CHECK (id ~ '^[a-z0-9](?:[a-z0-9]|_[a-z0-9])*$' AND char_length(id) <= 32);

INSERT INTO workspaces (id, display_name, google_account, drive_folder_id)
VALUES ('personal', 'Personal', NULL, NULL)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT 'stone',
  icon TEXT NOT NULL DEFAULT 'folder',
  default_context TEXT NOT NULL DEFAULT '',
  default_constraints TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_projects_workspace_updated ON projects (workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS councils (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  data_class TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  archived BOOLEAN NOT NULL DEFAULT FALSE,
  brief_revision INTEGER NOT NULL DEFAULT 1,
  chair_seat_id TEXT NOT NULL,
  state_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotent migrations for existing databases
ALTER TABLE councils ADD COLUMN IF NOT EXISTS project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE councils ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_councils_workspace_updated ON councils (workspace_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_councils_workspace_archived ON councils (workspace_id, archived, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_councils_project ON councils (workspace_id, project_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS seat_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  council_id TEXT REFERENCES councils(id) ON DELETE CASCADE,
  seat_id TEXT NOT NULL,
  vendor TEXT NOT NULL,
  model_id TEXT NOT NULL DEFAULT 'vendor-managed',
  scopes TEXT[] NOT NULL DEFAULT ARRAY['council:read', 'council:post'],
  assignment_id TEXT,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE seat_tokens ADD COLUMN IF NOT EXISTS assignment_id TEXT;
ALTER TABLE seat_tokens ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS idx_seat_tokens_active_assignment ON seat_tokens (assignment_id) WHERE assignment_id IS NOT NULL AND revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  redirect_uris TEXT[] NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  subject_seat_id TEXT NOT NULL,
  vendor TEXT NOT NULL DEFAULT 'custom',
  workspace_id TEXT NOT NULL,
  scopes TEXT[] NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

ALTER TABLE oauth_codes ADD COLUMN IF NOT EXISTS vendor TEXT NOT NULL DEFAULT 'custom';

CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  picture TEXT,
  allowed_workspaces TEXT[] NOT NULL,
  is_admin BOOLEAN NOT NULL DEFAULT FALSE,
  auth_method TEXT NOT NULL DEFAULT 'google',
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS auth_method TEXT NOT NULL DEFAULT 'google';
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions (expires_at);

CREATE TABLE IF NOT EXISTS magic_link_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'login',
  invite_code_hash TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE magic_link_tokens ADD COLUMN IF NOT EXISTS invite_code_hash TEXT;
CREATE INDEX IF NOT EXISTS idx_magic_link_tokens_expires ON magic_link_tokens (expires_at);

CREATE TABLE IF NOT EXISTS beta_invites (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses > 0),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  max_councils INTEGER NOT NULL DEFAULT 20 CHECK (max_councils > 0),
  credit_cap_usd DOUBLE PRECISION NOT NULL DEFAULT 20.0 CHECK (credit_cap_usd >= 0),
  per_council_cap_usd DOUBLE PRECISION NOT NULL DEFAULT 2.0 CHECK (per_council_cap_usd >= 0),
  created_by TEXT NOT NULL,
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_quotas (
  email TEXT PRIMARY KEY,
  workspace_id TEXT UNIQUE REFERENCES workspaces(id),
  invite_id TEXT REFERENCES beta_invites(id) ON DELETE SET NULL,
  max_councils INTEGER NOT NULL DEFAULT 20 CHECK (max_councils >= 0),
  credit_cap_usd DOUBLE PRECISION NOT NULL DEFAULT 20.0 CHECK (credit_cap_usd >= 0),
  per_council_cap_usd DOUBLE PRECISION NOT NULL DEFAULT 2.0 CHECK (per_council_cap_usd >= 0),
  councils_used INTEGER NOT NULL DEFAULT 0 CHECK (councils_used >= 0),
  spend_usd DOUBLE PRECISION NOT NULL DEFAULT 0.0 CHECK (spend_usd >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS hosted_spend_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  council_id TEXT,
  cost_usd DOUBLE PRECISION NOT NULL CHECK (cost_usd >= 0),
  status TEXT NOT NULL DEFAULT 'settled' CHECK (status IN ('reserved', 'settled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hosted_spend_events_created ON hosted_spend_events (status, created_at DESC);

CREATE TABLE IF NOT EXISTS hub_bootstrap_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner_email TEXT NOT NULL,
  owner_name TEXT NOT NULL DEFAULT '',
  bootstrapped_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_workspace_access (
  email TEXT PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  allowed_workspaces TEXT[] NOT NULL,
  finalize_workspaces TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  is_admin BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE user_workspace_access ADD COLUMN IF NOT EXISTS finalize_workspaces TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE TABLE IF NOT EXISTS sep3415_subscriptions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  council_id TEXT REFERENCES councils(id) ON DELETE CASCADE,
  seat_id TEXT NOT NULL,
  token_id TEXT REFERENCES seat_tokens(id) ON DELETE CASCADE,
  is_admin BOOLEAN NOT NULL DEFAULT FALSE,
  event_types TEXT[] NOT NULL,
  webhook_url TEXT NOT NULL,
  signing_secret TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One-shot migration for existing Milestone 1 databases adding token binding to sep3415_subscriptions
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'sep3415_subscriptions'
      AND column_name = 'token_id'
  ) THEN
    ALTER TABLE sep3415_subscriptions
      ADD COLUMN token_id TEXT REFERENCES seat_tokens(id) ON DELETE CASCADE;
    ALTER TABLE sep3415_subscriptions
      ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT FALSE;

    -- Bind ONLY when a single unambiguous active token existed for (workspace_id, seat_id)
    -- with the exact same council scope at or before subscription creation
    UPDATE sep3415_subscriptions AS s
    SET token_id = matched.token_id
    FROM (
      SELECT s2.id AS sub_id, MIN(t.id) AS token_id
      FROM sep3415_subscriptions s2
      JOIN seat_tokens t
        ON t.workspace_id = s2.workspace_id
       AND t.seat_id = s2.seat_id
       AND t.created_at <= s2.created_at
      WHERE s2.token_id IS NULL
        AND s2.is_admin = FALSE
        AND s2.seat_id <> 'owner'
      GROUP BY s2.id
      HAVING COUNT(*) = 1
         AND BOOL_AND(t.revoked_at IS NULL)
         AND BOOL_AND(
           t.council_id IS NOT DISTINCT FROM s2.council_id
           OR (
             s2.council_id IS NOT NULL
             AND t.council_id IS NULL
             AND (
               'council:owner' = ANY(t.scopes)
               OR (
                 'council:chair' = ANY(t.scopes)
                 AND EXISTS (SELECT 1 FROM councils c WHERE c.id = s2.council_id AND c.chair_seat_id = s2.seat_id)
               )
             )
           )
         )
    ) AS matched
    WHERE s.id = matched.sub_id;

    -- Backfill global-admin owner subscriptions only when no seat_tokens row exists for that workspace/owner
    UPDATE sep3415_subscriptions AS s
    SET is_admin = TRUE
    WHERE s.token_id IS NULL
      AND s.is_admin = FALSE
      AND s.seat_id = 'owner'
      AND NOT EXISTS (
        SELECT 1 FROM seat_tokens t
        WHERE t.workspace_id = s.workspace_id AND t.seat_id = s.seat_id
      );

    -- Retire any remaining ambiguous legacy subscriptions cleanly so they are never rebound on restart
    UPDATE sep3415_subscriptions
    SET active = FALSE
    WHERE token_id IS NULL AND is_admin = FALSE;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS event_log (
  seq BIGSERIAL PRIMARY KEY,
  council_id TEXT NOT NULL REFERENCES councils(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor_seat_id TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_event_log_council_seq ON event_log (council_id, seq);

CREATE TABLE IF NOT EXISTS seat_runs (
  id TEXT PRIMARY KEY,
  council_id TEXT NOT NULL REFERENCES councils(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  category TEXT NOT NULL,
  seat_id TEXT NOT NULL,
  vendor TEXT NOT NULL,
  model_id TEXT NOT NULL,
  wake_mode TEXT NOT NULL,
  latency_ms INTEGER,
  cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0,
  cost_acus NUMERIC(10, 4) NOT NULL DEFAULT 0,
  timed_out BOOLEAN NOT NULL DEFAULT FALSE,
  citations_checked INTEGER NOT NULL DEFAULT 0,
  citations_passed INTEGER NOT NULL DEFAULT 0,
  p0_raised INTEGER NOT NULL DEFAULT 0,
  p0_accepted INTEGER NOT NULL DEFAULT 0,
  p1_raised INTEGER NOT NULL DEFAULT 0,
  p1_accepted INTEGER NOT NULL DEFAULT 0,
  solo_catches INTEGER NOT NULL DEFAULT 0,
  blind_winner BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS seat_evaluations (
  id TEXT PRIMARY KEY,
  council_id TEXT NOT NULL REFERENCES councils(id) ON DELETE CASCADE,
  seat_id TEXT NOT NULL,
  vendor TEXT NOT NULL,
  model_id TEXT NOT NULL,
  category TEXT NOT NULL,
  evaluator_type TEXT NOT NULL,
  judge_model_id TEXT,
  blind_winner BOOLEAN NOT NULL DEFAULT FALSE,
  scores_json JSONB,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS council_files (
  id TEXT PRIMARY KEY,
  council_id TEXT NOT NULL REFERENCES councils(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  data_bytes BYTEA NOT NULL,
  extracted_text TEXT,
  exif_stripped BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_council_files_council ON council_files (council_id, created_at ASC);

CREATE TABLE IF NOT EXISTS runner_pairing_codes (
  code_hash TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  created_by TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_runner_pairing_codes_expires ON runner_pairing_codes (expires_at);

CREATE TABLE IF NOT EXISTS runner_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  label TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  revoked_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_runner_tokens_workspace ON runner_tokens (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS workspace_settings (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  anthropic_model TEXT,
  openai_model TEXT,
  gemini_model TEXT,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE NOT NULL,
  council_id TEXT NOT NULL REFERENCES councils(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  mode TEXT NOT NULL DEFAULT 'executive' CHECK (mode IN ('executive', 'dossier')),
  created_by TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_share_links_council ON share_links (council_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_share_links_expires ON share_links (expires_at);

CREATE TABLE IF NOT EXISTS workspace_google_docs_auth (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  account_email TEXT NOT NULL DEFAULT '',
  encrypted_refresh_token TEXT NOT NULL,
  folder_id TEXT,
  connected_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_intake_jobs (
  id TEXT PRIMARY KEY,
  provider_message_id TEXT UNIQUE NOT NULL,
  council_id TEXT REFERENCES councils(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  sender_email TEXT NOT NULL,
  recipient_alias TEXT NOT NULL,
  reply_subject TEXT NOT NULL,
  in_reply_to TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'blocked_pii')),
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_email_intake_council ON email_intake_jobs (council_id, status);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  user_email TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth_secret TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_workspace ON push_subscriptions (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO schema_migrations (version, description)
VALUES ('004_m4d_baseline', 'Milestone 4d baseline schema (workspaces, projects, councils, auth, access, files, analytics)')
ON CONFLICT (version) DO NOTHING;

INSERT INTO schema_migrations (version, description)
VALUES ('005_m5a_runner_2', 'Milestone 5a ephemeral per-turn runner tokens')
ON CONFLICT (version) DO NOTHING;

INSERT INTO schema_migrations (version, description)
VALUES ('006_m5a_runner_pairing', 'Milestone 5a 6-digit runner device pairing and revocable runner tokens')
ON CONFLICT (version) DO NOTHING;

INSERT INTO schema_migrations (version, description)
VALUES ('007_m5a_workspace_settings', 'Milestone 5a per-workspace default hosted model overrides')
ON CONFLICT (version) DO NOTHING;

INSERT INTO schema_migrations (version, description)
VALUES ('008_m5b_share_links', 'Milestone 5b expiring read-only brief share links')
ON CONFLICT (version) DO NOTHING;

INSERT INTO schema_migrations (version, description)
VALUES ('009_m5b_google_docs', 'Milestone 5b per-workspace Google Docs single-writer export')
ON CONFLICT (version) DO NOTHING;

INSERT INTO schema_migrations (version, description)
VALUES ('010_m5b_email_intake', 'Milestone 5b email-to-council intake jobs and PDF readout replies')
ON CONFLICT (version) DO NOTHING;

INSERT INTO schema_migrations (version, description)
VALUES ('011_m6_bootstrap_magic_links', 'Milestone 6 first-run owner bootstrap state, email magic links, and session auth_method')
ON CONFLICT (version) DO NOTHING;

INSERT INTO schema_migrations (version, description)
VALUES ('012_m8_web_push', 'Milestone 8a Web Push subscriptions for ambient council notifications')
ON CONFLICT (version) DO NOTHING;

INSERT INTO schema_migrations (version, description)
VALUES ('013_m9_dynamic_workspaces', 'Milestone 9 dynamic slug-validated workspaces replacing legacy hardcoded enum')
ON CONFLICT (version) DO NOTHING;

INSERT INTO schema_migrations (version, description)
VALUES ('014_m10_council_archived', 'Simple council archived boolean flag for keeping active workspace sidebars tidy')
ON CONFLICT (version) DO NOTHING;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '015_m10_member_capabilities') THEN
    UPDATE user_workspace_access
    SET finalize_workspaces = ARRAY['angel']::TEXT[]
    WHERE NOT is_admin AND 'angel' = ANY(allowed_workspaces) AND cardinality(finalize_workspaces) = 0;
  END IF;
END $$;

INSERT INTO schema_migrations (version, description)
VALUES ('015_m10_member_capabilities', 'Per-workspace member finalizeWorkspaces capability replacing hardcoded workspace-name checks')
ON CONFLICT (version) DO NOTHING;

INSERT INTO schema_migrations (version, description)
VALUES ('016_m11_invites_and_quotas', 'Milestone 11 beta invites, per-user introductory quotas, and global hosted spend ledger')
ON CONFLICT (version) DO NOTHING;

ALTER TABLE workspace_settings
  ADD COLUMN IF NOT EXISTS share_global_leaderboard BOOLEAN NOT NULL DEFAULT FALSE;

INSERT INTO schema_migrations (version, description)
VALUES ('017_m13_global_leaderboard_opt_in', 'Milestone 13 opt-in anonymized global leaderboard sharing per workspace')
ON CONFLICT (version) DO NOTHING;

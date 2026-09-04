CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  username CITEXT NOT NULL UNIQUE CHECK (char_length(username) BETWEEN 3 AND 32),
  password_hash TEXT NOT NULL,
  avatar_url TEXT,
  background_url TEXT,
  bio VARCHAR(160) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS background_url TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(16) NOT NULL DEFAULT 'user';
ALTER TABLE users ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'active';
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS interaction_restricted BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_permissions JSONB NOT NULL
  DEFAULT '[]'::JSONB;
ALTER TABLE users ALTER COLUMN admin_permissions SET DEFAULT '[]'::JSONB;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_role_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('user', 'admin', 'super_admin'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_status_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_status_check CHECK (status IN ('active', 'suspended'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_admin_permissions_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_admin_permissions_check
      CHECK (jsonb_typeof(admin_permissions) = 'array');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS conversations (
  id BIGSERIAL PRIMARY KEY,
  type VARCHAR(16) NOT NULL CHECK (type IN ('direct', 'group')),
  name VARCHAR(80),
  avatar_url TEXT,
  background_url TEXT,
  description VARCHAR(500) NOT NULL DEFAULT '',
  owner_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  deleted_at TIMESTAMPTZ,
  deleted_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS background_url TEXT;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS description VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS is_mandatory BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS deleted_by BIGINT REFERENCES users(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS messages (
  id BIGSERIAL PRIMARY KEY,
  conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  client_request_id VARCHAR(80) NOT NULL,
  content TEXT NOT NULL CHECK (char_length(content) <= 8000),
  message_type VARCHAR(16) NOT NULL DEFAULT 'text' CHECK (message_type IN ('text', 'image', 'file', 'system')),
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  recalled_at TIMESTAMPTZ,
  recalled_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (sender_id, client_request_id)
);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS recalled_at TIMESTAMPTZ;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS recalled_by BIGINT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS admin_deleted_by BIGINT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS admin_delete_reason VARCHAR(500);

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role VARCHAR(16) NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  last_read_message_id BIGINT REFERENCES messages(id) ON DELETE SET NULL,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE IF NOT EXISTS friendships (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requested_by BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'blocked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, friend_id),
  CHECK (user_id < friend_id)
);

CREATE TABLE IF NOT EXISTS group_invitations (
  id BIGSERIAL PRIMARY KEY,
  conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  inviter_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invitee_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (inviter_id <> invitee_id)
);

ALTER TABLE group_invitations
  DROP CONSTRAINT IF EXISTS group_invitations_conversation_id_invitee_id_key;

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS user_agent TEXT NOT NULL DEFAULT '';
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS ip_address VARCHAR(64) NOT NULL DEFAULT '';
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS admin_refresh_tokens (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  ip_address VARCHAR(64) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Expired sessions are no longer useful, but deleting an unbounded backlog in
-- one transaction can hold locks for too long. Clean both user and admin
-- sessions in bounded, concurrent-safe batches.
CREATE OR REPLACE FUNCTION cleanup_expired_refresh_tokens(
  batch_size INTEGER DEFAULT 5000
) RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  user_removed_count INTEGER := 0;
  admin_removed_count INTEGER := 0;
BEGIN
  IF batch_size < 1 OR batch_size > 50000 THEN
    RAISE EXCEPTION 'invalid refresh token cleanup batch size';
  END IF;

  WITH candidates AS MATERIALIZED (
    SELECT id
    FROM refresh_tokens
    WHERE expires_at < NOW()
    ORDER BY expires_at, id
    LIMIT batch_size
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM refresh_tokens token
  USING candidates
  WHERE token.id = candidates.id;

  GET DIAGNOSTICS user_removed_count = ROW_COUNT;

  WITH candidates AS MATERIALIZED (
    SELECT id
    FROM admin_refresh_tokens
    WHERE expires_at < NOW()
    ORDER BY expires_at, id
    LIMIT batch_size
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM admin_refresh_tokens token
  USING candidates
  WHERE token.id = candidates.id;

  GET DIAGNOSTICS admin_removed_count = ROW_COUNT;
  RETURN user_removed_count + admin_removed_count;
END;
$$;

CREATE TABLE IF NOT EXISTS schema_migrations (
  migration_key VARCHAR(120) PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS moments (
  id BIGSERIAL PRIMARY KEY,
  author_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content VARCHAR(2000) NOT NULL DEFAULT '',
  image_urls JSONB NOT NULL DEFAULT '[]'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (jsonb_typeof(image_urls) = 'array'),
  CHECK (char_length(content) > 0 OR jsonb_array_length(image_urls) > 0)
);

ALTER TABLE moments ADD COLUMN IF NOT EXISTS moderation_status VARCHAR(16) NOT NULL DEFAULT 'visible';
ALTER TABLE moments ADD COLUMN IF NOT EXISTS moderation_reason VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE moments ADD COLUMN IF NOT EXISTS moderated_at TIMESTAMPTZ;
ALTER TABLE moments ADD COLUMN IF NOT EXISTS moderated_by BIGINT REFERENCES users(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'moments_moderation_status_check') THEN
    ALTER TABLE moments ADD CONSTRAINT moments_moderation_status_check
      CHECK (moderation_status IN ('visible', 'hidden'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS moment_likes (
  moment_id BIGINT NOT NULL REFERENCES moments(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (moment_id, user_id)
);

CREATE TABLE IF NOT EXISTS moment_comments (
  id BIGSERIAL PRIMARY KEY,
  moment_id BIGINT NOT NULL REFERENCES moments(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content VARCHAR(500) NOT NULL CHECK (char_length(content) BETWEEN 1 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  admin_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  admin_name VARCHAR(64) NOT NULL,
  action VARCHAR(80) NOT NULL,
  target_type VARCHAR(32) NOT NULL,
  target_id BIGINT,
  details JSONB NOT NULL DEFAULT '{}'::JSONB,
  ip_address VARCHAR(64) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admin_audit_logs_archive (
  id BIGINT PRIMARY KEY,
  admin_id BIGINT,
  admin_name VARCHAR(64) NOT NULL,
  action VARCHAR(80) NOT NULL,
  target_type VARCHAR(32) NOT NULL,
  target_id BIGINT,
  details JSONB NOT NULL DEFAULT '{}'::JSONB,
  ip_address VARCHAR(64) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS reports (
  id BIGSERIAL PRIMARY KEY,
  reporter_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  target_type VARCHAR(24) NOT NULL
    CHECK (target_type IN ('message', 'moment', 'user', 'conversation')),
  target_id BIGINT NOT NULL,
  reason VARCHAR(500) NOT NULL,
  target_snapshot JSONB NOT NULL DEFAULT '{}'::JSONB,
  status VARCHAR(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'reviewing', 'resolved', 'rejected')),
  handled_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  resolution VARCHAR(500) NOT NULL DEFAULT '',
  handled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_providers (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(80) NOT NULL,
  provider_type VARCHAR(24) NOT NULL
    CHECK (provider_type IN ('openai', 'deepseek', 'claude', 'gemini', 'glm', 'custom')),
  api_format VARCHAR(24) NOT NULL DEFAULT 'openai'
    CHECK (api_format IN ('openai', 'anthropic')),
  base_url VARCHAR(500) NOT NULL,
  model VARCHAR(160) NOT NULL,
  api_key_encrypted TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  concurrency_limit INTEGER NOT NULL DEFAULT 2
    CHECK (concurrency_limit BETWEEN 1 AND 64),
  active_jobs INTEGER NOT NULL DEFAULT 0
    CHECK (active_jobs >= 0),
  timeout_seconds INTEGER NOT NULL DEFAULT 180
    CHECK (timeout_seconds BETWEEN 10 AND 600),
  max_output_tokens INTEGER NOT NULL DEFAULT 2048
    CHECK (max_output_tokens BETWEEN 64 AND 32768),
  temperature NUMERIC(3,2) NOT NULL DEFAULT 0.80
    CHECK (temperature BETWEEN 0 AND 2),
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS ai_system_settings (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  accepting_jobs BOOLEAN NOT NULL DEFAULT TRUE,
  max_queued_per_user INTEGER NOT NULL DEFAULT 3
    CHECK (max_queued_per_user BETWEEN 1 AND 20),
  max_total_queued INTEGER NOT NULL DEFAULT 500
    CHECK (max_total_queued BETWEEN 10 AND 5000),
  recent_message_count INTEGER NOT NULL DEFAULT 16
    CHECK (recent_message_count BETWEEN 4 AND 50),
  summary_trigger_messages INTEGER NOT NULL DEFAULT 28
    CHECK (summary_trigger_messages BETWEEN 12 AND 200),
  updated_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO ai_system_settings(singleton)
VALUES(TRUE)
ON CONFLICT(singleton) DO NOTHING;

-- A group AI is a virtual member owned by a group, not a login-capable user.
-- Keeping it outside users/conversation_members prevents it from entering
-- friendships, presence, mandatory-group membership, or role-management code.
CREATE TABLE IF NOT EXISTS group_ai_characters (
  id BIGSERIAL PRIMARY KEY,
  conversation_id BIGINT NOT NULL UNIQUE
    REFERENCES conversations(id) ON DELETE RESTRICT,
  name VARCHAR(40) NOT NULL
    CHECK (char_length(name) BETWEEN 2 AND 40),
  description VARCHAR(500) NOT NULL DEFAULT '',
  avatar_url TEXT,
  background_url TEXT,
  system_prompt VARCHAR(8000) NOT NULL
    CHECK (char_length(system_prompt) BETWEEN 1 AND 8000),
  context_message_count INTEGER NOT NULL DEFAULT 30
    CHECK (context_message_count BETWEEN 10 AND 100),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  updated_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Existing rows are user-authored. New group-AI rows use the second sender
-- column; the XOR constraint guarantees there is never an ambiguous author.
ALTER TABLE messages ALTER COLUMN sender_id DROP NOT NULL;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS group_ai_character_id BIGINT
  REFERENCES group_ai_characters(id) ON DELETE RESTRICT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'messages_exactly_one_sender_check'
  ) THEN
    ALTER TABLE messages
      ADD CONSTRAINT messages_exactly_one_sender_check
      CHECK ((sender_id IS NOT NULL) <> (group_ai_character_id IS NOT NULL));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS ai_characters (
  id BIGSERIAL PRIMARY KEY,
  owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name VARCHAR(40) NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  description VARCHAR(500) NOT NULL DEFAULT '',
  system_prompt VARCHAR(8000) NOT NULL
    CHECK (char_length(system_prompt) BETWEEN 1 AND 8000),
  avatar_color VARCHAR(16) NOT NULL DEFAULT '#75b6e5',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS ai_conversations (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  character_id BIGINT NOT NULL REFERENCES ai_characters(id) ON DELETE CASCADE,
  title VARCHAR(120) NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  summary_through_message_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, character_id)
);

CREATE TABLE IF NOT EXISTS ai_messages (
  id BIGSERIAL PRIMARY KEY,
  conversation_id BIGINT NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
  role VARCHAR(16) NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL CHECK (char_length(content) <= 32000),
  provider_id BIGINT REFERENCES ai_providers(id) ON DELETE SET NULL,
  finish_reason VARCHAR(32) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  superseded_at TIMESTAMPTZ
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_conversations_summary_message_fk'
  ) THEN
    ALTER TABLE ai_conversations
      ADD CONSTRAINT ai_conversations_summary_message_fk
      FOREIGN KEY(summary_through_message_id)
      REFERENCES ai_messages(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS ai_generation_jobs (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id BIGINT NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
  provider_id BIGINT NOT NULL REFERENCES ai_providers(id) ON DELETE RESTRICT,
  user_message_id BIGINT NOT NULL REFERENCES ai_messages(id) ON DELETE CASCADE,
  assistant_message_id BIGINT REFERENCES ai_messages(id) ON DELETE SET NULL,
  regenerate_message_id BIGINT REFERENCES ai_messages(id) ON DELETE SET NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  output_text TEXT NOT NULL DEFAULT '',
  request_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message VARCHAR(1000) NOT NULL DEFAULT '',
  cancel_requested BOOLEAN NOT NULL DEFAULT FALSE,
  worker_id VARCHAR(120) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  heartbeat_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS group_ai_generation_jobs (
  id BIGSERIAL PRIMARY KEY,
  conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
  character_id BIGINT NOT NULL REFERENCES group_ai_characters(id) ON DELETE RESTRICT,
  trigger_message_id BIGINT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE RESTRICT,
  triggered_by BIGINT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  provider_id BIGINT NOT NULL REFERENCES ai_providers(id) ON DELETE RESTRICT,
  assistant_message_id BIGINT REFERENCES messages(id) ON DELETE SET NULL,
  active_slot SMALLINT,
  status VARCHAR(16) NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  output_text TEXT NOT NULL DEFAULT '',
  request_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message VARCHAR(1000) NOT NULL DEFAULT '',
  cancel_requested BOOLEAN NOT NULL DEFAULT FALSE,
  worker_id VARCHAR(120) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  heartbeat_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);

ALTER TABLE group_ai_generation_jobs
  ADD COLUMN IF NOT EXISTS active_slot SMALLINT;

-- Keep the exact provider request used by a generation job so privileged
-- administrators can investigate a task later without reconstructing it from
-- mutable role settings. API credentials are deliberately never stored here.
ALTER TABLE ai_generation_jobs
  ADD COLUMN IF NOT EXISTS request_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE group_ai_generation_jobs
  ADD COLUMN IF NOT EXISTS request_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Older builds did not have an atomic per-group capacity guard. Assign the
-- four active slots deterministically and cancel any excess backlog before
-- enforcing the partial unique index.
WITH ranked_group_ai_active AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY conversation_id
           ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, created_at, id
         ) AS active_rank
  FROM group_ai_generation_jobs
  WHERE status IN ('queued', 'running')
)
UPDATE group_ai_generation_jobs job
SET active_slot = CASE WHEN ranked.active_rank <= 4
                       THEN ranked.active_rank::smallint ELSE NULL END,
    status = CASE WHEN ranked.active_rank <= 4
                  THEN job.status ELSE 'cancelled' END,
    error_message = CASE WHEN ranked.active_rank <= 4
                         THEN job.error_message ELSE 'group queue capacity exceeded' END,
    completed_at = CASE WHEN ranked.active_rank <= 4
                        THEN job.completed_at ELSE NOW() END
FROM ranked_group_ai_active ranked
WHERE job.id = ranked.id;

UPDATE group_ai_generation_jobs
SET active_slot=NULL
WHERE status NOT IN ('queued','running') AND active_slot IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'group_ai_jobs_active_slot_check'
  ) THEN
    ALTER TABLE group_ai_generation_jobs
      ADD CONSTRAINT group_ai_jobs_active_slot_check
      CHECK (
        (status IN ('queued','running')) = (active_slot IS NOT NULL)
        AND (active_slot IS NULL OR active_slot BETWEEN 1 AND 4)
      );
  END IF;
END $$;

-- Terminal generation jobs are operational records rather than conversation
-- history. Delete them in bounded batches so maintenance never holds a large
-- table lock. Completed assistant output remains in ai_messages.
CREATE OR REPLACE FUNCTION cleanup_ai_jobs(
  retention_days INTEGER DEFAULT 30,
  batch_size INTEGER DEFAULT 5000
) RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  removed_count INTEGER := 0;
BEGIN
  IF retention_days < 1 OR retention_days > 3650 OR
     batch_size < 1 OR batch_size > 50000 THEN
    RAISE EXCEPTION 'invalid AI job cleanup limits';
  END IF;

  WITH candidates AS MATERIALIZED (
    SELECT id
    FROM ai_generation_jobs
    WHERE status IN ('completed', 'failed', 'cancelled')
      AND completed_at IS NOT NULL
      AND completed_at < NOW() - make_interval(days => retention_days)
    ORDER BY completed_at, id
    LIMIT batch_size
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM ai_generation_jobs job
  USING candidates
  WHERE job.id = candidates.id;

  GET DIAGNOSTICS removed_count = ROW_COUNT;
  RETURN removed_count;
END;
$$;

CREATE OR REPLACE FUNCTION cleanup_group_ai_jobs(
  retention_days INTEGER DEFAULT 30,
  batch_size INTEGER DEFAULT 5000
) RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  removed_count INTEGER := 0;
BEGIN
  IF retention_days < 1 OR retention_days > 3650 OR
     batch_size < 1 OR batch_size > 50000 THEN
    RAISE EXCEPTION 'invalid group AI job cleanup limits';
  END IF;

  WITH candidates AS MATERIALIZED (
    SELECT id
    FROM group_ai_generation_jobs
    WHERE status IN ('completed', 'failed', 'cancelled')
      AND completed_at IS NOT NULL
      AND completed_at < NOW() - make_interval(days => retention_days)
    ORDER BY completed_at, id
    LIMIT batch_size
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM group_ai_generation_jobs job
  USING candidates
  WHERE job.id = candidates.id;

  GET DIAGNOSTICS removed_count = ROW_COUNT;
  RETURN removed_count;
END;
$$;

-- Regeneration keeps the replacement response and marks the previous
-- assistant response as superseded. Old superseded copies are safe to remove,
-- except while a summary or job still references them.
CREATE OR REPLACE FUNCTION cleanup_superseded_ai_messages(
  retention_days INTEGER DEFAULT 7,
  batch_size INTEGER DEFAULT 5000
) RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  removed_count INTEGER := 0;
BEGIN
  IF retention_days < 1 OR retention_days > 3650 OR
     batch_size < 1 OR batch_size > 50000 THEN
    RAISE EXCEPTION 'invalid AI message cleanup limits';
  END IF;

  WITH candidates AS MATERIALIZED (
    SELECT message.id
    FROM ai_messages message
    WHERE message.superseded_at IS NOT NULL
      AND message.superseded_at < NOW() - make_interval(days => retention_days)
      AND NOT EXISTS (
        SELECT 1 FROM ai_conversations conversation
        WHERE conversation.summary_through_message_id = message.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM ai_generation_jobs job
        WHERE job.user_message_id = message.id
      )
    ORDER BY message.superseded_at, message.id
    LIMIT batch_size
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM ai_messages message
  USING candidates
  WHERE message.id = candidates.id;

  GET DIAGNOSTICS removed_count = ROW_COUNT;
  RETURN removed_count;
END;
$$;

CREATE OR REPLACE FUNCTION archive_admin_audit_logs(
  retention_days INTEGER DEFAULT 180,
  batch_size INTEGER DEFAULT 5000
) RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  archived_count INTEGER := 0;
BEGIN
  IF retention_days < 30 OR retention_days > 3650 OR batch_size < 1 OR batch_size > 50000 THEN
    RAISE EXCEPTION 'invalid audit archive limits';
  END IF;

  WITH candidates AS (
    SELECT id
    FROM admin_audit_logs
    WHERE created_at < NOW() - make_interval(days => retention_days)
    ORDER BY id
    LIMIT batch_size
    FOR UPDATE SKIP LOCKED
  ), moved AS (
    DELETE FROM admin_audit_logs active
    USING candidates
    WHERE active.id = candidates.id
    RETURNING active.*
  )
  INSERT INTO admin_audit_logs_archive(
    id, admin_id, admin_name, action, target_type, target_id,
    details, ip_address, created_at
  )
  SELECT id, admin_id, admin_name, action, target_type, target_id,
         details, ip_address, created_at
  FROM moved
  ON CONFLICT (id) DO NOTHING;

  GET DIAGNOSTICS archived_count = ROW_COUNT;
  RETURN archived_count;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_messages_conversation_time
  ON messages(conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_conversation_id_desc
  ON messages(conversation_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_messages_created_at
  ON messages(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sender_created
  ON messages(sender_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_content_trgm
  ON messages USING GIN (content gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_messages_metadata_gin
  ON messages USING GIN (metadata jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_messages_group_ai_created
  ON messages(group_ai_character_id, created_at DESC)
  WHERE group_ai_character_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_group_ai_request
  ON messages(group_ai_character_id, client_request_id)
  WHERE group_ai_character_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_conversation_members_user
  ON conversation_members(user_id, conversation_id);
CREATE INDEX IF NOT EXISTS idx_friendships_friend_user
  ON friendships(friend_id, user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user
  ON refresh_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires
  ON refresh_tokens(expires_at, id);
CREATE INDEX IF NOT EXISTS idx_admin_refresh_tokens_user
  ON admin_refresh_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_admin_refresh_tokens_expires
  ON admin_refresh_tokens(expires_at, id);
CREATE INDEX IF NOT EXISTS idx_group_invitations_invitee
  ON group_invitations(invitee_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_moments_created
  ON moments(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_moments_admin_moderation
  ON moments(moderation_status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_moment_comments_moment
  ON moment_comments(moment_id, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_created
  ON admin_audit_logs(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_archive_created
  ON admin_audit_logs_archive(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_reports_admin_queue
  ON reports(status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_reports_reporter
  ON reports(reporter_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_providers_default
  ON ai_providers(is_default)
  WHERE is_default AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_providers_enabled
  ON ai_providers(enabled, is_default DESC, id)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_characters_owner
  ON ai_characters(owner_id, updated_at DESC, id DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_conversations_user
  ON ai_conversations(user_id, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_ai_messages_conversation
  ON ai_messages(conversation_id, id DESC)
  WHERE superseded_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_jobs_queue
  ON ai_generation_jobs(status, provider_id, created_at, id)
  WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_ai_jobs_user
  ON ai_generation_jobs(user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_ai_jobs_terminal_cleanup
  ON ai_generation_jobs(completed_at, id)
  WHERE status IN ('completed', 'failed', 'cancelled') AND completed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_group_ai_characters_conversation
  ON group_ai_characters(conversation_id, enabled, id);
CREATE INDEX IF NOT EXISTS idx_group_ai_jobs_queue
  ON group_ai_generation_jobs(status, provider_id, created_at, id)
  WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS idx_group_ai_jobs_user
  ON group_ai_generation_jobs(triggered_by, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_group_ai_jobs_terminal_cleanup
  ON group_ai_generation_jobs(completed_at, id)
  WHERE status IN ('completed', 'failed', 'cancelled') AND completed_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_group_ai_jobs_running_conversation
  ON group_ai_generation_jobs(conversation_id)
  WHERE status = 'running';
CREATE UNIQUE INDEX IF NOT EXISTS uq_group_ai_jobs_active_slot
  ON group_ai_generation_jobs(conversation_id,active_slot)
  WHERE status IN ('queued','running');
CREATE INDEX IF NOT EXISTS idx_ai_messages_superseded_cleanup
  ON ai_messages(superseded_at, id)
  WHERE superseded_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_jobs_active_conversation
  ON ai_generation_jobs(conversation_id)
  WHERE status IN ('queued', 'running');
CREATE UNIQUE INDEX IF NOT EXISTS uq_reports_open_target
  ON reports(reporter_id, target_type, target_id)
  WHERE status IN ('pending', 'reviewing');
CREATE INDEX IF NOT EXISTS idx_users_admin_filters
  ON users(status, role, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_users_username_trgm
  ON users USING GIN ((username::text) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_users_status_trgm
  ON users USING GIN ((status::text) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_moments_content_trgm
  ON moments USING GIN (content gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_conversations_name_trgm
  ON conversations USING GIN (name gin_trgm_ops)
  WHERE type = 'group';
DROP INDEX IF EXISTS idx_conversations_mandatory;
CREATE INDEX idx_conversations_mandatory
  ON conversations(is_mandatory, id)
  WHERE type = 'group' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_conversations_deleted
  ON conversations(deleted_at DESC, id DESC)
  WHERE type = 'group' AND deleted_at IS NOT NULL;

-- Legacy admin sessions shared the regular user refresh-token table and cannot
-- be distinguished from ordinary chat sessions. Revoke them once when moving
-- administrators to the isolated admin_refresh_tokens table.
WITH pending_migration AS (
  SELECT NOT EXISTS (
    SELECT 1 FROM schema_migrations
    WHERE migration_key = 'separate_admin_refresh_tokens_v1'
  ) AS apply_now
), revoked AS (
  DELETE FROM refresh_tokens token
  USING users admin_user
  WHERE (SELECT apply_now FROM pending_migration)
    AND token.user_id = admin_user.id
    AND admin_user.role IN ('admin', 'super_admin')
)
INSERT INTO schema_migrations(migration_key)
SELECT 'separate_admin_refresh_tokens_v1'
WHERE (SELECT apply_now FROM pending_migration)
ON CONFLICT DO NOTHING;

-- Restricted accounts are intentionally isolated from mandatory groups.
-- Clear a restricted owner reference before removing its membership so the
-- group remains manageable from the global admin console.
UPDATE conversations conversation
SET owner_id = NULL
FROM users owner_user
WHERE conversation.is_mandatory
  AND conversation.owner_id = owner_user.id
  AND owner_user.interaction_restricted;

DELETE FROM conversation_members membership
USING conversations conversation, users member_user
WHERE membership.conversation_id = conversation.id
  AND membership.user_id = member_user.id
  AND conversation.is_mandatory
  AND member_user.interaction_restricted;

-- Older deployments could contain more than one pending invitation for the
-- same group and invitee. Keep the original pending invitation and close the
-- later duplicates before enforcing the partial unique index.
WITH ranked_pending_invitations AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY conversation_id, invitee_id
           ORDER BY created_at ASC, id ASC
         ) AS duplicate_rank
  FROM group_invitations
  WHERE status = 'pending'
)
UPDATE group_invitations invitation
SET status = 'rejected',
    updated_at = NOW()
FROM ranked_pending_invitations ranked
WHERE invitation.id = ranked.id
  AND ranked.duplicate_rank > 1;

CREATE UNIQUE INDEX IF NOT EXISTS uq_group_invitations_pending
  ON group_invitations(conversation_id, invitee_id)
  WHERE status = 'pending';

-- Recover abandoned AI jobs after a backend crash without disturbing live
-- workers that are still refreshing their heartbeat.
UPDATE ai_generation_jobs
SET status = 'queued',
    worker_id = '',
    started_at = NULL,
    heartbeat_at = NULL
WHERE status = 'running'
  AND COALESCE(heartbeat_at, started_at, created_at) < NOW() - INTERVAL '10 minutes';

-- Waiting group jobs become invalid when their trigger is recalled/deleted,
-- the group is dissolved, or the character is disabled. Recover only still
-- valid abandoned work after a crash.
UPDATE group_ai_generation_jobs job
SET status = CASE
      WHEN message.deleted_at IS NOT NULL OR message.recalled_at IS NOT NULL
        OR conversation.deleted_at IS NOT NULL OR NOT character.enabled
      THEN 'cancelled'
      ELSE 'queued'
    END,
    error_message = CASE
      WHEN message.deleted_at IS NOT NULL OR message.recalled_at IS NOT NULL
        OR conversation.deleted_at IS NOT NULL OR NOT character.enabled
      THEN 'generation no longer valid'
      ELSE ''
    END,
    completed_at = CASE
      WHEN message.deleted_at IS NOT NULL OR message.recalled_at IS NOT NULL
        OR conversation.deleted_at IS NOT NULL OR NOT character.enabled
      THEN NOW()
      ELSE NULL
    END,
    active_slot = CASE
      WHEN message.deleted_at IS NOT NULL OR message.recalled_at IS NOT NULL
        OR conversation.deleted_at IS NOT NULL OR NOT character.enabled
      THEN NULL
      ELSE job.active_slot
    END,
    worker_id = '',
    started_at = NULL,
    heartbeat_at = NULL
FROM messages message, conversations conversation, group_ai_characters character
WHERE job.status = 'running'
  AND COALESCE(job.heartbeat_at, job.started_at, job.created_at)
      < NOW() - INTERVAL '10 minutes'
  AND message.id = job.trigger_message_id
  AND conversation.id = job.conversation_id
  AND character.id = job.character_id;

UPDATE group_ai_generation_jobs job
SET status='cancelled',
    error_message='generation no longer valid',
    completed_at=NOW(),
    active_slot=NULL
FROM messages message, conversations conversation, group_ai_characters character
WHERE job.status='queued'
  AND message.id=job.trigger_message_id
  AND conversation.id=job.conversation_id
  AND character.id=job.character_id
  AND (message.deleted_at IS NOT NULL OR message.recalled_at IS NOT NULL
       OR conversation.deleted_at IS NOT NULL OR NOT character.enabled);

UPDATE ai_providers provider
SET active_jobs = (
  SELECT (
    (SELECT COUNT(*) FROM ai_generation_jobs job
     WHERE job.provider_id = provider.id AND job.status = 'running')
    +
    (SELECT COUNT(*) FROM group_ai_generation_jobs job
     WHERE job.provider_id = provider.id AND job.status = 'running')
  )::INTEGER
);

-- Run one bounded pass during deployment. AiService repeats this maintenance
-- hourly so normal AI conversation history stays intact while operational and
-- superseded rows remain bounded.
SELECT cleanup_ai_jobs(30, 5000);
SELECT cleanup_group_ai_jobs(30, 5000);
SELECT cleanup_superseded_ai_messages(7, 5000);
SELECT cleanup_expired_refresh_tokens(5000);

-- Keep the frequently queried audit table bounded. The backend repeats this
-- maintenance opportunistically, while archived rows remain searchable.
SELECT archive_admin_audit_logs(180, 5000);

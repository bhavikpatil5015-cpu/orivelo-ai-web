-- Orivelo AI — Forward-Only Idempotent OAuth Persistence, Credential Hardening & Durable Recovery
-- Safe to re-run multiple times. Preserves all existing tables, rows, and user data.
-- Never drops tables or modifies auth/conversations/quotas.

-- 1. Durable OAuth token & lease columns on existing public.mcp_servers
ALTER TABLE public.mcp_servers
  ADD COLUMN IF NOT EXISTS encrypted_oauth_tokens text,
  ADD COLUMN IF NOT EXISTS oauth_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS oauth_scopes text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS oauth_token_version integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS oauth_refresh_lock_until timestamptz;

-- 2. Durable OAuth token & lease columns on existing public.user_plugins
ALTER TABLE public.user_plugins
  ADD COLUMN IF NOT EXISTS encrypted_oauth_tokens text,
  ADD COLUMN IF NOT EXISTS oauth_scopes text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS oauth_token_version integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS oauth_refresh_lock_until timestamptz;

-- 3. Preserve and harden credential column isolation on mcp_servers & user_plugins.
-- Direct PostgREST reads/writes by `authenticated` can never access encrypted_auth,
-- encrypted_credential, encrypted_oauth_tokens, or oauth_config_json (client secrets).
-- All mutations run through verified server routes using service_role.
REVOKE ALL ON public.mcp_servers FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id, user_id, name, url, transport, auth_type, auth_header_name,
  default_permission, tool_permissions_json, enabled, description,
  health_status, protocol_version, last_checked_at, last_error,
  tools_json, resources_json, prompts_json,
  oauth_expires_at, oauth_scopes, created_at, updated_at
) ON public.mcp_servers TO authenticated;
GRANT ALL ON public.mcp_servers TO service_role;

REVOKE ALL ON public.user_plugins FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id, user_id, visibility, manifest_json,
  oauth_expires_at, oauth_scopes, action_permissions_json,
  enabled, usage_count, last_used_at, created_at, updated_at
) ON public.user_plugins TO authenticated;
GRANT ALL ON public.user_plugins TO service_role;

-- 4. Durable, encrypted, user-isolated OAuth 2.0 PKCE transactions (server-only)
CREATE TABLE IF NOT EXISTS public.oauth_transactions (
  state text PRIMARY KEY CHECK (char_length(state) BETWEEN 16 AND 160),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  target_type text NOT NULL CHECK (target_type IN ('plugin', 'mcp')),
  target_id text NOT NULL CHECK (target_id ~ '^[a-z0-9][a-z0-9_-]{1,63}$'),
  authorization_url text NOT NULL CHECK (char_length(authorization_url) BETWEEN 8 AND 500),
  token_url text NOT NULL CHECK (char_length(token_url) BETWEEN 8 AND 500),
  client_id text NOT NULL CHECK (char_length(client_id) BETWEEN 1 AND 256),
  redirect_uri text NOT NULL CHECK (char_length(redirect_uri) BETWEEN 8 AND 500),
  scopes text[] NOT NULL DEFAULT ARRAY[]::text[],
  encrypted_verifier text NOT NULL,
  encrypted_client_secret text,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_oauth_transactions_user_created
  ON public.oauth_transactions (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_oauth_transactions_expires_at
  ON public.oauth_transactions (expires_at);

ALTER TABLE public.oauth_transactions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.oauth_transactions FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.oauth_transactions TO service_role;

-- Ensure no accidental authenticated policy exists on oauth_transactions
DROP POLICY IF EXISTS oauth_transactions_own_all ON public.oauth_transactions;

-- Atomic single-use OAuth state consumption (race-proof across Worker isolates)
CREATE OR REPLACE FUNCTION public.consume_oauth_transaction(
  p_state text,
  p_user_id uuid
)
RETURNS TABLE (
  state text,
  user_id uuid,
  target_type text,
  target_id text,
  authorization_url text,
  token_url text,
  client_id text,
  redirect_uri text,
  scopes text[],
  encrypted_verifier text,
  encrypted_client_secret text,
  expires_at timestamptz,
  consumed_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.oauth_transactions t
  SET consumed_at = now()
  WHERE t.state = p_state
    AND t.user_id = p_user_id
    AND t.consumed_at IS NULL
    AND t.expires_at > now()
  RETURNING
    t.state,
    t.user_id,
    t.target_type,
    t.target_id,
    t.authorization_url,
    t.token_url,
    t.client_id,
    t.redirect_uri,
    t.scopes,
    t.encrypted_verifier,
    t.encrypted_client_secret,
    t.expires_at,
    t.consumed_at;
$$;

REVOKE ALL ON FUNCTION public.consume_oauth_transaction(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_oauth_transaction(text, uuid) TO service_role;

-- 5. Strengthen tool_approvals binding (exact input digest & continuation link)
ALTER TABLE public.tool_approvals
  ADD COLUMN IF NOT EXISTS input_digest text,
  ADD COLUMN IF NOT EXISTS conversation_id text,
  ADD COLUMN IF NOT EXISTS pending_task_id text,
  ADD COLUMN IF NOT EXISTS consumed_at timestamptz,
  ADD COLUMN IF NOT EXISTS execution_status text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tool_approvals_input_digest_hex'
  ) THEN
    ALTER TABLE public.tool_approvals
      ADD CONSTRAINT tool_approvals_input_digest_hex
      CHECK (input_digest IS NULL OR input_digest ~ '^[0-9a-f]{64}$');
  END IF;
END $$;

-- 6. Durable pending Agent task state for safe approval-to-execution recovery across isolates
CREATE TABLE IF NOT EXISTS public.agent_pending_tasks (
  id text PRIMARY KEY CHECK (char_length(id) BETWEEN 8 AND 128),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  conversation_id text NOT NULL CHECK (char_length(conversation_id) BETWEEN 1 AND 128),
  prompt_id text CHECK (prompt_id IS NULL OR char_length(prompt_id) <= 128),
  goal text NOT NULL CHECK (char_length(goal) BETWEEN 1 AND 48000),
  approval_id uuid NOT NULL REFERENCES public.tool_approvals(approval_id) ON DELETE CASCADE,
  plan_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  remaining_calls_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  completed_results_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'awaiting_approval'
    CHECK (status IN ('awaiting_approval', 'resuming', 'completed', 'denied', 'cancelled', 'failed', 'expired')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_pending_tasks_user_status
  ON public.agent_pending_tasks (user_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_agent_pending_tasks_approval
  ON public.agent_pending_tasks (user_id, approval_id);

ALTER TABLE public.agent_pending_tasks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_pending_tasks FROM PUBLIC, anon;
GRANT SELECT ON public.agent_pending_tasks TO authenticated;
GRANT ALL ON public.agent_pending_tasks TO service_role;

DROP POLICY IF EXISTS agent_pending_tasks_select_own ON public.agent_pending_tasks;
CREATE POLICY agent_pending_tasks_select_own ON public.agent_pending_tasks
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- 7. Artifact expiration column & index
ALTER TABLE public.agent_artifacts
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_agent_artifacts_user_expires
  ON public.agent_artifacts (user_id, expires_at);

-- 8. Additional ownership/lookup indexes
CREATE INDEX IF NOT EXISTS idx_user_plugins_user_enabled
  ON public.user_plugins (user_id, enabled);

CREATE INDEX IF NOT EXISTS idx_tool_audit_log_user_source_created
  ON public.tool_audit_log (user_id, source, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tool_approvals_user_task
  ON public.tool_approvals (user_id, task_id);

-- Orivelo AI — Additive Agent Platform Tables (MCP, Plugins, Memory, Tool Audit, Approvals, Artifacts)
-- Non-destructive migration: creates only new isolated tables with strict RLS.
-- Does NOT modify or drop any existing tables, auth data, conversations, or quotas.

-- 1. Remote MCP server configurations (per-user isolated, encrypted credentials)
CREATE TABLE IF NOT EXISTS public.mcp_servers (
  id text NOT NULL CHECK (id ~ '^[a-z0-9][a-z0-9_-]{1,47}$'),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  url text NOT NULL CHECK (char_length(url) BETWEEN 8 AND 500),
  transport text NOT NULL DEFAULT 'remote-http'
    CHECK (transport IN ('remote-http', 'remote-bridge')),
  auth_type text NOT NULL DEFAULT 'none'
    CHECK (auth_type IN ('none', 'bearer', 'header', 'oauth')),
  auth_header_name text CHECK (auth_header_name IS NULL OR char_length(auth_header_name) <= 64),
  encrypted_auth text,
  oauth_config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  default_permission text NOT NULL DEFAULT 'ask'
    CHECK (default_permission IN ('allow', 'ask', 'deny')),
  tool_permissions_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  description text CHECK (description IS NULL OR char_length(description) <= 300),
  health_status text NOT NULL DEFAULT 'unknown'
    CHECK (health_status IN ('unknown', 'healthy', 'degraded', 'offline', 'auth_required')),
  protocol_version text CHECK (protocol_version IS NULL OR char_length(protocol_version) <= 32),
  last_checked_at timestamptz,
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 300),
  tools_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  resources_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  prompts_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_mcp_servers_user_enabled
  ON public.mcp_servers (user_id, enabled);

ALTER TABLE public.mcp_servers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.mcp_servers FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.mcp_servers TO authenticated;
GRANT ALL ON public.mcp_servers TO service_role;

DROP POLICY IF EXISTS mcp_servers_own_all ON public.mcp_servers;
CREATE POLICY mcp_servers_own_all ON public.mcp_servers
  FOR ALL TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

-- 2. User-installed Plugins & Custom API Integrations (public/private visibility)
CREATE TABLE IF NOT EXISTS public.user_plugins (
  id text NOT NULL CHECK (id ~ '^[a-z0-9][a-z0-9_-]{1,47}$'),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'public')),
  manifest_json jsonb NOT NULL,
  encrypted_credential text,
  oauth_expires_at timestamptz,
  action_permissions_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  usage_count bigint NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_user_plugins_visibility
  ON public.user_plugins (visibility, updated_at DESC)
  WHERE visibility = 'public' AND enabled = true;

ALTER TABLE public.user_plugins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_plugins FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_plugins TO authenticated;
GRANT ALL ON public.user_plugins TO service_role;

DROP POLICY IF EXISTS user_plugins_select_own_or_public ON public.user_plugins;
CREATE POLICY user_plugins_select_own_or_public ON public.user_plugins
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id OR visibility = 'public');

DROP POLICY IF EXISTS user_plugins_write_own ON public.user_plugins;
CREATE POLICY user_plugins_write_own ON public.user_plugins
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS user_plugins_update_own ON public.user_plugins;
CREATE POLICY user_plugins_update_own ON public.user_plugins
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS user_plugins_delete_own ON public.user_plugins;
CREATE POLICY user_plugins_delete_own ON public.user_plugins
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- 3. Persistent User-Controlled Memories
CREATE TABLE IF NOT EXISTS public.user_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'fact'
    CHECK (kind IN ('fact', 'preference', 'project', 'decision', 'constraint')),
  content text NOT NULL CHECK (char_length(content) BETWEEN 2 AND 1000),
  tags text[] NOT NULL DEFAULT ARRAY[]::text[],
  importance smallint NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  source text NOT NULL DEFAULT 'user' CHECK (source IN ('user', 'agent', 'conversation')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_memories_user_updated
  ON public.user_memories (user_id, updated_at DESC);

ALTER TABLE public.user_memories ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_memories FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_memories TO authenticated;
GRANT ALL ON public.user_memories TO service_role;

DROP POLICY IF EXISTS user_memories_own_all ON public.user_memories;
CREATE POLICY user_memories_own_all ON public.user_memories
  FOR ALL TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

-- 4. Sanitized Tool Execution Evidence / Audit Trail
CREATE TABLE IF NOT EXISTS public.tool_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  task_id text CHECK (task_id IS NULL OR char_length(task_id) <= 128),
  call_id text NOT NULL CHECK (char_length(call_id) <= 128),
  tool_name text NOT NULL CHECK (char_length(tool_name) <= 128),
  source text NOT NULL CHECK (source IN ('builtin', 'mcp', 'plugin')),
  source_id text CHECK (source_id IS NULL OR char_length(source_id) <= 64),
  status text NOT NULL,
  duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  attempts smallint NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  input_digest text NOT NULL CHECK (input_digest ~ '^[0-9a-f]{64}$'),
  output_digest text NOT NULL CHECK (output_digest ~ '^[0-9a-f]{64}$'),
  summary text NOT NULL CHECK (char_length(summary) <= 400),
  error_code text CHECK (error_code IS NULL OR char_length(error_code) <= 80),
  verified boolean NOT NULL DEFAULT false,
  executes_code boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tool_audit_log_user_created
  ON public.tool_audit_log (user_id, created_at DESC);

ALTER TABLE public.tool_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tool_audit_log FROM PUBLIC, anon;
GRANT SELECT ON public.tool_audit_log TO authenticated;
GRANT ALL ON public.tool_audit_log TO service_role;

DROP POLICY IF EXISTS tool_audit_log_select_own ON public.tool_audit_log;
CREATE POLICY tool_audit_log_select_own ON public.tool_audit_log
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- 5. Single-Use Tool Approvals (TTL-bounded, cross-user isolated)
CREATE TABLE IF NOT EXISTS public.tool_approvals (
  approval_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  task_id text NOT NULL CHECK (char_length(task_id) <= 128),
  tool_name text NOT NULL CHECK (char_length(tool_name) <= 128),
  source text NOT NULL CHECK (source IN ('builtin', 'mcp', 'plugin')),
  source_id text CHECK (source_id IS NULL OR char_length(source_id) <= 64),
  risk_level text NOT NULL CHECK (risk_level IN ('low', 'medium', 'high', 'critical')),
  reason text NOT NULL CHECK (char_length(reason) <= 300),
  args_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'denied', 'consumed', 'expired')),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tool_approvals_user_status
  ON public.tool_approvals (user_id, status, expires_at);

ALTER TABLE public.tool_approvals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tool_approvals FROM PUBLIC, anon;
GRANT SELECT ON public.tool_approvals TO authenticated;
GRANT ALL ON public.tool_approvals TO service_role;

DROP POLICY IF EXISTS tool_approvals_select_own ON public.tool_approvals;
CREATE POLICY tool_approvals_select_own ON public.tool_approvals
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- 6. Generated Downloadable Artifacts (per-user isolated, size-capped)
CREATE TABLE IF NOT EXISTS public.agent_artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  task_id text CHECK (task_id IS NULL OR char_length(task_id) <= 128),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  mime_type text NOT NULL CHECK (char_length(mime_type) BETWEEN 3 AND 100),
  bytes integer NOT NULL CHECK (bytes BETWEEN 1 AND 524288),
  content_text text NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_agent_artifacts_user_created
  ON public.agent_artifacts (user_id, created_at DESC);

ALTER TABLE public.agent_artifacts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_artifacts FROM PUBLIC, anon;
GRANT SELECT, DELETE ON public.agent_artifacts TO authenticated;
GRANT ALL ON public.agent_artifacts TO service_role;

DROP POLICY IF EXISTS agent_artifacts_select_own ON public.agent_artifacts;
CREATE POLICY agent_artifacts_select_own ON public.agent_artifacts
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS agent_artifacts_delete_own ON public.agent_artifacts;
CREATE POLICY agent_artifacts_delete_own ON public.agent_artifacts
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- Orivelo AI — Durable Task Journal, Cryptographic Checkpoints & Lease Recovery
-- Strictly user-isolated via RLS, monotonic fencing tokens, and SHA-256 checkpoint integrity.

CREATE TABLE IF NOT EXISTS public.task_journal (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id text NOT NULL CHECK (char_length(project_id) BETWEEN 1 AND 128),
  kind text NOT NULL CHECK (kind IN ('multi_file_patch', 'fix_loop', 'regression_run', 'automation')),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'interrupted', 'recovering', 'completed', 'rolled_back', 'failed')),
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0 AND attempt <= 10),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 5),
  lease_owner text CHECK (lease_owner IS NULL OR char_length(lease_owner) BETWEEN 1 AND 128),
  lease_expires_at timestamptz,
  fencing_token bigint NOT NULL DEFAULT 1 CHECK (fencing_token >= 1),
  step_index integer NOT NULL DEFAULT 0 CHECK (step_index >= 0),
  completed_step_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
  has_mutations boolean NOT NULL DEFAULT false,
  checkpoint_sha256 text NOT NULL CHECK (checkpoint_sha256 ~ '^[0-9a-f]{64}$'),
  checkpoint_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_task_journal_user_status
  ON public.task_journal (user_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_task_journal_lease_recovery
  ON public.task_journal (user_id, lease_expires_at)
  WHERE status IN ('pending', 'running', 'interrupted', 'recovering');

ALTER TABLE public.task_journal ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.task_journal FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.task_journal TO authenticated;
GRANT ALL ON public.task_journal TO service_role;

DROP POLICY IF EXISTS task_journal_select_own ON public.task_journal;
CREATE POLICY task_journal_select_own ON public.task_journal
  FOR SELECT TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS task_journal_insert_own ON public.task_journal;
CREATE POLICY task_journal_insert_own ON public.task_journal
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS task_journal_update_own ON public.task_journal;
CREATE POLICY task_journal_update_own ON public.task_journal
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS task_journal_delete_own ON public.task_journal;
CREATE POLICY task_journal_delete_own ON public.task_journal
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- Atomic lease acquisition / interrupted-task recovery with monotonic fencing token.
-- Only operates on rows owned by p_user_id (never leaks across users).
CREATE OR REPLACE FUNCTION public.task_claim_or_recover(
  p_user_id uuid,
  p_project_id text,
  p_worker_id text,
  p_lease_seconds integer DEFAULT 45,
  p_limit integer DEFAULT 10
)
RETURNS SETOF public.task_journal
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_lease_secs integer := GREATEST(10, LEAST(300, COALESCE(p_lease_seconds, 45)));
  v_limit integer := GREATEST(1, LEAST(50, COALESCE(p_limit, 10)));
BEGIN
  IF p_user_id IS NULL OR p_worker_id IS NULL OR char_length(trim(p_worker_id)) = 0 THEN
    RAISE EXCEPTION 'Invalid claim parameters';
  END IF;

  RETURN QUERY
  WITH candidates AS (
    SELECT t.id
    FROM public.task_journal t
    WHERE t.user_id = p_user_id
      AND (p_project_id IS NULL OR t.project_id = p_project_id)
      AND (
        t.status IN ('pending', 'interrupted')
        OR (t.status IN ('running', 'recovering') AND (t.lease_expires_at IS NULL OR t.lease_expires_at <= now()))
      )
    ORDER BY t.updated_at ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.task_journal t
  SET
    status = CASE WHEN t.status = 'pending' THEN 'running' ELSE 'recovering' END,
    attempt = t.attempt + 1,
    lease_owner = left(trim(p_worker_id), 128),
    lease_expires_at = now() + make_interval(secs => v_lease_secs),
    fencing_token = t.fencing_token + 1,
    updated_at = now()
  FROM candidates c
  WHERE t.id = c.id
  RETURNING t.*;
END;
$$;

-- Atomic checkpoint update guarded by owner + fencing_token + SHA-256 format.
CREATE OR REPLACE FUNCTION public.task_save_checkpoint(
  p_user_id uuid,
  p_task_id uuid,
  p_fencing_token bigint,
  p_step_index integer,
  p_completed_step_ids text[],
  p_has_mutations boolean,
  p_checkpoint_sha256 text,
  p_checkpoint_json jsonb
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_checkpoint_sha256 IS NULL OR p_checkpoint_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid SHA-256 checkpoint digest';
  END IF;

  UPDATE public.task_journal
  SET
    step_index = GREATEST(0, COALESCE(p_step_index, 0)),
    completed_step_ids = COALESCE(p_completed_step_ids, ARRAY[]::text[]),
    has_mutations = COALESCE(p_has_mutations, false),
    checkpoint_sha256 = lower(p_checkpoint_sha256),
    checkpoint_json = COALESCE(p_checkpoint_json, '{}'::jsonb),
    updated_at = now()
  WHERE id = p_task_id
    AND user_id = p_user_id
    AND fencing_token = p_fencing_token
    AND status IN ('pending', 'running', 'recovering');

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count = 1;
END;
$$;

-- Atomic terminal transition guarded by owner + fencing_token.
CREATE OR REPLACE FUNCTION public.task_finish(
  p_user_id uuid,
  p_task_id uuid,
  p_fencing_token bigint,
  p_status text,
  p_last_error text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_status NOT IN ('completed', 'rolled_back', 'failed', 'interrupted') THEN
    RAISE EXCEPTION 'Invalid terminal task status';
  END IF;

  UPDATE public.task_journal
  SET
    status = p_status,
    lease_owner = NULL,
    lease_expires_at = NULL,
    last_error = CASE WHEN p_last_error IS NULL THEN NULL ELSE left(p_last_error, 1000) END,
    updated_at = now()
  WHERE id = p_task_id
    AND user_id = p_user_id
    AND fencing_token = p_fencing_token;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count = 1;
END;
$$;

-- Restrict RPC execution strictly away from anon/public; allow service_role & authenticated backend paths.
REVOKE ALL ON FUNCTION public.task_claim_or_recover(uuid, text, text, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.task_save_checkpoint(uuid, uuid, bigint, integer, text[], boolean, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.task_finish(uuid, uuid, bigint, text, text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.task_claim_or_recover(uuid, text, text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.task_save_checkpoint(uuid, uuid, bigint, integer, text[], boolean, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.task_finish(uuid, uuid, bigint, text, text) TO service_role;

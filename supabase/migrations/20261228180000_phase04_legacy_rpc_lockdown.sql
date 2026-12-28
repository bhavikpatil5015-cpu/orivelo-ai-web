-- Orivelo AI — Phase 04 Legacy RPC Lockdown (Additive, Idempotent, Safe)
--
-- Revokes EXECUTE permissions from `public, anon, authenticated` on obsolete
-- RPCs belonging to removed Code Studio / execution engine / sandbox features.
-- Also revokes direct authenticated write grants on removed runtime tables.
-- Does NOT drop tables or delete any user data or Automations objects.
--
-- Note: `forge_private.save_own` continues to enforce the live database
-- constraint `length(value->>'instructions') <= 1200` to stay aligned with
-- the application schema without breaking existing workspace saves.

begin;

do $$
declare
  fn_sig text;
begin
  foreach fn_sig in array array[
    'public.studio_push(text, text, bigint, jsonb, boolean)',
    'public.engine_task(text, uuid, text, bigint, jsonb, uuid)',
    'public.project_checkpoint_upsert(text, text, text, jsonb)'
  ] loop
    if to_regprocedure(fn_sig) is not null then
      execute format('revoke all on function %s from public, anon, authenticated', fn_sig);
    end if;
  end loop;
end $$;

-- Defense-in-depth: remove direct authenticated writes on removed cloud runtime
-- tables if present (service_role retains full access for any archival queries).
do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'public.cloud_sandboxes',
    'public.cloud_usage_ledger',
    'public.cloud_checkpoints',
    'public.cloud_artifacts',
    'public.cloud_audit_log',
    'public.project_execution_checkpoints',
    'public.studio_projects',
    'public.engine_jobs'
  ] loop
    if to_regclass(tbl) is not null then
      execute format('revoke insert, update, delete on table %s from anon, authenticated', tbl);
    end if;
  end loop;
end $$;

commit;

-- Orivelo AI — Final Production Stabilization (Additive, Idempotent, Safe)
--
-- Does NOT modify or reapply Phase 6.3 or 6.4 migrations.
--
-- 1. Performance indexes to eliminate sequential scans on account-wide usage
--    quota verification and expired browser lease recovery.
-- 2. Revokes execute permissions from `public, anon, authenticated` on unused
--    legacy engine/runtime RPCs missed by earlier lockdowns.
-- 3. Adds atomic `browser_recover_expired_task` RPC (`service_role` only) to
--    recover orphaned `running` browser tasks whose lease expired >5s ago
--    while strictly preserving checkpoints, evidence, fencing, and terminal states.

begin;

-- 1. Performance indexes (idempotent).
create index if not exists idx_usage_records_created_at
  on public.usage_records (created_at desc);

do $$
begin
  if exists (
    select 1 from pg_tables
    where schemaname = 'public' and tablename = 'browser_tasks'
  ) then
    create index if not exists idx_browser_tasks_running_lease
      on public.browser_tasks (status, lease_expires_at)
      where status = 'running' and lease_expires_at is not null;
  end if;
end $$;

-- 2. Lock down unused legacy RPCs missed by Phase 04 lockdown.
do $$
declare
  fn_sig text;
begin
  foreach fn_sig in array array[
    'public.engine_enqueue_idempotent(text, uuid, text, bigint, jsonb, uuid, boolean)',
    'public.runtime_session_upsert(uuid, text, text, text)',
    'public.runtime_event_append(uuid, text, text, jsonb, text)',
    'public.runtime_session_checkpoint(uuid, text, jsonb)'
  ] loop
    if to_regprocedure(fn_sig) is not null then
      execute format('revoke all on function %s from public, anon, authenticated', fn_sig);
    end if;
  end loop;
end $$;

-- 3. Atomic expired-lease recovery for orphaned `running` browser tasks.
-- Only transitions a task when status = 'running' AND lease_expires_at has been
-- expired for at least 5 seconds. Never overwrites active leases, cancelled, or
-- terminal tasks. Preserves all checkpoints, evidence, action_evidence, and
-- Phase 6.3 planning/recovery intelligence for clean resumability.
create or replace function public.browser_recover_expired_task(
  p_task_id text,
  p_user_id uuid
) returns table (
  recovered boolean,
  effective_status text,
  checkpoint_revision bigint
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.browser_tasks%rowtype;
begin
  select * into v_row
  from public.browser_tasks
  where task_id = p_task_id
  for update;

  if not found then
    return query select false, null::text, 0::bigint;
    return;
  end if;

  if v_row.user_id <> p_user_id then
    raise exception 'browser_task_forbidden' using errcode = '42501';
  end if;

  if v_row.status <> 'running'
     or v_row.cancel_requested
     or v_row.lease_expires_at is null
     or v_row.lease_expires_at > (now() - interval '5 seconds') then
    return query select false, v_row.status, v_row.checkpoint_revision;
    return;
  end if;

  update public.browser_tasks
  set status = 'paused',
      outcome_kind = 'paused',
      pause_requested = true,
      lease_owner = null,
      lease_expires_at = null,
      checkpoint_revision = public.browser_tasks.checkpoint_revision + 1,
      updated_at = now()
  where task_id = p_task_id and user_id = p_user_id
  returning * into v_row;

  return query select true, v_row.status, v_row.checkpoint_revision;
end;
$$;

revoke all on function public.browser_recover_expired_task(text, uuid) from public, anon, authenticated;
grant execute on function public.browser_recover_expired_task(text, uuid) to service_role;

commit;

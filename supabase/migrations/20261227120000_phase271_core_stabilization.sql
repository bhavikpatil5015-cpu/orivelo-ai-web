begin;

-- Orivelo AI Phase 2.7.1 — Core Stabilization, Quota Separation & RLS Optimization
-- Purely additive, backward-compatible migration. Does NOT drop tables or delete user data.

-- 1. Separate user requests from Agent iterations and track heartbeats for stale task recovery.
alter table public.agent_tasks
  add column if not exists parent_task_id uuid,
  add column if not exists updated_at timestamptz not null default now();

alter table public.agent_tasks
  drop constraint if exists agent_tasks_kind_check;

alter table public.agent_tasks
  add constraint agent_tasks_kind_check
  check (kind in ('assistant', 'agent', 'agent_turn', 'team', 'workflow', 'upload'));

-- 2. Configurable per-user usage limits (falls back to global public.usage_limits).
create table if not exists public.user_usage_limits (
  user_id uuid primary key references auth.users(id) on delete cascade,
  daily_requests integer check (daily_requests is null or daily_requests between 1 and 1000),
  daily_iterations integer check (daily_iterations is null or daily_iterations between 1 and 5000),
  minute_requests integer check (minute_requests is null or minute_requests between 1 and 120),
  minute_iterations integer check (minute_iterations is null or minute_iterations between 1 and 180),
  concurrent integer check (concurrent is null or concurrent between 1 and 8),
  upload_daily integer check (upload_daily is null or upload_daily between 1 and 500),
  updated_at timestamptz not null default now()
);

alter table public.user_usage_limits enable row level security;
revoke all on public.user_usage_limits from public, anon, authenticated;
grant select on public.user_usage_limits to authenticated;
grant all on public.user_usage_limits to service_role;

drop policy if exists user_usage_limits_owner_read on public.user_usage_limits;
create policy user_usage_limits_owner_read
  on public.user_usage_limits
  for select
  to authenticated
  using (user_id = (select auth.uid()));

-- 3. Performance indexes for quota checks, stale recovery, account-wide metering, and history deletes.
create index if not exists agent_tasks_user_status_created_idx
  on public.agent_tasks (user_id, status, created_at desc);

create index if not exists agent_tasks_parent_task_idx
  on public.agent_tasks (parent_task_id)
  where parent_task_id is not null;

create index if not exists usage_records_created_at_idx
  on public.usage_records (created_at desc);

create index if not exists runtime_events_user_created_idx
  on public.runtime_events (user_id, created_at desc);

-- 4. Resolve Supabase auth_rls_initplan warnings: evaluate auth.uid() once per statement.
do $$
begin
  if exists (select 1 from pg_tables where schemaname = 'public' and tablename = 'runtime_sessions') then
    drop policy if exists runtime_sessions_owner_all on public.runtime_sessions;
    create policy runtime_sessions_owner_all
      on public.runtime_sessions
      for all
      to authenticated
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;

  if exists (select 1 from pg_tables where schemaname = 'public' and tablename = 'runtime_events') then
    drop policy if exists runtime_events_owner_select on public.runtime_events;
    create policy runtime_events_owner_select
      on public.runtime_events
      for select
      to authenticated
      using ((select auth.uid()) = user_id);

    drop policy if exists runtime_events_owner_insert on public.runtime_events;
    create policy runtime_events_owner_insert
      on public.runtime_events
      for insert
      to authenticated
      with check (
        (select auth.uid()) = user_id
        and exists (
          select 1 from public.runtime_sessions s
          where s.id = session_id and s.user_id = (select auth.uid())
        )
      );

    drop policy if exists runtime_events_owner_delete on public.runtime_events;
    create policy runtime_events_owner_delete
      on public.runtime_events
      for delete
      to authenticated
      using ((select auth.uid()) = user_id);
  end if;

  if exists (select 1 from pg_tables where schemaname = 'public' and tablename = 'cloud_sandboxes') then
    drop policy if exists cloud_sandboxes_owner_select on public.cloud_sandboxes;
    create policy cloud_sandboxes_owner_select
      on public.cloud_sandboxes for select to authenticated
      using ((select auth.uid()) = user_id);
  end if;

  if exists (select 1 from pg_tables where schemaname = 'public' and tablename = 'cloud_usage_ledger') then
    drop policy if exists cloud_usage_ledger_owner_select on public.cloud_usage_ledger;
    create policy cloud_usage_ledger_owner_select
      on public.cloud_usage_ledger for select to authenticated
      using ((select auth.uid()) = user_id);
  end if;

  if exists (select 1 from pg_tables where schemaname = 'public' and tablename = 'cloud_checkpoints') then
    drop policy if exists cloud_checkpoints_owner_all on public.cloud_checkpoints;
    create policy cloud_checkpoints_owner_all
      on public.cloud_checkpoints for all to authenticated
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;

  if exists (select 1 from pg_tables where schemaname = 'public' and tablename = 'cloud_artifacts') then
    drop policy if exists cloud_artifacts_owner_all on public.cloud_artifacts;
    create policy cloud_artifacts_owner_all
      on public.cloud_artifacts for all to authenticated
      using ((select auth.uid()) = user_id)
      with check ((select auth.uid()) = user_id);
  end if;

  if exists (select 1 from pg_tables where schemaname = 'public' and tablename = 'cloud_audit_log') then
    drop policy if exists cloud_audit_log_owner_select on public.cloud_audit_log;
    create policy cloud_audit_log_owner_select
      on public.cloud_audit_log for select to authenticated
      using ((select auth.uid()) = user_id);

    drop policy if exists cloud_audit_log_owner_insert on public.cloud_audit_log;
    create policy cloud_audit_log_owner_insert
      on public.cloud_audit_log for insert to authenticated
      with check ((select auth.uid()) = user_id);
  end if;
end $$;

-- 5. Heartbeat RPC so active long-running tasks refresh updated_at without being reaped prematurely.
create or replace function public.forge_heartbeat(u uuid, request_id uuid) returns boolean
language plpgsql security invoker set search_path = '' as $$
begin
  update public.agent_tasks
  set updated_at = now()
  where user_id = u and id = request_id and status = 'running';
  return found;
end $$;

-- 6. Atomic reservation with separate user requests vs Agent iterations, per-user limits,
--    heartbeat-aware stale recovery (3 min idle), and strict concurrency slot protection.
create or replace function public.forge_reserve_v2(
  u uuid,
  request_id uuid,
  operation text,
  parent_id uuid default null
) returns text
language plpgsql security invoker set search_path = '' as $$
declare
  lim public.usage_limits;
  user_lim public.user_usage_limits;
  eff_daily_requests integer;
  eff_daily_iterations integer;
  eff_minute_requests integer;
  eff_minute_iterations integer;
  eff_concurrent integer;
  eff_upload_daily integer;
  is_upload boolean := operation = 'upload';
  is_iteration boolean := operation = 'agent_turn';
  daily_used integer;
  minute_used integer;
  running_count integer;
begin
  if operation not in ('assistant', 'agent', 'agent_turn', 'team', 'workflow', 'upload') then
    raise exception 'Invalid operation kind: %', operation;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(u::text, 0));
  select * into strict lim from public.usage_limits;
  select * into user_lim from public.user_usage_limits where user_id = u;

  eff_daily_requests := coalesce(user_lim.daily_requests, lim.daily);
  eff_daily_iterations := coalesce(user_lim.daily_iterations, greatest(lim.daily * 5, 1000));
  eff_minute_requests := coalesce(user_lim.minute_requests, 30);
  eff_minute_iterations := coalesce(user_lim.minute_iterations, 45);
  eff_concurrent := coalesce(user_lim.concurrent, lim.concurrent);
  eff_upload_daily := coalesce(user_lim.upload_daily, 30);

  -- Reap stale running reservations only after 3 minutes without a heartbeat/update,
  -- releasing stuck concurrency slots without killing legitimate 150s runs.
  update public.agent_tasks
  set status = 'failed', finished_at = now(), updated_at = now()
  where user_id = u
    and status = 'running'
    and coalesce(updated_at, created_at) < now() - interval '3 minutes';

  if exists(select 1 from public.agent_tasks where user_id = u and id = request_id) then
    return 'duplicate';
  end if;

  if is_iteration then
    select count(*) into running_count
    from public.agent_tasks
    where user_id = u and kind = 'agent_turn' and status = 'running';
    if running_count >= 4 then
      return 'busy';
    end if;

    select count(*) into minute_used
    from public.agent_tasks
    where user_id = u and kind = 'agent_turn' and status in ('running', 'done')
      and created_at > now() - interval '1 minute';
    if minute_used >= eff_minute_iterations then
      return 'limited';
    end if;

    select count(*) into daily_used
    from public.agent_tasks
    where user_id = u and kind = 'agent_turn' and status in ('running', 'done')
      and created_at > now() - interval '24 hours';
    if daily_used >= eff_daily_iterations then
      return 'limited';
    end if;
  else
    select count(*) into running_count
    from public.agent_tasks
    where user_id = u and kind <> 'agent_turn' and status = 'running';
    if running_count >= eff_concurrent then
      return 'busy';
    end if;

    select count(*) into minute_used
    from public.agent_tasks
    where user_id = u and kind <> 'agent_turn' and status in ('running', 'done')
      and created_at > now() - interval '1 minute';
    if minute_used >= eff_minute_requests then
      return 'limited';
    end if;

    if is_upload then
      select count(*) into daily_used
      from public.agent_tasks
      where user_id = u and kind = 'upload' and status in ('running', 'done')
        and created_at > now() - interval '24 hours';
      if daily_used >= eff_upload_daily then
        return 'limited';
      end if;
    else
      select count(*) into daily_used
      from public.agent_tasks
      where user_id = u
        and kind in ('assistant', 'agent', 'team', 'workflow')
        and status in ('running', 'done')
        and created_at > now() - interval '24 hours';
      if daily_used >= eff_daily_requests then
        return 'limited';
      end if;
    end if;
  end if;

  insert into public.agent_tasks(user_id, id, kind, parent_task_id, updated_at)
  values(u, request_id, operation, parent_id, now());
  return 'ok';
end $$;

-- Backward-compatible 3-arg wrapper keeps existing callers and tests working identically.
create or replace function public.forge_reserve(u uuid, request_id uuid, operation text) returns text
language sql security invoker set search_path = '' as $$
  select public.forge_reserve_v2(u, request_id, operation, null);
$$;

-- 7. Idempotent usage record accounting (safe on retries & partial failure reconciliation).
create or replace function public.forge_record_usage(
  u uuid,
  p_task_id uuid,
  p_step integer,
  p_input integer default null,
  p_output integer default null,
  p_provider text default null,
  p_model_id text default null
) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  insert into public.usage_records (
    user_id, task_id, step, input_tokens, output_tokens, provider, model_id
  ) values (
    u,
    p_task_id,
    p_step,
    case when p_input is not null and p_input >= 0 then p_input else null end,
    case when p_output is not null and p_output >= 0 then p_output else null end,
    p_provider,
    p_model_id
  )
  on conflict (user_id, task_id, step) do update set
    input_tokens = greatest(coalesce(usage_records.input_tokens, 0), coalesce(excluded.input_tokens, 0)),
    output_tokens = greatest(coalesce(usage_records.output_tokens, 0), coalesce(excluded.output_tokens, 0)),
    provider = coalesce(excluded.provider, usage_records.provider),
    model_id = coalesce(excluded.model_id, usage_records.model_id);
end $$;

-- 8. Separated quota status breakdown for Settings -> Usage and accurate 429 messages.
create or replace function public.forge_quota_status(u uuid) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare
  lim public.usage_limits;
  user_lim public.user_usage_limits;
  has_override boolean := false;
  eff_daily_requests integer;
  eff_daily_iterations integer;
  eff_minute_requests integer;
  eff_minute_iterations integer;
  eff_concurrent integer;
  eff_upload_daily integer;
  daily_used integer;
  daily_oldest timestamptz;
  minute_used integer;
  minute_oldest timestamptz;
  running_count integer;
  stale_running integer;
  upload_used integer;
  iter_daily_used integer;
  iter_daily_oldest timestamptz;
  iter_minute_used integer;
  iter_minute_oldest timestamptz;
  completed_24h integer;
  failed_24h integer;
  cancelled_24h integer;
  provider_calls_24h integer;
  reported_tokens_24h bigint;
begin
  select * into strict lim from public.usage_limits;
  select * into user_lim from public.user_usage_limits where user_id = u;
  has_override := found;

  eff_daily_requests := coalesce(user_lim.daily_requests, lim.daily);
  eff_daily_iterations := coalesce(user_lim.daily_iterations, greatest(lim.daily * 5, 1000));
  eff_minute_requests := coalesce(user_lim.minute_requests, 30);
  eff_minute_iterations := coalesce(user_lim.minute_iterations, 45);
  eff_concurrent := coalesce(user_lim.concurrent, lim.concurrent);
  eff_upload_daily := coalesce(user_lim.upload_daily, 30);

  select count(*) into running_count
  from public.agent_tasks
  where user_id = u and kind <> 'agent_turn' and status = 'running'
    and coalesce(updated_at, created_at) >= now() - interval '3 minutes';

  select count(*) into stale_running
  from public.agent_tasks
  where user_id = u and status = 'running'
    and coalesce(updated_at, created_at) < now() - interval '3 minutes';

  select count(*), min(created_at) into minute_used, minute_oldest
  from public.agent_tasks
  where user_id = u and kind <> 'agent_turn' and status in ('running', 'done')
    and created_at > now() - interval '1 minute';

  select count(*), min(created_at) into daily_used, daily_oldest
  from public.agent_tasks
  where user_id = u and kind in ('assistant', 'agent', 'team', 'workflow')
    and status in ('running', 'done')
    and created_at > now() - interval '24 hours';

  select count(*), min(created_at) into iter_daily_used, iter_daily_oldest
  from public.agent_tasks
  where user_id = u and kind = 'agent_turn' and status in ('running', 'done')
    and created_at > now() - interval '24 hours';

  select count(*), min(created_at) into iter_minute_used, iter_minute_oldest
  from public.agent_tasks
  where user_id = u and kind = 'agent_turn' and status in ('running', 'done')
    and created_at > now() - interval '1 minute';

  select count(*) into upload_used
  from public.agent_tasks
  where user_id = u and kind = 'upload' and status in ('running', 'done')
    and created_at > now() - interval '24 hours';

  select
    count(*) filter (where status = 'done'),
    count(*) filter (where status = 'failed'),
    count(*) filter (where status = 'cancelled')
  into completed_24h, failed_24h, cancelled_24h
  from public.agent_tasks
  where user_id = u and created_at > now() - interval '24 hours';

  select
    count(*),
    coalesce(sum(coalesce(input_tokens, 0)::bigint + coalesce(output_tokens, 0)::bigint), 0)
  into provider_calls_24h, reported_tokens_24h
  from public.usage_records
  where user_id = u and created_at > now() - interval '24 hours';

  return jsonb_build_object(
    'dailyUsed', daily_used,
    'dailyLimit', eff_daily_requests,
    'dailyResetsAt', case when daily_oldest is not null then daily_oldest + interval '24 hours' else null end,
    'minuteUsed', minute_used,
    'minuteLimit', eff_minute_requests,
    'minuteResetsAt', case when minute_oldest is not null then minute_oldest + interval '1 minute' else null end,
    'concurrentUsed', running_count,
    'concurrentLimit', eff_concurrent,
    'uploadDailyUsed', upload_used,
    'uploadDailyLimit', eff_upload_daily,
    'iterationsDailyUsed', iter_daily_used,
    'iterationsDailyLimit', eff_daily_iterations,
    'iterationsDailyResetsAt', case when iter_daily_oldest is not null then iter_daily_oldest + interval '24 hours' else null end,
    'iterationsMinuteUsed', iter_minute_used,
    'iterationsMinuteLimit', eff_minute_iterations,
    'iterationsMinuteResetsAt', case when iter_minute_oldest is not null then iter_minute_oldest + interval '1 minute' else null end,
    'completed24h', completed_24h,
    'failed24h', failed_24h,
    'cancelled24h', cancelled_24h,
    'staleRunning', stale_running,
    'providerCalls24h', provider_calls_24h,
    'reportedTokens24h', reported_tokens_24h,
    'limitScope', case when has_override then 'per-user' else 'global-default' end
  );
end $$;

revoke execute on function
  public.forge_heartbeat(uuid, uuid),
  public.forge_reserve(uuid, uuid, text),
  public.forge_reserve_v2(uuid, uuid, text, uuid),
  public.forge_record_usage(uuid, uuid, integer, integer, integer, text, text),
  public.forge_quota_status(uuid)
from public, anon, authenticated;

grant execute on function
  public.forge_heartbeat(uuid, uuid),
  public.forge_reserve(uuid, uuid, text),
  public.forge_reserve_v2(uuid, uuid, text, uuid),
  public.forge_record_usage(uuid, uuid, integer, integer, integer, text, text),
  public.forge_quota_status(uuid)
to service_role;

commit;

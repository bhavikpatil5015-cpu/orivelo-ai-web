begin;

-- Phase 2.6.8: Align per-user request quotas with multi-turn Qwen Agent workflows
-- while keeping strict concurrency, burst, and Cloudflare free-tier neuron caps.
update public.usage_limits
set daily = 200
where singleton = true and daily = 30;

create or replace function public.forge_reserve(u uuid, request_id uuid, operation text) returns text
language plpgsql security invoker set search_path='' as $$
declare
  lim public.usage_limits;
  uploads boolean := operation = 'upload';
  daily_used integer;
  minute_used integer;
  running_count integer;
begin
  perform pg_advisory_xact_lock(hashtextextended(u::text, 0));
  select * into strict lim from public.usage_limits;

  -- Reap stale running reservations faster (2 min vs 4 min) so interrupted turns
  -- do not hold concurrency slots unnecessarily.
  update public.agent_tasks
  set status = 'failed', finished_at = now()
  where user_id = u and status = 'running' and created_at < now() - interval '2 minutes';

  if exists(select 1 from public.agent_tasks where user_id = u and id = request_id) then
    return 'duplicate';
  end if;

  select count(*) into running_count
  from public.agent_tasks
  where user_id = u and status = 'running';
  if running_count >= lim.concurrent then
    return 'busy';
  end if;

  -- Allow sequential multi-file agent turns (30/min burst instead of 10/min).
  select count(*) into minute_used
  from public.agent_tasks
  where user_id = u and status in ('running', 'done')
    and created_at > now() - interval '1 minute';
  if minute_used >= 30 then
    return 'limited';
  end if;

  -- Exclude cancelled/failed reservations from the rolling 24h daily allowance
  -- so network drops and retries cannot lock users out. Genuine Workers AI
  -- neuron protection remains enforced via account-wide usage_records.
  select count(*) into daily_used
  from public.agent_tasks
  where user_id = u
    and (kind = 'upload') = uploads
    and status in ('running', 'done')
    and created_at > now() - interval '24 hours';
  if daily_used >= (case when uploads then 30 else lim.daily end) then
    return 'limited';
  end if;

  insert into public.agent_tasks(user_id, id, kind) values(u, request_id, operation);
  return 'ok';
end $$;

create or replace function public.forge_quota_status(u uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare
  lim public.usage_limits;
  daily_used integer;
  daily_oldest timestamptz;
  minute_used integer;
  minute_oldest timestamptz;
  running_count integer;
  upload_used integer;
begin
  select * into strict lim from public.usage_limits;

  select count(*) into running_count
  from public.agent_tasks
  where user_id = u and status = 'running' and created_at >= now() - interval '2 minutes';

  select count(*), min(created_at) into minute_used, minute_oldest
  from public.agent_tasks
  where user_id = u and status in ('running', 'done') and created_at > now() - interval '1 minute';

  select count(*), min(created_at) into daily_used, daily_oldest
  from public.agent_tasks
  where user_id = u and kind <> 'upload' and status in ('running', 'done')
    and created_at > now() - interval '24 hours';

  select count(*) into upload_used
  from public.agent_tasks
  where user_id = u and kind = 'upload' and status in ('running', 'done')
    and created_at > now() - interval '24 hours';

  return jsonb_build_object(
    'dailyUsed', daily_used,
    'dailyLimit', lim.daily,
    'dailyResetsAt', case when daily_oldest is not null then daily_oldest + interval '24 hours' else null end,
    'minuteUsed', minute_used,
    'minuteLimit', 30,
    'minuteResetsAt', case when minute_oldest is not null then minute_oldest + interval '1 minute' else null end,
    'concurrentUsed', running_count,
    'concurrentLimit', lim.concurrent,
    'uploadDailyUsed', upload_used,
    'uploadDailyLimit', 30
  );
end $$;

revoke execute on function public.forge_reserve(uuid, uuid, text), public.forge_quota_status(uuid) from public, anon, authenticated;
grant execute on function public.forge_reserve(uuid, uuid, text), public.forge_quota_status(uuid) to service_role;

commit;

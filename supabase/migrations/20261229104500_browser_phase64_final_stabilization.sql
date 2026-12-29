-- Orivelo AI — Phase 6.4 Final Browser Stabilization (Additive)
--
-- Does NOT modify previously applied migrations.
--
-- Aligns the remaining control-plane & approval RPCs (`browser_request_pause`,
-- `browser_request_cancel`, `browser_consume_approval`) with the `'blocked'`
-- terminal state introduced in Phase 6.3, matching `src/server/browser-store.ts`
-- so PostgreSQL and memory-fallback semantics are 100% consistent.

begin;

-- 1. `browser_request_pause`: treat `'blocked'` as terminal (never overwrite).
create or replace function public.browser_request_pause(
  p_task_id text,
  p_user_id uuid
) returns table (
  applied boolean,
  effective_status text,
  pause_requested boolean,
  cancel_requested boolean,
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
    return query select false, null::text, false, false, 0::bigint;
    return;
  end if;

  if v_row.user_id <> p_user_id then
    raise exception 'browser_task_forbidden' using errcode = '42501';
  end if;

  if v_row.cancel_requested
     or v_row.status in ('completed', 'partially_completed', 'blocked', 'cancelled', 'failed') then
    return query select false, v_row.status, v_row.pause_requested, v_row.cancel_requested, v_row.checkpoint_revision;
    return;
  end if;

  update public.browser_tasks
  set pause_requested = true,
      status = case when public.browser_tasks.status = 'running' then 'paused' else public.browser_tasks.status end,
      outcome_kind = case when public.browser_tasks.status = 'running' then 'paused' else public.browser_tasks.outcome_kind end,
      lease_owner = null,
      lease_expires_at = null,
      checkpoint_revision = public.browser_tasks.checkpoint_revision + 1,
      updated_at = now()
  where task_id = p_task_id and user_id = p_user_id
  returning * into v_row;

  return query select true, v_row.status, v_row.pause_requested, v_row.cancel_requested, v_row.checkpoint_revision;
end;
$$;

revoke all on function public.browser_request_pause(text, uuid) from public, anon, authenticated;
grant execute on function public.browser_request_pause(text, uuid) to service_role;

-- 2. `browser_request_cancel`: protect `'blocked'` terminal state as well as completed/partial/failed.
create or replace function public.browser_request_cancel(
  p_task_id text,
  p_user_id uuid
) returns table (
  applied boolean,
  effective_status text,
  cancel_requested boolean,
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
    return query select false, null::text, false, 0::bigint;
    return;
  end if;

  if v_row.user_id <> p_user_id then
    raise exception 'browser_task_forbidden' using errcode = '42501';
  end if;

  if v_row.status in ('completed', 'partially_completed', 'blocked', 'failed') then
    return query select false, v_row.status, v_row.cancel_requested, v_row.checkpoint_revision;
    return;
  end if;

  if v_row.status = 'cancelled' and v_row.cancel_requested then
    return query select true, 'cancelled'::text, true, v_row.checkpoint_revision;
    return;
  end if;

  update public.browser_tasks
  set cancel_requested = true,
      pause_requested = false,
      status = 'cancelled',
      outcome_kind = 'cancelled',
      pending_approval = null,
      lease_owner = null,
      lease_expires_at = null,
      checkpoint_revision = public.browser_tasks.checkpoint_revision + 1,
      updated_at = now()
  where task_id = p_task_id and user_id = p_user_id
  returning * into v_row;

  return query select true, v_row.status, v_row.cancel_requested, v_row.checkpoint_revision;
end;
$$;

revoke all on function public.browser_request_cancel(text, uuid) from public, anon, authenticated;
grant execute on function public.browser_request_cancel(text, uuid) to service_role;

-- 3. `browser_consume_approval`: reject approval consumption on `'blocked'` tasks (fail closed).
create or replace function public.browser_consume_approval(
  p_task_id text,
  p_user_id uuid,
  p_approval_id text
) returns table (
  consumed boolean,
  action_json jsonb
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.browser_tasks%rowtype;
  v_clean_id text := btrim(coalesce(p_approval_id, ''));
  v_pending_id text;
  v_already_consumed boolean;
  v_expires_raw jsonb;
  v_expires_text text;
  v_expires_at_ms bigint;
  v_now_ms bigint := (extract(epoch from now()) * 1000)::bigint;
  v_action jsonb;
begin
  if v_clean_id = '' or char_length(v_clean_id) > 128 then
    return query select false, null::jsonb;
    return;
  end if;

  select * into v_row
  from public.browser_tasks
  where task_id = p_task_id
  for update;

  if not found then
    return query select false, null::jsonb;
    return;
  end if;

  if v_row.user_id <> p_user_id then
    raise exception 'browser_task_forbidden' using errcode = '42501';
  end if;

  if v_row.cancel_requested
     or v_row.status in ('completed', 'partially_completed', 'blocked', 'cancelled', 'failed') then
    return query select false, null::jsonb;
    return;
  end if;

  if v_row.pending_approval is null or jsonb_typeof(v_row.pending_approval) <> 'object' then
    return query select false, null::jsonb;
    return;
  end if;

  v_already_consumed := (v_row.consumed_approval_ids ? v_clean_id);
  v_pending_id := v_row.pending_approval ->> 'id';

  if v_already_consumed or v_row.status <> 'awaiting_approval' or v_pending_id is distinct from v_clean_id then
    return query select false, null::jsonb;
    return;
  end if;

  v_action := v_row.pending_approval -> 'action';
  if v_action is null
     or jsonb_typeof(v_action) <> 'object'
     or jsonb_typeof(v_action -> 'type') <> 'string'
     or btrim(coalesce(v_action ->> 'type', '')) = '' then
    update public.browser_tasks
    set pending_approval = null,
        status = 'paused',
        outcome_kind = 'paused',
        pause_requested = true,
        lease_owner = null,
        lease_expires_at = null,
        checkpoint_revision = public.browser_tasks.checkpoint_revision + 1,
        updated_at = now()
    where task_id = p_task_id and user_id = p_user_id;
    return query select false, null::jsonb;
    return;
  end if;

  if not (v_row.pending_approval ? 'expiresAt') then
    update public.browser_tasks
    set pending_approval = null,
        status = 'paused',
        outcome_kind = 'paused',
        pause_requested = true,
        lease_owner = null,
        lease_expires_at = null,
        checkpoint_revision = public.browser_tasks.checkpoint_revision + 1,
        updated_at = now()
    where task_id = p_task_id and user_id = p_user_id;
    return query select false, null::jsonb;
    return;
  end if;

  v_expires_raw := v_row.pending_approval -> 'expiresAt';
  v_expires_text := btrim(coalesce(v_row.pending_approval ->> 'expiresAt', ''));
  if jsonb_typeof(v_expires_raw) <> 'number' or v_expires_text !~ '^[1-9][0-9]{0,14}$' then
    update public.browser_tasks
    set pending_approval = null,
        status = 'paused',
        outcome_kind = 'paused',
        pause_requested = true,
        lease_owner = null,
        lease_expires_at = null,
        checkpoint_revision = public.browser_tasks.checkpoint_revision + 1,
        updated_at = now()
    where task_id = p_task_id and user_id = p_user_id;
    return query select false, null::jsonb;
    return;
  end if;

  begin
    v_expires_at_ms := v_expires_text::bigint;
  exception when others then
    update public.browser_tasks
    set pending_approval = null,
        status = 'paused',
        outcome_kind = 'paused',
        pause_requested = true,
        lease_owner = null,
        lease_expires_at = null,
        checkpoint_revision = public.browser_tasks.checkpoint_revision + 1,
        updated_at = now()
    where task_id = p_task_id and user_id = p_user_id;
    return query select false, null::jsonb;
    return;
  end;

  if v_expires_at_ms <= 0
     or v_expires_at_ms < v_now_ms
     or v_expires_at_ms > (v_now_ms + 86400000) then
    update public.browser_tasks
    set pending_approval = null,
        status = 'paused',
        outcome_kind = 'paused',
        pause_requested = true,
        lease_owner = null,
        lease_expires_at = null,
        checkpoint_revision = public.browser_tasks.checkpoint_revision + 1,
        updated_at = now()
    where task_id = p_task_id and user_id = p_user_id;
    return query select false, null::jsonb;
    return;
  end if;

  update public.browser_tasks
  set consumed_approval_ids = case
        when public.browser_tasks.consumed_approval_ids ? v_clean_id then public.browser_tasks.consumed_approval_ids
        else public.browser_tasks.consumed_approval_ids || to_jsonb(v_clean_id)
      end,
      pending_approval = null,
      status = 'running',
      outcome_kind = null,
      pause_requested = false,
      lease_owner = null,
      lease_expires_at = null,
      checkpoint_revision = public.browser_tasks.checkpoint_revision + 1,
      updated_at = now()
  where task_id = p_task_id and user_id = p_user_id;

  return query select true, v_action;
end;
$$;

revoke all on function public.browser_consume_approval(text, uuid, text) from public, anon, authenticated;
grant execute on function public.browser_consume_approval(text, uuid, text) to service_role;

commit;

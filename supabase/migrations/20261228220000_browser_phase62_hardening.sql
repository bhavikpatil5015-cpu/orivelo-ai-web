-- Orivelo AI — Phase 6.2 Browser Persistence & Concurrency Hardening (Additive)
--
-- Adds atomic checkpoint saving that prevents stale Worker isolates from
-- overwriting cancellation flags, pause requests, active leases, or consumed
-- single-use sensitive-action approval IDs.

begin;

create or replace function public.browser_save_checkpoint_safe(
  p_task_id text,
  p_user_id uuid,
  p_conversation_id text,
  p_session_id text,
  p_cf_session_id text,
  p_goal text,
  p_plan jsonb,
  p_status text,
  p_step integer,
  p_max_steps integer,
  p_current_url text,
  p_current_title text,
  p_checkpoints jsonb,
  p_evidence jsonb,
  p_seen_signatures jsonb,
  p_pending_approval jsonb,
  p_consumed_approval_ids jsonb,
  p_intervention jsonb,
  p_summary text,
  p_pause_requested boolean,
  p_cancel_requested boolean,
  p_idempotency_key text,
  p_duration_ms integer,
  p_lease_owner text default null
) returns table (
  saved boolean,
  effective_status text,
  cancel_requested boolean,
  pause_requested boolean,
  conflict_reason text
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_existing public.browser_tasks%rowtype;
  v_merged_consumed jsonb;
  v_effective_cancel boolean;
  v_effective_pause boolean;
  v_effective_status text;
begin
  select * into v_existing
  from public.browser_tasks
  where task_id = p_task_id
  for update;

  if not found then
    insert into public.browser_tasks (
      task_id, user_id, conversation_id, session_id, cf_session_id,
      goal, plan, status, step, max_steps, current_url, current_title,
      checkpoints, evidence, seen_signatures, pending_approval,
      consumed_approval_ids, intervention, summary, pause_requested,
      cancel_requested, idempotency_key, duration_ms, lease_owner,
      lease_expires_at, updated_at
    ) values (
      p_task_id, p_user_id, p_conversation_id, p_session_id, p_cf_session_id,
      left(coalesce(p_goal, ''), 2000),
      coalesce(p_plan, '[]'::jsonb),
      coalesce(p_status, 'running'),
      greatest(0, coalesce(p_step, 0)),
      greatest(1, least(20, coalesce(p_max_steps, 6))),
      left(p_current_url, 500),
      left(p_current_title, 240),
      coalesce(p_checkpoints, '[]'::jsonb),
      coalesce(p_evidence, '[]'::jsonb),
      coalesce(p_seen_signatures, '[]'::jsonb),
      p_pending_approval,
      coalesce(p_consumed_approval_ids, '[]'::jsonb),
      p_intervention,
      left(p_summary, 2000),
      coalesce(p_pause_requested, false),
      coalesce(p_cancel_requested, false),
      p_idempotency_key,
      greatest(0, coalesce(p_duration_ms, 0)),
      p_lease_owner,
      case when p_lease_owner is not null then now() + interval '90 seconds' else null end,
      now()
    );
    return query select true, coalesce(p_status, 'running'), coalesce(p_cancel_requested, false), coalesce(p_pause_requested, false), null::text;
    return;
  end if;

  -- Strict ownership enforcement.
  if v_existing.user_id <> p_user_id then
    raise exception 'browser_task_forbidden' using errcode = '42501';
  end if;

  -- Reject stale writes from a worker that no longer owns the active lease.
  if p_lease_owner is not null
     and v_existing.lease_owner is not null
     and v_existing.lease_owner <> p_lease_owner
     and v_existing.lease_expires_at is not null
     and v_existing.lease_expires_at > now() then
    return query select false, v_existing.status, v_existing.cancel_requested, v_existing.pause_requested, 'lease_conflict'::text;
    return;
  end if;

  -- Monotonically preserve consumed approval IDs so replay is impossible.
  select coalesce(jsonb_agg(distinct val), '[]'::jsonb)
    into v_merged_consumed
  from (
    select jsonb_array_elements_text(coalesce(v_existing.consumed_approval_ids, '[]'::jsonb)) as val
    union
    select jsonb_array_elements_text(coalesce(p_consumed_approval_ids, '[]'::jsonb)) as val
  ) u;

  -- Monotonically preserve cancellation; never let a stale writer un-cancel.
  v_effective_cancel := v_existing.cancel_requested or coalesce(p_cancel_requested, false);
  v_effective_pause := (v_existing.pause_requested and p_status = 'running' and p_step <= v_existing.step)
                       or coalesce(p_pause_requested, false);

  if v_effective_cancel then
    v_effective_status := 'cancelled';
  elsif v_effective_pause and coalesce(p_status, v_existing.status) = 'running' then
    v_effective_status := 'paused';
  elsif p_step < v_existing.step and v_existing.status in ('completed', 'cancelled') then
    return query select false, v_existing.status, v_existing.cancel_requested, v_existing.pause_requested, 'stale_step'::text;
    return;
  else
    v_effective_status := coalesce(p_status, v_existing.status);
  end if;

  update public.browser_tasks
  set session_id = coalesce(p_session_id, v_existing.session_id),
      cf_session_id = coalesce(p_cf_session_id, v_existing.cf_session_id),
      plan = case when jsonb_array_length(coalesce(p_plan, '[]'::jsonb)) > 0 then p_plan else v_existing.plan end,
      status = v_effective_status,
      step = greatest(v_existing.step, coalesce(p_step, 0)),
      current_url = coalesce(left(p_current_url, 500), v_existing.current_url),
      current_title = coalesce(left(p_current_title, 240), v_existing.current_title),
      checkpoints = case when jsonb_array_length(coalesce(p_checkpoints, '[]'::jsonb)) >= jsonb_array_length(coalesce(v_existing.checkpoints, '[]'::jsonb)) then p_checkpoints else v_existing.checkpoints end,
      evidence = case when jsonb_array_length(coalesce(p_evidence, '[]'::jsonb)) >= jsonb_array_length(coalesce(v_existing.evidence, '[]'::jsonb)) then p_evidence else v_existing.evidence end,
      seen_signatures = coalesce(p_seen_signatures, v_existing.seen_signatures),
      pending_approval = case
        when v_effective_cancel then null
        when p_pending_approval is not null and not (v_merged_consumed ? (p_pending_approval ->> 'id')) then p_pending_approval
        else null
      end,
      consumed_approval_ids = v_merged_consumed,
      intervention = p_intervention,
      summary = coalesce(left(p_summary, 2000), v_existing.summary),
      pause_requested = v_effective_pause,
      cancel_requested = v_effective_cancel,
      duration_ms = greatest(v_existing.duration_ms, greatest(0, coalesce(p_duration_ms, 0))),
      updated_at = now()
  where task_id = p_task_id and user_id = p_user_id;

  return query select true, v_effective_status, v_effective_cancel, v_effective_pause, null::text;
end;
$$;

revoke all on function public.browser_save_checkpoint_safe(
  text, uuid, text, text, text, text, jsonb, text, integer, integer,
  text, text, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, text,
  boolean, boolean, text, integer, text
) from public, anon, authenticated;

grant execute on function public.browser_save_checkpoint_safe(
  text, uuid, text, text, text, text, jsonb, text, integer, integer,
  text, text, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, text,
  boolean, boolean, text, integer, text
) to service_role;

commit;

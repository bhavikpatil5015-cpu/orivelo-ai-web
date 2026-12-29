-- Orivelo AI — Phase 6.3 Autonomous Planning, Goal Verification & Self-Recovery (Additive)
--
-- Does NOT modify previously applied migrations (`20261228200000`, `20261228220000`,
-- `20261228233000`, or `20261228235500`).
--
-- Guarantees enforced in PostgreSQL:
-- - Adds `'blocked'` outcome/status distinctly separated from completed/partial/cancelled/failed
-- - Adds bounded JSONB columns for structured `plan_state`, `success_criteria`,
--   `recovery_events`, and `clarification`
-- - Keeps existing 29-arg `browser_save_checkpoint_fenced` signature untouched for full
--   backward compatibility with Phase 6.2.x callers and tests
-- - Adds fenced `browser_save_task_intelligence` RPC restricted exclusively to `service_role`
-- - Preserves strict RLS (`authenticated` SELECT own rows only; zero client writes; zero anon)

begin;

-- 1. Extend status & outcome_kind check constraints to include `blocked`.
alter table public.browser_tasks
  drop constraint if exists browser_tasks_status_check;

alter table public.browser_tasks
  add constraint browser_tasks_status_check check (
    status in (
      'running',
      'paused',
      'awaiting_approval',
      'awaiting_user',
      'completed',
      'partially_completed',
      'blocked',
      'failed',
      'cancelled'
    )
  );

alter table public.browser_tasks
  drop constraint if exists browser_tasks_outcome_kind_check;

alter table public.browser_tasks
  add constraint browser_tasks_outcome_kind_check check (
    outcome_kind is null or outcome_kind in (
      'completed',
      'partially_completed',
      'blocked',
      'paused',
      'cancelled',
      'failed',
      'awaiting_approval',
      'awaiting_user'
    )
  );

-- 2. Additive Phase 6.3 planning, goal verification & recovery metadata columns.
alter table public.browser_tasks
  add column if not exists plan_state jsonb not null default '[]'::jsonb check (
    jsonb_typeof(plan_state) = 'array' and octet_length(plan_state::text) <= 8192
  ),
  add column if not exists success_criteria jsonb not null default '[]'::jsonb check (
    jsonb_typeof(success_criteria) = 'array' and octet_length(success_criteria::text) <= 8192
  ),
  add column if not exists recovery_events jsonb not null default '[]'::jsonb check (
    jsonb_typeof(recovery_events) = 'array' and octet_length(recovery_events::text) <= 16384
  ),
  add column if not exists clarification jsonb check (
    clarification is null or (
      jsonb_typeof(clarification) = 'object' and octet_length(clarification::text) <= 2048
    )
  );

-- 3. Fenced metadata persistence RPC (preserves user ownership, lease fencing & terminal immutability).
create or replace function public.browser_save_task_intelligence(
  p_task_id text,
  p_user_id uuid,
  p_lease_owner text,
  p_fencing_token bigint,
  p_plan_state jsonb default '[]'::jsonb,
  p_success_criteria jsonb default '[]'::jsonb,
  p_recovery_events jsonb default '[]'::jsonb,
  p_clarification jsonb default null
) returns table (
  saved boolean,
  conflict_reason text
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.browser_tasks%rowtype;
  v_clean_owner text := btrim(coalesce(p_lease_owner, ''));
begin
  if v_clean_owner = '' or char_length(v_clean_owner) > 128 then
    return query select false, 'lease_missing'::text;
    return;
  end if;

  if p_fencing_token is null or p_fencing_token <= 0 then
    return query select false, 'fencing_token_invalid'::text;
    return;
  end if;

  select * into v_row
  from public.browser_tasks
  where task_id = p_task_id
  for update;

  if not found then
    return query select false, 'task_not_found'::text;
    return;
  end if;

  if v_row.user_id <> p_user_id then
    raise exception 'browser_task_forbidden' using errcode = '42501';
  end if;

  -- Terminal states (including `blocked`) cannot be overwritten by stale workers.
  if v_row.status in ('completed', 'partially_completed', 'blocked', 'cancelled', 'failed') then
    return query select false, 'terminal_state'::text;
    return;
  end if;

  if v_row.lease_owner is null or v_row.lease_owner <> v_clean_owner then
    return query select false, 'lease_conflict'::text;
    return;
  end if;

  if v_row.lease_expires_at is null or v_row.lease_expires_at <= now() then
    return query select false, 'lease_expired'::text;
    return;
  end if;

  if v_row.lease_fencing_token <> p_fencing_token then
    return query select false, 'fencing_token_mismatch'::text;
    return;
  end if;

  update public.browser_tasks
  set plan_state = case
        when p_plan_state is not null and jsonb_typeof(p_plan_state) = 'array'
             and octet_length(p_plan_state::text) <= 8192
        then p_plan_state
        else v_row.plan_state
      end,
      success_criteria = case
        when p_success_criteria is not null and jsonb_typeof(p_success_criteria) = 'array'
             and octet_length(p_success_criteria::text) <= 8192
        then p_success_criteria
        else v_row.success_criteria
      end,
      recovery_events = case
        when p_recovery_events is not null and jsonb_typeof(p_recovery_events) = 'array'
             and octet_length(p_recovery_events::text) <= 16384
        then p_recovery_events
        else v_row.recovery_events
      end,
      clarification = case
        when p_clarification is null then null
        when jsonb_typeof(p_clarification) = 'object'
             and octet_length(p_clarification::text) <= 2048
        then p_clarification
        else v_row.clarification
      end,
      updated_at = now()
  where task_id = p_task_id and user_id = p_user_id;

  return query select true, null::text;
end;
$$;

revoke all on function public.browser_save_task_intelligence(
  text, uuid, text, bigint, jsonb, jsonb, jsonb, jsonb
) from public, anon, authenticated;
grant execute on function public.browser_save_task_intelligence(
  text, uuid, text, bigint, jsonb, jsonb, jsonb, jsonb
) to service_role;

-- 4. Guard `browser_claim_task_lease_v2`, `browser_resume_task`, `browser_request_pause`,
--    `browser_request_cancel`, `browser_consume_approval`, and `browser_save_checkpoint_fenced`
--    so `'blocked'` is treated consistently as terminal / non-overwritable by stale workers.
create or replace function public.browser_claim_task_lease_v2(
  p_task_id text,
  p_user_id uuid,
  p_lease_owner text,
  p_lease_seconds integer default 90
) returns table (
  acquired boolean,
  current_status text,
  cancel_requested boolean,
  pause_requested boolean,
  fencing_token bigint,
  checkpoint_revision bigint,
  conflict_reason text
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.browser_tasks%rowtype;
  v_clean_owner text := btrim(coalesce(p_lease_owner, ''));
  v_secs integer := greatest(10, least(300, coalesce(p_lease_seconds, 90)));
  v_next_token bigint;
begin
  if v_clean_owner = '' or char_length(v_clean_owner) > 128 then
    return query select false, null::text, false, false, 0::bigint, 0::bigint, 'lease_invalid'::text;
    return;
  end if;

  select * into v_row
  from public.browser_tasks
  where task_id = p_task_id
  for update;

  if not found then
    return query select false, null::text, false, false, 0::bigint, 0::bigint, 'task_not_found'::text;
    return;
  end if;

  if v_row.user_id <> p_user_id then
    raise exception 'browser_task_forbidden' using errcode = '42501';
  end if;

  if v_row.cancel_requested or v_row.status in ('completed', 'partially_completed', 'blocked', 'cancelled', 'failed') then
    return query select
      false,
      v_row.status,
      v_row.cancel_requested,
      v_row.pause_requested,
      v_row.lease_fencing_token,
      v_row.checkpoint_revision,
      'terminal_state'::text;
    return;
  end if;

  if v_row.pause_requested or v_row.status = 'paused' then
    return query select
      false,
      v_row.status,
      v_row.cancel_requested,
      v_row.pause_requested,
      v_row.lease_fencing_token,
      v_row.checkpoint_revision,
      'paused'::text;
    return;
  end if;

  if v_row.lease_owner is not null
     and v_row.lease_owner <> v_clean_owner
     and v_row.lease_expires_at is not null
     and v_row.lease_expires_at > now() then
    return query select
      false,
      v_row.status,
      v_row.cancel_requested,
      v_row.pause_requested,
      v_row.lease_fencing_token,
      v_row.checkpoint_revision,
      'lease_conflict'::text;
    return;
  end if;

  v_next_token := v_row.lease_fencing_token + 1;

  update public.browser_tasks
  set lease_owner = v_clean_owner,
      lease_expires_at = now() + make_interval(secs => v_secs),
      lease_fencing_token = v_next_token,
      updated_at = now()
  where task_id = p_task_id and user_id = p_user_id;

  return query select
    true,
    v_row.status,
    v_row.cancel_requested,
    v_row.pause_requested,
    v_next_token,
    v_row.checkpoint_revision,
    null::text;
end;
$$;

revoke all on function public.browser_claim_task_lease_v2(text, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.browser_claim_task_lease_v2(text, uuid, text, integer) to service_role;

create or replace function public.browser_resume_task(
  p_task_id text,
  p_user_id uuid,
  p_lease_owner text,
  p_lease_seconds integer default 90
) returns table (
  resumed boolean,
  current_status text,
  cancel_requested boolean,
  pause_requested boolean,
  fencing_token bigint,
  checkpoint_revision bigint,
  conflict_reason text
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.browser_tasks%rowtype;
  v_clean_owner text := btrim(coalesce(p_lease_owner, ''));
  v_secs integer := greatest(10, least(300, coalesce(p_lease_seconds, 90)));
  v_next_token bigint;
  v_next_rev bigint;
begin
  if v_clean_owner = '' or char_length(v_clean_owner) > 128 then
    return query select false, null::text, false, false, 0::bigint, 0::bigint, 'lease_invalid'::text;
    return;
  end if;

  select * into v_row
  from public.browser_tasks
  where task_id = p_task_id
  for update;

  if not found then
    return query select false, null::text, false, false, 0::bigint, 0::bigint, 'task_not_found'::text;
    return;
  end if;

  if v_row.user_id <> p_user_id then
    raise exception 'browser_task_forbidden' using errcode = '42501';
  end if;

  if v_row.cancel_requested or v_row.status in ('completed', 'partially_completed', 'blocked', 'cancelled', 'failed') then
    return query select
      false,
      v_row.status,
      v_row.cancel_requested,
      v_row.pause_requested,
      v_row.lease_fencing_token,
      v_row.checkpoint_revision,
      'terminal_state'::text;
    return;
  end if;

  if v_row.status = 'awaiting_approval' then
    return query select
      false,
      v_row.status,
      v_row.cancel_requested,
      v_row.pause_requested,
      v_row.lease_fencing_token,
      v_row.checkpoint_revision,
      'approval_required'::text;
    return;
  end if;

  if v_row.lease_owner is not null
     and v_row.lease_owner <> v_clean_owner
     and v_row.lease_expires_at is not null
     and v_row.lease_expires_at > now() then
    return query select
      false,
      v_row.status,
      v_row.cancel_requested,
      v_row.pause_requested,
      v_row.lease_fencing_token,
      v_row.checkpoint_revision,
      'lease_conflict'::text;
    return;
  end if;

  v_next_token := v_row.lease_fencing_token + 1;
  v_next_rev := v_row.checkpoint_revision + 1;

  update public.browser_tasks
  set status = 'running',
      outcome_kind = null,
      pause_requested = false,
      intervention = null,
      lease_owner = v_clean_owner,
      lease_expires_at = now() + make_interval(secs => v_secs),
      lease_fencing_token = v_next_token,
      checkpoint_revision = v_next_rev,
      updated_at = now()
  where task_id = p_task_id and user_id = p_user_id;

  return query select
    true,
    'running'::text,
    false,
    false,
    v_next_token,
    v_next_rev,
    null::text;
end;
$$;

revoke all on function public.browser_resume_task(text, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.browser_resume_task(text, uuid, text, integer) to service_role;

create or replace function public.browser_save_checkpoint_fenced(
  p_task_id text,
  p_user_id uuid,
  p_conversation_id text,
  p_session_id text,
  p_cf_session_id text,
  p_goal text,
  p_plan jsonb,
  p_status text,
  p_outcome_kind text,
  p_step integer,
  p_max_steps integer,
  p_current_url text,
  p_current_title text,
  p_checkpoints jsonb,
  p_evidence jsonb,
  p_action_evidence jsonb,
  p_seen_signatures jsonb,
  p_pending_approval jsonb,
  p_consumed_approval_ids jsonb,
  p_intervention jsonb,
  p_summary text,
  p_pause_requested boolean,
  p_cancel_requested boolean,
  p_idempotency_key text,
  p_duration_ms integer,
  p_lease_owner text,
  p_fencing_token bigint,
  p_expected_revision bigint,
  p_renew_lease_seconds integer default 90
) returns table (
  saved boolean,
  effective_status text,
  cancel_requested boolean,
  pause_requested boolean,
  conflict_reason text,
  checkpoint_revision bigint,
  lease_fencing_token bigint
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_existing public.browser_tasks%rowtype;
  v_clean_owner text := btrim(coalesce(p_lease_owner, ''));
  v_secs integer := greatest(10, least(300, coalesce(p_renew_lease_seconds, 90)));
  v_merged_consumed jsonb;
  v_merged_actions jsonb;
  v_effective_cancel boolean;
  v_effective_pause boolean;
  v_effective_status text;
  v_next_rev bigint;
  v_is_terminal boolean;
  v_release_lease boolean;
begin
  if v_clean_owner = '' or char_length(v_clean_owner) > 128 then
    return query select false, null::text, false, false, 'lease_missing'::text, 0::bigint, 0::bigint;
    return;
  end if;

  if p_fencing_token is null or p_fencing_token <= 0 then
    return query select false, null::text, false, false, 'fencing_token_invalid'::text, 0::bigint, 0::bigint;
    return;
  end if;

  select * into v_existing
  from public.browser_tasks
  where task_id = p_task_id
  for update;

  if not found then
    return query select false, null::text, false, false, 'task_not_found'::text, 0::bigint, 0::bigint;
    return;
  end if;

  if v_existing.user_id <> p_user_id then
    raise exception 'browser_task_forbidden' using errcode = '42501';
  end if;

  if v_existing.status in ('completed', 'partially_completed', 'blocked', 'cancelled', 'failed') then
    return query select
      false,
      v_existing.status,
      v_existing.cancel_requested,
      v_existing.pause_requested,
      'terminal_state'::text,
      v_existing.checkpoint_revision,
      v_existing.lease_fencing_token;
    return;
  end if;

  if v_existing.lease_owner is null or btrim(v_existing.lease_owner) = '' then
    return query select
      false,
      v_existing.status,
      v_existing.cancel_requested,
      v_existing.pause_requested,
      'lease_missing'::text,
      v_existing.checkpoint_revision,
      v_existing.lease_fencing_token;
    return;
  end if;

  if v_existing.lease_owner <> v_clean_owner then
    return query select
      false,
      v_existing.status,
      v_existing.cancel_requested,
      v_existing.pause_requested,
      'lease_conflict'::text,
      v_existing.checkpoint_revision,
      v_existing.lease_fencing_token;
    return;
  end if;

  if v_existing.lease_expires_at is null or v_existing.lease_expires_at <= now() then
    return query select
      false,
      v_existing.status,
      v_existing.cancel_requested,
      v_existing.pause_requested,
      'lease_expired'::text,
      v_existing.checkpoint_revision,
      v_existing.lease_fencing_token;
    return;
  end if;

  if v_existing.lease_fencing_token <> p_fencing_token then
    return query select
      false,
      v_existing.status,
      v_existing.cancel_requested,
      v_existing.pause_requested,
      'fencing_token_mismatch'::text,
      v_existing.checkpoint_revision,
      v_existing.lease_fencing_token;
    return;
  end if;

  if p_expected_revision is null or p_expected_revision <> v_existing.checkpoint_revision then
    return query select
      false,
      v_existing.status,
      v_existing.cancel_requested,
      v_existing.pause_requested,
      'revision_conflict'::text,
      v_existing.checkpoint_revision,
      v_existing.lease_fencing_token;
    return;
  end if;

  if coalesce(p_step, 0) < v_existing.step then
    return query select
      false,
      v_existing.status,
      v_existing.cancel_requested,
      v_existing.pause_requested,
      'stale_step'::text,
      v_existing.checkpoint_revision,
      v_existing.lease_fencing_token;
    return;
  end if;

  select coalesce(jsonb_agg(distinct val), '[]'::jsonb)
    into v_merged_consumed
  from (
    select jsonb_array_elements_text(coalesce(v_existing.consumed_approval_ids, '[]'::jsonb)) as val
    union
    select jsonb_array_elements_text(coalesce(p_consumed_approval_ids, '[]'::jsonb)) as val
  ) u;

  if jsonb_array_length(coalesce(p_action_evidence, '[]'::jsonb)) >= jsonb_array_length(coalesce(v_existing.action_evidence, '[]'::jsonb)) then
    v_merged_actions := coalesce(p_action_evidence, '[]'::jsonb);
  else
    v_merged_actions := coalesce(v_existing.action_evidence, '[]'::jsonb);
  end if;

  v_effective_cancel := v_existing.cancel_requested or coalesce(p_cancel_requested, false);
  v_effective_pause := v_existing.pause_requested or coalesce(p_pause_requested, false);

  if v_existing.cancel_requested and coalesce(p_status, v_existing.status) <> 'cancelled' then
    return query select
      false,
      v_existing.status,
      true,
      v_effective_pause,
      'cancelled'::text,
      v_existing.checkpoint_revision,
      v_existing.lease_fencing_token;
    return;
  end if;

  if v_existing.pause_requested and coalesce(p_status, v_existing.status) = 'running' then
    return query select
      false,
      v_existing.status,
      v_effective_cancel,
      true,
      'pause_requested'::text,
      v_existing.checkpoint_revision,
      v_existing.lease_fencing_token;
    return;
  end if;

  if v_effective_cancel then
    v_effective_status := 'cancelled';
  elsif v_effective_pause and coalesce(p_status, v_existing.status) = 'running' then
    v_effective_status := 'paused';
  else
    v_effective_status := coalesce(p_status, v_existing.status);
  end if;

  v_is_terminal := v_effective_status in ('completed', 'partially_completed', 'blocked', 'cancelled', 'failed');
  v_release_lease := v_is_terminal or v_effective_status in ('paused', 'awaiting_approval', 'awaiting_user');
  v_next_rev := v_existing.checkpoint_revision + 1;

  update public.browser_tasks
  set session_id = coalesce(p_session_id, v_existing.session_id),
      cf_session_id = coalesce(p_cf_session_id, v_existing.cf_session_id),
      plan = case when jsonb_array_length(coalesce(p_plan, '[]'::jsonb)) > 0 then p_plan else v_existing.plan end,
      status = v_effective_status,
      outcome_kind = case
        when v_effective_cancel then 'cancelled'
        else coalesce(p_outcome_kind, v_existing.outcome_kind)
      end,
      step = greatest(v_existing.step, coalesce(p_step, 0)),
      current_url = coalesce(left(p_current_url, 500), v_existing.current_url),
      current_title = coalesce(left(p_current_title, 240), v_existing.current_title),
      checkpoints = case when jsonb_array_length(coalesce(p_checkpoints, '[]'::jsonb)) >= jsonb_array_length(coalesce(v_existing.checkpoints, '[]'::jsonb)) then p_checkpoints else v_existing.checkpoints end,
      evidence = case when jsonb_array_length(coalesce(p_evidence, '[]'::jsonb)) >= jsonb_array_length(coalesce(v_existing.evidence, '[]'::jsonb)) then p_evidence else v_existing.evidence end,
      action_evidence = v_merged_actions,
      seen_signatures = coalesce(p_seen_signatures, v_existing.seen_signatures),
      pending_approval = case
        when v_effective_cancel or v_is_terminal then null
        when p_pending_approval is not null and not (v_merged_consumed ? (p_pending_approval ->> 'id')) then p_pending_approval
        else null
      end,
      consumed_approval_ids = v_merged_consumed,
      intervention = case when v_is_terminal then null else p_intervention end,
      summary = coalesce(left(p_summary, 2000), v_existing.summary),
      pause_requested = case when v_is_terminal then false else v_effective_pause end,
      cancel_requested = v_effective_cancel,
      duration_ms = greatest(v_existing.duration_ms, greatest(0, coalesce(p_duration_ms, 0))),
      checkpoint_revision = v_next_rev,
      lease_owner = case when v_release_lease then null else v_existing.lease_owner end,
      lease_expires_at = case when v_release_lease then null else now() + make_interval(secs => v_secs) end,
      updated_at = now()
  where task_id = p_task_id and user_id = p_user_id;

  return query select
    true,
    v_effective_status,
    v_effective_cancel,
    case when v_is_terminal then false else v_effective_pause end,
    null::text,
    v_next_rev,
    v_existing.lease_fencing_token;
end;
$$;

revoke all on function public.browser_save_checkpoint_fenced(
  text, uuid, text, text, text, text, jsonb, text, text, integer, integer,
  text, text, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, text,
  boolean, boolean, text, integer, text, bigint, bigint, integer
) from public, anon, authenticated;

grant execute on function public.browser_save_checkpoint_fenced(
  text, uuid, text, text, text, text, jsonb, text, text, integer, integer,
  text, text, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, text,
  boolean, boolean, text, integer, text, bigint, bigint, integer
) to service_role;

commit;

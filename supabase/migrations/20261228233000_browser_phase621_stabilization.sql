-- Orivelo AI — Phase 6.2.1 Autonomous Browser Reliability, Security & Concurrency Stabilization (Additive)
--
-- Does NOT modify previously applied migrations (`20261228200000_browser_foundation.sql`
-- or `20261228220000_browser_phase62_hardening.sql`).
--
-- Guarantees enforced in PostgreSQL:
-- - Mandatory, non-expired, matching lease ownership for active checkpoint writes
-- - Monotonic lease fencing tokens (`lease_fencing_token`) and checkpoint revisions (`checkpoint_revision`)
-- - Terminal state immutability (`completed`, `cancelled`, `failed` cannot be overwritten by stale workers)
-- - Atomic control-plane pause/cancel RPCs that preserve consumed approval IDs and terminal states
-- - Single-use approval replay protection with expiry, terminal-state, and cancel checks
-- - Explicit `partially_completed` outcome tracking alongside verified `action_evidence`

begin;

-- 1. Additive columns on `public.browser_tasks`.
alter table public.browser_tasks
  add column if not exists checkpoint_revision bigint not null default 0 check (checkpoint_revision >= 0),
  add column if not exists lease_fencing_token bigint not null default 0 check (lease_fencing_token >= 0),
  add column if not exists outcome_kind text check (
    outcome_kind is null or outcome_kind in (
      'completed',
      'partially_completed',
      'paused',
      'cancelled',
      'failed',
      'awaiting_approval',
      'awaiting_user'
    )
  ),
  add column if not exists action_evidence jsonb not null default '[]'::jsonb check (
    jsonb_typeof(action_evidence) = 'array' and octet_length(action_evidence::text) <= 16384
  );

-- 2. Safely extend status check constraint to distinguish `partially_completed`.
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
      'failed',
      'cancelled'
    )
  );

-- 3. Atomic task creation with mandatory initial lease + fencing token = 1 + revision = 1.
create or replace function public.browser_create_task_with_lease(
  p_task_id text,
  p_user_id uuid,
  p_conversation_id text,
  p_goal text,
  p_max_steps integer default 6,
  p_idempotency_key text default null,
  p_lease_owner text default null,
  p_lease_seconds integer default 90
) returns table (
  created boolean,
  conflict_reason text,
  fencing_token bigint,
  checkpoint_revision bigint
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_existing public.browser_tasks%rowtype;
  v_clean_owner text := btrim(coalesce(p_lease_owner, ''));
  v_secs integer := greatest(10, least(300, coalesce(p_lease_seconds, 90)));
begin
  if v_clean_owner = '' or char_length(v_clean_owner) > 128 then
    return query select false, 'lease_missing'::text, 0::bigint, 0::bigint;
    return;
  end if;

  select * into v_existing
  from public.browser_tasks
  where task_id = p_task_id
  for update;

  if found then
    if v_existing.user_id <> p_user_id then
      raise exception 'browser_task_forbidden' using errcode = '42501';
    end if;
    return query select
      false,
      'task_exists'::text,
      v_existing.lease_fencing_token,
      v_existing.checkpoint_revision;
    return;
  end if;

  insert into public.browser_tasks (
    task_id, user_id, conversation_id, goal, plan, status, outcome_kind,
    step, max_steps, checkpoints, evidence, action_evidence, seen_signatures,
    consumed_approval_ids, pause_requested, cancel_requested, idempotency_key,
    lease_owner, lease_expires_at, lease_fencing_token, checkpoint_revision,
    duration_ms, updated_at
  ) values (
    p_task_id,
    p_user_id,
    left(coalesce(p_conversation_id, 'default'), 128),
    left(coalesce(nullif(btrim(p_goal), ''), 'Browser task'), 2000),
    '[]'::jsonb,
    'running',
    null,
    0,
    greatest(1, least(20, coalesce(p_max_steps, 6))),
    '[]'::jsonb,
    '[]'::jsonb,
    '[]'::jsonb,
    '[]'::jsonb,
    '[]'::jsonb,
    false,
    false,
    p_idempotency_key,
    v_clean_owner,
    now() + make_interval(secs => v_secs),
    1,
    1,
    0,
    now()
  );

  return query select true, null::text, 1::bigint, 1::bigint;
end;
$$;

revoke all on function public.browser_create_task_with_lease(text, uuid, text, text, integer, text, text, integer) from public, anon, authenticated;
grant execute on function public.browser_create_task_with_lease(text, uuid, text, text, integer, text, text, integer) to service_role;

-- 4. Atomic fenced lease claim (v2) returning fencing token & monotonic revision.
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

  if v_row.cancel_requested or v_row.status in ('completed', 'partially_completed', 'cancelled', 'failed') then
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

-- 5. Harden existing `browser_claim_task_lease` signature (backward compatible).
create or replace function public.browser_claim_task_lease(
  p_task_id text,
  p_user_id uuid,
  p_lease_owner text,
  p_lease_seconds integer default 90
) returns table (
  acquired boolean,
  current_status text,
  cancel_requested boolean,
  pause_requested boolean
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_res record;
begin
  select * into v_res
  from public.browser_claim_task_lease_v2(p_task_id, p_user_id, p_lease_owner, p_lease_seconds);
  return query select v_res.acquired, v_res.current_status, v_res.cancel_requested, v_res.pause_requested;
end;
$$;

revoke all on function public.browser_claim_task_lease(text, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.browser_claim_task_lease(text, uuid, text, integer) to service_role;

-- 6. Strict fenced checkpoint write: mandatory lease owner, fencing token & monotonic revision.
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

  -- Terminal states are immutable to worker writes.
  if v_existing.status in ('completed', 'partially_completed', 'cancelled', 'failed') then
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

  -- Enforce mandatory, active, non-expired, matching lease ownership.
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

  -- Monotonically preserve consumed approval IDs.
  select coalesce(jsonb_agg(distinct val), '[]'::jsonb)
    into v_merged_consumed
  from (
    select jsonb_array_elements_text(coalesce(v_existing.consumed_approval_ids, '[]'::jsonb)) as val
    union
    select jsonb_array_elements_text(coalesce(p_consumed_approval_ids, '[]'::jsonb)) as val
  ) u;

  -- Preserve longer action_evidence list monotonically.
  if jsonb_array_length(coalesce(p_action_evidence, '[]'::jsonb)) >= jsonb_array_length(coalesce(v_existing.action_evidence, '[]'::jsonb)) then
    v_merged_actions := coalesce(p_action_evidence, '[]'::jsonb);
  else
    v_merged_actions := coalesce(v_existing.action_evidence, '[]'::jsonb);
  end if;

  v_effective_cancel := v_existing.cancel_requested or coalesce(p_cancel_requested, false);
  v_effective_pause := v_existing.pause_requested or coalesce(p_pause_requested, false);

  -- Respect concurrent cancel/pause: never let a worker silently continue running.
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

  v_is_terminal := v_effective_status in ('completed', 'partially_completed', 'cancelled', 'failed');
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
      lease_owner = case when v_is_terminal then null else v_existing.lease_owner end,
      lease_expires_at = case when v_is_terminal then null else now() + make_interval(secs => v_secs) end,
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

-- 7. Harden existing 24-arg `browser_save_checkpoint_safe` so even legacy callers
--    cannot omit lease ownership, bypass expiry, or overwrite terminal states.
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
  v_clean_owner text := btrim(coalesce(p_lease_owner, ''));
  v_merged_consumed jsonb;
  v_effective_cancel boolean;
  v_effective_pause boolean;
  v_effective_status text;
  v_is_terminal boolean;
begin
  -- Mandatory lease ownership for active checkpoint writes.
  if v_clean_owner = '' or char_length(v_clean_owner) > 128 then
    return query select false, null::text, false, false, 'lease_missing'::text;
    return;
  end if;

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
      lease_expires_at, lease_fencing_token, checkpoint_revision, updated_at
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
      v_clean_owner,
      now() + interval '90 seconds',
      1,
      1,
      now()
    );
    return query select true, coalesce(p_status, 'running'), coalesce(p_cancel_requested, false), coalesce(p_pause_requested, false), null::text;
    return;
  end if;

  if v_existing.user_id <> p_user_id then
    raise exception 'browser_task_forbidden' using errcode = '42501';
  end if;

  if v_existing.status in ('completed', 'partially_completed', 'cancelled', 'failed') then
    return query select false, v_existing.status, v_existing.cancel_requested, v_existing.pause_requested, 'terminal_state'::text;
    return;
  end if;

  if v_existing.lease_owner is null or btrim(v_existing.lease_owner) = '' then
    return query select false, v_existing.status, v_existing.cancel_requested, v_existing.pause_requested, 'lease_missing'::text;
    return;
  end if;

  if v_existing.lease_owner <> v_clean_owner then
    return query select false, v_existing.status, v_existing.cancel_requested, v_existing.pause_requested, 'lease_conflict'::text;
    return;
  end if;

  if v_existing.lease_expires_at is null or v_existing.lease_expires_at <= now() then
    return query select false, v_existing.status, v_existing.cancel_requested, v_existing.pause_requested, 'lease_expired'::text;
    return;
  end if;

  if coalesce(p_step, 0) < v_existing.step then
    return query select false, v_existing.status, v_existing.cancel_requested, v_existing.pause_requested, 'stale_step'::text;
    return;
  end if;

  select coalesce(jsonb_agg(distinct val), '[]'::jsonb)
    into v_merged_consumed
  from (
    select jsonb_array_elements_text(coalesce(v_existing.consumed_approval_ids, '[]'::jsonb)) as val
    union
    select jsonb_array_elements_text(coalesce(p_consumed_approval_ids, '[]'::jsonb)) as val
  ) u;

  v_effective_cancel := v_existing.cancel_requested or coalesce(p_cancel_requested, false);
  v_effective_pause := v_existing.pause_requested or coalesce(p_pause_requested, false);

  if v_existing.cancel_requested and coalesce(p_status, v_existing.status) <> 'cancelled' then
    return query select false, v_existing.status, true, v_effective_pause, 'cancelled'::text;
    return;
  end if;

  if v_effective_cancel then
    v_effective_status := 'cancelled';
  elsif v_effective_pause and coalesce(p_status, v_existing.status) = 'running' then
    v_effective_status := 'paused';
  else
    v_effective_status := coalesce(p_status, v_existing.status);
  end if;

  v_is_terminal := v_effective_status in ('completed', 'partially_completed', 'cancelled', 'failed');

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
      checkpoint_revision = v_existing.checkpoint_revision + 1,
      lease_owner = case when v_is_terminal then null else v_existing.lease_owner end,
      lease_expires_at = case when v_is_terminal then null else now() + interval '90 seconds' end,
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

-- 8. Atomic control-plane pause (does not require holding worker lease).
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

  if v_row.status in ('completed', 'partially_completed', 'cancelled', 'failed') then
    return query select false, v_row.status, v_row.pause_requested, v_row.cancel_requested, v_row.checkpoint_revision;
    return;
  end if;

  update public.browser_tasks
  set pause_requested = true,
      status = case when public.browser_tasks.status = 'running' then 'paused' else public.browser_tasks.status end,
      outcome_kind = case when public.browser_tasks.status = 'running' then 'paused' else public.browser_tasks.outcome_kind end,
      checkpoint_revision = public.browser_tasks.checkpoint_revision + 1,
      updated_at = now()
  where task_id = p_task_id and user_id = p_user_id
  returning * into v_row;

  return query select true, v_row.status, v_row.pause_requested, v_row.cancel_requested, v_row.checkpoint_revision;
end;
$$;

revoke all on function public.browser_request_pause(text, uuid) from public, anon, authenticated;
grant execute on function public.browser_request_pause(text, uuid) to service_role;

-- 9. Atomic control-plane cancel (protects terminal states & consumed approvals).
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

  if v_row.status in ('completed', 'partially_completed', 'failed') then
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

-- 10. Harden single-use approval consumption against cancel, terminal states, expiry & blank IDs.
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
  v_expires_at_ms bigint;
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

  if v_row.cancel_requested or v_row.status in ('completed', 'partially_completed', 'cancelled', 'failed') then
    return query select false, null::jsonb;
    return;
  end if;

  v_already_consumed := (v_row.consumed_approval_ids ? v_clean_id);
  v_pending_id := v_row.pending_approval ->> 'id';

  if v_already_consumed or v_row.status <> 'awaiting_approval' or v_pending_id is distinct from v_clean_id then
    return query select false, null::jsonb;
    return;
  end if;

  -- Optional expiry check (epoch ms) so old approvals cannot be replayed later.
  if (v_row.pending_approval ? 'expiresAt') then
    begin
      v_expires_at_ms := (v_row.pending_approval ->> 'expiresAt')::bigint;
      if v_expires_at_ms > 0 and v_expires_at_ms < (extract(epoch from now()) * 1000)::bigint then
        update public.browser_tasks
        set pending_approval = null,
            status = 'paused',
            outcome_kind = 'paused',
            checkpoint_revision = public.browser_tasks.checkpoint_revision + 1,
            updated_at = now()
        where task_id = p_task_id and user_id = p_user_id;
        return query select false, null::jsonb;
        return;
      end if;
    exception when others then
      null;
    end;
  end if;

  update public.browser_tasks
  set consumed_approval_ids = case
        when public.browser_tasks.consumed_approval_ids ? v_clean_id then public.browser_tasks.consumed_approval_ids
        else public.browser_tasks.consumed_approval_ids || to_jsonb(v_clean_id)
      end,
      pending_approval = null,
      status = 'running',
      pause_requested = false,
      lease_owner = null,
      lease_expires_at = null,
      checkpoint_revision = public.browser_tasks.checkpoint_revision + 1,
      updated_at = now()
  where task_id = p_task_id and user_id = p_user_id;

  return query select true, v_row.pending_approval -> 'action';
end;
$$;

revoke all on function public.browser_consume_approval(text, uuid, text) from public, anon, authenticated;
grant execute on function public.browser_consume_approval(text, uuid, text) to service_role;

commit;

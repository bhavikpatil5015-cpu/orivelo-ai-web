-- Orivelo AI — Phase 6.1.1 Persistent Autonomous Browser State (Additive, Safe)
--
-- Replaces isolate-local Maps with durable Supabase-backed state across
-- Cloudflare Worker isolate restarts, network interruptions, and mobile reloads.
--
-- Security guarantees:
-- - Strict RLS: authenticated users can SELECT only their own browser rows.
-- - All writes and atomic lease transitions execute exclusively via
--   `service_role` (or `security definer` RPCs restricted to `service_role`).
-- - Never stores raw passwords, OTPs, cookies, tokens, or base64 screenshots.
-- - Does not modify or drop any existing Assistant, Agent, or Automations table.

begin;

-- 1. Persistent browser sessions (metadata only; reconnectable via cf_session_id).
create table if not exists public.browser_sessions (
  session_id text primary key check (char_length(session_id) between 4 and 128),
  user_id uuid not null references auth.users(id) on delete cascade,
  cf_session_id text check (cf_session_id is null or char_length(cf_session_id) <= 200),
  status text not null default 'active' check (status in ('active', 'paused', 'closed', 'expired')),
  active_tab_id text not null default 't1' check (char_length(active_tab_id) <= 16),
  tabs jsonb not null default '[]'::jsonb check (
    jsonb_typeof(tabs) = 'array' and octet_length(tabs::text) <= 8192
  ),
  total_actions integer not null default 0 check (total_actions >= 0),
  keep_alive_ms integer not null default 120000 check (keep_alive_ms between 10000 and 1200000),
  lease_owner text check (lease_owner is null or char_length(lease_owner) <= 128),
  lease_expires_at timestamptz,
  expires_at timestamptz not null default (now() + interval '15 minutes'),
  last_used_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_browser_sessions_user_status
  on public.browser_sessions (user_id, status, last_used_at desc);

create index if not exists idx_browser_sessions_expired
  on public.browser_sessions (expires_at)
  where status in ('active', 'paused');

alter table public.browser_sessions enable row level security;
drop policy if exists browser_sessions_select_own on public.browser_sessions;
create policy browser_sessions_select_own
  on public.browser_sessions for select to authenticated
  using (auth.uid() = user_id);

revoke all on table public.browser_sessions from public, anon, authenticated;
grant select on table public.browser_sessions to authenticated;
grant select, insert, update, delete on table public.browser_sessions to service_role;

-- 2. Persistent browser tasks & checkpoints (supports reload, resume, approval replay guard).
create table if not exists public.browser_tasks (
  task_id text primary key check (char_length(task_id) between 4 and 128),
  user_id uuid not null references auth.users(id) on delete cascade,
  conversation_id text not null check (char_length(conversation_id) between 1 and 128),
  session_id text references public.browser_sessions(session_id) on delete set null,
  cf_session_id text check (cf_session_id is null or char_length(cf_session_id) <= 200),
  goal text not null check (char_length(goal) between 1 and 2000),
  plan jsonb not null default '[]'::jsonb check (
    jsonb_typeof(plan) = 'array' and octet_length(plan::text) <= 4096
  ),
  status text not null default 'running' check (
    status in (
      'running',
      'paused',
      'awaiting_approval',
      'awaiting_user',
      'completed',
      'failed',
      'cancelled'
    )
  ),
  step integer not null default 0 check (step between 0 and 50),
  max_steps integer not null default 6 check (max_steps between 1 and 20),
  current_url text check (current_url is null or char_length(current_url) <= 500),
  current_title text check (current_title is null or char_length(current_title) <= 240),
  checkpoints jsonb not null default '[]'::jsonb check (
    jsonb_typeof(checkpoints) = 'array' and octet_length(checkpoints::text) <= 32768
  ),
  evidence jsonb not null default '[]'::jsonb check (
    jsonb_typeof(evidence) = 'array' and octet_length(evidence::text) <= 65536
  ),
  seen_signatures jsonb not null default '[]'::jsonb check (
    jsonb_typeof(seen_signatures) = 'array' and octet_length(seen_signatures::text) <= 16384
  ),
  pending_approval jsonb check (
    pending_approval is null or (
      jsonb_typeof(pending_approval) = 'object' and octet_length(pending_approval::text) <= 8192
    )
  ),
  consumed_approval_ids jsonb not null default '[]'::jsonb check (
    jsonb_typeof(consumed_approval_ids) = 'array' and octet_length(consumed_approval_ids::text) <= 8192
  ),
  intervention jsonb check (
    intervention is null or (
      jsonb_typeof(intervention) = 'object' and octet_length(intervention::text) <= 2048
    )
  ),
  summary text check (summary is null or char_length(summary) <= 2000),
  pause_requested boolean not null default false,
  cancel_requested boolean not null default false,
  idempotency_key text check (idempotency_key is null or char_length(idempotency_key) <= 160),
  lease_owner text check (lease_owner is null or char_length(lease_owner) <= 128),
  lease_expires_at timestamptz,
  duration_ms integer not null default 0 check (duration_ms >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_browser_tasks_user_idempotency
  on public.browser_tasks (user_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists idx_browser_tasks_user_updated
  on public.browser_tasks (user_id, updated_at desc);

create index if not exists idx_browser_tasks_conv_updated
  on public.browser_tasks (user_id, conversation_id, updated_at desc);

alter table public.browser_tasks enable row level security;
drop policy if exists browser_tasks_select_own on public.browser_tasks;
create policy browser_tasks_select_own
  on public.browser_tasks for select to authenticated
  using (auth.uid() = user_id);

revoke all on table public.browser_tasks from public, anon, authenticated;
grant select on table public.browser_tasks to authenticated;
grant select, insert, update, delete on table public.browser_tasks to service_role;

-- 3. Global UTC-daily Browser Run usage ledger (protects Cloudflare Workers Free 10 min/day).
create table if not exists public.browser_usage_daily (
  day_key text primary key check (day_key ~ '^\d{4}-\d{2}-\d{2}$'),
  used_ms bigint not null default 0 check (used_ms >= 0),
  session_count integer not null default 0 check (session_count >= 0),
  updated_at timestamptz not null default now()
);

alter table public.browser_usage_daily enable row level security;
revoke all on table public.browser_usage_daily from public, anon, authenticated;
grant select, insert, update on table public.browser_usage_daily to service_role;

-- 4. Atomic task lease acquisition (prevents duplicate execution across isolates).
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
  v_row public.browser_tasks%rowtype;
  v_secs integer := greatest(10, least(300, coalesce(p_lease_seconds, 90)));
begin
  select * into v_row
  from public.browser_tasks
  where task_id = p_task_id
  for update;

  if not found then
    return query select false, null::text, false, false;
    return;
  end if;

  if v_row.user_id <> p_user_id then
    raise exception 'browser_task_forbidden' using errcode = '42501';
  end if;

  if v_row.cancel_requested or v_row.status in ('cancelled', 'completed') then
    return query select false, v_row.status, v_row.cancel_requested, v_row.pause_requested;
    return;
  end if;

  if v_row.lease_owner is not null
     and v_row.lease_owner <> p_lease_owner
     and v_row.lease_expires_at is not null
     and v_row.lease_expires_at > now() then
    return query select false, v_row.status, v_row.cancel_requested, v_row.pause_requested;
    return;
  end if;

  update public.browser_tasks
  set lease_owner = p_lease_owner,
      lease_expires_at = now() + make_interval(secs => v_secs),
      updated_at = now()
  where task_id = p_task_id and user_id = p_user_id;

  return query select true, v_row.status, v_row.cancel_requested, v_row.pause_requested;
end;
$$;

revoke all on function public.browser_claim_task_lease(text, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.browser_claim_task_lease(text, uuid, text, integer) to service_role;

-- 5. Atomic single-use sensitive-action approval consumption (prevents replay attacks).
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
  v_pending_id text;
  v_already_consumed boolean;
begin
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

  v_already_consumed := (v_row.consumed_approval_ids ? p_approval_id);
  v_pending_id := v_row.pending_approval ->> 'id';

  if v_already_consumed or v_row.status <> 'awaiting_approval' or v_pending_id is distinct from p_approval_id then
    return query select false, null::jsonb;
    return;
  end if;

  update public.browser_tasks
  set consumed_approval_ids = consumed_approval_ids || to_jsonb(p_approval_id),
      pending_approval = null,
      status = 'running',
      updated_at = now()
  where task_id = p_task_id and user_id = p_user_id;

  return query select true, v_row.pending_approval -> 'action';
end;
$$;

revoke all on function public.browser_consume_approval(text, uuid, text) from public, anon, authenticated;
grant execute on function public.browser_consume_approval(text, uuid, text) to service_role;

-- 6. Atomic daily usage increment across isolates.
create or replace function public.browser_record_usage_ms(
  p_day_key text,
  p_delta_ms bigint,
  p_new_session boolean default false
) returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_total bigint;
  v_safe_delta bigint := greatest(0, least(300000, coalesce(p_delta_ms, 0)));
begin
  insert into public.browser_usage_daily (day_key, used_ms, session_count, updated_at)
  values (p_day_key, v_safe_delta, case when p_new_session then 1 else 0 end, now())
  on conflict (day_key) do update
    set used_ms = public.browser_usage_daily.used_ms + v_safe_delta,
        session_count = public.browser_usage_daily.session_count + case when p_new_session then 1 else 0 end,
        updated_at = now()
  returning used_ms into v_total;
  return v_total;
end;
$$;

revoke all on function public.browser_record_usage_ms(text, bigint, boolean) from public, anon, authenticated;
grant execute on function public.browser_record_usage_ms(text, bigint, boolean) to service_role;

-- 7. Cleanup expired browser sessions and stale leases safely.
create or replace function public.browser_cleanup_expired_sessions()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  update public.browser_sessions
  set status = 'expired',
      lease_owner = null,
      lease_expires_at = null,
      updated_at = now()
  where status in ('active', 'paused')
    and expires_at < now();
  get diagnostics v_count = row_count;

  -- Clear expired task leases so paused/interrupted tasks can be resumed cleanly.
  update public.browser_tasks
  set lease_owner = null,
      lease_expires_at = null,
      status = case when status = 'running' then 'paused' else status end,
      updated_at = now()
  where lease_expires_at is not null
    and lease_expires_at < now()
    and status in ('running', 'paused');

  -- Prune closed/expired sessions older than 7 days to keep tables lean.
  delete from public.browser_sessions
  where status in ('closed', 'expired')
    and updated_at < now() - interval '7 days';

  return v_count;
end;
$$;

revoke all on function public.browser_cleanup_expired_sessions() from public, anon, authenticated;
grant execute on function public.browser_cleanup_expired_sessions() to service_role;

commit;

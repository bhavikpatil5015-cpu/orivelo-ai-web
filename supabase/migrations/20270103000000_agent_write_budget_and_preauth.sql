-- Orivelo AI — Forward-Only Idempotent Durable Agent Write Budgets & Append-Only Pre-Execution Authorization
-- Safe to re-run multiple times. Preserves all existing tables, RLS, MFA, and user data.
-- Never grants client write access; all reservations/ledger entries execute via service_role RPCs.

-- 1. Durable cross-request, cross-worker, cross-approval write budget & pre-execution reservation table
create table if not exists public.agent_write_reservations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  scope_key text not null check (char_length(scope_key) between 1 and 200),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  task_id text not null check (char_length(task_id) between 1 and 128),
  call_id text not null check (char_length(call_id) between 1 and 128),
  tool_name text not null check (char_length(tool_name) between 1 and 128),
  source text not null check (source in ('builtin', 'mcp', 'plugin')),
  source_id text check (source_id is null or char_length(source_id) <= 64),
  risk_level text not null check (risk_level in ('low', 'medium', 'high', 'critical')),
  input_digest text not null check (input_digest ~ '^[0-9a-f]{64}$'),
  counts_toward_budget boolean not null default true,
  budget_cap integer not null check (budget_cap between 0 and 50),
  status text not null default 'authorized'
    check (status in ('authorized', 'completed', 'failed', 'uncertain', 'denied')),
  output_digest text check (output_digest is null or output_digest ~ '^[0-9a-f]{64}$'),
  error_code text check (error_code is null or char_length(error_code) <= 80),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, scope_key, idempotency_key)
);

create index if not exists idx_agent_write_reservations_scope
  on public.agent_write_reservations (user_id, scope_key, counts_toward_budget);

create index if not exists idx_agent_write_reservations_task
  on public.agent_write_reservations (user_id, task_id);

alter table public.agent_write_reservations enable row level security;
revoke all on public.agent_write_reservations from public, anon, authenticated;
grant select on public.agent_write_reservations to authenticated;
grant select, insert, update on public.agent_write_reservations to service_role;

drop policy if exists agent_write_reservations_select_own on public.agent_write_reservations;
create policy agent_write_reservations_select_own
  on public.agent_write_reservations
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- 2. Strictly append-only pre-execution authorization & outcome ledger
create table if not exists public.tool_authorization_ledger (
  seq bigint generated always as identity primary key,
  reservation_id uuid references public.agent_write_reservations (id) on delete set null,
  event_kind text not null check (event_kind in ('preauth', 'outcome', 'denied')),
  user_id uuid not null references auth.users (id) on delete cascade,
  scope_key text not null check (char_length(scope_key) between 1 and 200),
  task_id text not null check (char_length(task_id) between 1 and 128),
  call_id text not null check (char_length(call_id) between 1 and 128),
  tool_name text not null check (char_length(tool_name) between 1 and 128),
  source text not null check (source in ('builtin', 'mcp', 'plugin')),
  source_id text check (source_id is null or char_length(source_id) <= 64),
  risk_level text not null check (risk_level in ('low', 'medium', 'high', 'critical')),
  input_digest text not null check (input_digest ~ '^[0-9a-f]{64}$'),
  output_digest text check (output_digest is null or output_digest ~ '^[0-9a-f]{64}$'),
  status text not null check (status in ('authorized', 'completed', 'failed', 'uncertain', 'denied')),
  error_code text check (error_code is null or char_length(error_code) <= 80),
  created_at timestamptz not null default now()
);

create index if not exists idx_tool_auth_ledger_user_scope
  on public.tool_authorization_ledger (user_id, scope_key, seq desc);

alter table public.tool_authorization_ledger enable row level security;
revoke all on public.tool_authorization_ledger from public, anon, authenticated;
grant select on public.tool_authorization_ledger to authenticated;
grant select, insert on public.tool_authorization_ledger to service_role;

drop policy if exists tool_authorization_ledger_select_own on public.tool_authorization_ledger;
create policy tool_authorization_ledger_select_own
  on public.tool_authorization_ledger
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- Enforce immutability at the database layer (even service_role cannot mutate or delete ledger rows).
create or replace function public.prevent_tool_auth_ledger_mutation()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  raise exception 'tool_authorization_ledger is append-only';
end;
$$;

drop trigger if exists trg_tool_auth_ledger_immutable on public.tool_authorization_ledger;
create trigger trg_tool_auth_ledger_immutable
  before update or delete on public.tool_authorization_ledger
  for each row execute function public.prevent_tool_auth_ledger_mutation();

-- 3. Atomic reservation + append-only pre-execution authorization RPC (service_role only)
create or replace function public.reserve_agent_tool_execution(
  p_user_id uuid,
  p_scope_key text,
  p_idempotency_key text,
  p_task_id text,
  p_call_id text,
  p_tool_name text,
  p_source text,
  p_source_id text default null,
  p_risk_level text default 'low',
  p_input_digest text default '',
  p_is_write boolean default true,
  p_budget_cap integer default 2
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.agent_write_reservations%rowtype;
  v_used integer := 0;
  v_cap integer := greatest(0, least(50, coalesce(p_budget_cap, 2)));
  v_res_id uuid;
begin
  if p_user_id is null
     or nullif(btrim(coalesce(p_scope_key, '')), '') is null
     or nullif(btrim(coalesce(p_idempotency_key, '')), '') is null
     or nullif(btrim(coalesce(p_tool_name, '')), '') is null
     or p_input_digest !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('ok', false, 'code', 'invalid_preauth_request');
  end if;

  -- Serialize all reservations for this (user, scope) across concurrent Worker isolates.
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_scope_key, 0));

  -- Check idempotency: never re-run a write/sensitive call that already has a reservation.
  select *
    into v_existing
    from public.agent_write_reservations
   where user_id = p_user_id
     and scope_key = p_scope_key
     and idempotency_key = p_idempotency_key
   limit 1;

  if found then
    insert into public.tool_authorization_ledger (
      reservation_id, event_kind, user_id, scope_key, task_id, call_id,
      tool_name, source, source_id, risk_level, input_digest, status, error_code
    ) values (
      v_existing.id, 'denied', p_user_id, p_scope_key, p_task_id, p_call_id,
      p_tool_name, p_source, p_source_id, p_risk_level, p_input_digest, 'denied',
      case when v_existing.status = 'uncertain' then 'uncertain_outcome_duplicate' else 'duplicate_execution' end
    );
    return jsonb_build_object(
      'ok', false,
      'duplicate', true,
      'reservation_id', v_existing.id,
      'existing_status', v_existing.status,
      'code', case when v_existing.status = 'uncertain' then 'uncertain_outcome_duplicate' else 'duplicate_execution' end
    );
  end if;

  if p_is_write then
    select count(*)::integer
      into v_used
      from public.agent_write_reservations
     where user_id = p_user_id
       and scope_key = p_scope_key
       and counts_toward_budget = true
       and status in ('authorized', 'completed', 'failed', 'uncertain');

    if v_used >= v_cap then
      insert into public.tool_authorization_ledger (
        reservation_id, event_kind, user_id, scope_key, task_id, call_id,
        tool_name, source, source_id, risk_level, input_digest, status, error_code
      ) values (
        null, 'denied', p_user_id, p_scope_key, p_task_id, p_call_id,
        p_tool_name, p_source, p_source_id, p_risk_level, p_input_digest, 'denied', 'budget_writes'
      );
      return jsonb_build_object(
        'ok', false,
        'code', 'budget_writes',
        'used', v_used,
        'cap', v_cap
      );
    end if;
  end if;

  insert into public.agent_write_reservations (
    user_id, scope_key, idempotency_key, task_id, call_id, tool_name,
    source, source_id, risk_level, input_digest, counts_toward_budget,
    budget_cap, status
  ) values (
    p_user_id, p_scope_key, p_idempotency_key, p_task_id, p_call_id, p_tool_name,
    p_source, p_source_id, p_risk_level, p_input_digest, p_is_write,
    v_cap, 'authorized'
  )
  returning id into v_res_id;

  insert into public.tool_authorization_ledger (
    reservation_id, event_kind, user_id, scope_key, task_id, call_id,
    tool_name, source, source_id, risk_level, input_digest, status
  ) values (
    v_res_id, 'preauth', p_user_id, p_scope_key, p_task_id, p_call_id,
    p_tool_name, p_source, p_source_id, p_risk_level, p_input_digest, 'authorized'
  );

  return jsonb_build_object(
    'ok', true,
    'reservation_id', v_res_id,
    'used', case when p_is_write then v_used + 1 else v_used end,
    'cap', v_cap
  );
end;
$$;

revoke all on function public.reserve_agent_tool_execution(uuid, text, text, text, text, text, text, text, text, text, boolean, integer) from public, anon, authenticated;
grant execute on function public.reserve_agent_tool_execution(uuid, text, text, text, text, text, text, text, text, text, boolean, integer) to service_role;

-- 4. Outcome reconciliation RPC (updates reservation state & appends immutable outcome row)
create or replace function public.finalize_agent_tool_execution(
  p_user_id uuid,
  p_reservation_id uuid,
  p_status text,
  p_output_digest text default null,
  p_error_code text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_res public.agent_write_reservations%rowtype;
  v_next_status text;
begin
  if p_status not in ('completed', 'failed', 'uncertain', 'denied') then
    return jsonb_build_object('ok', false, 'code', 'invalid_status');
  end if;
  v_next_status := p_status;

  update public.agent_write_reservations
     set status = v_next_status,
         output_digest = case when p_output_digest ~ '^[0-9a-f]{64}$' then p_output_digest else output_digest end,
         error_code = left(p_error_code, 80),
         updated_at = now()
   where id = p_reservation_id
     and user_id = p_user_id
     and status = 'authorized'
   returning * into v_res;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'reservation_not_authorized');
  end if;

  insert into public.tool_authorization_ledger (
    reservation_id, event_kind, user_id, scope_key, task_id, call_id,
    tool_name, source, source_id, risk_level, input_digest, output_digest,
    status, error_code
  ) values (
    v_res.id, 'outcome', v_res.user_id, v_res.scope_key, v_res.task_id, v_res.call_id,
    v_res.tool_name, v_res.source, v_res.source_id, v_res.risk_level, v_res.input_digest,
    case when p_output_digest ~ '^[0-9a-f]{64}$' then p_output_digest else null end,
    v_next_status, left(p_error_code, 80)
  );

  return jsonb_build_object('ok', true, 'reservation_id', v_res.id, 'status', v_next_status);
end;
$$;

revoke all on function public.finalize_agent_tool_execution(uuid, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.finalize_agent_tool_execution(uuid, uuid, text, text, text) to service_role;

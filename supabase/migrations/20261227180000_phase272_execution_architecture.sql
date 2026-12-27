begin;

-- Orivelo AI Phase 2.7.2 — Permanent Execution Architecture & Legacy Quota Index
-- Purely additive, backward-compatible migration. Does NOT drop tables or delete
-- existing user projects, files, or conversations.

-- 1. Durable per-project execution checkpoints for safe refresh/reconnect resumption.
create table if not exists public.project_execution_checkpoints (
  owner_id uuid not null references auth.users(id) on delete cascade,
  project_id text not null check (char_length(project_id) between 1 and 120),
  session_id text not null check (char_length(session_id) between 1 and 120),
  runtime text not null check (runtime in ('static', 'webcontainer', 'linux')),
  state jsonb not null check (
    jsonb_typeof(state) = 'object' and octet_length(state::text) <= 65536
  ),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, project_id)
);

create index if not exists project_execution_checkpoints_owner_updated_idx
  on public.project_execution_checkpoints (owner_id, updated_at desc);

alter table public.project_execution_checkpoints enable row level security;
revoke all on public.project_execution_checkpoints from public, anon, authenticated;
grant select, insert, update, delete on public.project_execution_checkpoints to authenticated;
grant all on public.project_execution_checkpoints to service_role;

drop policy if exists project_checkpoints_owner_all on public.project_execution_checkpoints;
create policy project_checkpoints_owner_all
  on public.project_execution_checkpoints
  for all
  to authenticated
  using ((select auth.uid()) = owner_id)
  with check ((select auth.uid()) = owner_id);

-- 2. Atomic checkpoint upsert RPC enforcing owner isolation and bounded payload size.
create or replace function public.project_checkpoint_upsert(
  p_project_id text,
  p_session_id text,
  p_runtime text,
  p_state jsonb
) returns timestamptz
language plpgsql security definer set search_path = '' as $$
declare
  u uuid := auth.uid();
  ts timestamptz := now();
begin
  if u is null then
    raise exception 'Authentication required';
  end if;
  if p_runtime not in ('static', 'webcontainer', 'linux') then
    raise exception 'Invalid runtime';
  end if;
  if p_project_id is null or char_length(p_project_id) not between 1 and 120 then
    raise exception 'Invalid project_id';
  end if;
  if p_session_id is null or char_length(p_session_id) not between 1 and 120 then
    raise exception 'Invalid session_id';
  end if;
  if jsonb_typeof(p_state) is distinct from 'object' or octet_length(p_state::text) > 65536 then
    raise exception 'Invalid checkpoint payload';
  end if;

  insert into public.project_execution_checkpoints (
    owner_id, project_id, session_id, runtime, state, created_at, updated_at
  ) values (
    u, p_project_id, p_session_id, p_runtime, p_state, ts, ts
  )
  on conflict (owner_id, project_id) do update set
    session_id = excluded.session_id,
    runtime = excluded.runtime,
    state = excluded.state,
    updated_at = ts;

  return ts;
end $$;

revoke all on function public.project_checkpoint_upsert(text, text, text, jsonb) from public, anon;
grant execute on function public.project_checkpoint_upsert(text, text, text, jsonb) to authenticated, service_role;

-- 3. Composite index for fast legacy-aware account-wide quota queries (provider + NULL rows).
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'usage_records' and column_name = 'provider'
  ) then
    create index if not exists usage_records_created_provider_idx
      on public.usage_records (created_at desc, provider);
  end if;
end $$;

commit;

begin;

-- Orivelo AI — Production Automations (Additive, Backward-Compatible Migration)
-- Consolidates persistent automation definitions, schedules, runs, steps,
-- checkpoints, inbound events (replay-protected), notifications, audit logs,
-- and emergency kill-switch controls.
-- Preserves public.automation_workflows, public.engine_jobs, and all user data.

-- 1. Global singleton control plane (emergency kill switch + concurrency caps).
create table if not exists public.automation_settings (
  singleton boolean primary key default true check (singleton),
  kill_switch boolean not null default false,
  kill_switch_reason text not null default '' check (char_length(kill_switch_reason) <= 300),
  global_max_concurrent integer not null default 6 check (global_max_concurrent between 1 and 20),
  per_user_max_automations integer not null default 25 check (per_user_max_automations between 1 and 100),
  per_user_max_concurrent integer not null default 2 check (per_user_max_concurrent between 1 and 5),
  per_user_daily_runs integer not null default 48 check (per_user_daily_runs between 1 and 200),
  updated_at timestamptz not null default now()
);

insert into public.automation_settings (singleton)
values (true)
on conflict (singleton) do nothing;

alter table public.automation_settings enable row level security;
revoke all on table public.automation_settings from public, anon, authenticated;
grant select, insert, update on table public.automation_settings to service_role;

-- 2. Automation definitions & trigger configurations.
create table if not exists public.automations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 120),
  description text not null default '' check (char_length(description) <= 500),
  instructions text not null check (char_length(instructions) between 1 and 6000),
  template_id text check (
    template_id is null or template_id in (
      'auto_coding',
      'bug_fix',
      'pr_review',
      'code_maintenance',
      'auto_testing',
      'daily_research',
      'website_monitor',
      'api_health_monitor',
      'scheduled_reminder',
      'recurring_report',
      'conditional_notification'
    )
  ),
  status text not null default 'active' check (status in ('active', 'paused', 'disabled')),
  trigger_type text not null check (trigger_type in ('manual', 'once', 'recurring', 'webhook', 'condition')),
  schedule_config jsonb not null default '{}'::jsonb check (
    jsonb_typeof(schedule_config) = 'object' and octet_length(schedule_config::text) <= 8192
  ),
  timezone text not null default 'UTC' check (char_length(timezone) between 1 and 80),
  event_conditions jsonb not null default '{}'::jsonb check (
    jsonb_typeof(event_conditions) = 'object' and octet_length(event_conditions::text) <= 8192
  ),
  capabilities jsonb not null default '[]'::jsonb check (
    jsonb_typeof(capabilities) = 'array' and jsonb_array_length(capabilities) <= 12
  ),
  required_tools jsonb not null default '[]'::jsonb check (
    jsonb_typeof(required_tools) = 'array' and jsonb_array_length(required_tools) <= 12
  ),
  target_ref jsonb not null default '{}'::jsonb check (
    jsonb_typeof(target_ref) = 'object' and octet_length(target_ref::text) <= 4096
  ),
  permissions jsonb not null default '{}'::jsonb check (
    jsonb_typeof(permissions) = 'object' and octet_length(permissions::text) <= 4096
  ),
  notifications jsonb not null default '{"onSuccess":true,"onFailure":true,"onCondition":true,"inApp":true,"inChat":true}'::jsonb check (
    jsonb_typeof(notifications) = 'object' and octet_length(notifications::text) <= 2048
  ),
  hooks jsonb not null default '{}'::jsonb check (
    jsonb_typeof(hooks) = 'object' and octet_length(hooks::text) <= 4096
  ),
  budget jsonb not null default '{"maxRunsPerDay":24,"maxNeuronsPerRun":1500,"maxRetries":2,"timeoutSeconds":60,"maxRepairLoops":2,"maxHookDepth":2}'::jsonb check (
    jsonb_typeof(budget) = 'object' and octet_length(budget::text) <= 2048
  ),
  webhook_token_hash text check (webhook_token_hash is null or char_length(webhook_token_hash) = 64),
  webhook_key_version integer not null default 1 check (webhook_key_version >= 1),
  conversation_id text check (conversation_id is null or char_length(conversation_id) between 1 and 128),
  next_run_at timestamptz,
  last_run_at timestamptz,
  last_status text check (
    last_status is null or last_status in ('queued', 'running', 'awaiting_approval', 'paused', 'completed', 'failed', 'cancelled', 'dead_letter')
  ),
  last_error text check (last_error is null or char_length(last_error) <= 1000),
  total_runs integer not null default 0 check (total_runs >= 0),
  success_count integer not null default 0 check (success_count >= 0),
  failure_count integer not null default 0 check (failure_count >= 0),
  consecutive_failures integer not null default 0 check (consecutive_failures >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_automations_user_updated
  on public.automations (user_id, updated_at desc);

create index if not exists idx_automations_due
  on public.automations (next_run_at asc)
  where status = 'active' and next_run_at is not null;

-- 3. Execution runs with atomic leases, heartbeats, idempotency, checkpoints, dead-letter.
create table if not exists public.automation_runs (
  id uuid primary key default gen_random_uuid(),
  automation_id uuid not null references public.automations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'queued' check (
    status in ('queued', 'running', 'awaiting_approval', 'paused', 'completed', 'failed', 'cancelled', 'dead_letter')
  ),
  trigger_source text not null check (trigger_source in ('manual', 'schedule', 'webhook', 'condition', 'retry', 'chat')),
  idempotency_key text not null check (char_length(idempotency_key) between 4 and 160),
  attempt integer not null default 0 check (attempt >= 0),
  max_attempts integer not null default 3 check (max_attempts between 1 and 5),
  available_at timestamptz not null default now(),
  lease_owner text check (lease_owner is null or char_length(lease_owner) between 1 and 120),
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  scheduled_for timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  checkpoint jsonb not null default '{}'::jsonb check (
    jsonb_typeof(checkpoint) = 'object' and octet_length(checkpoint::text) <= 32768
  ),
  input_payload jsonb not null default '{}'::jsonb check (
    jsonb_typeof(input_payload) = 'object' and octet_length(input_payload::text) <= 16384
  ),
  before_hook_result jsonb,
  after_hook_result jsonb,
  output_summary text check (output_summary is null or char_length(output_summary) <= 8000),
  output_data jsonb not null default '{}'::jsonb check (
    jsonb_typeof(output_data) = 'object' and octet_length(output_data::text) <= 65536
  ),
  error_message text check (error_message is null or char_length(error_message) <= 2000),
  runtime_limitation text check (runtime_limitation is null or char_length(runtime_limitation) <= 1000),
  neurons_estimated integer not null default 0 check (neurons_estimated >= 0),
  duration_ms integer check (duration_ms is null or duration_ms >= 0),
  conversation_id text check (conversation_id is null or char_length(conversation_id) between 1 and 128),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_automation_runs_idempotency
  on public.automation_runs (automation_id, idempotency_key);

create index if not exists idx_automation_runs_user_created
  on public.automation_runs (user_id, created_at desc);

create index if not exists idx_automation_runs_automation_created
  on public.automation_runs (automation_id, created_at desc);

create index if not exists idx_automation_runs_claimable
  on public.automation_runs (available_at asc, created_at asc)
  where status in ('queued', 'running');

create index if not exists idx_automation_runs_lease_expiry
  on public.automation_runs (lease_expires_at)
  where status = 'running' and lease_expires_at is not null;

-- 4. Step-level execution logs.
create table if not exists public.automation_run_steps (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.automation_runs(id) on delete cascade,
  automation_id uuid not null references public.automations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  step_index integer not null check (step_index >= 0),
  phase text not null check (phase in ('before_hook', 'execute', 'verify', 'after_hook', 'notify', 'approval')),
  name text not null check (char_length(name) between 1 and 120),
  status text not null check (status in ('running', 'completed', 'failed', 'skipped', 'awaiting_approval', 'cancelled')),
  detail text not null default '' check (char_length(detail) <= 4000),
  duration_ms integer check (duration_ms is null or duration_ms >= 0),
  meta jsonb not null default '{}'::jsonb check (
    jsonb_typeof(meta) = 'object' and octet_length(meta::text) <= 8192
  ),
  created_at timestamptz not null default now(),
  unique (run_id, step_index)
);

create index if not exists idx_automation_run_steps_run
  on public.automation_run_steps (run_id, step_index asc);

-- 5. Inbound event records with replay protection.
create table if not exists public.automation_events (
  id uuid primary key default gen_random_uuid(),
  automation_id uuid not null references public.automations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  event_id text not null check (char_length(event_id) between 4 and 160),
  source text not null check (char_length(source) between 1 and 80),
  signature_valid boolean not null default false,
  payload jsonb not null default '{}'::jsonb check (
    jsonb_typeof(payload) = 'object' and octet_length(payload::text) <= 32768
  ),
  run_id uuid references public.automation_runs(id) on delete set null,
  status text not null default 'accepted' check (status in ('accepted', 'deduplicated', 'rejected', 'filtered')),
  received_at timestamptz not null default now(),
  unique (automation_id, event_id)
);

create index if not exists idx_automation_events_automation_recent
  on public.automation_events (automation_id, received_at desc);

-- 6. In-app & chat notifications.
create table if not exists public.automation_notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  automation_id uuid references public.automations(id) on delete cascade,
  run_id uuid references public.automation_runs(id) on delete set null,
  conversation_id text check (conversation_id is null or char_length(conversation_id) between 1 and 128),
  kind text not null check (kind in ('completed', 'failed', 'condition', 'reminder', 'approval_required', 'dead_letter', 'paused')),
  severity text not null default 'info' check (severity in ('info', 'success', 'warning', 'error')),
  title text not null check (char_length(title) between 1 and 160),
  body text not null check (char_length(body) between 1 and 2000),
  meta jsonb not null default '{}'::jsonb check (
    jsonb_typeof(meta) = 'object' and octet_length(meta::text) <= 4096
  ),
  read_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_automation_notifications_user_unread
  on public.automation_notifications (user_id, created_at desc);

-- 7. Append-only audit logs.
create table if not exists public.automation_audit_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  automation_id uuid references public.automations(id) on delete set null,
  run_id uuid references public.automation_runs(id) on delete set null,
  actor text not null check (actor in ('user', 'system', 'scheduler', 'webhook', 'admin')),
  action text not null check (char_length(action) between 1 and 80),
  detail jsonb not null default '{}'::jsonb check (
    jsonb_typeof(detail) = 'object' and octet_length(detail::text) <= 8192
  ),
  created_at timestamptz not null default now()
);

create index if not exists idx_automation_audit_user_recent
  on public.automation_audit_logs (user_id, created_at desc);

-- 8. Row Level Security & minimal grants (service_role executes all mutations).
do $$
declare
  t text;
begin
  foreach t in array array[
    'automations',
    'automation_runs',
    'automation_run_steps',
    'automation_events',
    'automation_notifications',
    'automation_audit_logs'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on table public.%I to service_role', t);
    execute format('grant select on table public.%I to authenticated', t);
    execute format('drop policy if exists owner_read on public.%I', t);
    execute format('create policy owner_read on public.%I for select to authenticated using (user_id = (select auth.uid()))', t);
  end loop;
end $$;

-- 9. Realtime invalidation using existing workspace_signals ('operations' topic).
create or replace function forge_private.automation_signal()
returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  owner_id uuid;
begin
  owner_id := case when tg_op = 'DELETE' then old.user_id else new.user_id end;
  if exists (select 1 from auth.users where id = owner_id) then
    insert into public.workspace_signals as s (user_id, topic)
    values (owner_id, 'operations')
    on conflict (user_id, topic) do update set version = s.version + 1;
  end if;
  return null;
end $$;

revoke all on function forge_private.automation_signal() from public, anon, authenticated;

drop trigger if exists automations_signal on public.automations;
create trigger automations_signal
  after insert or update or delete on public.automations
  for each row execute function forge_private.automation_signal();

drop trigger if exists automation_runs_signal on public.automation_runs;
create trigger automation_runs_signal
  after insert or update on public.automation_runs
  for each row execute function forge_private.automation_signal();

drop trigger if exists automation_notifications_signal on public.automation_notifications;
create trigger automation_notifications_signal
  after insert or update on public.automation_notifications
  for each row execute function forge_private.automation_signal();

-- 10. Atomic lease-claiming RPC for background dispatcher / Cloudflare Cron Trigger.
create or replace function public.automation_claim_due(
  p_worker_id text,
  p_lease_seconds integer default 90
)
returns table (
  run_id uuid,
  automation_id uuid,
  user_id uuid,
  trigger_source text,
  attempt integer,
  max_attempts integer,
  checkpoint jsonb,
  input_payload jsonb,
  conversation_id text,
  reclaimed boolean
)
language plpgsql security definer set search_path = '' as $$
declare
  v_settings public.automation_settings;
  v_clamped_lease integer := greatest(15, least(600, coalesce(p_lease_seconds, 90)));
  v_active_global integer;
  v_run public.automation_runs;
  v_was_running boolean := false;
begin
  if p_worker_id is null or char_length(p_worker_id) not between 1 and 120 then
    raise exception 'Invalid worker_id';
  end if;

  select * into v_settings from public.automation_settings where singleton = true for update;
  if found and v_settings.kill_switch then
    return;
  end if;

  select count(*)::integer into v_active_global
  from public.automation_runs r
  where r.status = 'running'
    and (r.lease_expires_at is null or r.lease_expires_at > now());

  if v_active_global >= coalesce(v_settings.global_max_concurrent, 6) then
    return;
  end if;

  select r.* into v_run
  from public.automation_runs r
  join public.automations a on a.id = r.automation_id
  where a.status = 'active'
    and r.available_at <= now()
    and (
      r.status = 'queued'
      or (r.status = 'running' and r.lease_expires_at is not null and r.lease_expires_at <= now())
    )
    and (
      select count(*)::integer
      from public.automation_runs ur
      where ur.user_id = r.user_id
        and ur.status = 'running'
        and ur.id <> r.id
        and (ur.lease_expires_at is null or ur.lease_expires_at > now())
    ) < coalesce(v_settings.per_user_max_concurrent, 2)
  order by r.available_at asc, r.created_at asc
  limit 1
  for update of r skip locked;

  if not found then
    return;
  end if;

  v_was_running := (v_run.status = 'running');

  update public.automation_runs r
  set
    status = 'running',
    attempt = r.attempt + 1,
    lease_owner = p_worker_id,
    lease_expires_at = now() + make_interval(secs => v_clamped_lease),
    heartbeat_at = now(),
    started_at = coalesce(r.started_at, now()),
    updated_at = now()
  where r.id = v_run.id
  returning r.* into v_run;

  update public.automations a
  set
    last_status = 'running',
    updated_at = now()
  where a.id = v_run.automation_id;

  return query select
    v_run.id,
    v_run.automation_id,
    v_run.user_id,
    v_run.trigger_source,
    v_run.attempt,
    v_run.max_attempts,
    v_run.checkpoint,
    v_run.input_payload,
    v_run.conversation_id,
    v_was_running;
end $$;

revoke all on function public.automation_claim_due(text, integer) from public, anon, authenticated;
grant execute on function public.automation_claim_due(text, integer) to service_role;

-- 11. Atomic lease renewal + checkpoint save.
create or replace function public.automation_heartbeat_run(
  p_worker_id text,
  p_run_id uuid,
  p_lease_seconds integer default 90,
  p_checkpoint jsonb default null
)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_clamped_lease integer := greatest(15, least(600, coalesce(p_lease_seconds, 90)));
begin
  if p_checkpoint is not null and (jsonb_typeof(p_checkpoint) is distinct from 'object' or octet_length(p_checkpoint::text) > 32768) then
    raise exception 'Invalid checkpoint payload';
  end if;

  update public.automation_runs r
  set
    heartbeat_at = now(),
    lease_expires_at = now() + make_interval(secs => v_clamped_lease),
    checkpoint = coalesce(p_checkpoint, r.checkpoint),
    updated_at = now()
  where r.id = p_run_id
    and r.status = 'running'
    and r.lease_owner = p_worker_id;

  return found;
end $$;

revoke all on function public.automation_heartbeat_run(text, uuid, integer, jsonb) from public, anon, authenticated;
grant execute on function public.automation_heartbeat_run(text, uuid, integer, jsonb) to service_role;

-- 12. Atomic run completion / retry / dead-letter / approval transition.
create or replace function public.automation_complete_run(
  p_worker_id text,
  p_run_id uuid,
  p_outcome text,
  p_summary text default null,
  p_data jsonb default '{}'::jsonb,
  p_error text default null,
  p_neurons integer default 0,
  p_retry_delay_seconds integer default 60,
  p_runtime_limitation text default null,
  p_before_hook jsonb default null,
  p_after_hook jsonb default null
)
returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_run public.automation_runs;
  v_final text;
  v_duration integer;
begin
  if p_outcome not in ('completed', 'failed', 'retry', 'awaiting_approval', 'cancelled') then
    raise exception 'Invalid outcome';
  end if;

  select * into v_run
  from public.automation_runs r
  where r.id = p_run_id
    and r.status = 'running'
    and r.lease_owner = p_worker_id
  for update;

  if not found then
    raise exception 'Lease lost or run not running';
  end if;

  if p_outcome = 'retry' then
    v_final := case when v_run.attempt >= v_run.max_attempts then 'dead_letter' else 'queued' end;
  else
    v_final := p_outcome;
  end if;

  v_duration := case
    when v_run.started_at is not null then greatest(0, floor(extract(epoch from (now() - v_run.started_at)) * 1000)::integer)
    else null
  end;

  update public.automation_runs r
  set
    status = v_final,
    lease_owner = null,
    lease_expires_at = null,
    available_at = case
      when v_final = 'queued' then now() + make_interval(secs => greatest(15, least(3600, coalesce(p_retry_delay_seconds, 60))))
      else r.available_at
    end,
    finished_at = case when v_final in ('completed', 'failed', 'dead_letter', 'cancelled') then now() else r.finished_at end,
    output_summary = case when p_summary is not null then left(p_summary, 8000) else r.output_summary end,
    output_data = case when p_data is not null and jsonb_typeof(p_data) = 'object' and octet_length(p_data::text) <= 65536 then p_data else r.output_data end,
    error_message = case when p_error is not null then left(p_error, 2000) else r.error_message end,
    runtime_limitation = case when p_runtime_limitation is not null then left(p_runtime_limitation, 1000) else r.runtime_limitation end,
    before_hook_result = coalesce(p_before_hook, r.before_hook_result),
    after_hook_result = coalesce(p_after_hook, r.after_hook_result),
    neurons_estimated = r.neurons_estimated + greatest(0, coalesce(p_neurons, 0)),
    duration_ms = coalesce(v_duration, r.duration_ms),
    updated_at = now()
  where r.id = v_run.id;

  update public.automations a
  set
    last_run_at = now(),
    last_status = v_final,
    last_error = case
      when v_final = 'completed' then null
      when p_error is not null then left(p_error, 1000)
      else a.last_error
    end,
    total_runs = a.total_runs + case when v_final in ('completed', 'failed', 'dead_letter') then 1 else 0 end,
    success_count = a.success_count + case when v_final = 'completed' then 1 else 0 end,
    failure_count = a.failure_count + case when v_final in ('failed', 'dead_letter') then 1 else 0 end,
    consecutive_failures = case
      when v_final = 'completed' then 0
      when v_final in ('failed', 'dead_letter') then a.consecutive_failures + 1
      else a.consecutive_failures
    end,
    updated_at = now()
  where a.id = v_run.automation_id;

  return v_final;
end $$;

revoke all on function public.automation_complete_run(text, uuid, text, text, jsonb, text, integer, integer, text, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.automation_complete_run(text, uuid, text, text, jsonb, text, integer, integer, text, jsonb, jsonb) to service_role;

-- 13. Fast dashboard summary RPC (zero N+1 queries).
create or replace function public.automation_dashboard_summary(p_user_id uuid)
returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'total', (select count(*) from public.automations where user_id = p_user_id),
    'active', (select count(*) from public.automations where user_id = p_user_id and status = 'active'),
    'paused', (select count(*) from public.automations where user_id = p_user_id and status = 'paused'),
    'disabled', (select count(*) from public.automations where user_id = p_user_id and status = 'disabled'),
    'running', (select count(*) from public.automation_runs where user_id = p_user_id and status in ('running', 'queued')),
    'awaitingApproval', (select count(*) from public.automation_runs where user_id = p_user_id and status = 'awaiting_approval'),
    'completed', (select count(*) from public.automation_runs where user_id = p_user_id and status = 'completed'),
    'failed', (select count(*) from public.automation_runs where user_id = p_user_id and status in ('failed', 'dead_letter')),
    'deadLetter', (select count(*) from public.automation_runs where user_id = p_user_id and status = 'dead_letter'),
    'unreadNotifications', (select count(*) from public.automation_notifications where user_id = p_user_id and read_at is null),
    'killSwitch', coalesce((select kill_switch from public.automation_settings where singleton = true), false),
    'globalMaxConcurrent', coalesce((select global_max_concurrent from public.automation_settings where singleton = true), 6)
  );
$$;

revoke all on function public.automation_dashboard_summary(uuid) from public, anon, authenticated;
grant execute on function public.automation_dashboard_summary(uuid) to service_role;

commit;

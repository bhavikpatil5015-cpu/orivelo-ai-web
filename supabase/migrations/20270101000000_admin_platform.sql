-- Orivelo AI — Additive Private Admin Platform Schema
-- Strictly additive & idempotent. Never modifies or drops existing user data,
-- conversations, auth accounts, quotas, or free Workers AI inference tables.
-- All admin tables have RLS enabled and access restricted exclusively to service_role.

begin;

-- 1. Role-Based Access Control (Super Admin, Admin, Developer, Support)
create table if not exists public.admin_roles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('super_admin', 'admin', 'developer', 'support')),
  mfa_required boolean not null default true,
  granted_by uuid references auth.users(id) on delete set null,
  notes text check (notes is null or char_length(notes) <= 300),
  granted_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_admin_roles_role on public.admin_roles (role);

-- 2. Tamper-Resistant Append-Only Audit Logs (Hash-chained)
create table if not exists public.admin_audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid references auth.users(id) on delete set null,
  actor_role text not null check (char_length(actor_role) between 1 and 40),
  action text not null check (char_length(action) between 1 and 120),
  target_type text not null check (char_length(target_type) between 1 and 64),
  target_id text check (target_id is null or char_length(target_id) <= 160),
  severity text not null default 'info' check (severity in ('info', 'warn', 'critical')),
  reason text check (reason is null or char_length(reason) <= 500),
  metadata_json jsonb not null default '{}'::jsonb,
  request_id text check (request_id is null or char_length(request_id) <= 128),
  prev_hash text not null default 'GENESIS',
  entry_hash text not null check (entry_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now()
);

create index if not exists idx_admin_audit_logs_created
  on public.admin_audit_logs (created_at desc);
create index if not exists idx_admin_audit_logs_actor
  on public.admin_audit_logs (actor_id, created_at desc);
create index if not exists idx_admin_audit_logs_action
  on public.admin_audit_logs (action, created_at desc);

create or replace function public.admin_audit_logs_immutable()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  raise exception 'admin_audit_logs is append-only; updates and deletes are forbidden'
    using errcode = '42501';
end;
$$;

drop trigger if exists trg_admin_audit_logs_no_update on public.admin_audit_logs;
create trigger trg_admin_audit_logs_no_update
  before update or delete on public.admin_audit_logs
  for each row execute function public.admin_audit_logs_immutable();

-- 3. Centralized Errors & Incidents (Grouped by Fingerprint)
create table if not exists public.admin_incidents (
  id uuid primary key default gen_random_uuid(),
  fingerprint text not null unique check (char_length(fingerprint) between 8 and 128),
  title text not null check (char_length(title) between 1 and 200),
  severity text not null default 'medium' check (severity in ('low', 'medium', 'high', 'critical')),
  category text not null default 'backend'
    check (category in ('frontend', 'backend', 'api', 'database', 'ai', 'mcp', 'plugin', 'security', 'auth')),
  status text not null default 'open'
    check (status in ('open', 'investigating', 'resolved', 'reopened')),
  error_code text check (error_code is null or char_length(error_code) <= 80),
  error_message text not null check (char_length(error_message) <= 600),
  stack_trace text check (stack_trace is null or char_length(stack_trace) <= 4000),
  component text check (component is null or char_length(component) <= 120),
  app_version text check (app_version is null or char_length(app_version) <= 48),
  commit_sha text check (commit_sha is null or char_length(commit_sha) <= 64),
  request_id text check (request_id is null or char_length(request_id) <= 128),
  trace_json jsonb not null default '[]'::jsonb,
  root_cause_analysis text check (root_cause_analysis is null or char_length(root_cause_analysis) <= 2000),
  suggested_fix text check (suggested_fix is null or char_length(suggested_fix) <= 2000),
  occurrences integer not null default 1 check (occurrences >= 1),
  resolution_note text check (resolution_note is null or char_length(resolution_note) <= 1000),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

create index if not exists idx_admin_incidents_status_last_seen
  on public.admin_incidents (status, last_seen_at desc);
create index if not exists idx_admin_incidents_severity
  on public.admin_incidents (severity, last_seen_at desc);
create index if not exists idx_admin_incidents_category
  on public.admin_incidents (category, last_seen_at desc);
create index if not exists idx_admin_incidents_version
  on public.admin_incidents (app_version, last_seen_at desc);

-- 4. Universal Model-Agnostic AI Provider & Model Registry
create table if not exists public.admin_provider_registry (
  id text primary key check (id ~ '^[a-z0-9][a-z0-9_-]{1,63}$'),
  label text not null check (char_length(label) between 1 and 120),
  provider_type text not null default 'openai-compatible'
    check (provider_type in ('cloudflare-workers-ai', 'openai-compatible', 'anthropic', 'google', 'custom')),
  base_url text check (base_url is null or char_length(base_url) <= 400),
  enabled boolean not null default false,
  is_free boolean not null default false,
  paid_enabled boolean not null default false,
  default_model text check (default_model is null or char_length(default_model) <= 200),
  routing_policy text not null default 'auto' check (routing_policy in ('auto', 'free_only', 'manual', 'disabled')),
  fallback_order integer not null default 100 check (fallback_order between 0 and 9999),
  credential_env_key text check (credential_env_key is null or char_length(credential_env_key) <= 100),
  masked_secret text check (masked_secret is null or char_length(masked_secret) <= 32),
  encrypted_secret text,
  health_status text not null default 'unknown'
    check (health_status in ('unknown', 'healthy', 'degraded', 'offline', 'unconfigured')),
  last_checked_at timestamptz,
  last_error text check (last_error is null or char_length(last_error) <= 400),
  capabilities_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.admin_models (
  id text primary key check (char_length(id) between 2 and 200),
  provider_id text not null references public.admin_provider_registry(id) on delete cascade,
  label text not null check (char_length(label) between 1 and 160),
  enabled boolean not null default false,
  is_free boolean not null default false,
  is_default boolean not null default false,
  context_limit integer not null default 0 check (context_limit >= 0),
  capabilities_json jsonb not null default '{}'::jsonb,
  pricing_json jsonb not null default '{}'::jsonb,
  status text not null default 'available'
    check (status in ('available', 'disabled', 'degraded', 'unavailable', 'deprecated')),
  updated_at timestamptz not null default now()
);

create index if not exists idx_admin_models_provider
  on public.admin_models (provider_id, enabled);

-- 5. Financial Management & Atomic INR Budget Enforcement
create table if not exists public.admin_budget_config (
  singleton boolean primary key default true check (singleton),
  paid_inference_enabled boolean not null default false,
  emergency_kill_switch boolean not null default false,
  inr_exchange_rate numeric(12, 4) not null default 84.5000 check (inr_exchange_rate > 0 and inr_exchange_rate <= 500),
  daily_limit_inr numeric(12, 2) not null default 0 check (daily_limit_inr >= 0),
  weekly_limit_inr numeric(12, 2) not null default 0 check (weekly_limit_inr >= 0),
  monthly_limit_inr numeric(12, 2) not null default 0 check (monthly_limit_inr >= 0),
  alert_threshold_pct integer not null default 80 check (alert_threshold_pct between 10 and 100),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

insert into public.admin_budget_config (singleton)
values (true)
on conflict (singleton) do nothing;

create table if not exists public.admin_spend_ledger (
  id uuid primary key default gen_random_uuid(),
  idempotency_key text not null unique check (char_length(idempotency_key) between 4 and 160),
  user_id uuid references auth.users(id) on delete set null,
  request_id text check (request_id is null or char_length(request_id) <= 128),
  provider_id text not null check (char_length(provider_id) between 1 and 80),
  model_id text not null check (char_length(model_id) between 1 and 200),
  state text not null check (state in ('estimated', 'reserved', 'confirmed', 'released')),
  amount_inr numeric(14, 4) not null check (amount_inr >= 0),
  input_tokens integer check (input_tokens is null or input_tokens >= 0),
  output_tokens integer check (output_tokens is null or output_tokens >= 0),
  source text not null default 'estimated' check (source in ('provider', 'estimated', 'manual')),
  note text check (note is null or char_length(note) <= 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_admin_spend_ledger_created_state
  on public.admin_spend_ledger (created_at desc, state);
create index if not exists idx_admin_spend_ledger_user
  on public.admin_spend_ledger (user_id, created_at desc);
create index if not exists idx_admin_spend_ledger_provider
  on public.admin_spend_ledger (provider_id, model_id, created_at desc);

-- 6. Per-User Controls & Suspension
create table if not exists public.admin_user_controls (
  user_id uuid primary key references auth.users(id) on delete cascade,
  suspended boolean not null default false,
  suspended_reason text check (suspended_reason is null or char_length(suspended_reason) <= 400),
  suspended_at timestamptz,
  suspended_by uuid references auth.users(id) on delete set null,
  daily_limit_override integer check (daily_limit_override is null or daily_limit_override between 0 and 10000),
  concurrent_limit_override integer check (concurrent_limit_override is null or concurrent_limit_override between 1 and 16),
  monthly_budget_inr_override numeric(12, 2) check (monthly_budget_inr_override is null or monthly_budget_inr_override >= 0),
  notes text check (notes is null or char_length(notes) <= 500),
  updated_at timestamptz not null default now()
);

-- 7. Security Events & Application-Level Access Restrictions
create table if not exists public.admin_security_events (
  id uuid primary key default gen_random_uuid(),
  event_type text not null check (char_length(event_type) between 1 and 80),
  severity text not null default 'medium' check (severity in ('low', 'medium', 'high', 'critical')),
  source_ip text check (source_ip is null or char_length(source_ip) <= 64),
  user_id uuid references auth.users(id) on delete set null,
  request_id text check (request_id is null or char_length(request_id) <= 128),
  path text check (path is null or char_length(path) <= 200),
  detail text not null check (char_length(detail) <= 500),
  metadata_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_admin_security_events_created
  on public.admin_security_events (created_at desc);
create index if not exists idx_admin_security_events_severity
  on public.admin_security_events (severity, created_at desc);
create index if not exists idx_admin_security_events_type
  on public.admin_security_events (event_type, created_at desc);

create table if not exists public.admin_ip_restrictions (
  id uuid primary key default gen_random_uuid(),
  ip_pattern text not null unique check (char_length(ip_pattern) between 3 and 80),
  action text not null default 'block' check (action in ('block', 'throttle')),
  reason text not null check (char_length(reason) between 1 and 400),
  expires_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

-- 8. Integration Security Override Policies (Kill Compromised MCP/Plugins)
create table if not exists public.admin_integration_policies (
  id text primary key check (char_length(id) between 3 and 160),
  target_type text not null check (target_type in ('mcp', 'plugin')),
  target_key text not null check (char_length(target_key) between 1 and 140),
  blocked boolean not null default false,
  reason text check (reason is null or char_length(reason) <= 400),
  blocked_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

-- 9. Platform Settings, Maintenance Mode & Feature Flags
create table if not exists public.admin_platform_settings (
  singleton boolean primary key default true check (singleton),
  maintenance_mode boolean not null default false,
  maintenance_message text not null default 'Orivelo AI is undergoing scheduled maintenance. Please check back shortly.'
    check (char_length(maintenance_message) <= 400),
  feature_flags_json jsonb not null default '{}'::jsonb,
  admin_subdomain text check (admin_subdomain is null or char_length(admin_subdomain) <= 160),
  mfa_enforced boolean not null default true,
  audit_retention_days integer not null default 90 check (audit_retention_days between 7 and 3650),
  incident_retention_days integer not null default 90 check (incident_retention_days between 7 and 3650),
  auto_routing_enabled boolean not null default true,
  default_model_id text check (default_model_id is null or char_length(default_model_id) <= 200),
  fallback_policy text not null default 'free_only'
    check (fallback_policy in ('free_only', 'strict_primary', 'disabled')),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

insert into public.admin_platform_settings (singleton)
values (true)
on conflict (singleton) do nothing;

-- 10. Deployment History
create table if not exists public.admin_deployments (
  id uuid primary key default gen_random_uuid(),
  version text not null check (char_length(version) between 1 and 48),
  commit_sha text not null check (char_length(commit_sha) between 4 and 64),
  branch text not null default 'main' check (char_length(branch) <= 80),
  environment text not null default 'production' check (char_length(environment) <= 40),
  status text not null default 'deployed'
    check (status in ('pending', 'deployed', 'rollback', 'failed')),
  notes text check (notes is null or char_length(notes) <= 600),
  deployed_by uuid references auth.users(id) on delete set null,
  metadata_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_admin_deployments_created
  on public.admin_deployments (created_at desc);

-- Lock down ALL admin tables strictly to service_role (RLS enabled, no public/anon/auth policies).
do $$
declare
  t text;
begin
  foreach t in array array[
    'admin_roles',
    'admin_audit_logs',
    'admin_incidents',
    'admin_provider_registry',
    'admin_models',
    'admin_budget_config',
    'admin_spend_ledger',
    'admin_user_controls',
    'admin_security_events',
    'admin_ip_restrictions',
    'admin_integration_policies',
    'admin_platform_settings',
    'admin_deployments'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on table public.%I to service_role', t);
  end loop;
end $$;

-- 11. Deduplicated Incident Upsert RPC
create or replace function public.admin_record_incident(
  p_fingerprint text,
  p_title text,
  p_severity text,
  p_category text,
  p_error_code text,
  p_error_message text,
  p_stack_trace text,
  p_component text,
  p_app_version text,
  p_commit_sha text,
  p_request_id text,
  p_trace_json jsonb,
  p_root_cause_analysis text,
  p_suggested_fix text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.admin_incidents%rowtype;
begin
  insert into public.admin_incidents (
    fingerprint, title, severity, category, status,
    error_code, error_message, stack_trace, component,
    app_version, commit_sha, request_id, trace_json,
    root_cause_analysis, suggested_fix, occurrences,
    first_seen_at, last_seen_at, updated_at
  )
  values (
    left(p_fingerprint, 128),
    left(coalesce(nullif(p_title, ''), 'Unhandled error'), 200),
    case when p_severity in ('low', 'medium', 'high', 'critical') then p_severity else 'medium' end,
    case when p_category in ('frontend', 'backend', 'api', 'database', 'ai', 'mcp', 'plugin', 'security', 'auth') then p_category else 'backend' end,
    'open',
    nullif(left(coalesce(p_error_code, ''), 80), ''),
    left(coalesce(p_error_message, 'Unknown error'), 600),
    nullif(left(coalesce(p_stack_trace, ''), 4000), ''),
    nullif(left(coalesce(p_component, ''), 120), ''),
    nullif(left(coalesce(p_app_version, ''), 48), ''),
    nullif(left(coalesce(p_commit_sha, ''), 64), ''),
    nullif(left(coalesce(p_request_id, ''), 128), ''),
    coalesce(p_trace_json, '[]'::jsonb),
    nullif(left(coalesce(p_root_cause_analysis, ''), 2000), ''),
    nullif(left(coalesce(p_suggested_fix, ''), 2000), ''),
    1,
    now(), now(), now()
  )
  on conflict (fingerprint) do update set
    occurrences = public.admin_incidents.occurrences + 1,
    last_seen_at = now(),
    updated_at = now(),
    status = case
      when public.admin_incidents.status = 'resolved' then 'reopened'
      else public.admin_incidents.status
    end,
    severity = case
      when p_severity = 'critical' then 'critical'
      when p_severity = 'high' and public.admin_incidents.severity not in ('critical') then 'high'
      else public.admin_incidents.severity
    end,
    request_id = coalesce(nullif(left(coalesce(p_request_id, ''), 128), ''), public.admin_incidents.request_id),
    app_version = coalesce(nullif(left(coalesce(p_app_version, ''), 48), ''), public.admin_incidents.app_version),
    commit_sha = coalesce(nullif(left(coalesce(p_commit_sha, ''), 64), ''), public.admin_incidents.commit_sha),
    root_cause_analysis = coalesce(public.admin_incidents.root_cause_analysis, nullif(left(coalesce(p_root_cause_analysis, ''), 2000), '')),
    suggested_fix = coalesce(public.admin_incidents.suggested_fix, nullif(left(coalesce(p_suggested_fix, ''), 2000), ''))
  returning * into v_row;

  return jsonb_build_object(
    'id', v_row.id,
    'fingerprint', v_row.fingerprint,
    'status', v_row.status,
    'occurrences', v_row.occurrences
  );
end;
$$;

-- 12. Atomic Concurrent-Safe INR Budget Reservation RPC
create or replace function public.admin_reserve_budget_inr(
  p_idempotency_key text,
  p_user_id uuid,
  p_request_id text,
  p_provider_id text,
  p_model_id text,
  p_amount_inr numeric,
  p_input_tokens integer default null,
  p_output_tokens integer default null,
  p_source text default 'estimated'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cfg public.admin_budget_config%rowtype;
  v_existing public.admin_spend_ledger%rowtype;
  v_day_spend numeric(14, 4);
  v_week_spend numeric(14, 4);
  v_month_spend numeric(14, 4);
  v_user_month_override numeric(12, 2);
  v_user_month_spend numeric(14, 4);
  v_amount numeric(14, 4) := greatest(0, coalesce(p_amount_inr, 0));
  v_ledger_id uuid;
begin
  -- Serialize budget checks globally inside transaction to prevent concurrent overspend.
  perform pg_advisory_xact_lock(720270101);

  select * into strict v_cfg from public.admin_budget_config where singleton = true for update;

  select * into v_existing from public.admin_spend_ledger where idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object(
      'ok', true,
      'duplicate', true,
      'id', v_existing.id,
      'state', v_existing.state,
      'amountInr', v_existing.amount_inr
    );
  end if;

  if v_cfg.emergency_kill_switch then
    return jsonb_build_object('ok', false, 'reason', 'kill_switch_active');
  end if;

  if not v_cfg.paid_inference_enabled then
    return jsonb_build_object('ok', false, 'reason', 'paid_inference_disabled');
  end if;

  select coalesce(sum(amount_inr), 0) into v_day_spend
  from public.admin_spend_ledger
  where state in ('reserved', 'confirmed')
    and created_at >= date_trunc('day', now() at time zone 'UTC');

  select coalesce(sum(amount_inr), 0) into v_week_spend
  from public.admin_spend_ledger
  where state in ('reserved', 'confirmed')
    and created_at >= now() - interval '7 days';

  select coalesce(sum(amount_inr), 0) into v_month_spend
  from public.admin_spend_ledger
  where state in ('reserved', 'confirmed')
    and created_at >= date_trunc('month', now() at time zone 'UTC');

  if v_cfg.daily_limit_inr > 0 and (v_day_spend + v_amount) > v_cfg.daily_limit_inr then
    return jsonb_build_object('ok', false, 'reason', 'daily_limit_exceeded', 'currentInr', v_day_spend, 'limitInr', v_cfg.daily_limit_inr);
  end if;

  if v_cfg.weekly_limit_inr > 0 and (v_week_spend + v_amount) > v_cfg.weekly_limit_inr then
    return jsonb_build_object('ok', false, 'reason', 'weekly_limit_exceeded', 'currentInr', v_week_spend, 'limitInr', v_cfg.weekly_limit_inr);
  end if;

  if v_cfg.monthly_limit_inr > 0 and (v_month_spend + v_amount) > v_cfg.monthly_limit_inr then
    return jsonb_build_object('ok', false, 'reason', 'monthly_limit_exceeded', 'currentInr', v_month_spend, 'limitInr', v_cfg.monthly_limit_inr);
  end if;

  if p_user_id is not null then
    select monthly_budget_inr_override into v_user_month_override
    from public.admin_user_controls where user_id = p_user_id;

    if v_user_month_override is not null and v_user_month_override > 0 then
      select coalesce(sum(amount_inr), 0) into v_user_month_spend
      from public.admin_spend_ledger
      where user_id = p_user_id
        and state in ('reserved', 'confirmed')
        and created_at >= date_trunc('month', now() at time zone 'UTC');

      if (v_user_month_spend + v_amount) > v_user_month_override then
        return jsonb_build_object('ok', false, 'reason', 'user_budget_exceeded', 'currentInr', v_user_month_spend, 'limitInr', v_user_month_override);
      end if;
    end if;
  end if;

  insert into public.admin_spend_ledger (
    idempotency_key, user_id, request_id, provider_id, model_id,
    state, amount_inr, input_tokens, output_tokens, source
  )
  values (
    p_idempotency_key, p_user_id, p_request_id, left(p_provider_id, 80), left(p_model_id, 200),
    'reserved', v_amount, p_input_tokens, p_output_tokens,
    case when p_source in ('provider', 'estimated', 'manual') then p_source else 'estimated' end
  )
  returning id into v_ledger_id;

  return jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'id', v_ledger_id,
    'state', 'reserved',
    'amountInr', v_amount
  );
end;
$$;

-- 13. Settle or Release Reserved INR Budget RPC
create or replace function public.admin_settle_budget_inr(
  p_ledger_id uuid,
  p_next_state text,
  p_actual_amount_inr numeric default null,
  p_input_tokens integer default null,
  p_output_tokens integer default null,
  p_source text default 'provider'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.admin_spend_ledger%rowtype;
begin
  if p_next_state not in ('confirmed', 'released', 'estimated') then
    return jsonb_build_object('ok', false, 'reason', 'invalid_state');
  end if;

  update public.admin_spend_ledger
  set state = p_next_state,
      amount_inr = case when p_actual_amount_inr is not null then greatest(0, p_actual_amount_inr) else amount_inr end,
      input_tokens = coalesce(p_input_tokens, input_tokens),
      output_tokens = coalesce(p_output_tokens, output_tokens),
      source = case when p_source in ('provider', 'estimated', 'manual') then p_source else source end,
      updated_at = now()
  where id = p_ledger_id
    and state = 'reserved'
  returning * into v_row;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found_or_already_settled');
  end if;

  return jsonb_build_object(
    'ok', true,
    'id', v_row.id,
    'state', v_row.state,
    'amountInr', v_row.amount_inr
  );
end;
$$;

-- 14. Single-Round-Trip Overview Metrics Aggregation RPC (100% real backend data)
create or replace function public.admin_overview_metrics()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_profiles_total bigint := 0;
  v_active_24h bigint := 0;
  v_active_7d bigint := 0;
  v_req_day bigint := 0;
  v_req_week bigint := 0;
  v_req_month bigint := 0;
  v_req_done bigint := 0;
  v_req_failed bigint := 0;
  v_req_cancelled bigint := 0;
  v_req_running bigint := 0;
  v_tokens_in_total bigint := 0;
  v_tokens_out_total bigint := 0;
  v_tokens_24h bigint := 0;
  v_spend_day numeric(14, 4) := 0;
  v_spend_week numeric(14, 4) := 0;
  v_spend_month numeric(14, 4) := 0;
  v_spend_reserved numeric(14, 4) := 0;
  v_spend_estimated numeric(14, 4) := 0;
  v_incidents_open bigint := 0;
  v_incidents_critical bigint := 0;
  v_security_24h bigint := 0;
  v_mcp_total bigint := 0;
  v_mcp_unhealthy bigint := 0;
  v_plugins_total bigint := 0;
  v_budget jsonb;
  v_platform jsonb;
  v_limits jsonb;
  v_daily_series jsonb := '[]'::jsonb;
begin
  select count(*) into v_profiles_total from public.profiles;

  select
    count(distinct user_id) filter (where created_at > now() - interval '24 hours'),
    count(distinct user_id) filter (where created_at > now() - interval '7 days'),
    count(*) filter (where created_at > now() - interval '24 hours'),
    count(*) filter (where created_at > now() - interval '7 days'),
    count(*) filter (where created_at > now() - interval '30 days'),
    count(*) filter (where status = 'done' and created_at > now() - interval '30 days'),
    count(*) filter (where status = 'failed' and created_at > now() - interval '30 days'),
    count(*) filter (where status = 'cancelled' and created_at > now() - interval '30 days'),
    count(*) filter (where status = 'running')
  into
    v_active_24h, v_active_7d, v_req_day, v_req_week, v_req_month,
    v_req_done, v_req_failed, v_req_cancelled, v_req_running
  from public.agent_tasks;

  select
    coalesce(sum(coalesce(input_tokens, 0)), 0),
    coalesce(sum(coalesce(output_tokens, 0)), 0),
    coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)) filter (where created_at > now() - interval '24 hours'), 0)
  into v_tokens_in_total, v_tokens_out_total, v_tokens_24h
  from public.usage_records;

  select
    coalesce(sum(amount_inr) filter (where state = 'confirmed' and created_at >= date_trunc('day', now() at time zone 'UTC')), 0),
    coalesce(sum(amount_inr) filter (where state = 'confirmed' and created_at >= now() - interval '7 days'), 0),
    coalesce(sum(amount_inr) filter (where state = 'confirmed' and created_at >= date_trunc('month', now() at time zone 'UTC')), 0),
    coalesce(sum(amount_inr) filter (where state = 'reserved'), 0),
    coalesce(sum(amount_inr) filter (where state = 'estimated' and created_at >= date_trunc('month', now() at time zone 'UTC')), 0)
  into v_spend_day, v_spend_week, v_spend_month, v_spend_reserved, v_spend_estimated
  from public.admin_spend_ledger;

  select
    count(*) filter (where status in ('open', 'investigating', 'reopened')),
    count(*) filter (where status in ('open', 'investigating', 'reopened') and severity = 'critical')
  into v_incidents_open, v_incidents_critical
  from public.admin_incidents;

  select count(*) into v_security_24h
  from public.admin_security_events
  where created_at > now() - interval '24 hours';

  if to_regclass('public.mcp_servers') is not null then
    select
      count(*),
      count(*) filter (where health_status in ('offline', 'auth_required', 'degraded'))
    into v_mcp_total, v_mcp_unhealthy
    from public.mcp_servers;
  end if;

  if to_regclass('public.user_plugins') is not null then
    select count(*) into v_plugins_total from public.user_plugins;
  end if;

  select coalesce(jsonb_agg(row_data order by day_date), '[]'::jsonb)
  into v_daily_series
  from (
    select
      d.day_date,
      jsonb_build_object(
        'day', to_char(d.day_date, 'YYYY-MM-DD'),
        'requests', coalesce(count(t.id), 0),
        'done', coalesce(count(t.id) filter (where t.status = 'done'), 0),
        'failed', coalesce(count(t.id) filter (where t.status = 'failed'), 0),
        'cancelled', coalesce(count(t.id) filter (where t.status = 'cancelled'), 0)
      ) as row_data
    from generate_series(
      date_trunc('day', now() at time zone 'UTC') - interval '13 days',
      date_trunc('day', now() at time zone 'UTC'),
      interval '1 day'
    ) as d(day_date)
    left join public.agent_tasks t
      on t.created_at >= d.day_date
     and t.created_at < d.day_date + interval '1 day'
    group by d.day_date
  ) series;

  select to_jsonb(b) into v_budget from public.admin_budget_config b where singleton = true;
  select to_jsonb(p) into v_platform from public.admin_platform_settings p where singleton = true;
  select to_jsonb(l) into v_limits from public.usage_limits l where singleton = true;

  return jsonb_build_object(
    'profilesTotal', v_profiles_total,
    'active24h', v_active_24h,
    'active7d', v_active_7d,
    'requests', jsonb_build_object(
      'day', v_req_day,
      'week', v_req_week,
      'month', v_req_month,
      'done', v_req_done,
      'failed', v_req_failed,
      'cancelled', v_req_cancelled,
      'running', v_req_running
    ),
    'tokens', jsonb_build_object(
      'inputTotal', v_tokens_in_total,
      'outputTotal', v_tokens_out_total,
      'total', v_tokens_in_total + v_tokens_out_total,
      'last24h', v_tokens_24h
    ),
    'spendInr', jsonb_build_object(
      'dayConfirmed', v_spend_day,
      'weekConfirmed', v_spend_week,
      'monthConfirmed', v_spend_month,
      'reserved', v_spend_reserved,
      'monthEstimated', v_spend_estimated
    ),
    'incidents', jsonb_build_object(
      'open', v_incidents_open,
      'critical', v_incidents_critical
    ),
    'securityAlerts24h', v_security_24h,
    'integrations', jsonb_build_object(
      'mcpTotal', v_mcp_total,
      'mcpUnhealthy', v_mcp_unhealthy,
      'pluginsTotal', v_plugins_total
    ),
    'budgetConfig', v_budget,
    'platformSettings', v_platform,
    'limits', v_limits,
    'dailySeries', v_daily_series
  );
end;
$$;

-- 15. Bounded Retention Pruning RPC (never touches audit logs!)
create or replace function public.admin_prune_operational_logs(
  p_incident_days integer default 90,
  p_security_days integer default 90
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_inc_days integer := greatest(7, least(3650, coalesce(p_incident_days, 90)));
  v_sec_days integer := greatest(7, least(3650, coalesce(p_security_days, 90)));
  v_deleted_incidents integer := 0;
  v_deleted_security integer := 0;
begin
  delete from public.admin_incidents
  where status = 'resolved'
    and resolved_at is not null
    and resolved_at < now() - make_interval(days => v_inc_days);
  get diagnostics v_deleted_incidents = row_count;

  delete from public.admin_security_events
  where created_at < now() - make_interval(days => v_sec_days);
  get diagnostics v_deleted_security = row_count;

  return jsonb_build_object(
    'deletedResolvedIncidents', v_deleted_incidents,
    'deletedSecurityEvents', v_deleted_security
  );
end;
$$;

-- 16. Usage Breakdown RPC (Per-user, per-provider, per-model, daily/weekly/monthly)
create or replace function public.admin_usage_breakdown(p_days integer default 30)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_days integer := greatest(1, least(365, coalesce(p_days, 30)));
  v_by_provider jsonb := '[]'::jsonb;
  v_by_model jsonb := '[]'::jsonb;
  v_by_user jsonb := '[]'::jsonb;
  v_ledger_summary jsonb := '{}'::jsonb;
begin
  select coalesce(jsonb_agg(x), '[]'::jsonb) into v_by_provider
  from (
    select
      coalesce(provider, 'unlabelled') as provider,
      count(*)::bigint as calls,
      coalesce(sum(coalesce(input_tokens, 0)), 0)::bigint as "inputTokens",
      coalesce(sum(coalesce(output_tokens, 0)), 0)::bigint as "outputTokens"
    from public.usage_records
    where created_at >= now() - make_interval(days => v_days)
    group by coalesce(provider, 'unlabelled')
    order by calls desc
    limit 25
  ) x;

  select coalesce(jsonb_agg(x), '[]'::jsonb) into v_by_model
  from (
    select
      coalesce(model_id, 'unknown') as model,
      coalesce(provider, 'unlabelled') as provider,
      count(*)::bigint as calls,
      coalesce(sum(coalesce(input_tokens, 0)), 0)::bigint as "inputTokens",
      coalesce(sum(coalesce(output_tokens, 0)), 0)::bigint as "outputTokens"
    from public.usage_records
    where created_at >= now() - make_interval(days => v_days)
    group by coalesce(model_id, 'unknown'), coalesce(provider, 'unlabelled')
    order by calls desc
    limit 30
  ) x;

  select coalesce(jsonb_agg(x), '[]'::jsonb) into v_by_user
  from (
    select
      user_id as "userId",
      count(*)::bigint as calls,
      coalesce(sum(coalesce(input_tokens, 0)), 0)::bigint as "inputTokens",
      coalesce(sum(coalesce(output_tokens, 0)), 0)::bigint as "outputTokens"
    from public.usage_records
    where created_at >= now() - make_interval(days => v_days)
    group by user_id
    order by coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)), 0) desc
    limit 50
  ) x;

  select jsonb_build_object(
    'confirmedInr', coalesce(sum(amount_inr) filter (where state = 'confirmed'), 0),
    'reservedInr', coalesce(sum(amount_inr) filter (where state = 'reserved'), 0),
    'estimatedInr', coalesce(sum(amount_inr) filter (where state = 'estimated'), 0),
    'releasedInr', coalesce(sum(amount_inr) filter (where state = 'released'), 0),
    'entries', count(*)::bigint
  ) into v_ledger_summary
  from public.admin_spend_ledger
  where created_at >= now() - make_interval(days => v_days);

  return jsonb_build_object(
    'windowDays', v_days,
    'byProvider', v_by_provider,
    'byModel', v_by_model,
    'byUser', v_by_user,
    'ledger', v_ledger_summary
  );
end;
$$;

-- Restrict ALL admin RPCs strictly to service_role
revoke all on function public.admin_audit_logs_immutable() from public, anon, authenticated;
revoke all on function public.admin_record_incident(text, text, text, text, text, text, text, text, text, text, text, jsonb, text, text) from public, anon, authenticated;
revoke all on function public.admin_reserve_budget_inr(text, uuid, text, text, text, numeric, integer, integer, text) from public, anon, authenticated;
revoke all on function public.admin_settle_budget_inr(uuid, text, numeric, integer, integer, text) from public, anon, authenticated;
revoke all on function public.admin_overview_metrics() from public, anon, authenticated;
revoke all on function public.admin_prune_operational_logs(integer, integer) from public, anon, authenticated;
revoke all on function public.admin_usage_breakdown(integer) from public, anon, authenticated;

grant execute on function public.admin_record_incident(text, text, text, text, text, text, text, text, text, text, text, jsonb, text, text) to service_role;
grant execute on function public.admin_reserve_budget_inr(text, uuid, text, text, text, numeric, integer, integer, text) to service_role;
grant execute on function public.admin_settle_budget_inr(uuid, text, numeric, integer, integer, text) to service_role;
grant execute on function public.admin_overview_metrics() to service_role;
grant execute on function public.admin_prune_operational_logs(integer, integer) to service_role;
grant execute on function public.admin_usage_breakdown(integer) to service_role;

commit;

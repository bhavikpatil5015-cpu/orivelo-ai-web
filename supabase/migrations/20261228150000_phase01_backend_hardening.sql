-- Orivelo AI — Phase 01 Backend Hardening (Additive, Backward-Compatible)
--
-- 1. Partial indexes for web-search quota queries, automation concurrency checks,
--    and unread notification counts.
-- 2. Defense-in-depth column-level SELECT restriction so authenticated JWTs
--    cannot query `public.automations.webhook_token_hash` directly via PostgREST.
--
-- Safe: does not drop tables, alter column types, or delete user data.

begin;

create index if not exists idx_agent_execution_events_tavily_created
  on public.agent_execution_events (created_at desc)
  where label = 'tavily_search';

create index if not exists idx_agent_execution_events_tavily_user_created
  on public.agent_execution_events (user_id, created_at desc)
  where label = 'tavily_search';

do $$
begin
  if exists (
    select 1 from pg_tables
    where schemaname = 'public' and tablename = 'automation_runs'
  ) then
    create index if not exists idx_automation_runs_user_status
      on public.automation_runs (user_id, status);
  end if;

  if exists (
    select 1 from pg_tables
    where schemaname = 'public' and tablename = 'automation_notifications'
  ) then
    create index if not exists idx_automation_notifications_user_unread_only
      on public.automation_notifications (user_id, created_at desc)
      where read_at is null;
  end if;

  if exists (
    select 1 from pg_tables
    where schemaname = 'public' and tablename = 'automations'
  ) then
    revoke select on table public.automations from authenticated;
    grant select (
      id,
      user_id,
      name,
      description,
      instructions,
      template_id,
      status,
      trigger_type,
      schedule_config,
      timezone,
      event_conditions,
      capabilities,
      required_tools,
      target_ref,
      permissions,
      notifications,
      hooks,
      budget,
      webhook_key_version,
      conversation_id,
      next_run_at,
      last_run_at,
      last_status,
      last_error,
      total_runs,
      success_count,
      failure_count,
      consecutive_failures,
      created_at,
      updated_at
    ) on table public.automations to authenticated;
  end if;
end $$;

commit;

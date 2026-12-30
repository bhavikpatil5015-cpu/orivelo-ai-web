-- Orivelo AI — Step 1 Unified Coding Agent: Atomic Operation Receipts & Trusted Execution Isolation
-- Additive, non-destructive, strictly per-user isolated.
-- Apply via Supabase CLI / SQL editor after review. Never grants client write access to trusted evidence.

begin;

create table if not exists public.editor_operation_receipts (
  user_id uuid not null,
  project_id uuid not null,
  run_id text not null check (run_id ~ '^[a-zA-Z0-9._:-]{1,128}$'),
  operation_id text not null check (operation_id ~ '^[a-zA-Z0-9._:-]{1,128}$'),
  input_sha256 text not null check (input_sha256 ~ '^[0-9a-f]{64}$'),
  result jsonb not null check (jsonb_typeof(result) = 'object'),
  created_at timestamptz not null default now(),
  primary key (user_id, project_id, run_id, operation_id),
  foreign key (user_id, project_id) references public.editor_projects(user_id, id) on delete cascade
);

create index if not exists idx_editor_operation_receipts_retention
  on public.editor_operation_receipts (user_id, project_id, created_at desc);

alter table public.editor_operation_receipts enable row level security;
revoke all on public.editor_operation_receipts from public, anon, authenticated;
grant select on public.editor_operation_receipts to service_role;

-- Atomic save with optimistic concurrency + idempotent operation receipt.
-- Locks the project row first (matching `editor_save_file` lock order) to prevent deadlocks and races.
create or replace function public.editor_save_file_once(
  p_project_id uuid,
  p_run_id text,
  p_operation_id text,
  p_path text,
  p_content text,
  p_language text,
  p_expected_revision integer
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_hash text;
  v_receipt public.editor_operation_receipts%rowtype;
  v_result jsonb;
  v_content_hash text;
begin
  if v_uid is null
    or p_run_id is null or p_run_id !~ '^[a-zA-Z0-9._:-]{1,128}$'
    or p_operation_id is null or p_operation_id !~ '^[a-zA-Z0-9._:-]{1,128}$'
    or p_path is null or p_content is null or p_language is null
    or p_expected_revision is null or p_expected_revision < 0 then
    raise exception 'invalid operation' using errcode = '22023';
  end if;

  if octet_length(p_content) > 524288 then
    raise exception 'editor_file_too_large' using errcode = '22023';
  end if;

  perform 1 from public.editor_projects
    where id = p_project_id and user_id = v_uid
    for update;
  if not found then
    raise exception 'editor_project_not_found' using errcode = '42501';
  end if;

  v_hash := encode(
    sha256(convert_to(jsonb_build_array('save', p_path, p_content, p_language, p_expected_revision)::text, 'UTF8')),
    'hex'
  );

  select * into v_receipt
    from public.editor_operation_receipts
    where user_id = v_uid
      and project_id = p_project_id
      and run_id = p_run_id
      and operation_id = p_operation_id;
  if found then
    if v_receipt.input_sha256 <> v_hash then
      raise exception 'operation identity conflict' using errcode = '22023';
    end if;
    return v_receipt.result || '{"replayed":true}'::jsonb;
  end if;

  if (select count(*) from public.editor_operation_receipts where user_id = v_uid and project_id = p_project_id) >= 10000 then
    raise exception 'editor_receipt_limit' using errcode = '54000';
  end if;

  if p_expected_revision = 0 and exists (
    select 1 from public.editor_files
      where user_id = v_uid and project_id = p_project_id and lower(path) = lower(p_path)
  ) then
    raise exception 'editor_revision_conflict' using errcode = '40001';
  end if;

  v_content_hash := encode(sha256(convert_to(p_content, 'UTF8')), 'hex');

  select to_jsonb(s) into v_result
    from public.editor_save_file(
      p_project_id,
      p_path,
      'file',
      p_content,
      p_language,
      v_content_hash,
      nullif(p_expected_revision, 0),
      'Agent operation'
    ) s;
  if v_result is null then
    raise exception 'editor_save_failed';
  end if;

  insert into public.editor_operation_receipts(user_id, project_id, run_id, operation_id, input_sha256, result)
    values (v_uid, p_project_id, p_run_id, p_operation_id, v_hash, v_result);

  return v_result || '{"replayed":false}'::jsonb;
end $$;

revoke all on function public.editor_save_file_once(uuid, text, text, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.editor_save_file_once(uuid, text, text, text, text, text, integer) to authenticated;

-- Atomic rename with idempotent operation receipt.
create or replace function public.editor_rename_file_once(
  p_project_id uuid,
  p_run_id text,
  p_operation_id text,
  p_old_path text,
  p_new_path text
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_hash text;
  v_receipt public.editor_operation_receipts%rowtype;
  v_result jsonb;
begin
  if v_uid is null
    or p_run_id is null or p_run_id !~ '^[a-zA-Z0-9._:-]{1,128}$'
    or p_operation_id is null or p_operation_id !~ '^[a-zA-Z0-9._:-]{1,128}$'
    or p_old_path is null or p_new_path is null then
    raise exception 'invalid operation' using errcode = '22023';
  end if;

  perform 1 from public.editor_projects
    where id = p_project_id and user_id = v_uid
    for update;
  if not found then
    raise exception 'editor_project_not_found' using errcode = '42501';
  end if;

  v_hash := encode(
    sha256(convert_to(jsonb_build_array('rename', p_old_path, p_new_path)::text, 'UTF8')),
    'hex'
  );

  select * into v_receipt
    from public.editor_operation_receipts
    where user_id = v_uid
      and project_id = p_project_id
      and run_id = p_run_id
      and operation_id = p_operation_id;
  if found then
    if v_receipt.input_sha256 <> v_hash then
      raise exception 'operation identity conflict' using errcode = '22023';
    end if;
    return v_receipt.result || '{"replayed":true}'::jsonb;
  end if;

  if (select count(*) from public.editor_operation_receipts where user_id = v_uid and project_id = p_project_id) >= 10000 then
    raise exception 'editor_receipt_limit' using errcode = '54000';
  end if;

  select to_jsonb(s) into v_result
    from public.editor_rename_path(p_project_id, p_old_path, p_new_path) s;
  if v_result is null then
    raise exception 'editor_rename_failed';
  end if;

  insert into public.editor_operation_receipts(user_id, project_id, run_id, operation_id, input_sha256, result)
    values (v_uid, p_project_id, p_run_id, p_operation_id, v_hash, v_result);

  return v_result || '{"replayed":false}'::jsonb;
end $$;

revoke all on function public.editor_rename_file_once(uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.editor_rename_file_once(uuid, text, text, text, text) to authenticated;

-- Safe bounded retention pruning for old receipts (only removes receipts older than p_older_than_days >= 7).
create or replace function public.editor_prune_operation_receipts(
  p_project_id uuid,
  p_older_than_days integer default 30
) returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_deleted integer := 0;
  v_days integer := greatest(7, least(365, coalesce(p_older_than_days, 30)));
begin
  if v_uid is null then
    raise exception 'editor_unauthorized' using errcode = '42501';
  end if;

  perform 1 from public.editor_projects
    where id = p_project_id and user_id = v_uid;
  if not found then
    raise exception 'editor_project_not_found' using errcode = '42501';
  end if;

  delete from public.editor_operation_receipts
    where user_id = v_uid
      and project_id = p_project_id
      and created_at < now() - make_interval(days => v_days);
  get diagnostics v_deleted = row_count;
  return v_deleted;
end $$;

revoke all on function public.editor_prune_operation_receipts(uuid, integer) from public, anon, authenticated;
grant execute on function public.editor_prune_operation_receipts(uuid, integer) to authenticated;

-- Trusted server-verified execution evidence table.
-- Browser endpoints CANNOT write here; all runtime claims without a service-issued row fail closed.
create table if not exists public.editor_trusted_execution (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  project_id uuid not null,
  run_id text check (run_id is null or run_id ~ '^[a-zA-Z0-9._:-]{1,128}$'),
  kind text not null check (kind = 'regression_run'),
  status text not null check (status = 'completed'),
  source text not null default 'server_executor' check (source in ('server_executor', 'ci_verified')),
  step_index integer not null check (step_index >= 0),
  completed_step_ids text[] not null default '{}',
  has_mutations boolean not null default false,
  checkpoint_sha256 text not null check (checkpoint_sha256 ~ '^[0-9a-f]{64}$'),
  checkpoint_json jsonb not null check (jsonb_typeof(checkpoint_json) = 'object'),
  created_at timestamptz not null default now(),
  foreign key (user_id, project_id) references public.editor_projects(user_id, id) on delete cascade
);

create index if not exists idx_editor_trusted_execution_lookup
  on public.editor_trusted_execution (user_id, project_id, id);

create index if not exists idx_editor_trusted_execution_created
  on public.editor_trusted_execution (user_id, project_id, created_at desc);

alter table public.editor_trusted_execution enable row level security;
revoke all on public.editor_trusted_execution from public, anon, authenticated;
grant select on public.editor_trusted_execution to authenticated;
grant select, insert on public.editor_trusted_execution to service_role;

drop policy if exists editor_trusted_execution_read_own on public.editor_trusted_execution;
create policy editor_trusted_execution_read_own on public.editor_trusted_execution
  for select to authenticated using (user_id = (select auth.uid()));

commit;

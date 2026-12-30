-- EXPERIMENT ONLY: apply after review and integration acceptance.
begin;
create table public.editor_operation_receipts (
  user_id uuid not null,
  project_id uuid not null,
  run_id text not null check (char_length(run_id) between 1 and 128),
  operation_id text not null check (char_length(operation_id) between 1 and 128),
  input_sha256 text not null check (input_sha256 ~ '^[0-9a-f]{64}$'),
  result jsonb not null,
  created_at timestamptz not null default now(),
  primary key (user_id, project_id, run_id, operation_id),
  foreign key (user_id, project_id) references public.editor_projects(user_id,id) on delete cascade
);
alter table public.editor_operation_receipts enable row level security;
revoke all on public.editor_operation_receipts from public, anon, authenticated;
-- The authenticated caller can request an atomic save of their own project.
-- Receipts attest to a database mutation, NOT who initiated it or code execution.
create function public.editor_save_file_once(
  p_project_id uuid, p_run_id text, p_operation_id text,
  p_path text, p_content text, p_language text, p_expected_revision integer
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_hash text;
  v_receipt public.editor_operation_receipts%rowtype;
  v_result jsonb;
begin
  if v_uid is null or p_run_id is null or p_operation_id is null
    or char_length(p_run_id) not between 1 and 128 or char_length(p_operation_id) not between 1 and 128
    or p_path is null or p_content is null or p_language is null
    or p_expected_revision is null or p_expected_revision < 0 then
    raise exception 'invalid operation' using errcode='22023';
  end if;
  -- Same project-row lock as the existing save RPC. Receipt and file commit together.
  perform 1 from public.editor_projects where id=p_project_id and user_id=v_uid for update;
  if not found then raise exception 'editor_project_not_found' using errcode='42501'; end if;
  v_hash := encode(sha256(convert_to(jsonb_build_array(p_path,p_content,p_language,p_expected_revision)::text,'UTF8')), 'hex');
  select * into v_receipt from public.editor_operation_receipts
    where user_id=v_uid and project_id=p_project_id and run_id=p_run_id and operation_id=p_operation_id;
  if found then
    if v_receipt.input_sha256 <> v_hash then raise exception 'operation identity conflict' using errcode='22023'; end if;
    return v_receipt.result || '{"replayed":true}'::jsonb;
  end if;
  if (select count(*) from public.editor_operation_receipts where user_id=v_uid and project_id=p_project_id) >= 10000 then
    raise exception 'editor_receipt_limit' using errcode='54000';
  end if;
  if p_expected_revision=0 and exists(select 1 from public.editor_files where user_id=v_uid and project_id=p_project_id and lower(path)=lower(p_path)) then
    raise exception 'editor_revision_conflict' using errcode='40001';
  end if;
  select to_jsonb(s) into v_result from public.editor_save_file(p_project_id,p_path,'file',p_content,p_language,
    encode(sha256(convert_to(p_content,'UTF8')),'hex'),nullif(p_expected_revision,0),'Agent operation') s;
  if v_result is null then raise exception 'editor_save_failed'; end if;
  insert into public.editor_operation_receipts(user_id,project_id,run_id,operation_id,input_sha256,result)
    values(v_uid,p_project_id,p_run_id,p_operation_id,v_hash,v_result);
  return v_result || '{"replayed":false}'::jsonb;
end $$;
revoke all on function public.editor_save_file_once(uuid,text,text,text,text,text,integer) from public, anon, authenticated;
grant execute on function public.editor_save_file_once(uuid,text,text,text,text,text,integer) to authenticated;
-- Trusted execution is a separate namespace. No browser endpoint may write it.
-- No issuer is installed by this migration; all runtime claims fail closed until
-- an independently trusted executor is integrated.
create table public.editor_trusted_execution (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  project_id uuid not null,
  kind text not null check (kind='regression_run'),
  status text not null check (status='completed'),
  step_index integer not null,
  completed_step_ids text[] not null,
  has_mutations boolean not null,
  checkpoint_sha256 text not null,
  checkpoint_json jsonb not null check (jsonb_typeof(checkpoint_json)='object'),
  foreign key (user_id, project_id) references public.editor_projects(user_id,id) on delete cascade
);
alter table public.editor_trusted_execution enable row level security;
revoke all on public.editor_trusted_execution from public, anon, authenticated;
grant select on public.editor_trusted_execution to authenticated;
grant select, insert on public.editor_trusted_execution to service_role;
create policy editor_trusted_execution_read_own on public.editor_trusted_execution
  for select to authenticated using (user_id=(select auth.uid()));
commit;

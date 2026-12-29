-- Orivelo AI — Phase 7.1 Adaptive AI Code Editor Foundation (Additive, Safe)
--
-- Audit note:
--   Legacy `public.studio_projects` stores all files in one JSONB blob and its
--   write RPC (`public.studio_push`) is permanently locked down by
--   `20261228180000_phase04_legacy_rpc_lockdown.sql`. Legacy execution/sandbox
--   tables (`engine_jobs`, `cloud_sandboxes`, `runtime_sessions`, etc.) remain
--   inactive and untouched.
--
-- This additive migration introduces normalized per-user editor tables with:
--   1. Strict per-user RLS (`user_id = (select auth.uid())`) on every table
--   2. Composite FK `(user_id, project_id)` preventing cross-user links
--   3. Strict path, size, and quota CHECK constraints
--   4. Bounded per-file revision history (max 20 snapshots per file)
--   5. Atomic SECURITY INVOKER RPCs (`editor_save_file`, `editor_rename_path`,
--      `editor_delete_path`) using `set search_path = public, pg_temp`

begin;

create table if not exists public.editor_projects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  description text not null default '' check (char_length(description) <= 500),
  default_branch text not null default 'main' check (char_length(btrim(default_branch)) between 1 and 64),
  revision bigint not null default 1 check (revision >= 1),
  metadata jsonb not null default '{}'::jsonb check (
    jsonb_typeof(metadata) = 'object' and octet_length(metadata::text) <= 8192
  ),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, id)
);

create table if not exists public.editor_files (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null,
  user_id uuid not null,
  path text not null check (
    char_length(path) between 1 and 240
    and path !~ '(^|/)(\.{0,2})(/|$)|[:[:cntrl:]]'
    and strpos(path, chr(92)) = 0
    and cardinality(string_to_array(path, '/')) <= 12
  ),
  kind text not null default 'file' check (kind in ('file', 'folder')),
  language text not null default 'plaintext' check (char_length(language) between 1 and 40),
  content text not null default '' check (octet_length(content) <= 524288),
  byte_size integer not null default 0 check (byte_size >= 0 and byte_size <= 524288),
  content_hash text not null default '' check (char_length(content_hash) <= 64),
  revision integer not null default 1 check (revision >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (user_id, project_id) references public.editor_projects(user_id, id) on delete cascade,
  unique (project_id, path),
  unique (user_id, project_id, id),
  constraint editor_files_byte_size_matches check (byte_size = octet_length(content)),
  constraint editor_files_folder_empty check (kind = 'file' or (content = '' and byte_size = 0))
);

create table if not exists public.editor_file_revisions (
  id uuid primary key default gen_random_uuid(),
  file_id uuid not null,
  project_id uuid not null,
  user_id uuid not null,
  revision integer not null check (revision >= 1),
  content text not null check (octet_length(content) <= 524288),
  byte_size integer not null check (byte_size >= 0 and byte_size <= 524288),
  content_hash text not null default '' check (char_length(content_hash) <= 64),
  summary text not null default '' check (char_length(summary) <= 200),
  created_at timestamptz not null default now(),
  foreign key (user_id, project_id) references public.editor_projects(user_id, id) on delete cascade,
  foreign key (user_id, project_id, file_id) references public.editor_files(user_id, project_id, id) on delete cascade,
  constraint editor_file_revisions_byte_size_matches check (byte_size = octet_length(content)),
  constraint editor_file_revisions_file_id_revision_key unique (file_id, revision)
);

-- Indexes for fast incremental per-user lookups and case-insensitive uniqueness
create index if not exists editor_projects_user_updated_idx
  on public.editor_projects (user_id, updated_at desc);

create unique index if not exists editor_files_project_lower_path_idx
  on public.editor_files (project_id, lower(path));

create index if not exists editor_files_user_project_path_idx
  on public.editor_files (user_id, project_id, path);

create index if not exists editor_file_revisions_user_file_rev_idx
  on public.editor_file_revisions (user_id, file_id, revision desc);

-- Strict Row-Level Security
alter table public.editor_projects enable row level security;
alter table public.editor_files enable row level security;
alter table public.editor_file_revisions enable row level security;

revoke all on public.editor_projects from public, anon, authenticated;
revoke all on public.editor_files from public, anon, authenticated;
revoke all on public.editor_file_revisions from public, anon, authenticated;

grant select, insert, update, delete on public.editor_projects to authenticated;
grant select, insert, update, delete on public.editor_files to authenticated;
grant select, insert, delete on public.editor_file_revisions to authenticated;

drop policy if exists editor_projects_select_own on public.editor_projects;
create policy editor_projects_select_own on public.editor_projects
  for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists editor_projects_insert_own on public.editor_projects;
create policy editor_projects_insert_own on public.editor_projects
  for insert to authenticated with check (user_id = (select auth.uid()));
drop policy if exists editor_projects_update_own on public.editor_projects;
create policy editor_projects_update_own on public.editor_projects
  for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
drop policy if exists editor_projects_delete_own on public.editor_projects;
create policy editor_projects_delete_own on public.editor_projects
  for delete to authenticated using (user_id = (select auth.uid()));

drop policy if exists editor_files_select_own on public.editor_files;
create policy editor_files_select_own on public.editor_files
  for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists editor_files_insert_own on public.editor_files;
create policy editor_files_insert_own on public.editor_files
  for insert to authenticated with check (user_id = (select auth.uid()));
drop policy if exists editor_files_update_own on public.editor_files;
create policy editor_files_update_own on public.editor_files
  for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
drop policy if exists editor_files_delete_own on public.editor_files;
create policy editor_files_delete_own on public.editor_files
  for delete to authenticated using (user_id = (select auth.uid()));

drop policy if exists editor_file_revisions_select_own on public.editor_file_revisions;
create policy editor_file_revisions_select_own on public.editor_file_revisions
  for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists editor_file_revisions_insert_own on public.editor_file_revisions;
create policy editor_file_revisions_insert_own on public.editor_file_revisions
  for insert to authenticated with check (user_id = (select auth.uid()));
drop policy if exists editor_file_revisions_delete_own on public.editor_file_revisions;
create policy editor_file_revisions_delete_own on public.editor_file_revisions
  for delete to authenticated using (user_id = (select auth.uid()));

-- Enforce per-user project quota even on direct inserts (max 30 projects)
create or replace function public.editor_enforce_project_quota()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('editor_projects:' || new.user_id::text, 0));
  select count(*) into v_count
  from public.editor_projects p
  where p.user_id = new.user_id;

  if v_count >= 30 then
    raise exception 'editor_project_count_limit' using errcode = '54000';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_editor_projects_quota on public.editor_projects;
create trigger trg_editor_projects_quota
  before insert on public.editor_projects
  for each row execute function public.editor_enforce_project_quota();

-- Enforce per-project file count (500) and byte quota (20 MiB) on ALL inserts & updates
create or replace function public.editor_enforce_file_quota()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_file_count integer;
  v_total_bytes bigint;
  v_first_proj uuid;
  v_second_proj uuid;
begin
  if tg_op = 'UPDATE' and new.user_id <> old.user_id then
    raise exception 'editor_unauthorized' using errcode = '42501';
  end if;

  -- Serialize concurrent writes to the same project (or both projects in deterministic order on move)
  if tg_op = 'UPDATE' and new.project_id <> old.project_id then
    v_first_proj := least(old.project_id, new.project_id);
    v_second_proj := greatest(old.project_id, new.project_id);

    perform 1
    from public.editor_projects p
    where p.id = v_first_proj and p.user_id = new.user_id
    for update;

    if not found then
      raise exception 'editor_project_not_found' using errcode = '42501';
    end if;

    perform 1
    from public.editor_projects p
    where p.id = v_second_proj and p.user_id = new.user_id
    for update;

    if not found then
      raise exception 'editor_project_not_found' using errcode = '42501';
    end if;
  else
    perform 1
    from public.editor_projects p
    where p.id = new.project_id and p.user_id = new.user_id
    for update;

    if not found then
      raise exception 'editor_project_not_found' using errcode = '42501';
    end if;
  end if;

  if tg_op = 'INSERT' then
    select count(*), coalesce(sum(f.byte_size), 0)
      into v_file_count, v_total_bytes
    from public.editor_files f
    where f.project_id = new.project_id and f.user_id = new.user_id;

    if v_file_count >= 500 then
      raise exception 'editor_project_file_limit' using errcode = '54000';
    end if;
    if v_total_bytes + new.byte_size > 20971520 then
      raise exception 'editor_project_size_limit' using errcode = '54000';
    end if;
  elsif tg_op = 'UPDATE' then
    if new.project_id <> old.project_id then
      select count(*), coalesce(sum(f.byte_size), 0)
        into v_file_count, v_total_bytes
      from public.editor_files f
      where f.project_id = new.project_id
        and f.user_id = new.user_id
        and f.id <> old.id;

      if v_file_count >= 500 then
        raise exception 'editor_project_file_limit' using errcode = '54000';
      end if;
      if v_total_bytes + new.byte_size > 20971520 then
        raise exception 'editor_project_size_limit' using errcode = '54000';
      end if;
    elsif new.byte_size > coalesce(old.byte_size, 0) then
      select coalesce(sum(f.byte_size), 0)
        into v_total_bytes
      from public.editor_files f
      where f.project_id = new.project_id
        and f.user_id = new.user_id
        and f.id <> old.id;

      if v_total_bytes + new.byte_size > 20971520 then
        raise exception 'editor_project_size_limit' using errcode = '54000';
      end if;
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_editor_files_quota on public.editor_files;
create trigger trg_editor_files_quota
  before insert or update on public.editor_files
  for each row execute function public.editor_enforce_file_quota();

-- Bound revision history to 20 snapshots per file even on direct inserts
create or replace function public.editor_prune_file_revisions()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  delete from public.editor_file_revisions r
  where r.file_id = new.file_id
    and r.project_id = new.project_id
    and r.user_id = new.user_id
    and r.revision not in (
      select r2.revision from public.editor_file_revisions r2
      where r2.file_id = new.file_id
        and r2.project_id = new.project_id
        and r2.user_id = new.user_id
      order by r2.revision desc
      limit 20
    );
  return new;
end;
$$;

drop trigger if exists trg_editor_file_revisions_prune on public.editor_file_revisions;
create trigger trg_editor_file_revisions_prune
  after insert on public.editor_file_revisions
  for each row execute function public.editor_prune_file_revisions();

-- Atomic file upsert with optimistic concurrency & bounded revision history.
create or replace function public.editor_save_file(
  p_project_id uuid,
  p_path text,
  p_kind text,
  p_content text,
  p_language text,
  p_content_hash text,
  p_expected_revision integer default null,
  p_summary text default ''
) returns table (
  file_id uuid,
  file_revision integer,
  project_revision bigint,
  byte_size integer,
  updated_at timestamptz
)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  v_uid uuid := auth.uid();
  v_existing public.editor_files%rowtype;
  v_project_rev bigint;
  v_file_count integer;
  v_total_bytes bigint;
  v_bytes integer;
  v_clean_content text;
  v_clean_lang text;
  v_clean_hash text;
  v_clean_summary text;
  v_now timestamptz := now();
  v_next_rev integer;
  v_file_id uuid;
begin
  if v_uid is null then
    raise exception 'editor_unauthorized' using errcode = '42501';
  end if;

  if p_kind not in ('file', 'folder') then
    raise exception 'editor_invalid_kind' using errcode = '22023';
  end if;

  if p_path is null or char_length(p_path) not between 1 and 240
     or p_path ~ '(^|/)(\.{0,2})(/|$)|[:[:cntrl:]]'
     or strpos(p_path, chr(92)) > 0
     or cardinality(string_to_array(p_path, '/')) > 12 then
    raise exception 'editor_invalid_path' using errcode = '22023';
  end if;

  v_clean_content := case when p_kind = 'folder' then '' else coalesce(p_content, '') end;
  v_bytes := octet_length(v_clean_content);
  if v_bytes > 524288 then
    raise exception 'editor_file_too_large' using errcode = '22023';
  end if;

  v_clean_lang := left(coalesce(nullif(btrim(p_language), ''), 'plaintext'), 40);
  v_clean_hash := left(coalesce(p_content_hash, ''), 64);
  v_clean_summary := left(coalesce(p_summary, ''), 200);

  select revision into v_project_rev
  from public.editor_projects p
  where p.id = p_project_id and p.user_id = v_uid
  for update;

  if not found then
    raise exception 'editor_project_not_found' using errcode = '42501';
  end if;

  select * into v_existing
  from public.editor_files f
  where f.project_id = p_project_id and f.user_id = v_uid and lower(f.path) = lower(p_path)
  for update;

  if found then
    if p_expected_revision is not null and v_existing.revision <> p_expected_revision then
      raise exception 'editor_revision_conflict' using errcode = '40001';
    end if;

    if v_existing.kind <> p_kind then
      raise exception 'editor_kind_mismatch' using errcode = '22023';
    end if;

    -- Enforce project storage quota on UPDATE as well (prevents grow-in-place bypass)
    select coalesce(sum(f.byte_size), 0)
      into v_total_bytes
    from public.editor_files f
    where f.project_id = p_project_id
      and f.user_id = v_uid
      and f.id <> v_existing.id;

    if v_total_bytes + v_bytes > 20971520 then
      raise exception 'editor_project_size_limit' using errcode = '54000';
    end if;

    -- Save previous version snapshot for files when content actually changed
    if p_kind = 'file' and (v_existing.content is distinct from v_clean_content) then
      insert into public.editor_file_revisions (
        file_id, project_id, user_id, revision, content, byte_size, content_hash, summary
      ) values (
        v_existing.id, p_project_id, v_uid, v_existing.revision,
        v_existing.content, v_existing.byte_size, v_existing.content_hash, v_clean_summary
      ) on conflict on constraint editor_file_revisions_file_id_revision_key do nothing;

      delete from public.editor_file_revisions r
      where r.file_id = v_existing.id
        and r.user_id = v_uid
        and r.revision not in (
          select r2.revision from public.editor_file_revisions r2
          where r2.file_id = v_existing.id and r2.user_id = v_uid
          order by r2.revision desc
          limit 20
        );
    end if;

    v_next_rev := case
      when v_existing.content is distinct from v_clean_content or v_existing.path <> p_path then v_existing.revision + 1
      else v_existing.revision
    end;

    update public.editor_files as f
    set path = p_path,
        language = v_clean_lang,
        content = v_clean_content,
        byte_size = v_bytes,
        content_hash = v_clean_hash,
        revision = v_next_rev,
        updated_at = v_now
    where f.id = v_existing.id and f.user_id = v_uid
    returning f.id into v_file_id;
  else
    if p_expected_revision is not null then
      raise exception 'editor_revision_conflict' using errcode = '40001';
    end if;

    select count(*), coalesce(sum(f.byte_size), 0)
      into v_file_count, v_total_bytes
    from public.editor_files f
    where f.project_id = p_project_id and f.user_id = v_uid;

    if v_file_count >= 500 then
      raise exception 'editor_project_file_limit' using errcode = '54000';
    end if;
    if v_total_bytes + v_bytes > 20971520 then
      raise exception 'editor_project_size_limit' using errcode = '54000';
    end if;

    v_next_rev := 1;
    insert into public.editor_files (
      project_id, user_id, path, kind, language, content, byte_size, content_hash, revision, created_at, updated_at
    ) values (
      p_project_id, v_uid, p_path, p_kind, v_clean_lang, v_clean_content, v_bytes, v_clean_hash, v_next_rev, v_now, v_now
    ) returning id into v_file_id;
  end if;

  update public.editor_projects p
  set revision = p.revision + 1,
      updated_at = v_now
  where p.id = p_project_id and p.user_id = v_uid
  returning p.revision into v_project_rev;

  return query select v_file_id, v_next_rev, v_project_rev, v_bytes, v_now;
end;
$$;

-- Atomic rename/move for a file or folder subtree
create or replace function public.editor_rename_path(
  p_project_id uuid,
  p_old_path text,
  p_new_path text
) returns table (
  moved_count integer,
  project_revision bigint
)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  v_uid uuid := auth.uid();
  v_target public.editor_files%rowtype;
  v_prefix text;
  v_new_prefix text;
  v_moved integer := 0;
  v_project_rev bigint;
  v_conflict boolean := false;
begin
  if v_uid is null then
    raise exception 'editor_unauthorized' using errcode = '42501';
  end if;

  if p_old_path is null or char_length(p_old_path) not between 1 and 240 then
    raise exception 'editor_invalid_path' using errcode = '22023';
  end if;

  if p_new_path is null or char_length(p_new_path) not between 1 and 240
     or p_new_path ~ '(^|/)(\.{0,2})(/|$)|[:[:cntrl:]]'
     or strpos(p_new_path, chr(92)) > 0
     or cardinality(string_to_array(p_new_path, '/')) > 12 then
    raise exception 'editor_invalid_path' using errcode = '22023';
  end if;

  select revision into v_project_rev
  from public.editor_projects p
  where p.id = p_project_id and p.user_id = v_uid
  for update;

  if not found then
    raise exception 'editor_project_not_found' using errcode = '42501';
  end if;

  select * into v_target
  from public.editor_files f
  where f.project_id = p_project_id and f.user_id = v_uid and f.path = p_old_path
  for update;

  if not found then
    raise exception 'editor_path_not_found' using errcode = 'P0002';
  end if;

  if p_old_path = p_new_path then
    return query select 0, v_project_rev;
    return;
  end if;

  if v_target.kind = 'folder' and left(lower(p_new_path), char_length(p_old_path) + 1) = lower(p_old_path || '/') then
    raise exception 'editor_cannot_move_into_self' using errcode = '22023';
  end if;

  v_prefix := p_old_path || '/';
  v_new_prefix := p_new_path || '/';

  -- Check case-insensitive destination collision (excluding self & moving descendants)
  select exists (
    select 1 from public.editor_files f
    where f.project_id = p_project_id and f.user_id = v_uid
      and f.path <> p_old_path
      and left(f.path, char_length(v_prefix)) <> v_prefix
      and (
        lower(f.path) = lower(p_new_path)
        or (v_target.kind = 'folder' and lower(f.path) like lower(v_new_prefix) || '%')
      )
  ) into v_conflict;

  if v_conflict then
    raise exception 'editor_path_conflict' using errcode = '23505';
  end if;

  if v_target.kind = 'folder' then
    update public.editor_files f
    set path = p_new_path || substring(f.path from char_length(p_old_path) + 1),
        revision = f.revision + 1,
        updated_at = now()
    where f.project_id = p_project_id
      and f.user_id = v_uid
      and (f.path = p_old_path or left(f.path, char_length(v_prefix)) = v_prefix);
    get diagnostics v_moved = row_count;
  else
    update public.editor_files f
    set path = p_new_path,
        revision = f.revision + 1,
        updated_at = now()
    where f.id = v_target.id and f.user_id = v_uid;
    v_moved := 1;
  end if;

  update public.editor_projects p
  set revision = p.revision + 1,
      updated_at = now()
  where p.id = p_project_id and p.user_id = v_uid
  returning p.revision into v_project_rev;

  return query select v_moved, v_project_rev;
end;
$$;

-- Atomic delete for a file or folder subtree
create or replace function public.editor_delete_path(
  p_project_id uuid,
  p_path text
) returns table (
  deleted_count integer,
  project_revision bigint
)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  v_uid uuid := auth.uid();
  v_prefix text := p_path || '/';
  v_deleted integer := 0;
  v_project_rev bigint;
begin
  if v_uid is null then
    raise exception 'editor_unauthorized' using errcode = '42501';
  end if;

  select revision into v_project_rev
  from public.editor_projects p
  where p.id = p_project_id and p.user_id = v_uid
  for update;

  if not found then
    raise exception 'editor_project_not_found' using errcode = '42501';
  end if;

  delete from public.editor_files f
  where f.project_id = p_project_id
    and f.user_id = v_uid
    and (f.path = p_path or left(f.path, char_length(v_prefix)) = v_prefix);
  get diagnostics v_deleted = row_count;

  if v_deleted > 0 then
    update public.editor_projects p
    set revision = p.revision + 1,
        updated_at = now()
    where p.id = p_project_id and p.user_id = v_uid
    returning p.revision into v_project_rev;
  end if;

  return query select v_deleted, v_project_rev;
end;
$$;

revoke all on function public.editor_save_file(uuid, text, text, text, text, text, integer, text) from public, anon;
grant execute on function public.editor_save_file(uuid, text, text, text, text, text, integer, text) to authenticated;

revoke all on function public.editor_rename_path(uuid, text, text) from public, anon;
grant execute on function public.editor_rename_path(uuid, text, text) to authenticated;

revoke all on function public.editor_delete_path(uuid, text) from public, anon;
grant execute on function public.editor_delete_path(uuid, text) to authenticated;

commit;

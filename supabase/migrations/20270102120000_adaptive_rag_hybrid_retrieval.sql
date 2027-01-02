-- Additive forward-only migration: Adaptive RAG & Hybrid Retrieval
-- Preserves all existing Admin, MFA, zero-trust, RLS, and task_journal tables.
-- Compatible with BOTH Supabase PostgreSQL (with pgvector) and PGlite (FTS-only fallback).

-- 1. Full-text search column & GIN index on public.user_memories
-- Uses a trigger because array_to_string(tags, ' ') is STABLE (not IMMUTABLE) in PostgreSQL.
alter table public.user_memories
  add column if not exists search_tsv tsvector;

create or replace function public.user_memories_sync_search_tsv()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  new.search_tsv := to_tsvector(
    'simple',
    coalesce(new.content, '') || ' ' || coalesce(array_to_string(new.tags, ' '), '')
  );
  return new;
end;
$$;

drop trigger if exists trg_user_memories_search_tsv on public.user_memories;
create trigger trg_user_memories_search_tsv
  before insert or update of content, tags on public.user_memories
  for each row execute function public.user_memories_sync_search_tsv();

update public.user_memories
set search_tsv = to_tsvector(
  'simple',
  coalesce(content, '') || ' ' || coalesce(array_to_string(tags, ' '), '')
)
where search_tsv is null;

create index if not exists idx_user_memories_search_tsv
  on public.user_memories using gin (search_tsv);

-- 2. Strictly user-isolated RAG chunks table (for long attachments, artifacts & notes)
create table if not exists public.rag_chunks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  source_kind text not null check (source_kind in ('attachment', 'artifact', 'memory', 'note')),
  source_id text not null check (char_length(source_id) between 1 and 128),
  chunk_index integer not null check (chunk_index >= 0 and chunk_index <= 1000),
  heading text check (heading is null or char_length(heading) <= 200),
  content text not null check (char_length(content) between 1 and 8000),
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  metadata_json jsonb not null default '{}'::jsonb,
  search_tsv tsvector generated always as (
    to_tsvector('simple', coalesce(heading, '') || ' ' || coalesce(content, ''))
  ) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, source_kind, source_id, chunk_index)
);

create index if not exists idx_rag_chunks_user_source
  on public.rag_chunks (user_id, source_kind, source_id, chunk_index);

create index if not exists idx_rag_chunks_search_tsv
  on public.rag_chunks using gin (search_tsv);

alter table public.rag_chunks enable row level security;

revoke all on public.rag_chunks from public, anon, authenticated;
grant select on public.rag_chunks to authenticated;
grant select, insert, update, delete on public.rag_chunks to service_role;

drop policy if exists rag_chunks_select_own on public.rag_chunks;
create policy rag_chunks_select_own
  on public.rag_chunks
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- 3. Conditionally align rag_chunks embedding column with existing extensions.vector
--    (created by 20270101090432_semantic_memory_embeddings.sql in schema `extensions`).
--    NOTE: Do NOT add a duplicate `embedding` column to `public.user_memories` —
--    memory embeddings already live in `public.memory_embeddings` (model-agnostic dimensions).
--    Rollback: drop functions hybrid_search_memories_fts, hybrid_search_rag_chunks_fts;
--    drop table public.rag_chunks; drop trigger/function on user_memories; drop column search_tsv.
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'vector') then
    create extension if not exists vector with schema extensions;
    alter table public.rag_chunks add column if not exists embedding extensions.vector(768);
    execute 'create index if not exists idx_rag_chunks_embedding_hnsw on public.rag_chunks using hnsw (embedding extensions.vector_cosine_ops)';
  end if;
exception when others then
  -- Stay functional with FTS-only retrieval if host restricts extension creation.
  raise notice 'pgvector unavailable; proceeding with PostgreSQL FTS hybrid fallback: %', sqlerrm;
end $$;

-- 4. User-isolated FTS / RRF search RPC for memories (service_role only)
create or replace function public.hybrid_search_memories_fts(
  p_user_id uuid,
  p_query text,
  p_limit integer default 12
)
returns table (
  id uuid,
  user_id uuid,
  kind text,
  content text,
  tags text[],
  importance integer,
  source text,
  created_at timestamptz,
  updated_at timestamptz,
  keyword_rank real
)
language sql
stable
security invoker
set search_path = ''
as $$
  with q as (
    select plainto_tsquery('simple', coalesce(p_query, '')) as tsq
  )
  select
    m.id,
    m.user_id,
    m.kind,
    m.content,
    m.tags,
    m.importance,
    m.source,
    m.created_at,
    m.updated_at,
    ts_rank_cd(m.search_tsv, q.tsq) as keyword_rank
  from public.user_memories m
  cross join q
  where m.user_id = p_user_id
    and (
      nullif(btrim(coalesce(p_query, '')), '') is null
      or m.search_tsv @@ q.tsq
    )
  order by
    ts_rank_cd(m.search_tsv, q.tsq) desc,
    m.importance desc,
    m.updated_at desc
  limit greatest(1, least(50, coalesce(p_limit, 12)));
$$;

revoke all on function public.hybrid_search_memories_fts(uuid, text, integer) from public, anon, authenticated;
grant execute on function public.hybrid_search_memories_fts(uuid, text, integer) to service_role;

-- 5. User-isolated FTS search RPC for RAG chunks (service_role only)
create or replace function public.hybrid_search_rag_chunks_fts(
  p_user_id uuid,
  p_query text,
  p_source_kind text default null,
  p_source_id text default null,
  p_limit integer default 12
)
returns table (
  id uuid,
  source_kind text,
  source_id text,
  chunk_index integer,
  heading text,
  content text,
  metadata_json jsonb,
  keyword_rank real
)
language sql
stable
security invoker
set search_path = ''
as $$
  with q as (
    select plainto_tsquery('simple', coalesce(p_query, '')) as tsq
  )
  select
    c.id,
    c.source_kind,
    c.source_id,
    c.chunk_index,
    c.heading,
    c.content,
    c.metadata_json,
    ts_rank_cd(c.search_tsv, q.tsq) as keyword_rank
  from public.rag_chunks c
  cross join q
  where c.user_id = p_user_id
    and (p_source_kind is null or c.source_kind = p_source_kind)
    and (p_source_id is null or c.source_id = p_source_id)
    and (
      nullif(btrim(coalesce(p_query, '')), '') is null
      or c.search_tsv @@ q.tsq
    )
  order by
    ts_rank_cd(c.search_tsv, q.tsq) desc,
    c.chunk_index asc
  limit greatest(1, least(50, coalesce(p_limit, 12)));
$$;

revoke all on function public.hybrid_search_rag_chunks_fts(uuid, text, text, text, integer) from public, anon, authenticated;
grant execute on function public.hybrid_search_rag_chunks_fts(uuid, text, text, text, integer) to service_role;

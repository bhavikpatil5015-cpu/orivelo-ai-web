create extension if not exists vector with schema extensions;
create table if not exists public.memory_embeddings (
  memory_id uuid not null references public.user_memories(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  model_key text not null check (char_length(model_key) between 1 and 200),
  source_updated_at timestamptz not null,
  embedding extensions.vector not null,
  primary key(memory_id, model_key)
);
alter table public.memory_embeddings enable row level security;
revoke all on public.memory_embeddings from public, anon, authenticated;
grant select, insert, update, delete on public.memory_embeddings to service_role;
create index if not exists memory_embeddings_owner_model_idx on public.memory_embeddings(user_id,model_key);
create or replace function public.match_user_memory_embeddings(p_user_id uuid,p_model_key text,p_query extensions.vector,p_limit integer default 12)
returns table(memory_id uuid, similarity double precision)
language sql stable security invoker set search_path = pg_catalog, public, extensions as $$
  select e.memory_id, 1 - (e.embedding operator(extensions.<=>) p_query) as similarity
  from public.memory_embeddings e
  join public.user_memories m on m.id=e.memory_id and m.user_id=e.user_id and m.updated_at=e.source_updated_at
  where e.user_id=p_user_id and e.model_key=p_model_key
    and extensions.vector_dims(e.embedding)=extensions.vector_dims(p_query)
  order by e.embedding operator(extensions.<=>) p_query
  limit greatest(1,least(coalesce(p_limit,12),20))
$$;
revoke all on function public.match_user_memory_embeddings(uuid,text,extensions.vector,integer) from public,anon,authenticated;
grant execute on function public.match_user_memory_embeddings(uuid,text,extensions.vector,integer) to service_role;

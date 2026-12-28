-- Additive, non-destructive migration:
-- Distributed rate limiting across Cloudflare Worker isolates (service_role only).

create table if not exists public.edge_rate_limits (
  bucket_hash text not null,
  window_start timestamptz not null,
  hits integer not null default 1 check (hits > 0),
  expires_at timestamptz not null,
  primary key (bucket_hash, window_start)
);

create index if not exists idx_edge_rate_limits_expires_at
  on public.edge_rate_limits (expires_at);

alter table public.edge_rate_limits enable row level security;
revoke all on table public.edge_rate_limits from public, anon, authenticated;
grant select, insert, update, delete on table public.edge_rate_limits to service_role;

create or replace function public.forge_check_rate_limit(
  p_bucket text,
  p_max_hits integer,
  p_window_seconds integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := now();
  v_window_sec integer := greatest(1, least(3600, coalesce(p_window_seconds, 60)));
  v_max integer := greatest(1, least(10000, coalesce(p_max_hits, 20)));
  v_epoch bigint := floor(extract(epoch from v_now))::bigint;
  v_bucket_start timestamptz := to_timestamp((v_epoch / v_window_sec) * v_window_sec);
  v_expires timestamptz := v_bucket_start + make_interval(secs => v_window_sec);
  v_hits integer;
  v_retry integer;
begin
  if p_bucket is null or length(p_bucket) < 8 or length(p_bucket) > 128 then
    return jsonb_build_object('ok', false, 'retry_after', v_window_sec, 'hits', 0);
  end if;

  -- Opportunistically prune expired windows (~5% of calls) to minimize write overhead.
  if random() < 0.05 then
    delete from public.edge_rate_limits
    where ctid in (
      select ctid from public.edge_rate_limits
      where expires_at < v_now
      limit 64
    );
  end if;

  insert into public.edge_rate_limits (bucket_hash, window_start, hits, expires_at)
  values (p_bucket, v_bucket_start, 1, v_expires)
  on conflict (bucket_hash, window_start)
  do update set hits = public.edge_rate_limits.hits + 1
  returning hits into v_hits;

  if v_hits > v_max then
    v_retry := greatest(1, ceil(extract(epoch from (v_expires - v_now)))::integer);
    return jsonb_build_object('ok', false, 'retry_after', v_retry, 'hits', v_hits);
  end if;

  return jsonb_build_object('ok', true, 'retry_after', 0, 'hits', v_hits);
end;
$$;

revoke all on function public.forge_check_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.forge_check_rate_limit(text, integer, integer) to service_role;

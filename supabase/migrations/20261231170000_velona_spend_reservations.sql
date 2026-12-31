-- Conservative daily spend reservations. No refund on uncertain/failed requests.
CREATE TABLE IF NOT EXISTS public.velona_daily_reservations (
  utc_day date PRIMARY KEY,
  reserved_paise bigint NOT NULL CHECK (reserved_paise >= 0)
);
ALTER TABLE public.velona_daily_reservations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.velona_daily_reservations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.velona_daily_reservations TO service_role;
CREATE OR REPLACE FUNCTION public.reserve_velona_paise(p_paise bigint, p_cap bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE accepted bigint;
BEGIN
  IF p_paise IS NULL OR p_cap IS NULL OR p_paise <= 0 OR p_cap <= 0 OR p_paise > p_cap THEN RETURN false; END IF;
  INSERT INTO public.velona_daily_reservations AS r (utc_day,reserved_paise)
  VALUES ((now() AT TIME ZONE 'UTC')::date,p_paise)
  ON CONFLICT (utc_day) DO UPDATE SET reserved_paise=r.reserved_paise+p_paise
    WHERE r.reserved_paise <= p_cap-p_paise
  RETURNING reserved_paise INTO accepted;
  RETURN accepted IS NOT NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.reserve_velona_paise(bigint,bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_velona_paise(bigint,bigint) TO service_role;

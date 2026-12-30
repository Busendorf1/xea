-- ==============================================================================
-- Migration: Sharded Fallback Traffic Counters (Zero Hot-Row Lock Contention)
-- ------------------------------------------------------------------------------
-- Purpose:
--   When Upstash REST Redis is unavailable or quota-exhausted (e.g. 429/402 /
--   500k Free tier limit), Edge/Web isolates coalesce traffic deltas in-memory
--   and flush bounded micro-batches into sharded additive Postgres tables here.
--
-- Why separate sharded tables (instead of writing directly to traffic_daily_totals):
--   1. Eliminates single-row lock contention during 1B+/viral spikes (64 daily
--      shards, 16 geo shards, randomized server-side per flush batch).
--   2. Preserves exact additive semantics alongside Redis/DB GREATEST() snapshot
--      upserts in upsert_traffic_rollups_batch_atomic (zero overwrite or double-count).
--   3. Strictly service_role-managed with RLS enabled and zero anon/auth access.
-- ==============================================================================

-- 1. Daily fallback shards (64 shards/day -> max ~7,680 rows at 120-day retention)
CREATE TABLE IF NOT EXISTS public.traffic_fallback_daily_shards (
  day_date DATE NOT NULL,
  shard_id SMALLINT NOT NULL CHECK (shard_id >= 0 AND shard_id < 64),
  page_views BIGINT NOT NULL DEFAULT 0 CHECK (page_views >= 0),
  web_views BIGINT NOT NULL DEFAULT 0 CHECK (web_views >= 0),
  ios_views BIGINT NOT NULL DEFAULT 0 CHECK (ios_views >= 0),
  android_views BIGINT NOT NULL DEFAULT 0 CHECK (android_views >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (day_date, shard_id)
);

ALTER TABLE public.traffic_fallback_daily_shards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.traffic_fallback_daily_shards FROM anon, authenticated;
DROP POLICY IF EXISTS service_role_all_traffic_fallback_daily_shards ON public.traffic_fallback_daily_shards;
CREATE POLICY service_role_all_traffic_fallback_daily_shards
  ON public.traffic_fallback_daily_shards FOR ALL
  TO service_role USING (true) WITH CHECK (true);

-- 2. Geo fallback shards (16 shards per day/country/city, capped per flush batch)
CREATE TABLE IF NOT EXISTS public.traffic_fallback_geo_shards (
  day_date DATE NOT NULL,
  country_code TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '',
  shard_id SMALLINT NOT NULL CHECK (shard_id >= 0 AND shard_id < 16),
  visits BIGINT NOT NULL DEFAULT 0 CHECK (visits >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (day_date, country_code, city, shard_id)
);

CREATE INDEX IF NOT EXISTS idx_traffic_fallback_geo_shards_countries_date -- ci:allow-blocking-index (new empty table)
  ON public.traffic_fallback_geo_shards (day_date DESC, country_code)
  INCLUDE (visits)
  WHERE city = '';

CREATE INDEX IF NOT EXISTS idx_traffic_fallback_geo_shards_cities_date -- ci:allow-blocking-index (new empty table)
  ON public.traffic_fallback_geo_shards (day_date DESC, country_code, city)
  INCLUDE (visits)
  WHERE city <> '';

ALTER TABLE public.traffic_fallback_geo_shards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.traffic_fallback_geo_shards FROM anon, authenticated;
DROP POLICY IF EXISTS service_role_all_traffic_fallback_geo_shards ON public.traffic_fallback_geo_shards;
CREATE POLICY service_role_all_traffic_fallback_geo_shards
  ON public.traffic_fallback_geo_shards FOR ALL
  TO service_role USING (true) WITH CHECK (true);

-- 3. Safe JSONB field parsers so one malformed entry never aborts an entire flush batch
CREATE OR REPLACE FUNCTION public.safe_parse_traffic_date(p_raw TEXT)
RETURNS DATE
LANGUAGE plpgsql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_raw IS NULL OR p_raw !~ '^\d{4}-\d{2}-\d{2}$' THEN
    RETURN NULL;
  END IF;
  RETURN p_raw::date;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.safe_parse_traffic_date(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.safe_parse_traffic_date(TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.safe_parse_traffic_delta(p_raw TEXT)
RETURNS BIGINT
LANGUAGE plpgsql
IMMUTABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_raw IS NULL OR p_raw !~ '^\d{1,12}$' THEN
    RETURN 0;
  END IF;
  RETURN LEAST(1000000::bigint, GREATEST(0::bigint, p_raw::bigint));
EXCEPTION WHEN OTHERS THEN
  RETURN 0;
END;
$$;

REVOKE ALL ON FUNCTION public.safe_parse_traffic_delta(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.safe_parse_traffic_delta(TEXT) TO service_role;

-- 4. Set-based, deadlock-free, server-sharded additive batch increment RPC
CREATE OR REPLACE FUNCTION public.increment_traffic_fallback_batch_atomic(
  p_daily_rows JSONB DEFAULT '[]'::jsonb,
  p_geo_rows JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_daily_shard SMALLINT := floor(random() * 64)::smallint;
  v_geo_shard SMALLINT := floor(random() * 16)::smallint;
  v_daily_count INT := 0;
  v_geo_count INT := 0;
BEGIN
  IF jsonb_typeof(p_daily_rows) = 'array' THEN
    WITH parsed_daily AS (
      SELECT
        public.safe_parse_traffic_date(elem->>'day_date') AS day_date,
        public.safe_parse_traffic_delta(elem->>'page_views') AS page_views,
        public.safe_parse_traffic_delta(elem->>'web_views') AS web_views,
        public.safe_parse_traffic_delta(elem->>'ios_views') AS ios_views,
        public.safe_parse_traffic_delta(elem->>'android_views') AS android_views
      FROM (
        SELECT elem
        FROM jsonb_array_elements(p_daily_rows) AS elem
        LIMIT 7
      ) bounded
    ),
    agg_daily AS (
      SELECT
        day_date,
        SUM(page_views)::bigint AS page_views,
        SUM(web_views)::bigint AS web_views,
        SUM(ios_views)::bigint AS ios_views,
        SUM(android_views)::bigint AS android_views
      FROM parsed_daily
      WHERE day_date IS NOT NULL
        AND day_date >= (CURRENT_DATE - 35)
        AND day_date <= (CURRENT_DATE + 1)
      GROUP BY day_date
      HAVING SUM(page_views) > 0
          OR SUM(web_views) > 0
          OR SUM(ios_views) > 0
          OR SUM(android_views) > 0
      ORDER BY day_date ASC
    )
    INSERT INTO public.traffic_fallback_daily_shards (
      day_date, shard_id, page_views, web_views, ios_views, android_views, updated_at
    )
    SELECT
      day_date, v_daily_shard, page_views, web_views, ios_views, android_views, now()
    FROM agg_daily
    ORDER BY day_date ASC
    ON CONFLICT (day_date, shard_id) DO UPDATE
    SET page_views = public.traffic_fallback_daily_shards.page_views + EXCLUDED.page_views,
        web_views = public.traffic_fallback_daily_shards.web_views + EXCLUDED.web_views,
        ios_views = public.traffic_fallback_daily_shards.ios_views + EXCLUDED.ios_views,
        android_views = public.traffic_fallback_daily_shards.android_views + EXCLUDED.android_views,
        updated_at = now();

    GET DIAGNOSTICS v_daily_count = ROW_COUNT;
  END IF;

  IF jsonb_typeof(p_geo_rows) = 'array' THEN
    WITH parsed_geo AS (
      SELECT
        public.safe_parse_traffic_date(elem->>'day_date') AS day_date,
        CASE
          WHEN upper(trim(coalesce(elem->>'country_code', 'XX'))) ~ '^[A-Z]{2}$'
            THEN upper(trim(coalesce(elem->>'country_code', 'XX')))
          ELSE 'XX'
        END AS country_code,
        left(trim(regexp_replace(coalesce(elem->>'city', ''), '[[:cntrl:]|]+', ' ', 'g')), 48) AS city,
        public.safe_parse_traffic_delta(elem->>'visits') AS visits
      FROM (
        SELECT elem
        FROM jsonb_array_elements(p_geo_rows) AS elem
        LIMIT 250
      ) bounded
    ),
    agg_geo AS (
      SELECT
        day_date,
        country_code,
        city,
        SUM(visits)::bigint AS visits
      FROM parsed_geo
      WHERE day_date IS NOT NULL
        AND day_date >= (CURRENT_DATE - 35)
        AND day_date <= (CURRENT_DATE + 1)
        AND visits > 0
      GROUP BY day_date, country_code, city
      ORDER BY day_date ASC, country_code ASC, city ASC
    )
    INSERT INTO public.traffic_fallback_geo_shards (
      day_date, country_code, city, shard_id, visits, updated_at
    )
    SELECT
      day_date, country_code, city, v_geo_shard, visits, now()
    FROM agg_geo
    ORDER BY day_date ASC, country_code ASC, city ASC
    ON CONFLICT (day_date, country_code, city, shard_id) DO UPDATE
    SET visits = public.traffic_fallback_geo_shards.visits + EXCLUDED.visits,
        updated_at = now();

    GET DIAGNOSTICS v_geo_count = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'dailyRows', v_daily_count,
    'geoRows', v_geo_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.increment_traffic_fallback_batch_atomic(JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_traffic_fallback_batch_atomic(JSONB, JSONB) TO service_role;

-- 5. Bounded admin summary reader RPC (single round trip, exact global denominators)
CREATE OR REPLACE FUNCTION public.get_traffic_fallback_summary_atomic(
  p_start_date DATE,
  p_end_date DATE,
  p_limit_countries INT DEFAULT 40,
  p_limit_cities INT DEFAULT 30
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_end DATE := COALESCE(p_end_date, CURRENT_DATE);
  v_start DATE := GREATEST(COALESCE(p_start_date, v_end - 29), v_end - 120);
  v_lim_countries INT := GREATEST(1, LEAST(100, COALESCE(p_limit_countries, 40)));
  v_lim_cities INT := GREATEST(1, LEAST(100, COALESCE(p_limit_cities, 30)));
  v_daily JSONB := '[]'::jsonb;
  v_countries JSONB := '[]'::jsonb;
  v_cities JSONB := '[]'::jsonb;
  v_total_countries BIGINT := 0;
  v_total_cities BIGINT := 0;
BEGIN
  IF v_start > v_end THEN
    RETURN jsonb_build_object(
      'source', 'traffic_fallback_shards',
      'daily', '[]'::jsonb,
      'countries', '[]'::jsonb,
      'cities', '[]'::jsonb,
      'totalCountryVisits', 0,
      'totalCityVisits', 0
    );
  END IF;

  SELECT COALESCE(jsonb_agg(row_to_json(d) ORDER BY d.day_date ASC), '[]'::jsonb)
  INTO v_daily
  FROM (
    SELECT
      day_date::text AS day_date,
      SUM(page_views)::bigint AS page_views,
      SUM(web_views)::bigint AS web_views,
      SUM(ios_views)::bigint AS ios_views,
      SUM(android_views)::bigint AS android_views
    FROM public.traffic_fallback_daily_shards
    WHERE day_date >= v_start AND day_date <= v_end
    GROUP BY day_date
  ) d;

  WITH country_agg AS (
    SELECT
      country_code,
      SUM(visits)::bigint AS visits
    FROM public.traffic_fallback_geo_shards
    WHERE day_date >= v_start
      AND day_date <= v_end
      AND city = ''
    GROUP BY country_code
  )
  SELECT
    COALESCE(SUM(visits), 0)::bigint,
    COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object('country_code', c.country_code, 'visits', c.visits)
        ORDER BY c.visits DESC, c.country_code ASC
      )
      FROM (
        SELECT country_code, visits
        FROM country_agg
        ORDER BY visits DESC, country_code ASC
        LIMIT v_lim_countries
      ) c
    ), '[]'::jsonb)
  INTO v_total_countries, v_countries
  FROM country_agg;

  WITH city_agg AS (
    SELECT
      country_code,
      city,
      SUM(visits)::bigint AS visits
    FROM public.traffic_fallback_geo_shards
    WHERE day_date >= v_start
      AND day_date <= v_end
      AND city <> ''
    GROUP BY country_code, city
  )
  SELECT
    COALESCE(SUM(visits), 0)::bigint,
    COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object('country_code', c.country_code, 'city', c.city, 'visits', c.visits)
        ORDER BY c.visits DESC, c.country_code ASC, c.city ASC
      )
      FROM (
        SELECT country_code, city, visits
        FROM city_agg
        ORDER BY visits DESC, country_code ASC, city ASC
        LIMIT v_lim_cities
      ) c
    ), '[]'::jsonb)
  INTO v_total_cities, v_cities
  FROM city_agg;

  RETURN jsonb_build_object(
    'source', 'traffic_fallback_shards',
    'daily', v_daily,
    'countries', v_countries,
    'cities', v_cities,
    'totalCountryVisits', v_total_countries,
    'totalCityVisits', v_total_cities
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_traffic_fallback_summary_atomic(DATE, DATE, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_traffic_fallback_summary_atomic(DATE, DATE, INT, INT) TO service_role;

-- 6. Bounded retention cleanup for fallback shard tables
CREATE OR REPLACE FUNCTION public.prune_old_traffic_fallback_shards(p_retain_days INT DEFAULT 120)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_cutoff DATE := CURRENT_DATE - GREATEST(30, LEAST(3650, COALESCE(p_retain_days, 120)));
  v_daily_deleted BIGINT := 0;
  v_geo_deleted BIGINT := 0;
BEGIN
  WITH doomed_daily AS (
    SELECT ctid
    FROM public.traffic_fallback_daily_shards
    WHERE day_date < v_cutoff
    LIMIT 5000
  )
  DELETE FROM public.traffic_fallback_daily_shards t
  USING doomed_daily d
  WHERE t.ctid = d.ctid;
  GET DIAGNOSTICS v_daily_deleted = ROW_COUNT;

  WITH doomed_geo AS (
    SELECT ctid
    FROM public.traffic_fallback_geo_shards
    WHERE day_date < v_cutoff
    LIMIT 5000
  )
  DELETE FROM public.traffic_fallback_geo_shards t
  USING doomed_geo d
  WHERE t.ctid = d.ctid;
  GET DIAGNOSTICS v_geo_deleted = ROW_COUNT;

  RETURN jsonb_build_object(
    'success', true,
    'dailyDeleted', v_daily_deleted,
    'geoDeleted', v_geo_deleted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.prune_old_traffic_fallback_shards(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_old_traffic_fallback_shards(INT) TO service_role;

NOTIFY pgrst, 'reload schema';

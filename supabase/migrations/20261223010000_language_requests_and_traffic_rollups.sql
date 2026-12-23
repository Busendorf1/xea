-- Language Request Tracking + Scalable Daily & Geo Traffic Rollups
-- All tables are strictly service_role-managed (RLS enabled, no direct client access).

-- 1. Individual language requests (deduplicated per user & language)
CREATE TABLE IF NOT EXISTS public.language_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_email TEXT NOT NULL,
  language_code TEXT NOT NULL,
  client_type TEXT NOT NULL DEFAULT 'web' CHECK (client_type IN ('web', 'ios', 'android')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_language_requests_email_lang UNIQUE (user_email, language_code)
);

CREATE INDEX IF NOT EXISTS idx_language_requests_lang -- ci:allow-blocking-index (new empty table)
  ON public.language_requests (language_code, created_at DESC);

ALTER TABLE public.language_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.language_requests FROM anon, authenticated;
DROP POLICY IF EXISTS service_role_all_language_requests ON public.language_requests;
CREATE POLICY service_role_all_language_requests
  ON public.language_requests FOR ALL
  TO service_role USING (true) WITH CHECK (true);

-- 2. O(1) aggregate totals per language (~3-13 rows total, instant admin reads)
CREATE TABLE IF NOT EXISTS public.language_request_totals (
  language_code TEXT PRIMARY KEY,
  request_count BIGINT NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.language_request_totals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.language_request_totals FROM anon, authenticated;
DROP POLICY IF EXISTS service_role_all_language_request_totals ON public.language_request_totals;
CREATE POLICY service_role_all_language_request_totals
  ON public.language_request_totals FOR ALL
  TO service_role USING (true) WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.submit_language_request_atomic(
  p_email TEXT,
  p_language_code TEXT,
  p_client_type TEXT DEFAULT 'web'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(coalesce(p_email, '')));
  v_lang TEXT := trim(coalesce(p_language_code, ''));
  v_client TEXT := lower(trim(coalesce(p_client_type, 'web')));
  v_inserted_id UUID;
BEGIN
  IF v_email = '' OR v_lang = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'invalid_input');
  END IF;

  IF v_client NOT IN ('web', 'ios', 'android') THEN
    v_client := 'web';
  END IF;

  INSERT INTO public.language_requests (user_email, language_code, client_type)
  VALUES (v_email, v_lang, v_client)
  ON CONFLICT (user_email, language_code) DO NOTHING
  RETURNING id INTO v_inserted_id;

  IF v_inserted_id IS NOT NULL THEN
    INSERT INTO public.language_request_totals (language_code, request_count, updated_at)
    VALUES (v_lang, 1, now())
    ON CONFLICT (language_code) DO UPDATE
    SET request_count = public.language_request_totals.request_count + 1,
        updated_at = now();

    RETURN jsonb_build_object(
      'success', true,
      'alreadyRequested', false,
      'languageCode', v_lang
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'alreadyRequested', true,
    'languageCode', v_lang
  );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_language_request_atomic(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_language_request_atomic(TEXT, TEXT, TEXT) TO service_role;

-- 3. Daily traffic rollup (1 row per UTC day — 365 rows/year even at 500M users)
CREATE TABLE IF NOT EXISTS public.traffic_daily_totals (
  day_date DATE PRIMARY KEY,
  page_views BIGINT NOT NULL DEFAULT 0 CHECK (page_views >= 0),
  unique_visitors_est BIGINT NOT NULL DEFAULT 0 CHECK (unique_visitors_est >= 0),
  web_views BIGINT NOT NULL DEFAULT 0 CHECK (web_views >= 0),
  ios_views BIGINT NOT NULL DEFAULT 0 CHECK (ios_views >= 0),
  android_views BIGINT NOT NULL DEFAULT 0 CHECK (android_views >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.traffic_daily_totals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.traffic_daily_totals FROM anon, authenticated;
DROP POLICY IF EXISTS service_role_all_traffic_daily_totals ON public.traffic_daily_totals;
CREATE POLICY service_role_all_traffic_daily_totals
  ON public.traffic_daily_totals FOR ALL
  TO service_role USING (true) WITH CHECK (true);

-- 4. Geo traffic rollup (bounded ~200 countries + top cities per day, zero raw IPs / PII)
CREATE TABLE IF NOT EXISTS public.traffic_geo_daily (
  day_date DATE NOT NULL,
  country_code TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '',
  visits BIGINT NOT NULL DEFAULT 0 CHECK (visits >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (day_date, country_code, city)
);

CREATE INDEX IF NOT EXISTS idx_traffic_geo_daily_date_visits -- ci:allow-blocking-index (new empty table)
  ON public.traffic_geo_daily (day_date DESC, visits DESC);

ALTER TABLE public.traffic_geo_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.traffic_geo_daily FROM anon, authenticated;
DROP POLICY IF EXISTS service_role_all_traffic_geo_daily ON public.traffic_geo_daily;
CREATE POLICY service_role_all_traffic_geo_daily
  ON public.traffic_geo_daily FOR ALL
  TO service_role USING (true) WITH CHECK (true);

-- Idempotent absolute-snapshot upsert (GREATEST prevents double-counting across concurrent flushes)
CREATE OR REPLACE FUNCTION public.upsert_traffic_rollups_batch_atomic(
  p_daily_rows JSONB DEFAULT '[]'::jsonb,
  p_geo_rows JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row JSONB;
  v_daily_count INT := 0;
  v_geo_count INT := 0;
BEGIN
  IF jsonb_typeof(p_daily_rows) = 'array' THEN
    FOR v_row IN SELECT * FROM jsonb_array_elements(p_daily_rows) LOOP
      INSERT INTO public.traffic_daily_totals (
        day_date, page_views, unique_visitors_est, web_views, ios_views, android_views, updated_at
      )
      VALUES (
        (v_row->>'day_date')::date,
        GREATEST(0, COALESCE((v_row->>'page_views')::bigint, 0)),
        GREATEST(0, COALESCE((v_row->>'unique_visitors_est')::bigint, 0)),
        GREATEST(0, COALESCE((v_row->>'web_views')::bigint, 0)),
        GREATEST(0, COALESCE((v_row->>'ios_views')::bigint, 0)),
        GREATEST(0, COALESCE((v_row->>'android_views')::bigint, 0)),
        now()
      )
      ON CONFLICT (day_date) DO UPDATE
      SET page_views = GREATEST(public.traffic_daily_totals.page_views, EXCLUDED.page_views),
          unique_visitors_est = GREATEST(public.traffic_daily_totals.unique_visitors_est, EXCLUDED.unique_visitors_est),
          web_views = GREATEST(public.traffic_daily_totals.web_views, EXCLUDED.web_views),
          ios_views = GREATEST(public.traffic_daily_totals.ios_views, EXCLUDED.ios_views),
          android_views = GREATEST(public.traffic_daily_totals.android_views, EXCLUDED.android_views),
          updated_at = now();
      v_daily_count := v_daily_count + 1;
    END LOOP;
  END IF;

  IF jsonb_typeof(p_geo_rows) = 'array' THEN
    FOR v_row IN SELECT * FROM jsonb_array_elements(p_geo_rows) LOOP
      INSERT INTO public.traffic_geo_daily (day_date, country_code, city, visits, updated_at)
      VALUES (
        (v_row->>'day_date')::date,
        upper(left(coalesce(v_row->>'country_code', 'XX'), 8)),
        left(coalesce(v_row->>'city', ''), 64),
        GREATEST(0, COALESCE((v_row->>'visits')::bigint, 0)),
        now()
      )
      ON CONFLICT (day_date, country_code, city) DO UPDATE
      SET visits = GREATEST(public.traffic_geo_daily.visits, EXCLUDED.visits),
          updated_at = now();
      v_geo_count := v_geo_count + 1;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'dailyUpserted', v_daily_count,
    'geoUpserted', v_geo_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_traffic_rollups_batch_atomic(JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_traffic_rollups_batch_atomic(JSONB, JSONB) TO service_role;

-- Retention cleanup for city-level rows (keeps daily country aggregates bounded forever)
CREATE OR REPLACE FUNCTION public.prune_old_traffic_geo_daily(p_retain_days INT DEFAULT 365)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted BIGINT := 0;
BEGIN
  DELETE FROM public.traffic_geo_daily
  WHERE day_date < (CURRENT_DATE - GREATEST(30, p_retain_days))
    AND city <> '';
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.prune_old_traffic_geo_daily(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_old_traffic_geo_daily(INT) TO service_role;

-- ==============================================================================
-- Migration: Server-Side Bucketed Timeseries RPC (Eliminates 20,000-row Node Pull)
-- ------------------------------------------------------------------------------
-- Adds service_role-only RPC get_admin_timeseries_bucketed_atomic() to aggregate
-- payments (user_earnings, user_earnings_single, platform_revenue, payouts) and
-- users (signups, user_growth) directly in Postgres using date_trunc().
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.get_admin_timeseries_bucketed_atomic(
  p_metric TEXT,
  p_start TIMESTAMPTZ,
  p_granularity TEXT DEFAULT 'days',
  p_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_metric TEXT := lower(trim(COALESCE(p_metric, '')));
  v_gran TEXT := lower(trim(COALESCE(p_granularity, 'days')));
  v_trunc TEXT := 'day';
  v_email TEXT := NULLIF(lower(trim(COALESCE(p_email, ''))), '');
  v_buckets JSONB := '[]'::jsonb;
  v_total_users BIGINT := 0;
BEGIN
  IF v_gran IN ('seconds', 'second') THEN
    v_trunc := 'second';
  ELSIF v_gran IN ('minutes', 'minute') THEN
    v_trunc := 'minute';
  ELSIF v_gran IN ('hours', 'hour') THEN
    v_trunc := 'hour';
  ELSIF v_gran IN ('weeks', 'week') THEN
    v_trunc := 'week';
  ELSIF v_gran IN ('months', 'month') THEN
    v_trunc := 'month';
  ELSIF v_gran IN ('years', 'year') THEN
    v_trunc := 'year';
  ELSE
    v_trunc := 'day';
  END IF;

  IF v_metric IN ('user_earnings', 'user_earnings_single', 'platform_revenue', 'payouts') THEN
    WITH scoped AS (
      SELECT
        date_trunc(v_trunc, created_at) AS bucket_ts,
        GREATEST(0, COALESCE(amount, 0))::NUMERIC(18,2) AS amt
      FROM public.payments
      WHERE (p_start IS NULL OR created_at >= p_start)
        AND (
          (v_metric = 'payouts'
            AND type = 'withdrawal'
            AND lower(status) IN ('success', 'completed', 'paid', 'pending', 'processing', 'queued'))
          OR (v_metric <> 'payouts'
            AND type IN ('earning', 'earn', 'ad_earning', 'poll_earning')
            AND lower(status) = 'success')
        )
        AND (
          v_metric <> 'user_earnings_single'
          OR (v_email IS NOT NULL AND lower(trim(user_email)) = v_email)
        )
    ),
    agg AS (
      SELECT
        bucket_ts,
        ROUND(SUM(
          CASE WHEN v_metric = 'platform_revenue' THEN amt * (0.18 / 0.82) ELSE amt END
        ), 2) AS total_val,
        COUNT(*)::BIGINT AS total_cnt
      FROM scoped
      GROUP BY bucket_ts
      ORDER BY bucket_ts ASC
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'bucket', to_char(bucket_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'value', total_val,
      'count', total_cnt
    )), '[]'::jsonb)
    INTO v_buckets
    FROM agg;

    RETURN jsonb_build_object('success', true, 'metric', v_metric, 'buckets', v_buckets);
  END IF;

  IF v_metric IN ('signups', 'user_growth') THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'bucket', to_char(bucket_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'value', cnt,
      'count', cnt
    ) ORDER BY bucket_ts ASC), '[]'::jsonb)
    INTO v_buckets
    FROM (
      SELECT
        date_trunc(v_trunc, created_at) AS bucket_ts,
        COUNT(*)::BIGINT AS cnt
      FROM public.users
      WHERE p_start IS NULL OR created_at >= p_start
      GROUP BY 1
    ) s;

    IF v_metric = 'user_growth' THEN
      -- O(1) pg_class estimate avoids full-table COUNT(*) scans at 500M+ rows
      SELECT GREATEST(0, COALESCE(reltuples, 0)::BIGINT)
      INTO v_total_users
      FROM pg_class
      WHERE oid = 'public.users'::regclass;
    END IF;

    RETURN jsonb_build_object(
      'success', true,
      'metric', v_metric,
      'estimatedTotalUsers', v_total_users,
      'buckets', v_buckets
    );
  END IF;

  RETURN jsonb_build_object('success', false, 'error', 'unsupported_metric');
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_timeseries_bucketed_atomic(TEXT, TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_timeseries_bucketed_atomic(TEXT, TIMESTAMPTZ, TEXT, TEXT) TO service_role;

COMMIT;

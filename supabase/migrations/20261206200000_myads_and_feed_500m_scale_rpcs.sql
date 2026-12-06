-- ==============================================================================
-- Migration: 20261206200000_myads_and_feed_500m_scale_rpcs.sql
-- Purpose:   500M+ Scale Ad Manager (/myAds) & Campaign Analytics RPCs + Indexes
--   1. Covering B-tree indexes on ad_reports, blocked_ads, blocked_advertisers,
--      and completed_ads_ratings for O(log N) Index-Only Scans.
--   2. `get_campaign_moderation_counts(p_ad_ids UUID[])` — aggregates report &
--      dismissal counts per ad inside Postgres via GROUP BY (eliminating 5,000-row
--      raw transfers & truncation on viral campaigns).
--   3. `get_campaign_daily_impression_buckets(p_ad_ids UUID[], p_window_start TIMESTAMPTZ)`
--      — aggregates 14-day UTC daily views per ad inside Postgres using the
--      covering index on ad_impressions (eliminating 5,000-row raw transfers &
--      chart truncation on viral campaigns).
-- ==============================================================================

CREATE INDEX IF NOT EXISTS idx_ad_reports_ad_id
  ON public.ad_reports (ad_id);

CREATE INDEX IF NOT EXISTS idx_blocked_ads_ad_id
  ON public.blocked_ads (ad_id);

CREATE INDEX IF NOT EXISTS idx_blocked_advertisers_adv_email
  ON public.blocked_advertisers (advertiser_email);

CREATE INDEX IF NOT EXISTS idx_completed_ads_ratings_adv_email
  ON public.completed_ads_ratings (advertiser_email);

-- 1. Grouped Report & Dismissal Counts per Campaign (Zero 5,000-row truncation)
CREATE OR REPLACE FUNCTION public.get_campaign_moderation_counts(
  p_ad_ids UUID[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_reports JSONB := '{}'::JSONB;
  v_dismissals JSONB := '{}'::JSONB;
BEGIN
  IF p_ad_ids IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
    RETURN jsonb_build_object('reportsMap', v_reports, 'dismissalsMap', v_dismissals);
  END IF;

  SELECT COALESCE(jsonb_object_agg(ad_id::TEXT, cnt), '{}'::JSONB)
    INTO v_reports
  FROM (
    SELECT ad_id, COUNT(*)::BIGINT AS cnt
    FROM public.ad_reports
    WHERE ad_id = ANY(p_ad_ids)
    GROUP BY ad_id
  ) r;

  SELECT COALESCE(jsonb_object_agg(ad_id::TEXT, cnt), '{}'::JSONB)
    INTO v_dismissals
  FROM (
    SELECT ad_id, COUNT(*)::BIGINT AS cnt
    FROM public.blocked_ads
    WHERE ad_id = ANY(p_ad_ids)
    GROUP BY ad_id
  ) d;

  RETURN jsonb_build_object(
    'reportsMap', v_reports,
    'dismissalsMap', v_dismissals
  );
END;
$$;

-- 2. 14-Day UTC Daily Impression Buckets per Campaign (Zero 5,000-row truncation)
CREATE OR REPLACE FUNCTION public.get_campaign_daily_impression_buckets(
  p_ad_ids UUID[],
  p_window_start TIMESTAMPTZ
)
RETURNS TABLE (
  ad_id UUID,
  day TEXT,
  views BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_ad_ids IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    i.ad_id,
    to_char((i.last_viewed_at AT TIME ZONE 'UTC')::DATE, 'YYYY-MM-DD') AS day,
    COALESCE(SUM(GREATEST(1, COALESCE(i.view_count, 1))), 0)::BIGINT AS views
  FROM public.ad_impressions i
  WHERE i.ad_id = ANY(p_ad_ids)
    AND i.last_viewed_at >= p_window_start
  GROUP BY i.ad_id, (i.last_viewed_at AT TIME ZONE 'UTC')::DATE;
END;
$$;

REVOKE ALL ON FUNCTION public.get_campaign_moderation_counts(UUID[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_campaign_daily_impression_buckets(UUID[], TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_campaign_moderation_counts(UUID[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_campaign_daily_impression_buckets(UUID[], TIMESTAMPTZ) TO service_role;

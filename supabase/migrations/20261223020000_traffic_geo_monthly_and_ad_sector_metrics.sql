-- ==============================================================================
-- Migration: Monthly Geo Traffic Rollup + Active Bidded & Boosted Sector RPC
-- ------------------------------------------------------------------------------
-- 1. Adds public.traffic_geo_monthly for O(1)-bounded 90D geo analytics reads
--    (keeps long-tail city counts exact without scanning 18,000+ daily rows).
-- 2. Adds partial indexes on addsactive/newsactive covering only active bidded
--    and boosted campaigns (excludes completed & admin posts).
-- 3. Adds service_role-only RPC get_active_bid_boost_sector_summary_atomic()
--    returning active counts, amounts, fees (18% gross / 16.2% net / 1.8%
--    affiliate for ads; 100% platform revenue for highlights), overlap, and
--    paginated account breakdown.
-- ==============================================================================

-- Note: Intentionally NOT wrapped in BEGIN;/COMMIT; so CREATE INDEX CONCURRENTLY
--       executes without blocking writes on addsactive/newsactive.

-- 1. Monthly geo traffic rollup (1 row per month x country x city)
CREATE TABLE IF NOT EXISTS public.traffic_geo_monthly (
  month_start DATE NOT NULL,
  country_code TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '',
  visits BIGINT NOT NULL DEFAULT 0 CHECK (visits >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (month_start, country_code, city)
);

CREATE INDEX IF NOT EXISTS idx_traffic_geo_monthly_month_visits -- ci:allow-blocking-index (new empty table)
  ON public.traffic_geo_monthly (month_start DESC, visits DESC);

ALTER TABLE public.traffic_geo_monthly ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.traffic_geo_monthly FROM anon, authenticated;
DROP POLICY IF EXISTS service_role_all_traffic_geo_monthly ON public.traffic_geo_monthly;
CREATE POLICY service_role_all_traffic_geo_monthly
  ON public.traffic_geo_monthly FOR ALL
  TO service_role USING (true) WITH CHECK (true);

-- Idempotent full-month recompute from traffic_geo_daily (zero double-counting)
CREATE OR REPLACE FUNCTION public.refresh_traffic_geo_monthly_atomic(
  p_month_start DATE DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_month_start DATE := date_trunc('month', COALESCE(p_month_start, CURRENT_DATE))::date;
  v_month_end DATE := (v_month_start + INTERVAL '1 month')::date;
  v_upserted INT := 0;
BEGIN
  INSERT INTO public.traffic_geo_monthly (month_start, country_code, city, visits, updated_at)
  SELECT
    v_month_start,
    upper(left(coalesce(country_code, 'XX'), 8)),
    left(coalesce(city, ''), 64),
    GREATEST(0, SUM(visits))::bigint,
    now()
  FROM public.traffic_geo_daily
  WHERE day_date >= v_month_start
    AND day_date < v_month_end
  GROUP BY 2, 3
  ON CONFLICT (month_start, country_code, city) DO UPDATE
  SET visits = EXCLUDED.visits,
      updated_at = now();

  GET DIAGNOSTICS v_upserted = ROW_COUNT;

  RETURN jsonb_build_object(
    'success', true,
    'monthStart', v_month_start,
    'rowsUpserted', v_upserted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_traffic_geo_monthly_atomic(DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_traffic_geo_monthly_atomic(DATE) TO service_role;

-- 2. Partial indexes for active bidded & boosted ad/highlight sector lookups
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_active_bidded_sector
  ON public.addsactive (user_email, bid_price DESC)
  WHERE completed_at IS NULL
    AND COALESCE(is_admin_post, false) = false
    AND (COALESCE(is_bidded, false) = true OR COALESCE(bid_price, 0) > 0);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_active_boosted_sector
  ON public.addsactive (user_email, boosted_amount DESC)
  WHERE completed_at IS NULL
    AND COALESCE(is_admin_post, false) = false
    AND COALESCE(boosted_amount, 0) > 0;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_newsactive_active_bid_boost_sector
  ON public.newsactive (user_email)
  WHERE COALESCE(is_admin_post, false) = false
    AND (
      COALESCE(is_bidded, false) = true
      OR COALESCE(bid_price, 0) > 0
      OR COALESCE(boosted_amount, 0) > 0
    );

-- 3. Service-role-only active bidded & boosted sector analytics RPC
CREATE OR REPLACE FUNCTION public.get_active_bid_boost_sector_summary_atomic(
  p_sector TEXT DEFAULT 'all',
  p_page INT DEFAULT 1,
  p_limit INT DEFAULT 25
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sector TEXT := lower(trim(COALESCE(p_sector, 'all')));
  v_page INT := GREATEST(1, COALESCE(p_page, 1));
  v_limit INT := GREATEST(1, LEAST(100, COALESCE(p_limit, 25)));
  v_offset INT := (v_page - 1) * v_limit;
  v_result JSONB;
BEGIN
  IF v_sector NOT IN ('all', 'bidded', 'boosted', 'both') THEN
    v_sector := 'all';
  END IF;

  WITH active_ads AS (
    SELECT
      lower(trim(COALESCE(user_email, ''))) AS user_email,
      (COALESCE(is_bidded, false) = true OR COALESCE(bid_price, 0) > 0) AS is_bidded,
      (ROUND(GREATEST(0, COALESCE(boosted_amount, 0)), 2) > 0) AS is_boosted,
      ROUND(GREATEST(0, COALESCE(boosted_amount, 0)), 2) AS boosted_amt,
      CASE
        WHEN (GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))) > 0
          THEN ROUND(GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0)), 2)
        ELSE ROUND(GREATEST(0, COALESCE(impressions, 0)) * GREATEST(0, COALESCE(cost_per_impression, 0)), 2)
      END AS total_budget,
      GREATEST(0, COALESCE(impressions, 0))::BIGINT AS target_impressions,
      GREATEST(0, COALESCE(impression_count, 0))::BIGINT AS total_views,
      GREATEST(0, COALESCE(cost_per_impression, 0))::NUMERIC(12,2) AS cpi
    FROM public.addsactive
    WHERE completed_at IS NULL
      AND COALESCE(is_admin_post, false) = false
      AND (
        COALESCE(is_bidded, false) = true
        OR COALESCE(bid_price, 0) > 0
        OR COALESCE(boosted_amount, 0) > 0
      )
  ),
  ads_calc AS (
    SELECT
      user_email,
      is_bidded,
      is_boosted,
      boosted_amt,
      total_budget,
      GREATEST(0::NUMERIC(18,2), ROUND(total_budget - boosted_amt, 2)) AS base_budget,
      CASE
        WHEN total_budget <= 0 THEN 0::NUMERIC(18,2)
        WHEN cpi > 0 THEN LEAST(total_budget, ROUND(total_views * cpi, 2))
        WHEN target_impressions > 0 THEN LEAST(total_budget, ROUND(total_budget * LEAST(1.0, total_views::NUMERIC / target_impressions), 2))
        ELSE 0::NUMERIC(18,2)
      END AS consumed_spend
    FROM active_ads
  ),
  ads_split AS (
    SELECT
      user_email,
      is_bidded,
      is_boosted,
      CASE WHEN is_bidded THEN base_budget ELSE 0::NUMERIC(18,2) END AS bidded_amt,
      CASE
        WHEN is_bidded AND total_budget > 0 THEN ROUND(consumed_spend * (base_budget / total_budget), 2)
        ELSE 0::NUMERIC(18,2)
      END AS bidded_consumed,
      CASE WHEN is_boosted THEN boosted_amt ELSE 0::NUMERIC(18,2) END AS boosted_amt,
      CASE
        WHEN is_boosted AND total_budget > 0 THEN ROUND(consumed_spend * (boosted_amt / total_budget), 2)
        ELSE 0::NUMERIC(18,2)
      END AS boosted_consumed
    FROM ads_calc
  ),
  active_hl AS (
    SELECT
      lower(trim(COALESCE(user_email, ''))) AS user_email,
      (COALESCE(is_bidded, false) = true OR COALESCE(bid_price, 0) > 0) AS is_bidded,
      (ROUND(GREATEST(0, COALESCE(boosted_amount, 0)), 2) > 0) AS is_boosted,
      ROUND(GREATEST(0, COALESCE(boosted_amount, 0)), 2) AS boosted_amt,
      CASE
        WHEN (GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))) > 0
          THEN ROUND(GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0)), 2)
        ELSE ROUND(GREATEST(0, COALESCE(bid_price, 0)) * GREATEST(1, COALESCE(campaign_days, 1)), 2)
      END AS total_spend
    FROM public.newsactive
    WHERE COALESCE(is_admin_post, false) = false
      AND (
        COALESCE(is_bidded, false) = true
        OR COALESCE(bid_price, 0) > 0
        OR COALESCE(boosted_amount, 0) > 0
      )
  ),
  hl_split AS (
    SELECT
      user_email,
      is_bidded,
      is_boosted,
      CASE WHEN is_bidded THEN GREATEST(0::NUMERIC(18,2), ROUND(total_spend - boosted_amt, 2)) ELSE 0::NUMERIC(18,2) END AS bidded_amt,
      CASE WHEN is_boosted THEN boosted_amt ELSE 0::NUMERIC(18,2) END AS boosted_amt
    FROM active_hl
  ),
  ad_summary AS (
    SELECT
      COUNT(*) FILTER (WHERE is_bidded)::INT AS bidded_count,
      ROUND(COALESCE(SUM(bidded_amt), 0), 2) AS bidded_amount,
      ROUND(COALESCE(SUM(bidded_consumed), 0), 2) AS bidded_consumed,
      COUNT(DISTINCT user_email) FILTER (WHERE is_bidded AND user_email <> '')::INT AS bidded_accounts,
      COUNT(*) FILTER (WHERE is_boosted)::INT AS boosted_count,
      ROUND(COALESCE(SUM(boosted_amt), 0), 2) AS boosted_amount,
      ROUND(COALESCE(SUM(boosted_consumed), 0), 2) AS boosted_consumed,
      COUNT(DISTINCT user_email) FILTER (WHERE is_boosted AND user_email <> '')::INT AS boosted_accounts,
      COUNT(*) FILTER (WHERE is_bidded AND is_boosted)::INT AS overlap_ads_count,
      COUNT(DISTINCT user_email) FILTER (WHERE user_email <> '')::INT AS unique_ad_accounts
    FROM ads_split
  ),
  hl_summary AS (
    SELECT
      COUNT(*) FILTER (WHERE is_bidded)::INT AS bidded_count,
      ROUND(COALESCE(SUM(bidded_amt), 0), 2) AS bidded_amount,
      COUNT(DISTINCT user_email) FILTER (WHERE is_bidded AND user_email <> '')::INT AS bidded_accounts,
      COUNT(*) FILTER (WHERE is_boosted)::INT AS boosted_count,
      ROUND(COALESCE(SUM(boosted_amt), 0), 2) AS boosted_amount,
      COUNT(DISTINCT user_email) FILTER (WHERE is_boosted AND user_email <> '')::INT AS boosted_accounts,
      COUNT(*) FILTER (WHERE is_bidded AND is_boosted)::INT AS overlap_hl_count,
      COUNT(DISTINCT user_email) FILTER (WHERE user_email <> '')::INT AS unique_hl_accounts
    FROM hl_split
  ),
  acct_union AS (
    SELECT
      user_email,
      CASE WHEN is_bidded THEN 1 ELSE 0 END AS bid_ads,
      CASE WHEN is_boosted THEN 1 ELSE 0 END AS boost_ads,
      0 AS bid_hl,
      0 AS boost_hl,
      bidded_amt AS ad_bid_amt,
      boosted_amt AS ad_boost_amt,
      0::NUMERIC(18,2) AS hl_bid_amt,
      0::NUMERIC(18,2) AS hl_boost_amt
    FROM ads_split
    WHERE user_email <> ''
    UNION ALL
    SELECT
      user_email,
      0, 0,
      CASE WHEN is_bidded THEN 1 ELSE 0 END,
      CASE WHEN is_boosted THEN 1 ELSE 0 END,
      0::NUMERIC(18,2),
      0::NUMERIC(18,2),
      bidded_amt,
      boosted_amt
    FROM hl_split
    WHERE user_email <> ''
  ),
  acct_agg AS (
    SELECT
      user_email,
      SUM(bid_ads)::INT AS active_bidded_ads_count,
      SUM(boost_ads)::INT AS active_boosted_ads_count,
      SUM(bid_hl)::INT AS active_bidded_hl_count,
      SUM(boost_hl)::INT AS active_boosted_hl_count,
      ROUND(SUM(ad_bid_amt), 2) AS bidded_ad_amount,
      ROUND(SUM(ad_boost_amt), 2) AS boosted_ad_amount,
      ROUND(SUM(hl_bid_amt + hl_boost_amt), 2) AS highlight_amount,
      ROUND(SUM(ad_bid_amt + ad_boost_amt + hl_bid_amt + hl_boost_amt), 2) AS total_sector_amount
    FROM acct_union
    GROUP BY user_email
  ),
  acct_filtered AS (
    SELECT *
    FROM acct_agg
    WHERE CASE
      WHEN v_sector = 'bidded' THEN (active_bidded_ads_count + active_bidded_hl_count) > 0
      WHEN v_sector = 'boosted' THEN (active_boosted_ads_count + active_boosted_hl_count) > 0
      WHEN v_sector = 'both' THEN (active_bidded_ads_count + active_bidded_hl_count) > 0 AND (active_boosted_ads_count + active_boosted_hl_count) > 0
      ELSE true
    END
  ),
  acct_page AS (
    SELECT *, COUNT(*) OVER() AS total_matching
    FROM acct_filtered
    ORDER BY total_sector_amount DESC, user_email ASC
    LIMIT v_limit OFFSET v_offset
  ),
  combined_accounts AS (
    SELECT COUNT(*)::INT AS unique_accounts_combined FROM acct_agg
  )
  SELECT jsonb_build_object(
    'biddedAds', jsonb_build_object(
      'activeCount', a.bidded_count,
      'activeAmount', a.bidded_amount,
      'consumedAmount', a.bidded_consumed,
      'remainingAmount', GREATEST(0, ROUND(a.bidded_amount - a.bidded_consumed, 2)),
      'uniqueAccountsCount', a.bidded_accounts,
      'committedFeesGross18', ROUND(a.bidded_amount * 0.18, 2),
      'committedFeesNet16_2', ROUND(a.bidded_amount * 0.162, 2),
      'committedFeesAffiliate1_8', ROUND(a.bidded_amount * 0.018, 2),
      'consumedFeesGross18', ROUND(a.bidded_consumed * 0.18, 2),
      'consumedFeesNet16_2', ROUND(a.bidded_consumed * 0.162, 2),
      'consumedFeesAffiliate1_8', ROUND(a.bidded_consumed * 0.018, 2)
    ),
    'boostedAds', jsonb_build_object(
      'activeCount', a.boosted_count,
      'activeAmount', a.boosted_amount,
      'consumedAmount', a.boosted_consumed,
      'remainingAmount', GREATEST(0, ROUND(a.boosted_amount - a.boosted_consumed, 2)),
      'uniqueAccountsCount', a.boosted_accounts,
      'committedFeesGross18', ROUND(a.boosted_amount * 0.18, 2),
      'committedFeesNet16_2', ROUND(a.boosted_amount * 0.162, 2),
      'committedFeesAffiliate1_8', ROUND(a.boosted_amount * 0.018, 2),
      'consumedFeesGross18', ROUND(a.boosted_consumed * 0.18, 2),
      'consumedFeesNet16_2', ROUND(a.boosted_consumed * 0.162, 2),
      'consumedFeesAffiliate1_8', ROUND(a.boosted_consumed * 0.018, 2)
    ),
    'highlights', jsonb_build_object(
      'biddedCount', h.bidded_count,
      'biddedAmount', h.bidded_amount,
      'biddedAccountsCount', h.bidded_accounts,
      'boostedCount', h.boosted_count,
      'boostedAmount', h.boosted_amount,
      'boostedAccountsCount', h.boosted_accounts,
      'overlapCount', h.overlap_hl_count,
      'uniqueAccountsCount', h.unique_hl_accounts,
      'platformRevenue100', ROUND(h.bidded_amount + h.boosted_amount, 2)
    ),
    'combined', jsonb_build_object(
      'overlapAdsCount', a.overlap_ads_count,
      'uniqueAdAccountsCount', a.unique_ad_accounts,
      'uniqueAccountsCombined', c.unique_accounts_combined,
      'combinedAdAmount', ROUND(a.bidded_amount + a.boosted_amount, 2),
      'combinedAdConsumedAmount', ROUND(a.bidded_consumed + a.boosted_consumed, 2),
      'combinedAdFeesGross18', ROUND((a.bidded_amount + a.boosted_amount) * 0.18, 2),
      'combinedAdFeesNet16_2', ROUND((a.bidded_amount + a.boosted_amount) * 0.162, 2),
      'combinedAdFeesAffiliate1_8', ROUND((a.bidded_amount + a.boosted_amount) * 0.018, 2),
      'totalPlatformRevenueIncludingHighlights', ROUND(((a.bidded_amount + a.boosted_amount) * 0.18) + h.bidded_amount + h.boosted_amount, 2)
    ),
    'accountsTotal', COALESCE((SELECT MAX(total_matching) FROM acct_page), 0),
    'accounts', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'userEmail', p.user_email,
        'activeBiddedAdsCount', p.active_bidded_ads_count,
        'activeBoostedAdsCount', p.active_boosted_ads_count,
        'activeBiddedHighlightsCount', p.active_bidded_hl_count,
        'activeBoostedHighlightsCount', p.active_boosted_hl_count,
        'biddedAdAmount', p.bidded_ad_amount,
        'boostedAdAmount', p.boosted_ad_amount,
        'highlightAmount', p.highlight_amount,
        'totalSectorAmount', p.total_sector_amount,
        'grossFeesNgn', ROUND(((p.bidded_ad_amount + p.boosted_ad_amount) * 0.18) + p.highlight_amount, 2),
        'netCompanyFeesNgn', ROUND(((p.bidded_ad_amount + p.boosted_ad_amount) * 0.162) + p.highlight_amount, 2),
        'affiliateFeesNgn', ROUND((p.bidded_ad_amount + p.boosted_ad_amount) * 0.018, 2),
        'sectorTag', CASE
          WHEN (p.active_bidded_ads_count + p.active_bidded_hl_count) > 0
            AND (p.active_boosted_ads_count + p.active_boosted_hl_count) > 0 THEN 'both'
          WHEN (p.active_bidded_ads_count + p.active_bidded_hl_count) > 0 THEN 'bidded'
          ELSE 'boosted'
        END
      ) ORDER BY p.total_sector_amount DESC, p.user_email ASC)
      FROM acct_page p
    ), '[]'::jsonb)
  )
  INTO v_result
  FROM ad_summary a, hl_summary h, combined_accounts c;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.get_active_bid_boost_sector_summary_atomic(TEXT, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_bid_boost_sector_summary_atomic(TEXT, INT, INT) TO service_role;

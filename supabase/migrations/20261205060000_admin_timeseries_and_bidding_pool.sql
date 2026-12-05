-- ==============================================================================
-- Migration: 500M+ Time-Series Rollups, Deactivation Events & Bidding Pool
-- Features:
--   1. Bidding Pool & Boosted Pool metrics + Worth-per-Second on summary rollup
--   2. `account_deactivation_events` table for real-time & historical churn charts
--   3. `admin_timeseries_buckets` pre-aggregated table + increment RPC (O(1) charts)
-- ==============================================================================

-- 1. Extend admin_market_summary_rollup with Bidding Pool & Attention Worth rate
ALTER TABLE IF EXISTS public.admin_market_summary_rollup
  ADD COLUMN IF NOT EXISTS ads_bidded_spend NUMERIC(20,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS bidded_ads_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS highlights_bidded_spend NUMERIC(20,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS bidded_highlights_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS active_bidding_pool_worth NUMERIC(20,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_bidding_pool_worth NUMERIC(20,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_boosted_pool_worth NUMERIC(20,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS worth_per_second NUMERIC(20,6) NOT NULL DEFAULT 0;

-- 2. Account Deactivation Events ledger (records every deactivation regardless of wallet balance)
CREATE TABLE IF NOT EXISTS public.account_deactivation_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_pseudonym TEXT,
  forfeited_amount NUMERIC(20,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_account_deactivation_events_created
  ON public.account_deactivation_events (created_at DESC);

ALTER TABLE public.account_deactivation_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.account_deactivation_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.account_deactivation_events TO service_role;

-- 3. Pre-aggregated O(1) time-series bucket rollup table for 500M+ multi-granularity charts
CREATE TABLE IF NOT EXISTS public.admin_timeseries_buckets (
  metric_key TEXT NOT NULL,
  granularity TEXT NOT NULL CHECK (granularity IN ('minute', 'hour', 'day', 'week', 'month', 'year')),
  bucket_start TIMESTAMPTZ NOT NULL,
  value NUMERIC(20,4) NOT NULL DEFAULT 0,
  secondary_value NUMERIC(20,4) NOT NULL DEFAULT 0,
  sample_count BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (metric_key, granularity, bucket_start)
);

CREATE INDEX IF NOT EXISTS idx_admin_timeseries_lookup
  ON public.admin_timeseries_buckets (metric_key, granularity, bucket_start DESC);

ALTER TABLE public.admin_timeseries_buckets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.admin_timeseries_buckets FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.admin_timeseries_buckets TO service_role;

-- 4. Incremental O(1) upsert RPC for background cron / workers
CREATE OR REPLACE FUNCTION public.increment_admin_timeseries_bucket(
  p_metric_key TEXT,
  p_granularity TEXT,
  p_bucket_start TIMESTAMPTZ,
  p_delta NUMERIC,
  p_secondary_delta NUMERIC DEFAULT 0,
  p_sample_delta BIGINT DEFAULT 1
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF trim(COALESCE(p_metric_key, '')) = '' OR p_granularity NOT IN ('minute', 'hour', 'day', 'week', 'month', 'year') THEN
    RETURN;
  END IF;

  INSERT INTO public.admin_timeseries_buckets (
    metric_key, granularity, bucket_start, value, secondary_value, sample_count, updated_at
  ) VALUES (
    trim(p_metric_key),
    p_granularity,
    p_bucket_start,
    COALESCE(p_delta, 0),
    COALESCE(p_secondary_delta, 0),
    COALESCE(p_sample_delta, 1),
    NOW()
  )
  ON CONFLICT (metric_key, granularity, bucket_start) DO UPDATE SET
    value = public.admin_timeseries_buckets.value + EXCLUDED.value,
    secondary_value = public.admin_timeseries_buckets.secondary_value + EXCLUDED.secondary_value,
    sample_count = public.admin_timeseries_buckets.sample_count + EXCLUDED.sample_count,
    updated_at = NOW();
END;
$$;

REVOKE ALL ON FUNCTION public.increment_admin_timeseries_bucket(TEXT, TEXT, TIMESTAMPTZ, NUMERIC, NUMERIC, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_admin_timeseries_bucket(TEXT, TEXT, TIMESTAMPTZ, NUMERIC, NUMERIC, BIGINT) TO service_role;

-- 5. Update refresh_admin_market_rollups() to compute Bidding Pool & Worth per Second
CREATE OR REPLACE FUNCTION public.refresh_admin_market_rollups()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_now TIMESTAMPTZ := NOW();
    v_in_circulation NUMERIC(18,2) := 0;
    v_being_committed NUMERIC(18,2) := 0;
    v_being_consumed NUMERIC(18,2) := 0;
    v_pending_budget NUMERIC(18,2) := 0;
    v_concluded_spend NUMERIC(18,2) := 0;
    v_ads_boosted_spend NUMERIC(18,2) := 0;
    v_ads_bidded_spend NUMERIC(18,2) := 0;
    v_bidded_ads_count INTEGER := 0;
    v_active_bidded_ads_rem NUMERIC(18,2) := 0;
    v_active_highlights_spend NUMERIC(18,2) := 0;
    v_pending_highlights_budget NUMERIC(18,2) := 0;
    v_pending_highlights_count BIGINT := 0;
    v_concluded_highlights_spend NUMERIC(18,2) := 0;
    v_highlights_boosted_spend NUMERIC(18,2) := 0;
    v_highlights_bidded_spend NUMERIC(18,2) := 0;
    v_bidded_highlights_count INTEGER := 0;
    v_highlights_spend NUMERIC(18,2) := 0;
    v_highlights_pay_rev NUMERIC(18,2) := 0;
    v_earn_total NUMERIC(18,2) := 0;
    v_earn_today NUMERIC(18,2) := 0;
    v_earn_7d NUMERIC(18,2) := 0;
    v_earn_30d NUMERIC(18,2) := 0;
    v_paid_withdrawals NUMERIC(18,2) := 0;
    v_pending_withdrawals NUMERIC(18,2) := 0;
    v_affiliate_pool_earned NUMERIC(18,2) := 0;
    v_agent_follower_pool_earned NUMERIC(18,2) := 0;
    v_wallet_balances NUMERIC(18,2) := 0;
    v_forfeited NUMERIC(18,2) := 0;
    v_treasury NUMERIC(18,2) := 0;
    v_active_ads_count BIGINT := 0;
    v_concluded_ads_count BIGINT := 0;
    v_pending_ads_count BIGINT := 0;
    v_active_highlights_count BIGINT := 0;
    v_total_advertisers BIGINT := 0;
    v_active_advertisers BIGINT := 0;
    v_listener_count BIGINT := 0;
    v_unmonetized_platform_earned NUMERIC(18,2) := 0;
    v_unmonetized_views_count BIGINT := 0;
    v_total_attention_seconds BIGINT := 0;
    v_total_paid_views BIGINT := 0;
    v_eff_attention_secs BIGINT := 0;
    v_worth_per_second NUMERIC(20,6) := 0;
BEGIN
    CREATE TEMP TABLE tmp_market_campaigns ON COMMIT DROP AS
    WITH active_norm AS (
        SELECT
            id,
            lower(trim(COALESCE(user_email, ''))) AS user_email,
            CASE
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('business', 'corporate', 'general') THEN 'business'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('creator', 'creators', 'creators_artist', 'creators_and_artist', 'artist') THEN 'creator'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('product', 'product_sales', 'products', 'sales') THEN 'product_sales'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('individual', 'personal') THEN 'individual'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('government', 'gov') THEN 'government'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('politics', 'political') THEN 'politics'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('religion', 'religious') THEN 'religion'
                ELSE COALESCE(NULLIF(lower(trim(ad_type)), ''), 'business')
            END AS category,
            COALESCE(is_admin_post, false) AS is_admin_post,
            (completed_at IS NOT NULL) AS is_concluded,
            (NOT COALESCE(is_admin_post, false) AND (COALESCE(is_bidded, false) OR COALESCE(bid_price, 0) > 0)) AS is_bidded,
            GREATEST(0, COALESCE(impressions, 0))::BIGINT AS target_impressions,
            GREATEST(0, COALESCE(seen, impression_count, 0))::BIGINT AS total_views,
            GREATEST(0, COALESCE(cost_per_impression, impression, 0))::NUMERIC(12,2) AS cpi,
            CASE WHEN COALESCE(is_admin_post, false) THEN 0::NUMERIC(18,2) ELSE ROUND(GREATEST(0, COALESCE(boosted_amount, 0)), 2) END AS boosted_amt,
            (
                COALESCE(clicks_phone, 0) + COALESCE(clicks_whatsapp, 0) + COALESCE(clicks_website, 0)
                + COALESCE(clicks_email, 0) + COALESCE(clicks_product_cta, 0) + COALESCE(clicks_ios, 0)
                + COALESCE(clicks_android, 0) + COALESCE(clicks_watch_now, 0) + COALESCE(clicks_read_more, 0)
                + COALESCE(clicks_poll, 0)
            )::BIGINT AS total_cta_clicks,
            CASE
                WHEN COALESCE(is_admin_post, false) THEN 0::NUMERIC(18,2)
                WHEN (GREATEST(0, COALESCE(total_cost, cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))) > 0
                    THEN ROUND(GREATEST(0, COALESCE(total_cost, cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0)), 2)
                ELSE ROUND(GREATEST(0, COALESCE(impressions, 0)) * GREATEST(0, COALESCE(cost_per_impression, impression, 0)), 2)
            END AS total_budget
        FROM public.addsactive
    ),
    completed_norm AS (
        SELECT
            id,
            lower(trim(COALESCE(user_email, ''))) AS user_email,
            CASE
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('business', 'corporate', 'general') THEN 'business'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('creator', 'creators', 'creators_artist', 'creators_and_artist', 'artist') THEN 'creator'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('product', 'product_sales', 'products', 'sales') THEN 'product_sales'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('individual', 'personal') THEN 'individual'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('government', 'gov') THEN 'government'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('politics', 'political') THEN 'politics'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('religion', 'religious') THEN 'religion'
                ELSE COALESCE(NULLIF(lower(trim(ad_type)), ''), 'business')
            END AS category,
            COALESCE(is_admin_post, false) AS is_admin_post,
            TRUE AS is_concluded,
            (NOT COALESCE(is_admin_post, false) AND (COALESCE(is_bidded, false) OR COALESCE(bid_price, 0) > 0)) AS is_bidded,
            GREATEST(0, COALESCE(impressions, 0))::BIGINT AS target_impressions,
            GREATEST(0, COALESCE(seen, impression_count, 0))::BIGINT AS total_views,
            GREATEST(0, COALESCE(cost_per_impression, 0))::NUMERIC(12,2) AS cpi,
            CASE WHEN COALESCE(is_admin_post, false) THEN 0::NUMERIC(18,2) ELSE ROUND(GREATEST(0, COALESCE(boosted_amount, 0)), 2) END AS boosted_amt,
            (
                COALESCE(clicks_phone, 0) + COALESCE(clicks_whatsapp, 0) + COALESCE(clicks_website, 0)
                + COALESCE(clicks_email, 0) + COALESCE(clicks_product_cta, 0) + COALESCE(clicks_ios, 0)
                + COALESCE(clicks_android, 0) + COALESCE(clicks_watch_now, 0) + COALESCE(clicks_read_more, 0)
                + COALESCE(clicks_poll, 0)
            )::BIGINT AS total_cta_clicks,
            CASE
                WHEN COALESCE(is_admin_post, false) THEN 0::NUMERIC(18,2)
                WHEN (GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))) > 0
                    THEN ROUND(GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0)), 2)
                ELSE ROUND(GREATEST(0, COALESCE(impressions, 0)) * GREATEST(0, COALESCE(cost_per_impression, 0)), 2)
            END AS total_budget
        FROM public.completed_ads c
        WHERE NOT EXISTS (SELECT 1 FROM active_norm a WHERE a.id = c.id)
    ),
    unioned AS (
        SELECT * FROM active_norm
        UNION ALL
        SELECT * FROM completed_norm
    )
    SELECT
        id,
        user_email,
        category,
        is_admin_post,
        is_concluded,
        is_bidded,
        total_views,
        total_cta_clicks,
        cpi,
        boosted_amt,
        total_budget,
        GREATEST(0::NUMERIC(18,2), ROUND(total_budget - boosted_amt, 2)) AS base_budget,
        CASE
            WHEN is_admin_post OR total_budget <= 0 THEN 0::NUMERIC(18,2)
            WHEN is_concluded THEN total_budget
            WHEN cpi > 0 THEN LEAST(total_budget, ROUND(total_views * cpi, 2))
            WHEN target_impressions > 0 THEN LEAST(total_budget, ROUND(total_budget * LEAST(1.0, total_views::NUMERIC / target_impressions), 2))
            ELSE 0::NUMERIC(18,2)
        END AS consumed_spend
    FROM unioned;

    CREATE TEMP TABLE tmp_market_highlights ON COMMIT DROP AS
    SELECT
        COALESCE(is_admin_post, false) AS is_admin_post,
        (NOT COALESCE(is_admin_post, false) AND (COALESCE(is_bidded, false) OR COALESCE(bid_price, 0) > 0)) AS is_bidded,
        GREATEST(0, COALESCE(impression_count, 0))::BIGINT AS views,
        GREATEST(0, COALESCE(total_clicks, 0))::BIGINT AS clicks,
        CASE WHEN COALESCE(is_admin_post, false) THEN 0::NUMERIC(18,2) ELSE ROUND(GREATEST(0, COALESCE(boosted_amount, 0)), 2) END AS boosted_amt,
        CASE
            WHEN COALESCE(is_admin_post, false) THEN 0::NUMERIC(18,2)
            WHEN (GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))) > 0
                THEN ROUND(GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0)), 2)
            ELSE ROUND(GREATEST(0, COALESCE(bid_price, 0)) * GREATEST(1, COALESCE(campaign_days, 1)), 2)
        END AS spend
    FROM public.newsactive;

    DELETE FROM public.admin_category_circulation_rollup;

    INSERT INTO public.admin_category_circulation_rollup (
        category, label, is_highlight_row,
        active_ads_count, concluded_ads_count, pending_ads_count,
        in_circulation, being_spent_committed, being_spent_consumed, spent_so_far,
        total_views, total_cta_clicks, avg_cpi, total_focus_seconds, updated_at
    )
    WITH base_cats(category, label) AS (
        VALUES
            ('individual', 'Individual'),
            ('creator', 'Creators & Artists'),
            ('business', 'Business'),
            ('product_sales', 'Product Sales'),
            ('government', 'Government'),
            ('politics', 'Politics')
    ),
    pending_agg AS (
        SELECT
            CASE
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('business', 'corporate', 'general') THEN 'business'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('creator', 'creators', 'creators_artist', 'creators_and_artist', 'artist') THEN 'creator'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('product', 'product_sales', 'products', 'sales') THEN 'product_sales'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('individual', 'personal') THEN 'individual'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('government', 'gov') THEN 'government'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('politics', 'political') THEN 'politics'
                WHEN lower(trim(COALESCE(ad_type, ''))) IN ('religion', 'religious') THEN 'religion'
                ELSE COALESCE(NULLIF(lower(trim(ad_type)), ''), 'business')
            END AS category,
            COUNT(*) FILTER (WHERE COALESCE(is_admin_post, false) = false) AS pending_count
        FROM public.adds
        GROUP BY 1
    ),
    camp_agg AS (
        SELECT
            category,
            COUNT(*) FILTER (WHERE NOT is_concluded AND NOT is_admin_post) AS active_ads_count,
            COUNT(*) FILTER (WHERE is_concluded AND NOT is_admin_post) AS concluded_ads_count,
            COALESCE(SUM(GREATEST(0, total_budget - consumed_spend)) FILTER (WHERE NOT is_concluded AND NOT is_admin_post), 0) AS in_circulation,
            COALESCE(SUM(total_budget) FILTER (WHERE NOT is_concluded AND NOT is_admin_post), 0) AS being_spent_committed,
            COALESCE(SUM(consumed_spend) FILTER (WHERE NOT is_concluded AND NOT is_admin_post), 0) AS being_spent_consumed,
            COALESCE(SUM(consumed_spend) FILTER (WHERE NOT is_admin_post), 0) AS spent_so_far,
            COALESCE(SUM(total_views) FILTER (WHERE NOT is_admin_post), 0) AS total_views,
            COALESCE(SUM(total_cta_clicks), 0) AS total_cta_clicks,
            COALESCE(ROUND(AVG(cpi) FILTER (WHERE NOT is_admin_post AND cpi > 0), 2), 0) AS avg_cpi
        FROM tmp_market_campaigns
        GROUP BY category
    ),
    all_keys AS (
        SELECT category, label FROM base_cats
        UNION
        SELECT category, initcap(replace(category, '_', ' ')) FROM camp_agg
        UNION
        SELECT category, initcap(replace(category, '_', ' ')) FROM pending_agg
    )
    SELECT
        ak.category,
        COALESCE(bc.label, ak.label),
        FALSE,
        COALESCE(ca.active_ads_count, 0),
        COALESCE(ca.concluded_ads_count, 0),
        COALESCE(pa.pending_count, 0),
        COALESCE(ca.in_circulation, 0),
        COALESCE(ca.being_spent_committed, 0),
        COALESCE(ca.being_spent_consumed, 0),
        COALESCE(ca.spent_so_far, 0),
        COALESCE(ca.total_views, 0),
        COALESCE(ca.total_cta_clicks, 0),
        COALESCE(ca.avg_cpi, 0),
        COALESCE(ca.total_views, 0) * 16,
        v_now
    FROM all_keys ak
    LEFT JOIN base_cats bc ON bc.category = ak.category
    LEFT JOIN camp_agg ca ON ca.category = ak.category
    LEFT JOIN pending_agg pa ON pa.category = ak.category;

    INSERT INTO public.admin_category_circulation_rollup (
        category, label, is_highlight_row,
        active_ads_count, concluded_ads_count, pending_ads_count,
        in_circulation, being_spent_committed, being_spent_consumed, spent_so_far,
        total_views, total_cta_clicks, avg_cpi, total_focus_seconds, updated_at
    )
    SELECT
        'business_highlights',
        'Business Highlights (Boosts)',
        TRUE,
        COUNT(*) FILTER (WHERE NOT is_admin_post),
        0,
        0,
        0,
        COALESCE(SUM(spend) FILTER (WHERE NOT is_admin_post), 0),
        COALESCE(SUM(spend) FILTER (WHERE NOT is_admin_post), 0),
        COALESCE(SUM(spend) FILTER (WHERE NOT is_admin_post), 0),
        COALESCE(SUM(views) FILTER (WHERE NOT is_admin_post), 0),
        COALESCE(SUM(clicks), 0),
        0,
        COALESCE(SUM(views) FILTER (WHERE NOT is_admin_post), 0) * 16,
        v_now
    FROM tmp_market_highlights;

    DELETE FROM public.admin_advertiser_rollup;

    INSERT INTO public.admin_advertiser_rollup (
        user_email,
        active_spend_committed, active_spend_consumed, active_remaining_circulation,
        concluded_spend, total_spend,
        active_ads_count, concluded_ads_count, total_ads_count, is_currently_running,
        total_views, total_cta_clicks, categories, updated_at
    )
    SELECT
        user_email,
        ROUND(COALESCE(SUM(total_budget) FILTER (WHERE NOT is_concluded), 0), 2),
        ROUND(COALESCE(SUM(consumed_spend) FILTER (WHERE NOT is_concluded), 0), 2),
        ROUND(COALESCE(SUM(GREATEST(0, total_budget - consumed_spend)) FILTER (WHERE NOT is_concluded), 0), 2),
        ROUND(COALESCE(SUM(total_budget) FILTER (WHERE is_concluded), 0), 2),
        ROUND(COALESCE(SUM(total_budget), 0), 2),
        COUNT(*) FILTER (WHERE NOT is_concluded)::INT,
        COUNT(*) FILTER (WHERE is_concluded)::INT,
        COUNT(*)::INT,
        (COUNT(*) FILTER (WHERE NOT is_concluded) > 0),
        COALESCE(SUM(total_views), 0)::BIGINT,
        COALESCE(SUM(total_cta_clicks), 0)::BIGINT,
        ARRAY_AGG(DISTINCT category),
        v_now
    FROM tmp_market_campaigns
    WHERE NOT is_admin_post AND user_email <> ''
    GROUP BY user_email;

    -- Keep admin_listener_rollup monetization status aligned with users
    UPDATE public.admin_listener_rollup alr
    SET is_monetized = (
        u.monetized IS TRUE OR lower(trim(COALESCE(u.monetized::TEXT, ''))) IN ('true', 'yes', '1', 't')
    )
    FROM public.users u
    WHERE lower(trim(u.email)) = alr.user_email;

    SELECT COUNT(*) INTO v_listener_count FROM public.admin_listener_rollup;
    IF v_listener_count = 0 THEN
        INSERT INTO public.admin_listener_rollup (
            user_email, is_monetized, total_earned, platform_retained_revenue,
            total_focus_seconds, total_views, total_clicks, buy_clicks, last_active_at, updated_at
        )
        WITH imp_agg AS (
            SELECT
                lower(trim(ai.user_email)) AS user_email,
                COALESCE(SUM(GREATEST(0, COALESCE(ai.total_earned, 0))), 0)::NUMERIC(18,2) AS imp_earned,
                COALESCE(SUM(
                    CASE
                        WHEN COALESCE(ai.platform_retained_revenue, 0) > 0 THEN ai.platform_retained_revenue
                        WHEN COALESCE(ai.total_earned, 0) = 0 AND NOT COALESCE(tc.is_admin_post, false)
                            THEN ROUND(GREATEST(1, COALESCE(ai.view_count, 1)) * COALESCE(tc.cpi, 0), 2)
                        ELSE 0::NUMERIC
                    END
                ), 0)::NUMERIC(18,2) AS retained_rev,
                COALESCE(SUM(CASE WHEN COALESCE(ai.total_focus_seconds, 0) > 0 THEN ai.total_focus_seconds ELSE GREATEST(1, COALESCE(ai.view_count, 1)) * 16 END), 0)::BIGINT AS focus_secs,
                COALESCE(SUM(GREATEST(1, COALESCE(ai.view_count, 1))), 0)::BIGINT AS views,
                MAX(ai.last_viewed_at) AS last_seen
            FROM public.ad_impressions ai
            LEFT JOIN tmp_market_campaigns tc ON tc.id = ai.ad_id
            WHERE trim(COALESCE(ai.user_email, '')) <> ''
            GROUP BY 1
        ),
        pay_agg AS (
            SELECT
                lower(trim(user_email)) AS user_email,
                COALESCE(SUM(GREATEST(0, COALESCE(amount, 0))), 0)::NUMERIC(18,2) AS pay_earned,
                MAX(created_at) AS last_pay
            FROM public.payments
            WHERE type IN ('earning', 'earn', 'ad_earning', 'poll_earning')
              AND status = 'success'
              AND trim(COALESCE(user_email, '')) <> ''
            GROUP BY 1
        ),
        clk_agg AS (
            SELECT
                lower(trim(user_email)) AS user_email,
                COALESCE(SUM(GREATEST(1, COALESCE(click_count, 1))), 0)::BIGINT AS clicks,
                COALESCE(SUM(GREATEST(1, COALESCE(click_count, 1))) FILTER (WHERE click_type IN ('product_cta', 'website', 'whatsapp', 'phone')), 0)::BIGINT AS buy_clicks,
                MAX(last_clicked_at) AS last_clk
            FROM public.ad_cta_clicks
            WHERE trim(COALESCE(user_email, '')) <> ''
            GROUP BY 1
        ),
        all_emails AS (
            SELECT user_email FROM imp_agg
            UNION
            SELECT user_email FROM pay_agg
            UNION
            SELECT user_email FROM clk_agg
        )
        SELECT
            ae.user_email,
            COALESCE((u.monetized IS TRUE OR lower(trim(COALESCE(u.monetized::TEXT, ''))) IN ('true', 'yes', '1', 't')), FALSE),
            GREATEST(COALESCE(pa.pay_earned, 0), COALESCE(ia.imp_earned, 0)),
            CASE
                WHEN COALESCE((u.monetized IS TRUE OR lower(trim(COALESCE(u.monetized::TEXT, ''))) IN ('true', 'yes', '1', 't')), FALSE)
                    THEN 0::NUMERIC(18,2)
                ELSE COALESCE(ia.retained_rev, 0)
            END,
            COALESCE(ia.focus_secs, 0),
            COALESCE(ia.views, 0),
            COALESCE(ca.clicks, 0),
            COALESCE(ca.buy_clicks, 0),
            GREATEST(
                COALESCE(ia.last_seen, '1970-01-01'::TIMESTAMPTZ),
                COALESCE(pa.last_pay, '1970-01-01'::TIMESTAMPTZ),
                COALESCE(ca.last_clk, '1970-01-01'::TIMESTAMPTZ)
            ),
            v_now
        FROM all_emails ae
        LEFT JOIN public.users u ON lower(trim(u.email)) = ae.user_email
        LEFT JOIN imp_agg ia ON ia.user_email = ae.user_email
        LEFT JOIN pay_agg pa ON pa.user_email = ae.user_email
        LEFT JOIN clk_agg ca ON ca.user_email = ae.user_email
        ON CONFLICT (user_email) DO NOTHING;
    END IF;

    SELECT
        ROUND(COALESCE(SUM(GREATEST(0, total_budget - consumed_spend)) FILTER (WHERE NOT is_concluded AND NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(total_budget) FILTER (WHERE NOT is_concluded AND NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(consumed_spend) FILTER (WHERE NOT is_concluded AND NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(total_budget) FILTER (WHERE is_concluded AND NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(boosted_amt) FILTER (WHERE NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(base_budget) FILTER (WHERE is_bidded AND NOT is_admin_post), 0), 2),
        COUNT(*) FILTER (WHERE is_bidded AND NOT is_admin_post)::INT,
        ROUND(COALESCE(SUM(GREATEST(0, total_budget - consumed_spend)) FILTER (WHERE is_bidded AND NOT is_concluded AND NOT is_admin_post), 0), 2),
        COUNT(*) FILTER (WHERE NOT is_concluded AND NOT is_admin_post),
        COUNT(*) FILTER (WHERE is_concluded AND NOT is_admin_post),
        COALESCE(SUM(total_views) FILTER (WHERE NOT is_admin_post), 0)
    INTO v_in_circulation, v_being_committed, v_being_consumed, v_concluded_spend,
         v_ads_boosted_spend, v_ads_bidded_spend, v_bidded_ads_count, v_active_bidded_ads_rem,
         v_active_ads_count, v_concluded_ads_count, v_total_paid_views
    FROM tmp_market_campaigns;

    SELECT
        ROUND(COALESCE(SUM(
            CASE
                WHEN COALESCE(is_admin_post, false) THEN 0::NUMERIC
                WHEN (GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))) > 0
                    THEN GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))
                ELSE GREATEST(0, COALESCE(impressions, 0)) * GREATEST(0, COALESCE(cost_per_impression, 0))
            END
        ), 0), 2),
        COUNT(*) FILTER (WHERE COALESCE(is_admin_post, false) = false)
    INTO v_pending_budget, v_pending_ads_count
    FROM public.adds;

    SELECT
        ROUND(COALESCE(SUM(spend) FILTER (WHERE NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(boosted_amt) FILTER (WHERE NOT is_admin_post), 0), 2),
        ROUND(COALESCE(SUM(GREATEST(0, spend - boosted_amt)) FILTER (WHERE is_bidded AND NOT is_admin_post), 0), 2),
        COUNT(*) FILTER (WHERE is_bidded AND NOT is_admin_post)::INT,
        COUNT(*) FILTER (WHERE NOT is_admin_post)
    INTO v_active_highlights_spend, v_highlights_boosted_spend, v_highlights_bidded_spend,
         v_bidded_highlights_count, v_active_highlights_count
    FROM tmp_market_highlights;

    SELECT
        ROUND(COALESCE(SUM(
            CASE
                WHEN COALESCE(is_admin_post, false) THEN 0::NUMERIC
                WHEN (GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))) > 0
                    THEN GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))
                ELSE ROUND(GREATEST(0, COALESCE(bid_price, 1000)) * GREATEST(1, COALESCE(campaign_days, 1)), 2)
            END
        ), 0), 2),
        COUNT(*) FILTER (WHERE COALESCE(is_admin_post, false) = false)
    INTO v_pending_highlights_budget, v_pending_highlights_count
    FROM public.news;

    SELECT
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('earning', 'earn', 'ad_earning', 'poll_earning') AND status = 'success'), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('earning', 'earn', 'ad_earning', 'poll_earning') AND status = 'success' AND created_at >= v_now - INTERVAL '24 hours'), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('earning', 'earn', 'ad_earning', 'poll_earning') AND status = 'success' AND created_at >= v_now - INTERVAL '7 days'), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('earning', 'earn', 'ad_earning', 'poll_earning') AND status = 'success' AND created_at >= v_now - INTERVAL '30 days'), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type = 'withdrawal' AND lower(status) IN ('success', 'completed', 'paid')), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type = 'withdrawal' AND lower(status) IN ('pending', 'processing', 'queued')), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('highlight', 'publish_highlight', 'boost_highlight', 'highlight_payment') AND status = 'success'), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('affiliate', 'affiliate_yield', 'affiliate_commission') AND status = 'success'), 0), 2),
        ROUND(COALESCE(SUM(amount) FILTER (WHERE type IN ('agent_commission', 'referral_commission', 'follower_commission') AND status = 'success'), 0), 2)
    INTO v_earn_total, v_earn_today, v_earn_7d, v_earn_30d, v_paid_withdrawals, v_pending_withdrawals, v_highlights_pay_rev, v_affiliate_pool_earned, v_agent_follower_pool_earned
    FROM public.payments;

    v_highlights_spend := GREATEST(v_active_highlights_spend, COALESCE(v_highlights_pay_rev, 0));
    v_concluded_highlights_spend := ROUND(GREATEST(0, v_highlights_spend - v_active_highlights_spend), 2);

    SELECT ROUND(COALESCE(SUM(GREATEST(0, COALESCE(balance, 0))), 0), 2)
    INTO v_wallet_balances
    FROM public.users
    WHERE COALESCE(balance, 0) > 0;

    SELECT
        ROUND(COALESCE(balance, 0), 2),
        ROUND(COALESCE(total_forfeited_absorbed, 0), 2)
    INTO v_treasury, v_forfeited
    FROM public.platform_treasury
    ORDER BY (id = 'primary') DESC
    LIMIT 1;

    SELECT
        COUNT(*),
        COUNT(*) FILTER (WHERE is_currently_running)
    INTO v_total_advertisers, v_active_advertisers
    FROM public.admin_advertiser_rollup;

    SELECT
        ROUND(COALESCE(SUM(platform_retained_revenue) FILTER (WHERE NOT is_monetized), 0), 2),
        COALESCE(SUM(total_views) FILTER (WHERE NOT is_monetized), 0),
        COALESCE(SUM(total_focus_seconds), 0)
    INTO v_unmonetized_platform_earned, v_unmonetized_views_count, v_total_attention_seconds
    FROM public.admin_listener_rollup;

    v_eff_attention_secs := GREATEST(COALESCE(v_total_attention_seconds, 0), v_total_paid_views * 16);
    IF v_eff_attention_secs > 0 THEN
        v_worth_per_second := ROUND(((v_concluded_spend + v_being_consumed + v_highlights_spend) / v_eff_attention_secs), 6);
    ELSE
        v_worth_per_second := 0;
    END IF;

    INSERT INTO public.admin_market_summary_rollup (
        id,
        in_circulation_total, being_spent_committed, being_spent_consumed,
        pending_approval_budget, concluded_ads_spend, ads_boosted_spend,
        ads_bidded_spend, bidded_ads_count,
        highlights_spend, highlights_payment_revenue, active_highlights_spend,
        pending_highlights_budget, pending_highlights_count, concluded_highlights_spend, highlights_boosted_spend,
        highlights_bidded_spend, bidded_highlights_count,
        active_bidding_pool_worth, total_bidding_pool_worth, total_boosted_pool_worth, worth_per_second,
        total_earnings_credited, earnings_credited_today, earnings_credited_7d, earnings_credited_30d,
        total_paid_out_withdrawals, yet_to_be_paid_out_pending_withdrawals, yet_to_be_paid_out_wallet_balances,
        affiliate_pool_earned, agent_follower_pool_earned, unmonetized_platform_earned, unmonetized_views_count,
        total_attention_seconds, total_paid_views,
        forfeited_absorbed, treasury_balance,
        active_ads_count, concluded_ads_count, pending_ads_count, active_highlights_count,
        total_advertisers_count, active_advertisers_count, updated_at
    ) VALUES (
        1,
        v_in_circulation, v_being_committed, v_being_consumed,
        v_pending_budget, v_concluded_spend, v_ads_boosted_spend,
        v_ads_bidded_spend, v_bidded_ads_count,
        v_highlights_spend, COALESCE(v_highlights_pay_rev, 0), v_active_highlights_spend,
        v_pending_highlights_budget, v_pending_highlights_count, v_concluded_highlights_spend, v_highlights_boosted_spend,
        v_highlights_bidded_spend, v_bidded_highlights_count,
        ROUND(v_active_bidded_ads_rem + v_highlights_bidded_spend, 2),
        ROUND(v_ads_bidded_spend + v_highlights_bidded_spend, 2),
        ROUND(v_ads_boosted_spend + v_highlights_boosted_spend, 2),
        v_worth_per_second,
        v_earn_total, v_earn_today, v_earn_7d, v_earn_30d,
        v_paid_withdrawals, v_pending_withdrawals, v_wallet_balances,
        COALESCE(v_affiliate_pool_earned, 0), COALESCE(v_agent_follower_pool_earned, 0),
        COALESCE(v_unmonetized_platform_earned, 0), COALESCE(v_unmonetized_views_count, 0),
        v_eff_attention_secs, v_total_paid_views,
        COALESCE(v_forfeited, 0), COALESCE(v_treasury, 0),
        v_active_ads_count, v_concluded_ads_count, v_pending_ads_count, v_active_highlights_count,
        v_total_advertisers, v_active_advertisers, v_now
    )
    ON CONFLICT (id) DO UPDATE SET
        in_circulation_total = EXCLUDED.in_circulation_total,
        being_spent_committed = EXCLUDED.being_spent_committed,
        being_spent_consumed = EXCLUDED.being_spent_consumed,
        pending_approval_budget = EXCLUDED.pending_approval_budget,
        concluded_ads_spend = EXCLUDED.concluded_ads_spend,
        ads_boosted_spend = EXCLUDED.ads_boosted_spend,
        ads_bidded_spend = EXCLUDED.ads_bidded_spend,
        bidded_ads_count = EXCLUDED.bidded_ads_count,
        highlights_spend = EXCLUDED.highlights_spend,
        highlights_payment_revenue = EXCLUDED.highlights_payment_revenue,
        active_highlights_spend = EXCLUDED.active_highlights_spend,
        pending_highlights_budget = EXCLUDED.pending_highlights_budget,
        pending_highlights_count = EXCLUDED.pending_highlights_count,
        concluded_highlights_spend = EXCLUDED.concluded_highlights_spend,
        highlights_boosted_spend = EXCLUDED.highlights_boosted_spend,
        highlights_bidded_spend = EXCLUDED.highlights_bidded_spend,
        bidded_highlights_count = EXCLUDED.bidded_highlights_count,
        active_bidding_pool_worth = EXCLUDED.active_bidding_pool_worth,
        total_bidding_pool_worth = EXCLUDED.total_bidding_pool_worth,
        total_boosted_pool_worth = EXCLUDED.total_boosted_pool_worth,
        worth_per_second = EXCLUDED.worth_per_second,
        total_earnings_credited = EXCLUDED.total_earnings_credited,
        earnings_credited_today = EXCLUDED.earnings_credited_today,
        earnings_credited_7d = EXCLUDED.earnings_credited_7d,
        earnings_credited_30d = EXCLUDED.earnings_credited_30d,
        total_paid_out_withdrawals = EXCLUDED.total_paid_out_withdrawals,
        yet_to_be_paid_out_pending_withdrawals = EXCLUDED.yet_to_be_paid_out_pending_withdrawals,
        yet_to_be_paid_out_wallet_balances = EXCLUDED.yet_to_be_paid_out_wallet_balances,
        affiliate_pool_earned = EXCLUDED.affiliate_pool_earned,
        agent_follower_pool_earned = EXCLUDED.agent_follower_pool_earned,
        unmonetized_platform_earned = EXCLUDED.unmonetized_platform_earned,
        unmonetized_views_count = EXCLUDED.unmonetized_views_count,
        total_attention_seconds = EXCLUDED.total_attention_seconds,
        total_paid_views = EXCLUDED.total_paid_views,
        forfeited_absorbed = EXCLUDED.forfeited_absorbed,
        treasury_balance = EXCLUDED.treasury_balance,
        active_ads_count = EXCLUDED.active_ads_count,
        concluded_ads_count = EXCLUDED.concluded_ads_count,
        pending_ads_count = EXCLUDED.pending_ads_count,
        active_highlights_count = EXCLUDED.active_highlights_count,
        total_advertisers_count = EXCLUDED.total_advertisers_count,
        active_advertisers_count = EXCLUDED.active_advertisers_count,
        updated_at = EXCLUDED.updated_at;

    RETURN jsonb_build_object(
        'refreshed_at', v_now,
        'in_circulation_total', v_in_circulation,
        'total_bidding_pool_worth', ROUND(v_ads_bidded_spend + v_highlights_bidded_spend, 2),
        'total_boosted_pool_worth', ROUND(v_ads_boosted_spend + v_highlights_boosted_spend, 2),
        'worth_per_second', v_worth_per_second
    );
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_admin_market_rollups() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_admin_market_rollups() TO service_role;

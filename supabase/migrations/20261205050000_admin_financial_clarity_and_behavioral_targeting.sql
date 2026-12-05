-- ==============================================================================
-- Admin Financial Clarity & 500M+ Behavioral Targeting Migration
-- 1. Unmonetized platform-retained revenue & buy-click columns on rollups
-- 2. Behavioral & account-list targeting columns on addsactive, newsactive, global_announcements
-- 3. Updated batch telemetry flush RPCs + refresh_admin_market_rollups()
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. FINANCIAL CLARITY & BEHAVIORAL ROLLUP COLUMNS
-- ------------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.ad_impressions
    ADD COLUMN IF NOT EXISTS platform_retained_revenue NUMERIC(12,2) NOT NULL DEFAULT 0.00;

ALTER TABLE IF EXISTS public.admin_listener_rollup
    ADD COLUMN IF NOT EXISTS is_monetized BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS platform_retained_revenue NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS buy_clicks BIGINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_admin_listener_unmonetized_retained
    ON public.admin_listener_rollup (is_monetized, platform_retained_revenue DESC, total_clicks DESC);

CREATE INDEX IF NOT EXISTS idx_admin_listener_buy_clicks
    ON public.admin_listener_rollup (buy_clicks DESC, total_clicks DESC);

ALTER TABLE IF EXISTS public.admin_market_summary_rollup
    ADD COLUMN IF NOT EXISTS ads_boosted_spend NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS pending_highlights_budget NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS pending_highlights_count BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS active_highlights_spend NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS concluded_highlights_spend NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS highlights_boosted_spend NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS affiliate_pool_earned NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS agent_follower_pool_earned NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS unmonetized_platform_earned NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS unmonetized_views_count BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_attention_seconds BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_paid_views BIGINT NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.admin_category_circulation_rollup
    ADD COLUMN IF NOT EXISTS total_focus_seconds BIGINT NOT NULL DEFAULT 0;

-- ------------------------------------------------------------------------------
-- 2. BEHAVIORAL & ACCOUNT-LIST TARGETING COLUMNS
-- ------------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.addsactive
    ADD COLUMN IF NOT EXISTS target_behavior_segments TEXT[] DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS target_user_emails TEXT[] DEFAULT NULL;

ALTER TABLE IF EXISTS public.newsactive
    ADD COLUMN IF NOT EXISTS target_behavior_segments TEXT[] DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS target_user_emails TEXT[] DEFAULT NULL;

ALTER TABLE IF EXISTS public.global_announcements
    ADD COLUMN IF NOT EXISTS target_user_emails TEXT[] DEFAULT NULL;

-- ------------------------------------------------------------------------------
-- 3. UPDATED BULK TELEMETRY FLUSH RPCS
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.flush_ad_cta_clicks_batch(
    p_ad_ids UUID[],
    p_user_emails TEXT[],
    p_click_types TEXT[],
    p_deltas INT[]
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_count INT := 0;
BEGIN
    IF p_ad_ids IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN 0;
    END IF;

    WITH raw_rows AS (
        SELECT
            ad_id,
            lower(trim(COALESCE(user_email, ''))) AS user_email,
            COALESCE(NULLIF(lower(trim(click_type)), ''), 'product_cta') AS click_type,
            GREATEST(1, COALESCE(delta, 1)) AS delta
        FROM unnest(p_ad_ids, p_user_emails, p_click_types, p_deltas) AS t(ad_id, user_email, click_type, delta)
        WHERE ad_id IS NOT NULL AND trim(COALESCE(user_email, '')) <> ''
    ),
    grouped_clicks AS (
        SELECT ad_id, user_email, click_type, SUM(delta)::INT AS delta
        FROM raw_rows
        GROUP BY ad_id, user_email, click_type
    ),
    upserted AS (
        INSERT INTO public.ad_cta_clicks (ad_id, user_email, click_type, click_count, first_clicked_at, last_clicked_at)
        SELECT ad_id, user_email, click_type, delta, NOW(), NOW()
        FROM grouped_clicks
        ON CONFLICT (ad_id, user_email, click_type) DO UPDATE
        SET
            click_count = public.ad_cta_clicks.click_count + EXCLUDED.click_count,
            last_clicked_at = NOW()
        RETURNING 1
    ),
    user_totals AS (
        SELECT
            user_email,
            SUM(delta)::BIGINT AS total_clicks_delta,
            SUM(delta) FILTER (WHERE click_type IN ('product_cta', 'website', 'whatsapp', 'phone'))::BIGINT AS buy_clicks_delta
        FROM grouped_clicks
        GROUP BY user_email
    ),
    upserted_listeners AS (
        INSERT INTO public.admin_listener_rollup (user_email, total_clicks, buy_clicks, last_active_at, updated_at)
        SELECT user_email, total_clicks_delta, COALESCE(buy_clicks_delta, 0), NOW(), NOW()
        FROM user_totals
        ON CONFLICT (user_email) DO UPDATE
        SET
            total_clicks = public.admin_listener_rollup.total_clicks + EXCLUDED.total_clicks,
            buy_clicks = public.admin_listener_rollup.buy_clicks + EXCLUDED.buy_clicks,
            last_active_at = NOW(),
            updated_at = NOW()
        RETURNING 1
    )
    SELECT COUNT(*) INTO v_count FROM upserted;

    RETURN COALESCE(v_count, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.flush_ad_cta_clicks_batch(UUID[], TEXT[], TEXT[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flush_ad_cta_clicks_batch(UUID[], TEXT[], TEXT[], INT[]) TO service_role;

DROP FUNCTION IF EXISTS public.flush_ad_impression_telemetry_batch(UUID[], TEXT[], INT[], NUMERIC[], INT[]);

CREATE OR REPLACE FUNCTION public.flush_ad_impression_telemetry_batch(
    p_ad_ids UUID[],
    p_user_emails TEXT[],
    p_focus_deltas INT[],
    p_earned_deltas NUMERIC[],
    p_view_deltas INT[],
    p_retained_deltas NUMERIC[] DEFAULT NULL
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_count INT := 0;
BEGIN
    IF p_ad_ids IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN 0;
    END IF;

    WITH raw_rows AS (
        SELECT
            ad_id,
            lower(trim(COALESCE(user_email, ''))) AS user_email,
            GREATEST(0, COALESCE(focus_delta, 0)) AS focus_delta,
            GREATEST(0::NUMERIC, ROUND(COALESCE(earned_delta, 0), 2)) AS earned_delta,
            GREATEST(0, COALESCE(view_delta, 0)) AS view_delta,
            GREATEST(0::NUMERIC, ROUND(COALESCE(retained_delta, 0), 2)) AS retained_delta
        FROM unnest(
            p_ad_ids,
            p_user_emails,
            p_focus_deltas,
            p_earned_deltas,
            p_view_deltas,
            COALESCE(p_retained_deltas, array_fill(0::NUMERIC, ARRAY[array_length(p_ad_ids, 1)]))
        ) AS t(ad_id, user_email, focus_delta, earned_delta, view_delta, retained_delta)
        WHERE ad_id IS NOT NULL AND trim(COALESCE(user_email, '')) <> ''
    ),
    grouped_imps AS (
        SELECT
            ad_id,
            user_email,
            SUM(focus_delta)::INT AS focus_delta,
            ROUND(SUM(earned_delta), 2)::NUMERIC(12,2) AS earned_delta,
            SUM(view_delta)::INT AS view_delta,
            ROUND(SUM(retained_delta), 2)::NUMERIC(12,2) AS retained_delta
        FROM raw_rows
        GROUP BY ad_id, user_email
    ),
    updated_imps AS (
        UPDATE public.ad_impressions AS ai
        SET
            total_focus_seconds = COALESCE(ai.total_focus_seconds, 0) + gi.focus_delta,
            total_earned = ROUND(COALESCE(ai.total_earned, 0) + gi.earned_delta, 2),
            platform_retained_revenue = ROUND(COALESCE(ai.platform_retained_revenue, 0) + gi.retained_delta, 2),
            last_viewed_at = COALESCE(ai.last_viewed_at, NOW())
        FROM grouped_imps gi
        WHERE ai.ad_id = gi.ad_id AND ai.user_email = gi.user_email
        RETURNING 1
    ),
    user_totals AS (
        SELECT
            user_email,
            SUM(focus_delta)::BIGINT AS focus_delta,
            ROUND(SUM(earned_delta), 2)::NUMERIC(18,2) AS earned_delta,
            SUM(view_delta)::BIGINT AS view_delta,
            ROUND(SUM(retained_delta), 2)::NUMERIC(18,2) AS retained_delta
        FROM grouped_imps
        GROUP BY user_email
    ),
    upserted_listeners AS (
        INSERT INTO public.admin_listener_rollup (
            user_email, total_focus_seconds, total_earned, total_views, platform_retained_revenue, last_active_at, updated_at
        )
        SELECT user_email, focus_delta, earned_delta, view_delta, retained_delta, NOW(), NOW()
        FROM user_totals
        ON CONFLICT (user_email) DO UPDATE
        SET
            total_focus_seconds = public.admin_listener_rollup.total_focus_seconds + EXCLUDED.total_focus_seconds,
            total_earned = ROUND(public.admin_listener_rollup.total_earned + EXCLUDED.total_earned, 2),
            total_views = public.admin_listener_rollup.total_views + EXCLUDED.total_views,
            platform_retained_revenue = ROUND(public.admin_listener_rollup.platform_retained_revenue + EXCLUDED.platform_retained_revenue, 2),
            last_active_at = NOW(),
            updated_at = NOW()
        RETURNING 1
    )
    SELECT COUNT(*) INTO v_count FROM updated_imps;

    RETURN COALESCE(v_count, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.flush_ad_impression_telemetry_batch(UUID[], TEXT[], INT[], NUMERIC[], INT[], NUMERIC[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flush_ad_impression_telemetry_batch(UUID[], TEXT[], INT[], NUMERIC[], INT[], NUMERIC[]) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. ENHANCED REFRESH ROLLUPS (GDP, Boosted, Highlights Lifecycle, Unmonetized & Pools)
-- ------------------------------------------------------------------------------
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
    v_active_highlights_spend NUMERIC(18,2) := 0;
    v_pending_highlights_budget NUMERIC(18,2) := 0;
    v_pending_highlights_count BIGINT := 0;
    v_concluded_highlights_spend NUMERIC(18,2) := 0;
    v_highlights_boosted_spend NUMERIC(18,2) := 0;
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
        total_views,
        total_cta_clicks,
        cpi,
        boosted_amt,
        total_budget,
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
        COUNT(*) FILTER (WHERE NOT is_concluded AND NOT is_admin_post),
        COUNT(*) FILTER (WHERE is_concluded AND NOT is_admin_post),
        COALESCE(SUM(total_views) FILTER (WHERE NOT is_admin_post), 0)
    INTO v_in_circulation, v_being_committed, v_being_consumed, v_concluded_spend, v_ads_boosted_spend, v_active_ads_count, v_concluded_ads_count, v_total_paid_views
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
        COUNT(*) FILTER (WHERE NOT is_admin_post)
    INTO v_active_highlights_spend, v_highlights_boosted_spend, v_active_highlights_count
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

    INSERT INTO public.admin_market_summary_rollup (
        id,
        in_circulation_total, being_spent_committed, being_spent_consumed,
        pending_approval_budget, concluded_ads_spend, ads_boosted_spend,
        highlights_spend, highlights_payment_revenue, active_highlights_spend,
        pending_highlights_budget, pending_highlights_count, concluded_highlights_spend, highlights_boosted_spend,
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
        v_highlights_spend, COALESCE(v_highlights_pay_rev, 0), v_active_highlights_spend,
        v_pending_highlights_budget, v_pending_highlights_count, v_concluded_highlights_spend, v_highlights_boosted_spend,
        v_earn_total, v_earn_today, v_earn_7d, v_earn_30d,
        v_paid_withdrawals, v_pending_withdrawals, v_wallet_balances,
        COALESCE(v_affiliate_pool_earned, 0), COALESCE(v_agent_follower_pool_earned, 0),
        COALESCE(v_unmonetized_platform_earned, 0), COALESCE(v_unmonetized_views_count, 0),
        GREATEST(COALESCE(v_total_attention_seconds, 0), v_total_paid_views * 16), v_total_paid_views,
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
        highlights_spend = EXCLUDED.highlights_spend,
        highlights_payment_revenue = EXCLUDED.highlights_payment_revenue,
        active_highlights_spend = EXCLUDED.active_highlights_spend,
        pending_highlights_budget = EXCLUDED.pending_highlights_budget,
        pending_highlights_count = EXCLUDED.pending_highlights_count,
        concluded_highlights_spend = EXCLUDED.concluded_highlights_spend,
        highlights_boosted_spend = EXCLUDED.highlights_boosted_spend,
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
        'active_ads_count', v_active_ads_count,
        'concluded_ads_count', v_concluded_ads_count
    );
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_admin_market_rollups() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_admin_market_rollups() TO service_role;

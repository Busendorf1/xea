-- ==============================================================================
-- Client Analytics 500M+ Scale RPC & Covering Functional Indexes
-- 1. Functional covering B-tree indexes on lower(user_email) / lower(email) so
--    personal analytics NEVER runs sequential scans or ILIKE scans at 500M+ rows.
-- 2. Single-roundtrip Postgres RPC `get_client_personal_analytics_aggregates`
--    computing exact listener & advertiser aggregates inside Postgres without
--    pulling thousands of raw rows into Node.js or truncating at 5,000 rows.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. COVERING & FUNCTIONAL INDEXES FOR O(log N) INDEX-ONLY SCANS
-- ------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_ad_cta_clicks_lower_user_cover
    ON public.ad_cta_clicks (lower(user_email))
    INCLUDE (click_count, last_clicked_at);

CREATE INDEX IF NOT EXISTS idx_ad_impressions_lower_user_cover
    ON public.ad_impressions (lower(user_email))
    INCLUDE (view_count, total_focus_seconds, last_viewed_at);

CREATE INDEX IF NOT EXISTS idx_ad_impressions_ad_last_viewed_cover
    ON public.ad_impressions (ad_id, last_viewed_at DESC)
    INCLUDE (view_count);

CREATE INDEX IF NOT EXISTS idx_payments_lower_user_earning_cover
    ON public.payments (lower(user_email), created_at DESC)
    INCLUDE (amount)
    WHERE type IN ('earning', 'earn', 'ad_earning', 'poll_earning')
      AND lower(status) = 'success'
      AND amount > 0;

CREATE INDEX IF NOT EXISTS idx_users_lower_email_analytics
    ON public.users (lower(email));

CREATE INDEX IF NOT EXISTS idx_addsactive_lower_user_created
    ON public.addsactive (lower(user_email), created_at DESC);

CREATE INDEX IF NOT EXISTS idx_completed_ads_lower_user_completed
    ON public.completed_ads (lower(user_email), completed_at DESC);

CREATE INDEX IF NOT EXISTS idx_addscompleted_lower_user_created
    ON public.addscompleted (lower(user_email), created_at DESC);

CREATE INDEX IF NOT EXISTS idx_adds_lower_user_created
    ON public.adds (lower(user_email), created_at DESC);

CREATE INDEX IF NOT EXISTS idx_newsactive_lower_user_created
    ON public.newsactive (lower(user_email), created_at DESC);

CREATE INDEX IF NOT EXISTS idx_news_lower_user_created
    ON public.news (lower(user_email), created_at DESC);

-- ------------------------------------------------------------------------------
-- 2. SINGLE-ROUNDTRIP PERSONAL ANALYTICS AGGREGATION RPC
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_client_personal_analytics_aggregates(
    p_user_email TEXT,
    p_window_start TIMESTAMPTZ DEFAULT NULL,
    p_granularity TEXT DEFAULT 'day',
    p_ad_ids UUID[] DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_gran TEXT := lower(trim(COALESCE(p_granularity, 'day')));
    v_verified_views BIGINT := 0;
    v_verified_attention_seconds BIGINT := 0;
    v_verified_engagement_clicks BIGINT := 0;
    v_all_time_earned_ngn NUMERIC(18,2) := 0.00;
    v_earnings_buckets JSONB := '[]'::JSONB;
    v_campaign_view_buckets JSONB := '[]'::JSONB;
    v_campaign_granular_views BIGINT := 0;
BEGIN
    IF v_email = '' THEN
        RETURN jsonb_build_object(
            'verified_views', 0,
            'verified_attention_seconds', 0,
            'verified_engagement_clicks', 0,
            'all_time_earned_ngn', 0,
            'earnings_buckets', '[]'::JSONB,
            'campaign_view_buckets', '[]'::JSONB,
            'campaign_granular_views', 0
        );
    END IF;

    IF v_gran NOT IN ('minute', 'hour', 'day', 'month', 'year') THEN
        v_gran := 'day';
    END IF;

    -- 1. Listener verified views & focus seconds (Index-Only Scan on lower(user_email))
    SELECT
        COALESCE(SUM(GREATEST(1, COALESCE(view_count, 1))), 0)::BIGINT,
        COALESCE(
            SUM(
                GREATEST(
                    GREATEST(1, COALESCE(view_count, 1)) * 16,
                    COALESCE(total_focus_seconds, 0)
                )
            ),
            0
        )::BIGINT
    INTO v_verified_views, v_verified_attention_seconds
    FROM public.ad_impressions
    WHERE lower(user_email) = v_email;

    -- 2. Listener verified engagement clicks (Index-Only Scan on lower(user_email))
    SELECT
        COALESCE(SUM(GREATEST(1, COALESCE(click_count, 1))), 0)::BIGINT
    INTO v_verified_engagement_clicks
    FROM public.ad_cta_clicks
    WHERE lower(user_email) = v_email;

    -- 3. Listener all-time credited earnings (Partial Covering Index Scan)
    SELECT
        ROUND(COALESCE(SUM(amount), 0)::NUMERIC, 2)
    INTO v_all_time_earned_ngn
    FROM public.payments
    WHERE lower(user_email) = v_email
      AND type IN ('earning', 'earn', 'ad_earning', 'poll_earning')
      AND lower(status) = 'success'
      AND amount > 0;

    -- 4. Listener earnings time-series buckets (bounded to requested timeframe)
    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'bucket_ts', bucket_start,
                'total', bucket_total
            )
            ORDER BY bucket_start ASC
        ),
        '[]'::JSONB
    )
    INTO v_earnings_buckets
    FROM (
        SELECT
            date_trunc(v_gran, created_at) AS bucket_start,
            ROUND(COALESCE(SUM(amount), 0)::NUMERIC, 2) AS bucket_total
        FROM public.payments
        WHERE lower(user_email) = v_email
          AND type IN ('earning', 'earn', 'ad_earning', 'poll_earning')
          AND lower(status) = 'success'
          AND amount > 0
          AND (p_window_start IS NULL OR created_at >= p_window_start)
        GROUP BY 1
    ) eb;

    -- 5. Advertiser campaign view buckets (bounded to requested timeframe & caller's ad_ids)
    IF p_ad_ids IS NOT NULL AND array_length(p_ad_ids, 1) > 0 THEN
        SELECT
            COALESCE(SUM(bucket_total), 0)::BIGINT,
            COALESCE(
                jsonb_agg(
                    jsonb_build_object(
                        'bucket_ts', bucket_start,
                        'total', bucket_total
                    )
                    ORDER BY bucket_start ASC
                ),
                '[]'::JSONB
            )
        INTO v_campaign_granular_views, v_campaign_view_buckets
        FROM (
            SELECT
                date_trunc(v_gran, last_viewed_at) AS bucket_start,
                COALESCE(SUM(GREATEST(1, COALESCE(view_count, 1))), 0)::BIGINT AS bucket_total
            FROM public.ad_impressions
            WHERE ad_id = ANY(p_ad_ids)
              AND (p_window_start IS NULL OR last_viewed_at >= p_window_start)
            GROUP BY 1
        ) cb;
    END IF;

    RETURN jsonb_build_object(
        'verified_views', v_verified_views,
        'verified_attention_seconds', v_verified_attention_seconds,
        'verified_engagement_clicks', v_verified_engagement_clicks,
        'all_time_earned_ngn', v_all_time_earned_ngn,
        'earnings_buckets', v_earnings_buckets,
        'campaign_view_buckets', v_campaign_view_buckets,
        'campaign_granular_views', v_campaign_granular_views
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_client_personal_analytics_aggregates(TEXT, TIMESTAMPTZ, TEXT, UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_client_personal_analytics_aggregates(TEXT, TIMESTAMPTZ, TEXT, UUID[]) TO service_role;

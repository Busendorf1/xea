-- ==============================================================================
-- MIGRATION: 20261129050000_metrics_seen_clicks_consistency.sql
-- Purpose:
--   1. Ensure all 9 canonical CTA click columns exist on adds, addsactive,
--      completed_ads, and addscompleted so completed campaigns never lose clicks.
--   2. Ensure highlight tables (news, newsactive) have impression_count and create
--      atomic increment_highlight_impressions_bulk RPC.
--   3. Create missing increment_ad_clicks_bulk(p_ad_id, p_click_type, p_count)
--      and update increment_ad_click to atomically update addsactive, adds,
--      completed_ads, and addscompleted across all 9 canonical click channels.
--   4. Update archive_completed_ad to copy & GREATEST-preserve all 9 clicks_*
--      columns alongside impression_count and fraud_intercepted_count.
--   5. Fix increment_ad_impressions_bulk so mixing direct claim_ad_earning_atomic
--      increments with sharded bulk flushes never loses deltas
--      (GREATEST(COALESCE(a.impression_count, 0) + v_safe_delta, v_new_total)).
--   6. Fix record_user_ad_impression_atomic & record_ad_seen to maintain
--      today_view_count, daily_impression_count, adds mirroring, and archiving.
--
-- Self-contained & Idempotent: Safe to run multiple times.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ==============================================================================
-- SECTION 1: ENSURE ALL 9 CLICK COLUMNS ON ALL AD TABLES & IMPRESSION_COUNT ON HIGHLIGHTS
-- ==============================================================================

DO $$
DECLARE
    v_table TEXT;
    v_col TEXT;
    v_ad_tables TEXT[] := ARRAY['adds', 'addsactive', 'completed_ads', 'addscompleted'];
    v_click_cols TEXT[] := ARRAY[
        'clicks_phone',
        'clicks_whatsapp',
        'clicks_website',
        'clicks_email',
        'clicks_product_cta',
        'clicks_ios',
        'clicks_android',
        'clicks_watch_now',
        'clicks_read_more'
    ];
BEGIN
    FOREACH v_table IN ARRAY v_ad_tables LOOP
        IF to_regclass('public.' || v_table) IS NOT NULL THEN
            FOREACH v_col IN ARRAY v_click_cols LOOP
                EXECUTE format(
                    'ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS %I INT NOT NULL DEFAULT 0',
                    v_table,
                    v_col
                );
            END LOOP;
        END IF;
    END LOOP;
END $$;

ALTER TABLE IF EXISTS public.news
    ADD COLUMN IF NOT EXISTS impression_count INT NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.newsactive
    ADD COLUMN IF NOT EXISTS impression_count INT NOT NULL DEFAULT 0;

-- ==============================================================================
-- SECTION 2: ATOMIC BULK & SINGLE CTA CLICK INCREMENT RPCs
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.increment_ad_clicks_bulk(
    p_ad_id UUID,
    p_click_type TEXT,
    p_count INT DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_count INT := GREATEST(1, COALESCE(p_count, 1));
    v_raw TEXT := lower(trim(COALESCE(p_click_type, '')));
    v_col TEXT;
    v_updated BOOLEAN := FALSE;
    v_new_val INT := 0;
    v_tmp INT;
    v_table TEXT;
    v_tables TEXT[] := ARRAY['addsactive', 'adds', 'completed_ads', 'addscompleted'];
BEGIN
    IF p_ad_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'p_ad_id is required');
    END IF;

    v_col := CASE
        WHEN v_raw = 'phone' THEN 'clicks_phone'
        WHEN v_raw = 'whatsapp' THEN 'clicks_whatsapp'
        WHEN v_raw IN ('website', 'visit_website', 'brand_visit', 'share') THEN 'clicks_website'
        WHEN v_raw = 'email' THEN 'clicks_email'
        WHEN v_raw = 'ios' THEN 'clicks_ios'
        WHEN v_raw = 'android' THEN 'clicks_android'
        WHEN v_raw IN ('watch_now', 'action_watch_now') THEN 'clicks_watch_now'
        WHEN v_raw = 'read_more' THEN 'clicks_read_more'
        WHEN v_raw IN (
            'product_cta', 'card', 'buy', 'buy_now', 'shop', 'order', 'get',
            'add', 'book', 'comment', 'learn_more', 'sign_up', 'download',
            'apply', 'contact'
        ) THEN 'clicks_product_cta'
        ELSE 'clicks_product_cta'
    END;

    FOREACH v_table IN ARRAY v_tables LOOP
        IF to_regclass('public.' || v_table) IS NOT NULL THEN
            EXECUTE format(
                'UPDATE public.%I SET %I = COALESCE(%I, 0) + $1 WHERE id = $2 RETURNING %I',
                v_table, v_col, v_col, v_col
            )
            INTO v_tmp
            USING v_count, p_ad_id;

            IF v_tmp IS NOT NULL THEN
                v_updated := TRUE;
                v_new_val := GREATEST(v_new_val, v_tmp);
            END IF;
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'success', v_updated,
        'ad_id', p_ad_id,
        'column', v_col,
        'delta', v_count,
        'new_count', v_new_val
    );
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_clicks_bulk(UUID, TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_clicks_bulk(UUID, TEXT, INT) TO service_role;

CREATE OR REPLACE FUNCTION public.increment_ad_click(
    p_ad_id UUID,
    p_click_type TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    PERFORM public.increment_ad_clicks_bulk(p_ad_id, p_click_type, 1);
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_click(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_click(UUID, TEXT) TO service_role;

-- ==============================================================================
-- SECTION 3: PRESERVE ALL 9 CLICK COLUMNS IN archive_completed_ad
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.archive_completed_ad(p_ad_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_common_cols TEXT;
BEGIN
    IF to_regclass('public.completed_ads') IS NOT NULL THEN
        INSERT INTO public.completed_ads (
            id, ad_type, industry, interest, lifestyle, behavior, personality, age_range,
            targeting_all, impressions, country, state, province, gender, employment_status,
            ad_media_type, ad_content, ad_media_url, ad_action_buttons, action_phone,
            action_whatsapp, action_website, action_email, cost_per_impression, total_cost,
            created_at, completed_at, user_id, user_email, impression_count, fraud_intercepted_count,
            clicks_phone, clicks_whatsapp, clicks_website, clicks_email,
            clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more
        )
        SELECT
            id, ad_type, industry, interest, lifestyle, behavior, personality, age_range,
            targeting_all, impressions, country, state, province, gender, employment_status,
            ad_media_type, ad_content, ad_media, ad_action_buttons, action_phone,
            action_whatsapp, action_website, action_email, cost_per_impression, total_cost,
            created_at, COALESCE(completed_at, timezone('utc'::text, now())), user_id, user_email,
            COALESCE(impression_count, 0), COALESCE(fraud_intercepted_count, 0),
            COALESCE(clicks_phone, 0), COALESCE(clicks_whatsapp, 0), COALESCE(clicks_website, 0),
            COALESCE(clicks_email, 0), COALESCE(clicks_product_cta, 0), COALESCE(clicks_ios, 0),
            COALESCE(clicks_android, 0), COALESCE(clicks_watch_now, 0), COALESCE(clicks_read_more, 0)
        FROM public.addsactive
        WHERE id = p_ad_id
        ON CONFLICT (id) DO UPDATE SET
            completed_at = COALESCE(EXCLUDED.completed_at, timezone('utc'::text, now())),
            impression_count = GREATEST(COALESCE(public.completed_ads.impression_count, 0), COALESCE(EXCLUDED.impression_count, 0)),
            fraud_intercepted_count = GREATEST(COALESCE(public.completed_ads.fraud_intercepted_count, 0), COALESCE(EXCLUDED.fraud_intercepted_count, 0)),
            clicks_phone = GREATEST(COALESCE(public.completed_ads.clicks_phone, 0), COALESCE(EXCLUDED.clicks_phone, 0)),
            clicks_whatsapp = GREATEST(COALESCE(public.completed_ads.clicks_whatsapp, 0), COALESCE(EXCLUDED.clicks_whatsapp, 0)),
            clicks_website = GREATEST(COALESCE(public.completed_ads.clicks_website, 0), COALESCE(EXCLUDED.clicks_website, 0)),
            clicks_email = GREATEST(COALESCE(public.completed_ads.clicks_email, 0), COALESCE(EXCLUDED.clicks_email, 0)),
            clicks_product_cta = GREATEST(COALESCE(public.completed_ads.clicks_product_cta, 0), COALESCE(EXCLUDED.clicks_product_cta, 0)),
            clicks_ios = GREATEST(COALESCE(public.completed_ads.clicks_ios, 0), COALESCE(EXCLUDED.clicks_ios, 0)),
            clicks_android = GREATEST(COALESCE(public.completed_ads.clicks_android, 0), COALESCE(EXCLUDED.clicks_android, 0)),
            clicks_watch_now = GREATEST(COALESCE(public.completed_ads.clicks_watch_now, 0), COALESCE(EXCLUDED.clicks_watch_now, 0)),
            clicks_read_more = GREATEST(COALESCE(public.completed_ads.clicks_read_more, 0), COALESCE(EXCLUDED.clicks_read_more, 0));
    END IF;

    IF to_regclass('public.addscompleted') IS NOT NULL THEN
        SELECT string_agg(quote_ident(c1.column_name), ', ' ORDER BY c1.ordinal_position)
        INTO v_common_cols
        FROM information_schema.columns c1
        JOIN information_schema.columns c2
          ON c1.table_schema = c2.table_schema
         AND c1.column_name = c2.column_name
        WHERE c1.table_schema = 'public'
          AND c1.table_name = 'addscompleted'
          AND c2.table_name = 'addsactive';

        IF v_common_cols IS NOT NULL AND v_common_cols <> '' THEN
            EXECUTE format(
                'INSERT INTO public.addscompleted (%s) SELECT %s FROM public.addsactive WHERE id = $1 ' ||
                'ON CONFLICT (id) DO UPDATE SET ' ||
                'completed_at = COALESCE(EXCLUDED.completed_at, timezone(''utc''::text, now())), ' ||
                'impression_count = GREATEST(COALESCE(public.addscompleted.impression_count, 0), COALESCE(EXCLUDED.impression_count, 0)), ' ||
                'fraud_intercepted_count = GREATEST(COALESCE(public.addscompleted.fraud_intercepted_count, 0), COALESCE(EXCLUDED.fraud_intercepted_count, 0)), ' ||
                'clicks_phone = GREATEST(COALESCE(public.addscompleted.clicks_phone, 0), COALESCE(EXCLUDED.clicks_phone, 0)), ' ||
                'clicks_whatsapp = GREATEST(COALESCE(public.addscompleted.clicks_whatsapp, 0), COALESCE(EXCLUDED.clicks_whatsapp, 0)), ' ||
                'clicks_website = GREATEST(COALESCE(public.addscompleted.clicks_website, 0), COALESCE(EXCLUDED.clicks_website, 0)), ' ||
                'clicks_email = GREATEST(COALESCE(public.addscompleted.clicks_email, 0), COALESCE(EXCLUDED.clicks_email, 0)), ' ||
                'clicks_product_cta = GREATEST(COALESCE(public.addscompleted.clicks_product_cta, 0), COALESCE(EXCLUDED.clicks_product_cta, 0)), ' ||
                'clicks_ios = GREATEST(COALESCE(public.addscompleted.clicks_ios, 0), COALESCE(EXCLUDED.clicks_ios, 0)), ' ||
                'clicks_android = GREATEST(COALESCE(public.addscompleted.clicks_android, 0), COALESCE(EXCLUDED.clicks_android, 0)), ' ||
                'clicks_watch_now = GREATEST(COALESCE(public.addscompleted.clicks_watch_now, 0), COALESCE(EXCLUDED.clicks_watch_now, 0)), ' ||
                'clicks_read_more = GREATEST(COALESCE(public.addscompleted.clicks_read_more, 0), COALESCE(EXCLUDED.clicks_read_more, 0))',
                v_common_cols,
                v_common_cols
            ) USING p_ad_id;
        END IF;
    END IF;

    IF to_regclass('public.bidded_ads') IS NOT NULL THEN
        DELETE FROM public.bidded_ads WHERE ad_id = p_ad_id;
    END IF;

    DELETE FROM public.addsactive WHERE id = p_ad_id;
END;
$$;

REVOKE ALL ON FUNCTION public.archive_completed_ad(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.archive_completed_ad(UUID) TO service_role;

-- ==============================================================================
-- SECTION 4: FIX increment_ad_impressions_bulk (NEVER DROP DELTAS WHEN MIXED WITH DIRECT UPDATES)
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.increment_ad_impressions_bulk(
    p_ad_id UUID,
    p_delta INT DEFAULT NULL,
    p_count INT DEFAULT NULL
)
RETURNS TABLE (
    new_impression_count BIGINT,
    target_impressions BIGINT,
    is_exhausted BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_shard INT := floor(random() * 16)::int;
    v_shard_total BIGINT := 0;
    v_new_total BIGINT := 0;
    v_target BIGINT := 0;
    v_exhausted BOOLEAN := FALSE;
    v_safe_delta INT := GREATEST(1, COALESCE(p_delta, p_count, 1));
    v_today DATE := (timezone('utc'::text, now()))::date;
BEGIN
    IF to_regclass('public.ad_impression_shards') IS NOT NULL THEN
        INSERT INTO public.ad_impression_shards (ad_id, shard_id, impression_count, updated_at)
        VALUES (p_ad_id, v_shard, v_safe_delta, now())
        ON CONFLICT (ad_id, shard_id) DO UPDATE SET
            impression_count = public.ad_impression_shards.impression_count + EXCLUDED.impression_count,
            updated_at = now();

        SELECT COALESCE(SUM(s.impression_count), 0)::BIGINT
        INTO v_shard_total
        FROM public.ad_impression_shards s
        WHERE s.ad_id = p_ad_id;
    END IF;

    -- Always add v_safe_delta atomically to addsactive.impression_count (taking GREATEST with shard sum)
    -- so views recorded via claim_ad_earning_atomic (direct row increment) and views recorded via
    -- /api/seen or Redis buffer flushes never cancel or mask each other.
    UPDATE public.addsactive a
    SET
        impression_count = GREATEST(COALESCE(a.impression_count, 0) + v_safe_delta, v_shard_total)::INT,
        rollover_balance = CASE
            WHEN a.daily_impression_cap IS NOT NULL AND a.daily_impression_cap > 0 AND (a.last_reset_date IS NULL OR a.last_reset_date < v_today) THEN
                GREATEST(
                    0,
                    COALESCE(a.rollover_balance, 0)
                    + GREATEST(0, a.daily_impression_cap - COALESCE(a.daily_impression_count, 0))
                    - GREATEST(0, v_safe_delta - a.daily_impression_cap)
                )
            WHEN a.daily_impression_cap IS NOT NULL AND a.daily_impression_cap > 0 AND (COALESCE(a.daily_impression_count, 0) + v_safe_delta) > a.daily_impression_cap THEN
                GREATEST(
                    0,
                    COALESCE(a.rollover_balance, 0)
                    - ((COALESCE(a.daily_impression_count, 0) + v_safe_delta) - GREATEST(a.daily_impression_cap, COALESCE(a.daily_impression_count, 0)))
                )
            ELSE COALESCE(a.rollover_balance, 0)
        END,
        daily_impression_count = CASE
            WHEN a.last_reset_date IS NULL OR a.last_reset_date < v_today THEN v_safe_delta
            ELSE COALESCE(a.daily_impression_count, 0) + v_safe_delta
        END,
        last_reset_date = v_today,
        completed_at = CASE
            WHEN (
                NOT COALESCE(a.is_admin_post, FALSE)
                AND COALESCE(a.impressions, 0) > 0
                AND GREATEST(COALESCE(a.impression_count, 0) + v_safe_delta, v_shard_total) >= a.impressions
            )
            THEN COALESCE(a.completed_at, now())
            ELSE a.completed_at
        END
    WHERE a.id = p_ad_id
    RETURNING
        COALESCE(impression_count, 0)::BIGINT,
        COALESCE(impressions, 0)::BIGINT,
        (
            NOT COALESCE(is_admin_post, FALSE)
            AND COALESCE(impressions, 0) > 0
            AND COALESCE(impression_count, 0)::BIGINT >= COALESCE(impressions, 0)
        )
    INTO v_new_total, v_target, v_exhausted;

    IF NOT FOUND THEN
        -- Update completed_ads / adds if already archived so late buffered deltas are never dropped
        IF to_regclass('public.completed_ads') IS NOT NULL THEN
            UPDATE public.completed_ads
            SET impression_count = COALESCE(impression_count, 0) + v_safe_delta
            WHERE id = p_ad_id
            RETURNING COALESCE(impression_count, 0)::BIGINT, COALESCE(impressions, 0)::BIGINT, TRUE
            INTO v_new_total, v_target, v_exhausted;
        END IF;

        IF v_new_total = 0 THEN
            UPDATE public.adds
            SET impression_count = COALESCE(impression_count, 0) + v_safe_delta
            WHERE id = p_ad_id
            RETURNING COALESCE(impression_count, 0)::BIGINT, COALESCE(impressions, 0)::BIGINT
            INTO v_new_total, v_target;
        ELSE
            UPDATE public.adds
            SET impression_count = GREATEST(COALESCE(impression_count, 0), v_new_total)::INT
            WHERE id = p_ad_id;
        END IF;

        RETURN QUERY SELECT COALESCE(v_new_total, 0)::BIGINT, COALESCE(v_target, 0)::BIGINT, COALESCE(v_exhausted, FALSE);
        RETURN;
    END IF;

    UPDATE public.adds
    SET
        impression_count = GREATEST(COALESCE(impression_count, 0), v_new_total)::INT,
        daily_impression_count = CASE
            WHEN last_reset_date IS NULL OR last_reset_date < v_today THEN v_safe_delta
            ELSE COALESCE(daily_impression_count, 0) + v_safe_delta
        END,
        last_reset_date = v_today,
        completed_at = CASE
            WHEN v_exhausted THEN COALESCE(completed_at, now())
            ELSE completed_at
        END
    WHERE id = p_ad_id;

    IF v_exhausted THEN
        PERFORM public.archive_completed_ad(p_ad_id);
    END IF;

    RETURN QUERY SELECT v_new_total, v_target, v_exhausted;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_impressions_bulk(UUID, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_impressions_bulk(UUID, INT, INT) TO service_role;

-- ==============================================================================
-- SECTION 5: FIX record_user_ad_impression_atomic & record_ad_seen (UTC today_view_count + atomic sync)
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.record_user_ad_impression_atomic(
    p_ad_id UUID,
    p_user_email TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email_clean TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_existing_id UUID;
    v_today DATE := (timezone('utc'::text, now()))::date;
BEGIN
    IF p_ad_id IS NULL OR v_email_clean = '' THEN
        RETURN;
    END IF;

    SELECT id INTO v_existing_id
    FROM public.ad_impressions
    WHERE ad_id = p_ad_id AND lower(user_email) = v_email_clean
    LIMIT 1
    FOR UPDATE;

    IF v_existing_id IS NOT NULL THEN
        UPDATE public.ad_impressions
        SET
            view_count = COALESCE(view_count, 0) + 1,
            today_view_count = CASE
                WHEN last_viewed_at IS NOT NULL AND (last_viewed_at AT TIME ZONE 'utc')::date = v_today
                THEN COALESCE(today_view_count, 0) + 1
                ELSE 1
            END,
            last_viewed_at = now()
        WHERE id = v_existing_id;
    ELSE
        INSERT INTO public.ad_impressions (ad_id, user_email, view_count, today_view_count, last_viewed_at)
        VALUES (p_ad_id, v_email_clean, 1, 1, now());
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.record_user_ad_impression_atomic(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_user_ad_impression_atomic(UUID, TEXT) TO service_role;

DROP FUNCTION IF EXISTS public.record_ad_seen(UUID, TEXT);
CREATE OR REPLACE FUNCTION public.record_ad_seen(
    p_ad_id UUID,
    p_user_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email_clean TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_res RECORD;
BEGIN
    IF p_ad_id IS NULL OR v_email_clean = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'ad_id and user_email are required');
    END IF;

    PERFORM public.record_user_ad_impression_atomic(p_ad_id, v_email_clean);

    SELECT new_impression_count, target_impressions, is_exhausted
    INTO v_res
    FROM public.increment_ad_impressions_bulk(p_ad_id, 1, NULL)
    LIMIT 1;

    RETURN jsonb_build_object(
        'success', true,
        'ad_id', p_ad_id,
        'impression_count', COALESCE(v_res.new_impression_count, 0),
        'target_impressions', COALESCE(v_res.target_impressions, 0),
        'is_exhausted', COALESCE(v_res.is_exhausted, false)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.record_ad_seen(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_ad_seen(UUID, TEXT) TO service_role;

-- ==============================================================================
-- SECTION 6: ATOMIC HIGHLIGHT IMPRESSIONS BULK RPC
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.increment_highlight_impressions_bulk(
    p_highlight_id UUID,
    p_count INT DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_count INT := GREATEST(1, COALESCE(p_count, 1));
    v_new_val INT := 0;
    v_tmp INT;
    v_updated BOOLEAN := FALSE;
BEGIN
    IF p_highlight_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'p_highlight_id is required');
    END IF;

    IF to_regclass('public.newsactive') IS NOT NULL THEN
        UPDATE public.newsactive
        SET impression_count = COALESCE(impression_count, 0) + v_count
        WHERE id = p_highlight_id
        RETURNING impression_count INTO v_tmp;
        IF FOUND THEN
            v_updated := TRUE;
            v_new_val := GREATEST(v_new_val, COALESCE(v_tmp, 0));
        END IF;
    END IF;

    IF to_regclass('public.news') IS NOT NULL THEN
        UPDATE public.news
        SET impression_count = GREATEST(COALESCE(impression_count, 0) + v_count, v_new_val)
        WHERE id = p_highlight_id
        RETURNING impression_count INTO v_tmp;
        IF FOUND THEN
            v_updated := TRUE;
            v_new_val := GREATEST(v_new_val, COALESCE(v_tmp, 0));
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'success', v_updated,
        'highlight_id', p_highlight_id,
        'delta', v_count,
        'impression_count', v_new_val
    );
END;
$$;

REVOKE ALL ON FUNCTION public.increment_highlight_impressions_bulk(UUID, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_highlight_impressions_bulk(UUID, INT) TO service_role;

COMMIT;

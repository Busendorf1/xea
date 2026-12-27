-- ==============================================================================
-- Migration: 20261225050000_add_clicks_share_and_fix_batch_rpc_rec6.sql
-- Purpose (Recommendation #6 / P0 #6):
--   1. Add `clicks_share INTEGER NOT NULL DEFAULT 0` to `public.addsactive`,
--      `public.adds`, `public.completed_ads`, and `public.addscompleted`
--      (plus `successful_ads`, `unsuccessful_ads`, `archived_ads` when present;
--      note `campaign_insights` does not exist in this repository's schema).
--   2. Update `public.increment_ad_clicks_batch(UUID[], TEXT[], INT[])` to map
--      `WHEN 'share' THEN 'share'` and update `clicks_share` instead of
--      corrupting `clicks_website`, preserving ALL Rec #27 hardening:
--        - `SECURITY DEFINER`
--        - `SET search_path = public, pg_temp`
--        - `SET statement_timeout = '10s'`
--        - `SET lock_timeout = '2s'`
--        - Canonical lock ordering: `addsactive -> adds -> completed_ads`,
--          each sorted `ORDER BY t.id ASC FOR UPDATE OF t`
--        - `REVOKE ALL ... FROM PUBLIC, anon, authenticated`
--        - `GRANT EXECUTE ... TO service_role`
--   3. Update `public.increment_ad_clicks_bulk(UUID, TEXT, INT)` so fallback
--      RPC calls also map `'share'` -> `'clicks_share'` instead of
--      `'clicks_website'`, hardened with `pg_temp` and Rec #27 timeouts.
--   4. Update `public.archive_completed_ad(UUID)` (preserving ALL Rec #3
--      dynamic column intersection, `ad_media -> ad_media_url`, Rec #1 boost
--      & bid invariants, and `DELETE FROM bidded_ads`/`addsactive`) so
--      `clicks_share` uses `COALESCE(..., 0)` on INSERT and `GREATEST(...)`
--      on `ON CONFLICT (id) DO UPDATE`.
--
--   DEPLOY ORDER:
--     1. Apply this SQL migration FIRST (metadata-only DDL on PG 11+).
--     2. Deploy Web API / Edge Functions / Mobile app changes that buffer and
--        display `clicks_share` and route `'share'` -> `buffer:{clicks_share}`.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ------------------------------------------------------------------------------
-- 1. Add clicks_share column across ad & insight tables
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_tbl TEXT;
BEGIN
    FOREACH v_tbl IN ARRAY ARRAY[
        'addsactive',
        'adds',
        'completed_ads',
        'addscompleted',
        'successful_ads',
        'unsuccessful_ads',
        'archived_ads'
    ] LOOP
        IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
            EXECUTE format(
                'ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS clicks_share INTEGER NOT NULL DEFAULT 0',
                v_tbl
            );
        END IF;
    END LOOP;
END;
$$;

-- ------------------------------------------------------------------------------
-- 2. increment_ad_clicks_batch (preserves Rec #27 lock ordering & hardening)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.increment_ad_clicks_batch(
    p_ad_ids UUID[],
    p_click_types TEXT[],
    p_deltas INT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_updated_count INT := 0;
BEGIN
    IF p_ad_ids IS NULL OR p_click_types IS NULL OR p_deltas IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN jsonb_build_object('success', true, 'updated_count', 0);
    END IF;

    -- Explicit planner-independent canonical lock ordering:
    -- addsactive -> adds -> completed_ads, each sorted by id ASC.
    PERFORM t.id
    FROM public.addsactive t
    JOIN (
        SELECT DISTINCT u.a_id AS id
        FROM unnest(p_ad_ids) AS u(a_id)
        WHERE u.a_id IS NOT NULL
    ) ids ON ids.id = t.id
    ORDER BY t.id ASC
    FOR UPDATE OF t;

    PERFORM t.id
    FROM public.adds t
    JOIN (
        SELECT DISTINCT u.a_id AS id
        FROM unnest(p_ad_ids) AS u(a_id)
        WHERE u.a_id IS NOT NULL
    ) ids ON ids.id = t.id
    ORDER BY t.id ASC
    FOR UPDATE OF t;

    PERFORM t.id
    FROM public.completed_ads t
    JOIN (
        SELECT DISTINCT u.a_id AS id
        FROM unnest(p_ad_ids) AS u(a_id)
        WHERE u.a_id IS NOT NULL
    ) ids ON ids.id = t.id
    ORDER BY t.id ASC
    FOR UPDATE OF t;

    WITH raw_items AS (
        SELECT
            a_id,
            CASE lower(trim(COALESCE(c_type, '')))
                WHEN 'phone' THEN 'phone'
                WHEN 'whatsapp' THEN 'whatsapp'
                WHEN 'website' THEN 'website'
                WHEN 'visit_website' THEN 'website'
                WHEN 'brand_visit' THEN 'website'
                WHEN 'share' THEN 'share'
                WHEN 'email' THEN 'email'
                WHEN 'ios' THEN 'ios'
                WHEN 'android' THEN 'android'
                WHEN 'watch_now' THEN 'watch_now'
                WHEN 'action_watch_now' THEN 'watch_now'
                WHEN 'read_more' THEN 'read_more'
                WHEN 'poll' THEN 'poll'
                WHEN 'poll_vote' THEN 'poll'
                ELSE 'product_cta'
            END AS canonical_type,
            GREATEST(1, COALESCE(d, 1))::INT AS delta
        FROM unnest(p_ad_ids, p_click_types, p_deltas) AS t(a_id, c_type, d)
        WHERE a_id IS NOT NULL
    ),
    agg AS (
        SELECT
            a_id,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'phone'), 0)::INT AS d_phone,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'whatsapp'), 0)::INT AS d_whatsapp,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'website'), 0)::INT AS d_website,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'share'), 0)::INT AS d_share,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'email'), 0)::INT AS d_email,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'ios'), 0)::INT AS d_ios,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'android'), 0)::INT AS d_android,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'watch_now'), 0)::INT AS d_watch_now,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'read_more'), 0)::INT AS d_read_more,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'poll'), 0)::INT AS d_poll,
            COALESCE(SUM(delta) FILTER (WHERE canonical_type = 'product_cta'), 0)::INT AS d_product_cta
        FROM raw_items
        GROUP BY a_id
        ORDER BY a_id ASC
    ),
    u1 AS (
        UPDATE public.addsactive t
        SET
            clicks_phone = COALESCE(t.clicks_phone, 0) + agg.d_phone,
            clicks_whatsapp = COALESCE(t.clicks_whatsapp, 0) + agg.d_whatsapp,
            clicks_website = COALESCE(t.clicks_website, 0) + agg.d_website,
            clicks_share = COALESCE(t.clicks_share, 0) + agg.d_share,
            clicks_email = COALESCE(t.clicks_email, 0) + agg.d_email,
            clicks_ios = COALESCE(t.clicks_ios, 0) + agg.d_ios,
            clicks_android = COALESCE(t.clicks_android, 0) + agg.d_android,
            clicks_watch_now = COALESCE(t.clicks_watch_now, 0) + agg.d_watch_now,
            clicks_read_more = COALESCE(t.clicks_read_more, 0) + agg.d_read_more,
            clicks_poll = COALESCE(t.clicks_poll, 0) + agg.d_poll,
            clicks_product_cta = COALESCE(t.clicks_product_cta, 0) + agg.d_product_cta
        FROM agg
        WHERE t.id = agg.a_id
        RETURNING t.id
    ),
    u2 AS (
        UPDATE public.adds t
        SET
            clicks_phone = COALESCE(t.clicks_phone, 0) + agg.d_phone,
            clicks_whatsapp = COALESCE(t.clicks_whatsapp, 0) + agg.d_whatsapp,
            clicks_website = COALESCE(t.clicks_website, 0) + agg.d_website,
            clicks_share = COALESCE(t.clicks_share, 0) + agg.d_share,
            clicks_email = COALESCE(t.clicks_email, 0) + agg.d_email,
            clicks_ios = COALESCE(t.clicks_ios, 0) + agg.d_ios,
            clicks_android = COALESCE(t.clicks_android, 0) + agg.d_android,
            clicks_watch_now = COALESCE(t.clicks_watch_now, 0) + agg.d_watch_now,
            clicks_read_more = COALESCE(t.clicks_read_more, 0) + agg.d_read_more,
            clicks_poll = COALESCE(t.clicks_poll, 0) + agg.d_poll,
            clicks_product_cta = COALESCE(t.clicks_product_cta, 0) + agg.d_product_cta
        FROM agg
        WHERE t.id = agg.a_id
        RETURNING t.id
    ),
    u3 AS (
        UPDATE public.completed_ads t
        SET
            clicks_phone = COALESCE(t.clicks_phone, 0) + agg.d_phone,
            clicks_whatsapp = COALESCE(t.clicks_whatsapp, 0) + agg.d_whatsapp,
            clicks_website = COALESCE(t.clicks_website, 0) + agg.d_website,
            clicks_share = COALESCE(t.clicks_share, 0) + agg.d_share,
            clicks_email = COALESCE(t.clicks_email, 0) + agg.d_email,
            clicks_ios = COALESCE(t.clicks_ios, 0) + agg.d_ios,
            clicks_android = COALESCE(t.clicks_android, 0) + agg.d_android,
            clicks_watch_now = COALESCE(t.clicks_watch_now, 0) + agg.d_watch_now,
            clicks_read_more = COALESCE(t.clicks_read_more, 0) + agg.d_read_more,
            clicks_poll = COALESCE(t.clicks_poll, 0) + agg.d_poll,
            clicks_product_cta = COALESCE(t.clicks_product_cta, 0) + agg.d_product_cta
        FROM agg
        WHERE t.id = agg.a_id
        RETURNING t.id
    )
    SELECT (
        SELECT COUNT(DISTINCT id)::INT FROM (
            SELECT id FROM u1 UNION SELECT id FROM u2 UNION SELECT id FROM u3
        ) all_ids
    ) INTO v_updated_count;

    RETURN jsonb_build_object('success', true, 'updated_count', COALESCE(v_updated_count, 0));
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_clicks_batch(UUID[], TEXT[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_clicks_batch(UUID[], TEXT[], INT[]) TO service_role;

-- ------------------------------------------------------------------------------
-- 3. increment_ad_clicks_bulk (fix 'share' -> 'clicks_share' in fallback RPC)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.increment_ad_clicks_bulk(
    p_ad_id UUID,
    p_click_type TEXT,
    p_count INT DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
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
        WHEN v_raw IN ('website', 'visit_website', 'brand_visit') THEN 'clicks_website'
        WHEN v_raw = 'share' THEN 'clicks_share'
        WHEN v_raw = 'email' THEN 'clicks_email'
        WHEN v_raw = 'ios' THEN 'clicks_ios'
        WHEN v_raw = 'android' THEN 'clicks_android'
        WHEN v_raw IN ('watch_now', 'action_watch_now') THEN 'clicks_watch_now'
        WHEN v_raw = 'read_more' THEN 'clicks_read_more'
        WHEN v_raw IN ('poll', 'poll_vote') THEN 'clicks_poll'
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

-- ------------------------------------------------------------------------------
-- 4. archive_completed_ad (Rec #3 verbatim + GREATEST/COALESCE for clicks_share)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.archive_completed_ad(p_ad_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_target_table TEXT;
    v_src_has_ad_media BOOLEAN := FALSE;
    v_src_has_ad_media_url BOOLEAN := FALSE;
    v_src_has_boosted_amount BOOLEAN := FALSE;
    v_tgt_has_poll_total_votes BOOLEAN := FALSE;
    v_src_has_poll_total_votes BOOLEAN := FALSE;
    v_tgt_has_id BOOLEAN := FALSE;
    v_col RECORD;
    v_insert_cols TEXT;
    v_select_exprs TEXT;
    v_update_sets TEXT;
    v_select_expr TEXT;
    v_update_expr TEXT;
    v_sql TEXT;
BEGIN
    IF p_ad_id IS NULL OR to_regclass('public.addsactive') IS NULL THEN
        RETURN;
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'ad_media'
    ) INTO v_src_has_ad_media;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'ad_media_url'
    ) INTO v_src_has_ad_media_url;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'boosted_amount'
    ) INTO v_src_has_boosted_amount;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'poll_total_votes'
    ) INTO v_src_has_poll_total_votes;

    FOREACH v_target_table IN ARRAY ARRAY['completed_ads', 'addscompleted'] LOOP
        IF to_regclass('public.' || v_target_table) IS NULL THEN
            CONTINUE;
        END IF;

        v_insert_cols := NULL;
        v_select_exprs := NULL;
        v_update_sets := NULL;
        v_tgt_has_id := FALSE;
        v_tgt_has_poll_total_votes := FALSE;

        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = v_target_table AND column_name = 'id'
        ) INTO v_tgt_has_id;

        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = v_target_table AND column_name = 'poll_total_votes'
        ) INTO v_tgt_has_poll_total_votes;

        FOR v_col IN
            SELECT
                c_tgt.column_name,
                c_src.column_name AS src_column_name
            FROM information_schema.columns c_tgt
            LEFT JOIN information_schema.columns c_src
              ON c_src.table_schema = c_tgt.table_schema
             AND c_src.table_name = 'addsactive'
             AND c_src.column_name = c_tgt.column_name
            WHERE c_tgt.table_schema = 'public'
              AND c_tgt.table_name = v_target_table
              AND COALESCE(c_tgt.is_generated, 'NEVER') = 'NEVER'
              AND (
                    c_src.column_name IS NOT NULL
                    OR (c_tgt.column_name = 'ad_media_url' AND (v_src_has_ad_media OR v_src_has_ad_media_url))
                    OR c_tgt.column_name = 'completed_at'
              )
            ORDER BY c_tgt.ordinal_position
        LOOP
            v_select_expr := NULL;
            IF v_col.column_name = 'ad_media_url' THEN
                IF v_src_has_ad_media AND v_src_has_ad_media_url THEN
                    v_select_expr := 'COALESCE(NULLIF(BTRIM(src.ad_media), ''''), NULLIF(BTRIM(src.ad_media_url), ''''))';
                ELSIF v_src_has_ad_media THEN
                    v_select_expr := 'src.ad_media';
                ELSE
                    v_select_expr := 'src.ad_media_url';
                END IF;
            ELSIF v_col.column_name = 'completed_at' THEN
                IF v_col.src_column_name IS NOT NULL THEN
                    v_select_expr := 'COALESCE(src.completed_at, timezone(''utc''::text, now()))';
                ELSE
                    v_select_expr := 'timezone(''utc''::text, now())';
                END IF;
            ELSIF v_col.column_name = 'is_boosted' THEN
                IF v_src_has_boosted_amount THEN
                    v_select_expr := '(COALESCE(src.is_boosted, FALSE) OR COALESCE(src.boosted_amount, 0) > 0)';
                ELSE
                    v_select_expr := 'COALESCE(src.is_boosted, FALSE)';
                END IF;
            ELSIF v_col.column_name IN (
                'is_bidded', 'is_admin_post', 'is_ai_content', 'is_rollover'
            ) THEN
                v_select_expr := format('COALESCE(src.%I, FALSE)', v_col.src_column_name);
            ELSIF v_col.column_name IN ('allow_bookmark', 'display_mutual_button') THEN
                v_select_expr := format('COALESCE(src.%I, TRUE)', v_col.src_column_name);
            ELSIF v_col.column_name IN (
                'boosted_amount', 'impression_count', 'mutual_impression_count',
                'mutual_adds_count', 'fraud_intercepted_count', 'bookmark_count',
                'pitch_request_count', 'pending_pitch_count',
                'clicks_phone', 'clicks_whatsapp', 'clicks_website', 'clicks_share', 'clicks_email',
                'clicks_product_cta', 'clicks_ios', 'clicks_android',
                'clicks_watch_now', 'clicks_read_more', 'clicks_poll',
                'poll_total_votes', 'daily_impression_count', 'rollover_balance',
                'broadening_stage'
            ) THEN
                v_select_expr := format('COALESCE(src.%I, 0)', v_col.src_column_name);
            ELSIF v_col.column_name = 'mutual_targets' THEN
                v_select_expr := 'COALESCE(src.mutual_targets, ''{}''::TEXT[])';
            ELSIF v_col.column_name IN ('poll_options', 'poll_vote_counts') THEN
                v_select_expr := format('COALESCE(src.%I, ''[]''::JSONB)', v_col.src_column_name);
            ELSIF v_col.column_name = 'post_style' THEN
                v_select_expr := 'COALESCE(src.post_style, ''standard'')';
            ELSIF v_col.column_name = 'ad_type' THEN
                v_select_expr := 'COALESCE(src.ad_type, ''Standard'')';
            ELSE
                v_select_expr := format('src.%I', v_col.src_column_name);
            END IF;

            v_insert_cols := CASE
                WHEN v_insert_cols IS NULL THEN quote_ident(v_col.column_name)
                ELSE v_insert_cols || ', ' || quote_ident(v_col.column_name)
            END;
            v_select_exprs := CASE
                WHEN v_select_exprs IS NULL THEN v_select_expr
                ELSE v_select_exprs || ', ' || v_select_expr
            END;

            IF v_col.column_name = 'id' THEN
                CONTINUE;
            END IF;

            IF v_col.column_name = 'completed_at' THEN
                v_update_expr := 'completed_at = COALESCE(EXCLUDED.completed_at, timezone(''utc''::text, now()))';
            ELSIF v_col.column_name = 'created_at' THEN
                v_update_expr := format(
                    'created_at = COALESCE(public.%I.created_at, EXCLUDED.created_at)',
                    v_target_table
                );
            ELSIF v_col.column_name IN ('is_boosted', 'is_bidded', 'is_rollover', 'is_ai_content') THEN
                v_update_expr := format(
                    '%I = COALESCE(public.%I.%I, FALSE) OR COALESCE(EXCLUDED.%I, FALSE)',
                    v_col.column_name, v_target_table, v_col.column_name, v_col.column_name
                );
            ELSIF v_col.column_name IN (
                'boosted_amount', 'bid_price',
                'impression_count', 'mutual_impression_count', 'mutual_adds_count',
                'fraud_intercepted_count', 'bookmark_count',
                'pitch_request_count', 'pending_pitch_count',
                'clicks_phone', 'clicks_whatsapp', 'clicks_website', 'clicks_share', 'clicks_email',
                'clicks_product_cta', 'clicks_ios', 'clicks_android',
                'clicks_watch_now', 'clicks_read_more', 'clicks_poll',
                'poll_total_votes', 'daily_impression_count', 'rollover_balance',
                'broadening_stage'
            ) THEN
                v_update_expr := format(
                    '%I = GREATEST(COALESCE(public.%I.%I, 0), COALESCE(EXCLUDED.%I, 0))',
                    v_col.column_name, v_target_table, v_col.column_name, v_col.column_name
                );
            ELSIF v_col.column_name = 'mutual_targets' THEN
                v_update_expr := format(
                    'mutual_targets = CASE WHEN COALESCE(array_length(EXCLUDED.mutual_targets, 1), 0) > 0 THEN EXCLUDED.mutual_targets ELSE COALESCE(public.%I.mutual_targets, ''{}''::TEXT[]) END',
                    v_target_table
                );
            ELSIF v_col.column_name = 'poll_options' THEN
                v_update_expr := format(
                    'poll_options = CASE WHEN jsonb_typeof(EXCLUDED.poll_options) = ''array'' AND jsonb_array_length(EXCLUDED.poll_options) > 0 THEN EXCLUDED.poll_options ELSE public.%I.poll_options END',
                    v_target_table
                );
            ELSIF v_col.column_name = 'poll_vote_counts' THEN
                IF v_tgt_has_poll_total_votes AND v_src_has_poll_total_votes THEN
                    v_update_expr := format(
                        'poll_vote_counts = CASE WHEN COALESCE(EXCLUDED.poll_total_votes, 0) >= COALESCE(public.%I.poll_total_votes, 0) THEN EXCLUDED.poll_vote_counts ELSE public.%I.poll_vote_counts END',
                        v_target_table, v_target_table
                    );
                ELSE
                    v_update_expr := format(
                        'poll_vote_counts = COALESCE(EXCLUDED.poll_vote_counts, public.%I.poll_vote_counts)',
                        v_target_table
                    );
                END IF;
            ELSIF v_col.column_name = 'post_style' THEN
                v_update_expr := format(
                    'post_style = COALESCE(EXCLUDED.post_style, public.%I.post_style, ''standard'')',
                    v_target_table
                );
            ELSIF v_col.column_name = 'is_admin_post' THEN
                v_update_expr := format(
                    'is_admin_post = COALESCE(EXCLUDED.is_admin_post, public.%I.is_admin_post, FALSE)',
                    v_target_table
                );
            ELSIF v_col.column_name IN ('allow_bookmark', 'display_mutual_button') THEN
                v_update_expr := format(
                    '%I = COALESCE(EXCLUDED.%I, public.%I.%I, TRUE)',
                    v_col.column_name, v_col.column_name, v_target_table, v_col.column_name
                );
            ELSIF v_col.column_name IN ('ad_media_url', 'ad_media') THEN
                v_update_expr := format(
                    '%I = COALESCE(NULLIF(BTRIM(EXCLUDED.%I), ''''), public.%I.%I)',
                    v_col.column_name, v_col.column_name, v_target_table, v_col.column_name
                );
            ELSIF v_col.column_name = 'last_reset_date' THEN
                v_update_expr := format(
                    'last_reset_date = GREATEST(public.%I.last_reset_date, EXCLUDED.last_reset_date)',
                    v_target_table
                );
            ELSE
                v_update_expr := format(
                    '%I = COALESCE(EXCLUDED.%I, public.%I.%I)',
                    v_col.column_name, v_col.column_name, v_target_table, v_col.column_name
                );
            END IF;

            v_update_sets := CASE
                WHEN v_update_sets IS NULL THEN v_update_expr
                ELSE v_update_sets || ', ' || v_update_expr
            END;
        END LOOP;

        IF v_insert_cols IS NOT NULL AND v_insert_cols <> '' AND v_tgt_has_id THEN
            IF v_update_sets IS NOT NULL AND v_update_sets <> '' THEN
                v_sql := format(
                    'INSERT INTO public.%I (%s) SELECT %s FROM public.addsactive src WHERE src.id = $1 ON CONFLICT (id) DO UPDATE SET %s',
                    v_target_table, v_insert_cols, v_select_exprs, v_update_sets
                );
            ELSE
                v_sql := format(
                    'INSERT INTO public.%I (%s) SELECT %s FROM public.addsactive src WHERE src.id = $1 ON CONFLICT (id) DO NOTHING',
                    v_target_table, v_insert_cols, v_select_exprs
                );
            END IF;

            EXECUTE v_sql USING p_ad_id;
        END IF;
    END LOOP;

    IF to_regclass('public.bidded_ads') IS NOT NULL THEN
        DELETE FROM public.bidded_ads WHERE ad_id = p_ad_id;
    END IF;

    DELETE FROM public.addsactive WHERE id = p_ad_id;
END;
$$;

REVOKE ALL ON FUNCTION public.archive_completed_ad(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.archive_completed_ad(UUID) TO service_role;

COMMIT;

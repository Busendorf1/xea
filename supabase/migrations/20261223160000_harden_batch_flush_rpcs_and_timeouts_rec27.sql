-- ==============================================================================
-- Migration: 20261223160000_harden_batch_flush_rpcs_and_timeouts_rec27.sql
-- Purpose (Recommendation #27):
--   1. Remove TEMP TABLE _batch_imp_results from increment_ad_impressions_batch
--      to eliminate pg_class / pg_attribute / pg_type catalog churn and vacuum
--      overhead during high-frequency Redis write-behind flush cycles.
--   2. Aggregate duplicate IDs (GROUP BY / DISTINCT) and enforce deterministic,
--      planner-independent canonical lock ordering (imperative PERFORM ...
--      ORDER BY id ASC FOR UPDATE in order: addsactive -> adds -> completed_ads
--      -> addscompleted; newsactive -> news; users by id ASC) across ALL batch
--      flush RPCs to eliminate PostgreSQL 40P01 deadlocks.
--   3. Preserve exact 20261213200000 mutual impression mirroring in
--      increment_ad_mutual_impressions_batch (adds mirrors combined
--      upd_active UNION ALL upd_completed, never mutates orphan adds rows,
--      never touches paid impression_count or completed_at).
--   4. Harden increment_highlight_impressions_bulk (preserving exact signature
--      and JSONB return contract for highlightBuffer.ts, engagementHelpers.ts,
--      and Rec #19 per-item failure isolation tests) and add set-based
--      increment_highlight_impressions_batch(UUID[], INT[]).
--   5. Harden remaining batch flush RPCs that lacked ORDER BY / timeouts
--      (bulk_apply_atw_deltas, mark_rollover_notified_batch,
--      upsert_traffic_rollups_batch_atomic,
--      apply_ad_bookmark_count_deltas_batch, flush_bookmark_last_viewed_batch).
--   6. Enforce SET search_path = public, pg_temp, SET statement_timeout, and
--      SET lock_timeout across all hardened batch flush RPCs and remaining
--      hot RPCs that lacked them.
--   7. Strictly out of scope (Rec #28): public.claim_ad_earning_atomic is NOT
--      modified in this migration.
-- ==============================================================================

BEGIN;

-- ==============================================================================
-- 1. increment_ad_impressions_batch
--    Replaces TEMP TABLE _batch_imp_results with pure set-based CTEs +
--    RETURNING, aggregates duplicate IDs, acquires row locks imperatively in
--    strict canonical table order (addsactive -> adds -> completed_ads) and
--    row order (ORDER BY id ASC), and archives exhausted active ads in
--    ascending ad_id order after the set-based update finishes.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.increment_ad_impressions_batch(
    p_ad_ids UUID[],
    p_deltas INT[]
)
RETURNS TABLE (
    ad_id UUID,
    new_impression_count BIGINT,
    target_impressions BIGINT,
    is_exhausted BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_today DATE := (timezone('utc'::text, now()))::date;
    v_rec RECORD;
    v_exhausted_ids UUID[] := '{}'::UUID[];
    v_exhausted_id UUID;
BEGIN
    IF p_ad_ids IS NULL OR p_deltas IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN;
    END IF;

    -- Explicit planner-independent canonical lock ordering:
    -- addsactive -> adds -> completed_ads, each sorted by id ASC.
    PERFORM a.id
    FROM public.addsactive a
    JOIN (
        SELECT DISTINCT t.a_id AS id
        FROM unnest(p_ad_ids) AS t(a_id)
        WHERE t.a_id IS NOT NULL
    ) ids ON ids.id = a.id
    ORDER BY a.id ASC
    FOR UPDATE OF a;

    PERFORM a.id
    FROM public.adds a
    JOIN (
        SELECT DISTINCT t.a_id AS id
        FROM unnest(p_ad_ids) AS t(a_id)
        WHERE t.a_id IS NOT NULL
    ) ids ON ids.id = a.id
    ORDER BY a.id ASC
    FOR UPDATE OF a;

    PERFORM ca.id
    FROM public.completed_ads ca
    JOIN (
        SELECT DISTINCT t.a_id AS id
        FROM unnest(p_ad_ids) AS t(a_id)
        WHERE t.a_id IS NOT NULL
    ) ids ON ids.id = ca.id
    ORDER BY ca.id ASC
    FOR UPDATE OF ca;

    FOR v_rec IN
        WITH agg AS (
            SELECT
                t.a_id AS id,
                SUM(GREATEST(1, COALESCE(t.d, 1)))::INT AS delta
            FROM unnest(p_ad_ids, p_deltas) AS t(a_id, d)
            WHERE t.a_id IS NOT NULL
            GROUP BY t.a_id
            ORDER BY t.a_id ASC
        ),
        upd_active AS (
            UPDATE public.addsactive a
            SET
                impression_count = COALESCE(a.impression_count, 0) + agg.delta,
                daily_impression_count = CASE
                    WHEN a.last_reset_date IS NULL OR a.last_reset_date < v_today THEN agg.delta
                    ELSE COALESCE(a.daily_impression_count, 0) + agg.delta
                END,
                last_reset_date = v_today,
                completed_at = CASE
                    WHEN NOT COALESCE(a.is_admin_post, FALSE)
                         AND COALESCE(a.impressions, 0) > 0
                         AND (COALESCE(a.impression_count, 0) + agg.delta) >= a.impressions
                    THEN COALESCE(a.completed_at, now())
                    ELSE a.completed_at
                END
            FROM agg
            WHERE a.id = agg.id
            RETURNING
                a.id AS out_ad_id,
                COALESCE(a.impression_count, 0)::BIGINT AS out_new_imp,
                COALESCE(a.impressions, 0)::BIGINT AS out_target_imp,
                (
                    NOT COALESCE(a.is_admin_post, FALSE)
                    AND COALESCE(a.impressions, 0) > 0
                    AND COALESCE(a.impression_count, 0)::BIGINT >= COALESCE(a.impressions, 0)
                ) AS out_is_exhausted
        ),
        upd_adds AS (
            UPDATE public.adds a
            SET
                impression_count = COALESCE(ua.out_new_imp::INT, COALESCE(a.impression_count, 0) + agg.delta),
                daily_impression_count = CASE
                    WHEN a.last_reset_date IS NULL OR a.last_reset_date < v_today THEN agg.delta
                    ELSE COALESCE(a.daily_impression_count, 0) + agg.delta
                END,
                last_reset_date = v_today,
                completed_at = CASE
                    WHEN COALESCE(ua.out_is_exhausted, FALSE) THEN COALESCE(a.completed_at, now())
                    ELSE a.completed_at
                END
            FROM agg
            LEFT JOIN upd_active ua ON ua.out_ad_id = agg.id
            WHERE a.id = agg.id
            RETURNING a.id
        ),
        upd_completed AS (
            UPDATE public.completed_ads ca
            SET impression_count = COALESCE(ca.impression_count, 0) + agg.delta
            FROM agg
            WHERE ca.id = agg.id
              AND NOT EXISTS (SELECT 1 FROM upd_active ua WHERE ua.out_ad_id = agg.id)
            RETURNING
                ca.id AS out_ad_id,
                COALESCE(ca.impression_count, 0)::BIGINT AS out_new_imp,
                COALESCE(ca.impressions, 0)::BIGINT AS out_target_imp,
                TRUE AS out_is_exhausted
        ),
        all_results AS (
            SELECT ua.out_ad_id, ua.out_new_imp, ua.out_target_imp, ua.out_is_exhausted, TRUE AS out_from_active
            FROM upd_active ua
            UNION ALL
            SELECT uc.out_ad_id, uc.out_new_imp, uc.out_target_imp, uc.out_is_exhausted, FALSE AS out_from_active
            FROM upd_completed uc
        )
        SELECT
            r.out_ad_id,
            r.out_new_imp,
            r.out_target_imp,
            r.out_is_exhausted,
            r.out_from_active
        FROM all_results r
        ORDER BY r.out_ad_id ASC
    LOOP
        IF v_rec.out_from_active AND v_rec.out_is_exhausted THEN
            v_exhausted_ids := array_append(v_exhausted_ids, v_rec.out_ad_id);
        END IF;
        ad_id := v_rec.out_ad_id;
        new_impression_count := v_rec.out_new_imp;
        target_impressions := v_rec.out_target_imp;
        is_exhausted := v_rec.out_is_exhausted;
        RETURN NEXT;
    END LOOP;

    IF array_length(v_exhausted_ids, 1) IS NOT NULL THEN
        FOREACH v_exhausted_id IN ARRAY v_exhausted_ids LOOP
            PERFORM public.archive_completed_ad(v_exhausted_id);
        END LOOP;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_impressions_batch(UUID[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_impressions_batch(UUID[], INT[]) TO service_role;

-- ==============================================================================
-- 2. increment_ad_clicks_batch
--    Aggregates duplicate (ad_id, canonical_type) and acquires row locks
--    imperatively in canonical table order (addsactive -> adds ->
--    completed_ads) and row order (ORDER BY id ASC).
-- ==============================================================================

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
                WHEN 'share' THEN 'website'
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

-- ==============================================================================
-- 3. increment_ad_poll_votes_batch
--    Aggregates duplicate (ad_id, option_index) entries, acquires locks in
--    canonical table-first order (addsactive -> adds -> completed_ads ->
--    addscompleted) and row order (ORDER BY a_id ASC FOR UPDATE), and counts
--    distinct updated ad IDs accurately.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.increment_ad_poll_votes_batch(
    p_ad_ids UUID[],
    p_option_indices INT[],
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
    v_rec RECORD;
    v_table TEXT;
    v_tables TEXT[] := ARRAY['addsactive', 'adds', 'completed_ads', 'addscompleted'];
    v_opts JSONB;
    v_counts_raw JSONB;
    v_opt_count INT;
    v_counts INT[];
    v_total INT;
    v_idx INT;
    v_val INT;
    v_updated_ids UUID[] := '{}'::UUID[];
BEGIN
    IF p_ad_ids IS NULL OR p_option_indices IS NULL OR p_deltas IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN jsonb_build_object('success', true, 'updated_count', 0);
    END IF;

    FOREACH v_table IN ARRAY v_tables LOOP
        IF to_regclass('public.' || v_table) IS NOT NULL THEN
            FOR v_rec IN
                SELECT
                    a_id,
                    COALESCE(SUM(CASE WHEN opt_idx = 0 THEN delta ELSE 0 END), 0)::INT AS d0,
                    COALESCE(SUM(CASE WHEN opt_idx = 1 THEN delta ELSE 0 END), 0)::INT AS d1,
                    COALESCE(SUM(CASE WHEN opt_idx = 2 THEN delta ELSE 0 END), 0)::INT AS d2,
                    COALESCE(SUM(CASE WHEN opt_idx = 3 THEN delta ELSE 0 END), 0)::INT AS d3,
                    COALESCE(SUM(CASE WHEN opt_idx = 4 THEN delta ELSE 0 END), 0)::INT AS d4,
                    COALESCE(SUM(delta), 0)::INT AS d_total
                FROM (
                    SELECT
                        t.a_id,
                        t.opt_idx,
                        GREATEST(1, COALESCE(t.d, 1)) AS delta
                    FROM unnest(p_ad_ids, p_option_indices, p_deltas) AS t(a_id, opt_idx, d)
                    WHERE t.a_id IS NOT NULL AND t.opt_idx BETWEEN 0 AND 4
                ) s
                GROUP BY a_id
                ORDER BY a_id ASC
            LOOP
                EXECUTE format(
                    'SELECT poll_options, poll_vote_counts FROM public.%I WHERE id = $1 FOR UPDATE',
                    v_table
                )
                INTO v_opts, v_counts_raw
                USING v_rec.a_id;

                IF FOUND THEN
                    v_opt_count := CASE
                        WHEN v_opts IS NOT NULL AND jsonb_typeof(v_opts) = 'array' THEN LEAST(5, GREATEST(2, jsonb_array_length(v_opts)))
                        ELSE 5
                    END;
                    v_counts := ARRAY[]::INT[];
                    v_total := 0;
                    FOR v_idx IN 0..(v_opt_count - 1) LOOP
                        v_val := 0;
                        IF v_counts_raw IS NOT NULL AND jsonb_typeof(v_counts_raw) = 'array' AND v_idx < jsonb_array_length(v_counts_raw) THEN
                            BEGIN
                                v_val := GREATEST(0, COALESCE((v_counts_raw ->> v_idx)::INT, 0));
                            EXCEPTION WHEN others THEN
                                v_val := 0;
                            END;
                        END IF;
                        v_val := v_val + CASE v_idx
                            WHEN 0 THEN v_rec.d0
                            WHEN 1 THEN v_rec.d1
                            WHEN 2 THEN v_rec.d2
                            WHEN 3 THEN v_rec.d3
                            WHEN 4 THEN v_rec.d4
                            ELSE 0
                        END;
                        v_counts := array_append(v_counts, v_val);
                        v_total := v_total + v_val;
                    END LOOP;

                    EXECUTE format(
                        'UPDATE public.%I SET poll_vote_counts = $1, poll_total_votes = GREATEST(COALESCE(poll_total_votes, 0) + $2, $3), clicks_poll = COALESCE(clicks_poll, 0) + $2 WHERE id = $4',
                        v_table
                    ) USING to_jsonb(v_counts), v_rec.d_total, v_total, v_rec.a_id;

                    IF NOT (v_rec.a_id = ANY(v_updated_ids)) THEN
                        v_updated_ids := array_append(v_updated_ids, v_rec.a_id);
                    END IF;
                END IF;
            END LOOP;
        END IF;
    END LOOP;

    RETURN jsonb_build_object('success', true, 'updated_count', COALESCE(array_length(v_updated_ids, 1), 0));
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_poll_votes_batch(UUID[], INT[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_poll_votes_batch(UUID[], INT[], INT[]) TO service_role;

-- ==============================================================================
-- 4. increment_ad_mutual_adds_batch
--    Preserves 20261206020000 mutual_adds_count updates across addsactive,
--    adds, and completed_ads, with duplicate aggregation and explicit
--    planner-independent table/row lock ordering.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.increment_ad_mutual_adds_batch(
    p_ad_ids UUID[],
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
    IF p_ad_ids IS NULL OR p_deltas IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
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

    WITH agg AS (
        SELECT
            a_id,
            SUM(GREATEST(1, COALESCE(d, 1)))::INT AS delta
        FROM unnest(p_ad_ids, p_deltas) AS t(a_id, d)
        WHERE a_id IS NOT NULL
        GROUP BY a_id
        ORDER BY a_id ASC
    ),
    u1 AS (
        UPDATE public.addsactive t
        SET mutual_adds_count = COALESCE(t.mutual_adds_count, 0) + agg.delta
        FROM agg
        WHERE t.id = agg.a_id
        RETURNING t.id
    ),
    u2 AS (
        UPDATE public.adds t
        SET mutual_adds_count = COALESCE(t.mutual_adds_count, 0) + agg.delta
        FROM agg
        WHERE t.id = agg.a_id
        RETURNING t.id
    ),
    u3 AS (
        UPDATE public.completed_ads t
        SET mutual_adds_count = COALESCE(t.mutual_adds_count, 0) + agg.delta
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

REVOKE ALL ON FUNCTION public.increment_ad_mutual_adds_batch(UUID[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_mutual_adds_batch(UUID[], INT[]) TO service_role;

-- ==============================================================================
-- 5. increment_ad_mutual_impressions_batch
--    Preserves 20261213200000 mutual_targets cap, authoritative mirroring of
--    combined (upd_active UNION ALL upd_completed) into public.adds, and
--    addscompleted mirror (never touches paid impression_count or
--    completed_at, never mutates orphan adds rows), with explicit
--    planner-independent canonical lock ordering:
--    addsactive -> adds -> completed_ads -> addscompleted; ORDER BY id ASC.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.increment_ad_mutual_impressions_batch(
    p_ad_ids UUID[],
    p_deltas INT[]
)
RETURNS TABLE (
    ad_id UUID,
    new_mutual_impression_count BIGINT,
    mutual_target_count BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
BEGIN
    IF p_ad_ids IS NULL OR p_deltas IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN;
    END IF;

    -- Explicit planner-independent canonical lock ordering:
    -- addsactive -> adds -> completed_ads -> addscompleted, each sorted by id ASC.
    PERFORM a.id
    FROM public.addsactive a
    JOIN (
        SELECT DISTINCT u.a_id AS id
        FROM unnest(p_ad_ids) AS u(a_id)
        WHERE u.a_id IS NOT NULL
    ) ids ON ids.id = a.id
    ORDER BY a.id ASC
    FOR UPDATE OF a;

    PERFORM a.id
    FROM public.adds a
    JOIN (
        SELECT DISTINCT u.a_id AS id
        FROM unnest(p_ad_ids) AS u(a_id)
        WHERE u.a_id IS NOT NULL
    ) ids ON ids.id = a.id
    ORDER BY a.id ASC
    FOR UPDATE OF a;

    PERFORM ca.id
    FROM public.completed_ads ca
    JOIN (
        SELECT DISTINCT u.a_id AS id
        FROM unnest(p_ad_ids) AS u(a_id)
        WHERE u.a_id IS NOT NULL
    ) ids ON ids.id = ca.id
    ORDER BY ca.id ASC
    FOR UPDATE OF ca;

    IF to_regclass('public.addscompleted') IS NOT NULL THEN
        EXECUTE $lock_ac$
            SELECT ac.id
            FROM public.addscompleted ac
            JOIN (
                SELECT DISTINCT u.a_id AS id
                FROM unnest($1) AS u(a_id)
                WHERE u.a_id IS NOT NULL
            ) ids ON ids.id = ac.id
            ORDER BY ac.id ASC
            FOR UPDATE OF ac
        $lock_ac$
        USING p_ad_ids;
    END IF;

    RETURN QUERY
    WITH agg AS (
        SELECT
            a_id AS id,
            SUM(GREATEST(1, COALESCE(d, 1)))::INT AS delta
        FROM unnest(p_ad_ids, p_deltas) AS t(a_id, d)
        WHERE a_id IS NOT NULL
        GROUP BY a_id
        ORDER BY a_id ASC
    ),
    upd_active AS (
        UPDATE public.addsactive a
        SET mutual_impression_count = CASE
            WHEN COALESCE(array_length(a.mutual_targets, 1), 0) > 0
            THEN LEAST(
                COALESCE(array_length(a.mutual_targets, 1), 0),
                COALESCE(a.mutual_impression_count, 0) + agg.delta
            )
            ELSE COALESCE(a.mutual_impression_count, 0) + agg.delta
        END
        FROM agg
        WHERE a.id = agg.id
        RETURNING
            a.id AS ad_id,
            COALESCE(a.mutual_impression_count, 0)::BIGINT AS new_mutual,
            COALESCE(array_length(a.mutual_targets, 1), 0)::BIGINT AS target_mutual
    ),
    upd_completed AS (
        UPDATE public.completed_ads ca
        SET mutual_impression_count = CASE
            WHEN COALESCE(array_length(ca.mutual_targets, 1), 0) > 0
            THEN LEAST(
                COALESCE(array_length(ca.mutual_targets, 1), 0),
                COALESCE(ca.mutual_impression_count, 0) + agg.delta
            )
            ELSE COALESCE(ca.mutual_impression_count, 0) + agg.delta
        END
        FROM agg
        WHERE ca.id = agg.id
          AND NOT EXISTS (SELECT 1 FROM upd_active ua WHERE ua.ad_id = agg.id)
        RETURNING
            ca.id AS ad_id,
            COALESCE(ca.mutual_impression_count, 0)::BIGINT AS new_mutual,
            COALESCE(array_length(ca.mutual_targets, 1), 0)::BIGINT AS target_mutual
    ),
    combined AS (
        SELECT ua.ad_id, ua.new_mutual, ua.target_mutual FROM upd_active ua
        UNION ALL
        SELECT uc.ad_id, uc.new_mutual, uc.target_mutual FROM upd_completed uc
    ),
    upd_adds AS (
        UPDATE public.adds a
        SET mutual_impression_count = GREATEST(COALESCE(a.mutual_impression_count, 0), c.new_mutual::INT)
        FROM combined c
        WHERE a.id = c.ad_id
        RETURNING a.id
    )
    SELECT c.ad_id, c.new_mutual, c.target_mutual
    FROM combined c
    ORDER BY c.ad_id ASC;

    IF to_regclass('public.addscompleted') IS NOT NULL THEN
        EXECUTE $mirror$
            WITH agg AS (
                SELECT
                    a_id AS id,
                    SUM(GREATEST(1, COALESCE(d, 1)))::INT AS delta
                FROM unnest($1, $2) AS t(a_id, d)
                WHERE a_id IS NOT NULL
                GROUP BY a_id
                ORDER BY a_id ASC
            )
            UPDATE public.addscompleted ac
            SET mutual_impression_count = GREATEST(
                COALESCE(ac.mutual_impression_count, 0),
                COALESCE(
                    (SELECT ca.mutual_impression_count FROM public.completed_ads ca WHERE ca.id = ac.id),
                    CASE
                        WHEN COALESCE(array_length(ac.mutual_targets, 1), 0) > 0
                        THEN LEAST(
                            COALESCE(array_length(ac.mutual_targets, 1), 0),
                            COALESCE(ac.mutual_impression_count, 0) + agg.delta
                        )
                        ELSE COALESCE(ac.mutual_impression_count, 0) + agg.delta
                    END
                )
            )
            FROM agg
            WHERE ac.id = agg.id
              AND NOT EXISTS (SELECT 1 FROM public.addsactive aa WHERE aa.id = agg.id)
        $mirror$
        USING p_ad_ids, p_deltas;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_mutual_impressions_batch(UUID[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_mutual_impressions_batch(UUID[], INT[]) TO service_role;

-- ==============================================================================
-- 6. increment_highlight_impressions_bulk & increment_highlight_impressions_batch
--    Keeps increment_highlight_impressions_bulk(UUID, INT) 100% compatible with
--    lib/impressions/highlightBuffer.ts, engagementHelpers.ts, and Rec #19's
--    per-item failure-isolation tests, hardened with timeouts + search_path +
--    deterministic locking.
--    Adds set-based increment_highlight_impressions_batch(UUID[], INT[]) with
--    duplicate aggregation and explicit canonical lock ordering (newsactive ->
--    news, ORDER BY id ASC).
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.increment_highlight_impressions_bulk(
    p_highlight_id UUID,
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
    v_new_val INT := 0;
    v_tmp INT;
    v_updated BOOLEAN := FALSE;
BEGIN
    IF p_highlight_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'p_highlight_id is required');
    END IF;

    IF to_regclass('public.newsactive') IS NOT NULL THEN
        PERFORM na.id
        FROM public.newsactive na
        WHERE na.id = p_highlight_id
        ORDER BY na.id ASC
        FOR UPDATE OF na;

        UPDATE public.newsactive na
        SET impression_count = COALESCE(na.impression_count, 0) + v_count
        WHERE na.id = p_highlight_id
        RETURNING na.impression_count INTO v_tmp;

        IF FOUND THEN
            v_updated := TRUE;
            v_new_val := GREATEST(v_new_val, COALESCE(v_tmp, 0));
        END IF;
    END IF;

    IF to_regclass('public.news') IS NOT NULL THEN
        PERFORM n.id
        FROM public.news n
        WHERE n.id = p_highlight_id
        ORDER BY n.id ASC
        FOR UPDATE OF n;

        UPDATE public.news n
        SET impression_count = GREATEST(COALESCE(n.impression_count, 0) + v_count, v_new_val)
        WHERE n.id = p_highlight_id
        RETURNING n.impression_count INTO v_tmp;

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

CREATE OR REPLACE FUNCTION public.increment_highlight_impressions_batch(
    p_highlight_ids UUID[],
    p_deltas INT[]
)
RETURNS TABLE (
    highlight_id UUID,
    new_impression_count BIGINT,
    updated BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
BEGIN
    IF p_highlight_ids IS NULL OR p_deltas IS NULL OR array_length(p_highlight_ids, 1) IS NULL THEN
        RETURN;
    END IF;

    -- Explicit planner-independent canonical lock ordering: newsactive -> news
    PERFORM na.id
    FROM public.newsactive na
    JOIN (
        SELECT DISTINCT u.h_id AS id
        FROM unnest(p_highlight_ids) AS u(h_id)
        WHERE u.h_id IS NOT NULL
    ) ids ON ids.id = na.id
    ORDER BY na.id ASC
    FOR UPDATE OF na;

    PERFORM n.id
    FROM public.news n
    JOIN (
        SELECT DISTINCT u.h_id AS id
        FROM unnest(p_highlight_ids) AS u(h_id)
        WHERE u.h_id IS NOT NULL
    ) ids ON ids.id = n.id
    ORDER BY n.id ASC
    FOR UPDATE OF n;

    RETURN QUERY
    WITH agg AS (
        SELECT
            t.h_id AS id,
            SUM(GREATEST(1, COALESCE(t.d, 1)))::INT AS delta
        FROM unnest(p_highlight_ids, p_deltas) AS t(h_id, d)
        WHERE t.h_id IS NOT NULL
        GROUP BY t.h_id
        ORDER BY t.h_id ASC
    ),
    upd_active AS (
        UPDATE public.newsactive na
        SET impression_count = COALESCE(na.impression_count, 0) + agg.delta
        FROM agg
        WHERE na.id = agg.id
        RETURNING na.id AS h_id, COALESCE(na.impression_count, 0)::BIGINT AS new_imp
    ),
    upd_news AS (
        UPDATE public.news n
        SET impression_count = GREATEST(
            COALESCE(n.impression_count, 0) + agg.delta,
            COALESCE(ua.new_imp::INT, 0)
        )
        FROM agg
        LEFT JOIN upd_active ua ON ua.h_id = agg.id
        WHERE n.id = agg.id
        RETURNING n.id AS h_id, COALESCE(n.impression_count, 0)::BIGINT AS new_imp
    )
    SELECT
        agg.id AS highlight_id,
        GREATEST(COALESCE(ua.new_imp, 0), COALESCE(un.new_imp, 0))::BIGINT AS new_impression_count,
        (ua.h_id IS NOT NULL OR un.h_id IS NOT NULL) AS updated
    FROM agg
    LEFT JOIN upd_active ua ON ua.h_id = agg.id
    LEFT JOIN upd_news un ON un.h_id = agg.id
    ORDER BY agg.id ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_highlight_impressions_batch(UUID[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_highlight_impressions_batch(UUID[], INT[]) TO service_role;

-- ==============================================================================
-- 7. flush_ad_cta_clicks_batch & flush_ad_impression_telemetry_batch
--    Add deterministic ORDER BY before every INSERT ... ON CONFLICT / UPDATE
--    and enforce search_path, statement_timeout, and lock_timeout.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.flush_ad_cta_clicks_batch(
    p_ad_ids UUID[],
    p_user_emails TEXT[],
    p_click_types TEXT[],
    p_deltas INT[]
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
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
        ORDER BY ad_id ASC, user_email ASC, click_type ASC
    ),
    upserted AS (
        INSERT INTO public.ad_cta_clicks (ad_id, user_email, click_type, click_count, first_clicked_at, last_clicked_at)
        SELECT ad_id, user_email, click_type, delta, NOW(), NOW()
        FROM grouped_clicks
        ORDER BY ad_id ASC, user_email ASC, click_type ASC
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
        ORDER BY user_email ASC
    ),
    upserted_listeners AS (
        INSERT INTO public.admin_listener_rollup (user_email, total_clicks, buy_clicks, last_active_at, updated_at)
        SELECT user_email, total_clicks_delta, COALESCE(buy_clicks_delta, 0), NOW(), NOW()
        FROM user_totals
        ORDER BY user_email ASC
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
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_count INT := 0;
BEGIN
    IF p_ad_ids IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN 0;
    END IF;

    -- Explicit planner-independent lock ordering on ad_impressions
    PERFORM ai.ad_id
    FROM public.ad_impressions ai
    JOIN (
        SELECT DISTINCT
            t.ad_id,
            lower(trim(COALESCE(t.user_email, ''))) AS user_email
        FROM unnest(p_ad_ids, p_user_emails) AS t(ad_id, user_email)
        WHERE t.ad_id IS NOT NULL AND trim(COALESCE(t.user_email, '')) <> ''
    ) keys ON keys.ad_id = ai.ad_id AND keys.user_email = ai.user_email
    ORDER BY ai.ad_id ASC, ai.user_email ASC
    FOR UPDATE OF ai;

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
        ORDER BY ad_id ASC, user_email ASC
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
        ORDER BY user_email ASC
    ),
    upserted_listeners AS (
        INSERT INTO public.admin_listener_rollup (
            user_email, total_focus_seconds, total_earned, total_views, platform_retained_revenue, last_active_at, updated_at
        )
        SELECT user_email, focus_delta, earned_delta, view_delta, retained_delta, NOW(), NOW()
        FROM user_totals
        ORDER BY user_email ASC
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

-- ==============================================================================
-- 8. Additional batch flush RPCs hardened with duplicate aggregation,
--    deterministic ORDER BY row locking, search_path, statement_timeout,
--    and lock_timeout (preserving exact bodies & contracts).
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.bulk_apply_atw_deltas(
    p_emails TEXT[],
    p_deltas NUMERIC[]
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
    v_upgraded JSONB := '[]'::jsonb;
BEGIN
    IF p_emails IS NULL OR p_deltas IS NULL OR array_length(p_emails, 1) IS NULL THEN
        RETURN jsonb_build_object(
            'success', true,
            'updated_count', 0,
            'upgraded_users', '[]'::jsonb
        );
    END IF;

    -- Explicit canonical lock order on public.users by id ASC
    PERFORM u.id
    FROM public.users u
    JOIN (
        SELECT DISTINCT lower(trim(e)) AS norm_email
        FROM unnest(p_emails) AS t(e)
        WHERE e IS NOT NULL AND trim(e) <> ''
    ) keys ON keys.norm_email = u.email
    ORDER BY u.id ASC
    FOR UPDATE OF u;

    WITH deltas AS (
        SELECT lower(trim(e)) AS norm_email, SUM(val) AS delta
        FROM unnest(p_emails, p_deltas) AS t(e, val)
        WHERE e IS NOT NULL AND trim(e) <> '' AND val > 0
        GROUP BY lower(trim(e))
        ORDER BY lower(trim(e)) ASC
    ),
    pre_state AS (
        SELECT
            u.id,
            d.norm_email,
            d.delta,
            public.compute_atw_level(
                COALESCE(u.monetization_clicks, 0),
                COALESCE(u.attention_worth_score, 0.1000),
                COALESCE(u.atw_tier, 'ATW1')
            ) AS old_level,
            (
                COALESCE(u.is_affiliate, FALSE)
                OR COALESCE(u.is_career, FALSE)
                OR d.norm_email IN ('nonsom019@gmail.com', 'nonsom2023@gmail.com', 'admin@paayh.com', 'support@paayh.com')
            ) AS is_exempt
        FROM deltas d
        JOIN public.users u ON u.email = d.norm_email
        ORDER BY u.id ASC
    ),
    updated AS (
        UPDATE public.users u
        SET
            attention_worth_score = LEAST(1000000.0000, COALESCE(u.attention_worth_score, 0.1000) + ps.delta),
            atw_tier = CASE
                WHEN ps.is_exempt THEN 'Unlimited'
                ELSE 'ATW' || public.compute_atw_level(
                    COALESCE(u.monetization_clicks, 0),
                    LEAST(1000000.0000, COALESCE(u.attention_worth_score, 0.1000) + ps.delta),
                    COALESCE(u.atw_tier, 'ATW1')
                )::TEXT
            END
        FROM pre_state ps
        WHERE u.id = ps.id
        RETURNING
            ps.norm_email,
            ps.is_exempt,
            ps.old_level,
            public.compute_atw_level(
                COALESCE(u.monetization_clicks, 0),
                u.attention_worth_score,
                COALESCE(u.atw_tier, 'ATW1')
            ) AS new_level,
            u.atw_tier,
            u.attention_worth_score
    ),
    leveled_up AS (
        SELECT norm_email, atw_tier, new_level, attention_worth_score
        FROM updated
        WHERE NOT is_exempt
          AND new_level >= 2
          AND new_level > old_level
        ORDER BY norm_email ASC
    ),
    notified AS (
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            lu.norm_email,
            'ATW Level Upgraded to ' || lu.atw_tier,
            'Congratulations! Your ATW level has increased to ' || lu.atw_tier ||
            ', raising your new balance cap to ₦' || trim(to_char(lu.new_level * 30000, '999,999,990')) ||
            '. Please withdraw your earnings promptly so you don''t hit your limit.'
        FROM leveled_up lu
        WHERE to_regclass('public.notifications') IS NOT NULL
          AND NOT EXISTS (
              SELECT 1 FROM public.notifications n
              WHERE n.user_email = lu.norm_email
                AND n.title = 'ATW Level Upgraded to ' || lu.atw_tier
                AND n.created_at >= now() - INTERVAL '180 days'
          )
    )
    SELECT
        (SELECT COUNT(*)::INT FROM updated),
        COALESCE(
            (SELECT jsonb_agg(jsonb_build_object(
                'email', lu.norm_email,
                'atw_tier', lu.atw_tier,
                'new_level', lu.new_level,
                'attention_worth_score', lu.attention_worth_score
            ) ORDER BY lu.norm_email ASC) FROM leveled_up lu),
            '[]'::jsonb
        )
    INTO v_updated_count, v_upgraded;

    RETURN jsonb_build_object(
        'success', true,
        'updated_count', v_updated_count,
        'upgraded_users', COALESCE(v_upgraded, '[]'::jsonb)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.bulk_apply_atw_deltas(TEXT[], NUMERIC[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bulk_apply_atw_deltas(TEXT[], NUMERIC[]) TO service_role;

CREATE OR REPLACE FUNCTION public.mark_rollover_notified_batch(p_ad_ids UUID[])
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_updated INT := 0;
BEGIN
    IF p_ad_ids IS NULL OR cardinality(p_ad_ids) = 0 THEN
        RETURN 0;
    END IF;

    -- Explicit canonical lock ordering: addsactive -> adds, each sorted by id ASC.
    PERFORM a.id
    FROM public.addsactive a
    JOIN (
        SELECT DISTINCT t.a_id AS id
        FROM unnest(p_ad_ids) AS t(a_id)
        WHERE t.a_id IS NOT NULL
    ) ids ON ids.id = a.id
    WHERE a.rollover_notified_at IS NULL
    ORDER BY a.id ASC
    FOR UPDATE OF a;

    PERFORM a.id
    FROM public.adds a
    JOIN (
        SELECT DISTINCT t.a_id AS id
        FROM unnest(p_ad_ids) AS t(a_id)
        WHERE t.a_id IS NOT NULL
    ) ids ON ids.id = a.id
    WHERE a.rollover_notified_at IS NULL
    ORDER BY a.id ASC
    FOR UPDATE OF a;

    UPDATE public.addsactive
    SET rollover_notified_at = COALESCE(rollover_notified_at, now())
    WHERE id = ANY(p_ad_ids)
      AND rollover_notified_at IS NULL;

    GET DIAGNOSTICS v_updated = ROW_COUNT;

    UPDATE public.adds
    SET rollover_notified_at = COALESCE(rollover_notified_at, now())
    WHERE id = ANY(p_ad_ids)
      AND rollover_notified_at IS NULL;

    RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_rollover_notified_batch(UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_rollover_notified_batch(UUID[]) TO service_role;

CREATE OR REPLACE FUNCTION public.upsert_traffic_rollups_batch_atomic(
    p_daily_rows JSONB DEFAULT '[]'::jsonb,
    p_geo_rows JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_daily_count INT := 0;
    v_geo_count INT := 0;
BEGIN
    IF jsonb_typeof(p_daily_rows) = 'array' THEN
        WITH dedup_daily AS (
            SELECT
                (elem->>'day_date')::date AS day_date,
                MAX(GREATEST(0, COALESCE((elem->>'page_views')::bigint, 0))) AS page_views,
                MAX(GREATEST(0, COALESCE((elem->>'unique_visitors_est')::bigint, 0))) AS unique_visitors_est,
                MAX(GREATEST(0, COALESCE((elem->>'web_views')::bigint, 0))) AS web_views,
                MAX(GREATEST(0, COALESCE((elem->>'ios_views')::bigint, 0))) AS ios_views,
                MAX(GREATEST(0, COALESCE((elem->>'android_views')::bigint, 0))) AS android_views
            FROM jsonb_array_elements(p_daily_rows) AS elem
            WHERE (elem->>'day_date') IS NOT NULL
            GROUP BY (elem->>'day_date')::date
            ORDER BY (elem->>'day_date')::date ASC
        ),
        upserted_daily AS (
            INSERT INTO public.traffic_daily_totals (
                day_date, page_views, unique_visitors_est, web_views, ios_views, android_views, updated_at
            )
            SELECT day_date, page_views, unique_visitors_est, web_views, ios_views, android_views, now()
            FROM dedup_daily
            ORDER BY day_date ASC
            ON CONFLICT (day_date) DO UPDATE
            SET page_views = GREATEST(public.traffic_daily_totals.page_views, EXCLUDED.page_views),
                unique_visitors_est = GREATEST(public.traffic_daily_totals.unique_visitors_est, EXCLUDED.unique_visitors_est),
                web_views = GREATEST(public.traffic_daily_totals.web_views, EXCLUDED.web_views),
                ios_views = GREATEST(public.traffic_daily_totals.ios_views, EXCLUDED.ios_views),
                android_views = GREATEST(public.traffic_daily_totals.android_views, EXCLUDED.android_views),
                updated_at = now()
            RETURNING 1
        )
        SELECT COUNT(*)::INT INTO v_daily_count FROM upserted_daily;
    END IF;

    IF jsonb_typeof(p_geo_rows) = 'array' THEN
        WITH dedup_geo AS (
            SELECT
                (elem->>'day_date')::date AS day_date,
                upper(left(coalesce(elem->>'country_code', 'XX'), 8)) AS country_code,
                left(coalesce(elem->>'city', ''), 64) AS city,
                MAX(GREATEST(0, COALESCE((elem->>'visits')::bigint, 0))) AS visits
            FROM jsonb_array_elements(p_geo_rows) AS elem
            WHERE (elem->>'day_date') IS NOT NULL
            GROUP BY
                (elem->>'day_date')::date,
                upper(left(coalesce(elem->>'country_code', 'XX'), 8)),
                left(coalesce(elem->>'city', ''), 64)
            ORDER BY
                (elem->>'day_date')::date ASC,
                upper(left(coalesce(elem->>'country_code', 'XX'), 8)) ASC,
                left(coalesce(elem->>'city', ''), 64) ASC
        ),
        upserted_geo AS (
            INSERT INTO public.traffic_geo_daily (day_date, country_code, city, visits, updated_at)
            SELECT day_date, country_code, city, visits, now()
            FROM dedup_geo
            ORDER BY day_date ASC, country_code ASC, city ASC
            ON CONFLICT (day_date, country_code, city) DO UPDATE
            SET visits = GREATEST(public.traffic_geo_daily.visits, EXCLUDED.visits),
                updated_at = now()
            RETURNING 1
        )
        SELECT COUNT(*)::INT INTO v_geo_count FROM upserted_geo;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'dailyUpserted', COALESCE(v_daily_count, 0),
        'geoUpserted', COALESCE(v_geo_count, 0)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_traffic_rollups_batch_atomic(JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_traffic_rollups_batch_atomic(JSONB, JSONB) TO service_role;

CREATE OR REPLACE FUNCTION public.apply_ad_bookmark_count_deltas_batch(
    p_ad_ids UUID[],
    p_deltas INTEGER[]
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '1500ms'
AS $$
DECLARE
    v_updated INTEGER := 0;
BEGIN
    IF p_ad_ids IS NULL OR p_deltas IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN 0;
    END IF;

    PERFORM a.id
    FROM public.addsactive a
    JOIN (
        SELECT t.a_id AS id
        FROM unnest(p_ad_ids, p_deltas) AS t(a_id, d)
        WHERE t.a_id IS NOT NULL
        GROUP BY t.a_id
        HAVING SUM(COALESCE(t.d, 0)) <> 0
    ) ids ON ids.id = a.id
    ORDER BY a.id ASC
    FOR UPDATE OF a;

    WITH agg AS (
        SELECT
            t.a_id,
            SUM(COALESCE(t.d, 0))::INTEGER AS delta
        FROM unnest(p_ad_ids, p_deltas) AS t(a_id, d)
        WHERE t.a_id IS NOT NULL
        GROUP BY t.a_id
        HAVING SUM(COALESCE(t.d, 0)) <> 0
        ORDER BY t.a_id ASC
    )
    UPDATE public.addsactive a
    SET bookmark_count = GREATEST(0, COALESCE(a.bookmark_count, 0) + agg.delta)
    FROM agg
    WHERE a.id = agg.a_id;

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    RETURN COALESCE(v_updated, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_ad_bookmark_count_deltas_batch(UUID[], INTEGER[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_ad_bookmark_count_deltas_batch(UUID[], INTEGER[]) TO service_role;

CREATE OR REPLACE FUNCTION public.flush_bookmark_last_viewed_batch(
    p_emails TEXT[],
    p_viewed_at TIMESTAMPTZ[]
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '1500ms'
AS $$
DECLARE
    v_updated INTEGER := 0;
BEGIN
    IF p_emails IS NULL OR p_viewed_at IS NULL OR array_length(p_emails, 1) IS NULL THEN
        RETURN 0;
    END IF;

    PERFORM u.id
    FROM public.users u
    JOIN (
        SELECT
            lower(trim(t.e)) AS email_lower,
            MAX(t.v_at) AS max_viewed_at
        FROM unnest(p_emails, p_viewed_at) AS t(e, v_at)
        WHERE t.e IS NOT NULL
          AND trim(t.e) <> ''
          AND t.v_at IS NOT NULL
        GROUP BY lower(trim(t.e))
    ) agg ON agg.email_lower = u.email
    WHERE u.bookmarks_last_viewed_at IS NULL OR u.bookmarks_last_viewed_at < agg.max_viewed_at
    ORDER BY u.id ASC
    FOR UPDATE OF u;

    WITH agg AS (
        SELECT
            lower(trim(t.e)) AS email_lower,
            MAX(t.v_at) AS max_viewed_at
        FROM unnest(p_emails, p_viewed_at) AS t(e, v_at)
        WHERE t.e IS NOT NULL
          AND trim(t.e) <> ''
          AND t.v_at IS NOT NULL
        GROUP BY lower(trim(t.e))
        ORDER BY lower(trim(t.e)) ASC
    )
    UPDATE public.users u
    SET bookmarks_last_viewed_at = GREATEST(
        COALESCE(u.bookmarks_last_viewed_at, to_timestamp(0)),
        agg.max_viewed_at
    )
    FROM agg
    WHERE u.email = agg.email_lower
      AND (u.bookmarks_last_viewed_at IS NULL OR u.bookmarks_last_viewed_at < agg.max_viewed_at);

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    RETURN COALESCE(v_updated, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.flush_bookmark_last_viewed_batch(TEXT[], TIMESTAMPTZ[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flush_bookmark_last_viewed_batch(TEXT[], TIMESTAMPTZ[]) TO service_role;

-- ==============================================================================
-- 9. Apply statement_timeout, lock_timeout, and search_path = public, pg_temp
--    to remaining hot RPCs via ALTER FUNCTION (zero body drift / zero
--    regression risk on Rec #1-#26 logic).
--    NOTE: claim_ad_earning_atomic is intentionally excluded (Rec #28 scope).
-- ==============================================================================

DO $$
DECLARE
    v_spec RECORD;
BEGIN
    FOR v_spec IN
        SELECT * FROM (VALUES
            ('public.increment_ad_impressions_bulk(uuid,integer,integer)', '5s', '2s'),
            ('public.increment_ad_clicks_bulk(uuid,text,integer)', '5s', '2s'),
            ('public.increment_ad_mutual_impressions_bulk(uuid,integer)', '5s', '2s'),
            ('public.increment_ad_click(uuid,text)', '5s', '2s'),
            ('public.record_ad_seen(uuid,text)', '5s', '2s'),
            ('public.record_user_ad_impression_atomic(uuid,text)', '5s', '2s'),
            ('public.archive_completed_ad(uuid)', '10s', '2s'),
            ('public.get_user_bookmark_summary_atomic(text,timestamp with time zone,integer)', '5s', '2s'),
            ('public.get_user_bookmarks_page_atomic(text,integer,timestamp with time zone,uuid)', '5s', '2s'),
            ('public.delete_expired_news()', '15s', '2s'),
            ('public.delete_expired_completed_ads()', '15s', '2s'),
            ('public.delete_expired_notifications()', '15s', '2s'),
            ('public.get_ads_reserved_slots(uuid[])', '5s', '2s'),
            ('public.record_ad_cta_click_atomic(uuid,text,text)', '5s', '2s'),
            ('public.record_ad_impression_telemetry(uuid,text,integer,numeric)', '5s', '2s'),
            ('public.record_mutual_click_atomic(uuid,text,boolean)', '5s', '2s'),
            ('public.vote_ad_poll_atomic(uuid,text,smallint,boolean)', '5s', '2s'),
            ('public.toggle_ad_bookmark_atomic(text,uuid,text,boolean)', '5s', '2s'),
            ('public.flush_bookmark_messages_batch(uuid[],text[],text[],timestamp with time zone[])', '10s', '2s'),
            ('public.send_ad_bookmark_message_atomic(text,uuid,text)', '5s', '2s'),
            ('public.clear_ad_bookmarks_atomic(uuid,integer)', '10s', '2s'),
            ('public.process_ad_rollover_batch(uuid,integer)', '15s', '2s'),
            ('public.archive_expired_platform_ads(integer)', '15s', '2s'),
            ('public.remove_agent_followers_batch(text,integer)', '15s', '2s'),
            ('public.cleanup_orphaned_referrals_batch(integer)', '15s', '2s'),
            ('public.flush_affiliate_yield_shards_atomic(text)', '10s', '2s'),
            ('public.flush_agent_commission_shards_atomic(text,integer)', '10s', '2s'),
            ('public.record_user_security_event_atomic(text,text,text,text,text,text,jsonb)', '5s', '2s'),
            ('public.record_wallet_pin_attempt(text,boolean,integer,integer)', '5s', '2s'),
            ('public.get_ad_sharded_impression_total(uuid)', '5s', '2s'),
            ('public.record_sharded_ad_impression(uuid,integer)', '5s', '2s'),
            ('public.admin_list_bookmark_messages_lean(integer,integer,uuid,text,boolean)', '10s', '2s'),
            ('public.admin_list_bookmark_messages_dedup(integer,integer,uuid,text,boolean)', '10s', '2s'),
            ('public.get_campaign_daily_impression_buckets(uuid[],timestamp with time zone)', '5s', '2s'),
            ('public.get_campaign_moderation_counts(uuid[])', '5s', '2s'),
            ('public.get_client_personal_analytics_aggregates(text,timestamp with time zone,text,uuid[])', '10s', '2s'),
            ('public.get_ad_capacity_counts(text,text,text,text[],text[],text[],text[],text[])', '5s', '2s'),
            ('public.get_ad_audience_summary(uuid)', '5s', '2s'),
            ('public.get_active_bid_boost_sector_summary_atomic(text,integer,integer)', '5s', '2s'),
            ('public.increment_user_click_progress(text,integer)', '5s', '2s'),
            ('public.increment_ad_fraud_intercepted_atomic(uuid,bigint)', '5s', '2s'),
            ('public.resolve_transfer_recipient(text)', '5s', '2s'),
            ('public.mark_bookmarks_viewed_atomic(text)', '5s', '2s'),
            ('public.consume_ad_8h_window_quota(uuid,text,text,integer,integer)', '5s', '2s')
        ) AS t(sig, stmt_timeout, lck_timeout)
    LOOP
        IF to_regprocedure(v_spec.sig) IS NOT NULL THEN
            EXECUTE format(
                'ALTER FUNCTION %s SET search_path = public, pg_temp',
                v_spec.sig
            );
            EXECUTE format(
                'ALTER FUNCTION %s SET statement_timeout = %L',
                v_spec.sig,
                v_spec.stmt_timeout
            );
            EXECUTE format(
                'ALTER FUNCTION %s SET lock_timeout = %L',
                v_spec.sig,
                v_spec.lck_timeout
            );
        END IF;
    END LOOP;
END $$;

COMMIT;

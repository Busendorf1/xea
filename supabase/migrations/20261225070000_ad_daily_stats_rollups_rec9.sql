-- ==============================================================================
-- Migration: 20261225070000_ad_daily_stats_rollups_rec9.sql
-- Purpose (Recommendation #9 / P1 #1):
--   Replace fabricated daily clicks (`allocateClicksToBuckets`) and misbucketed
--   daily views (`ad_impressions.view_count` summed onto `last_viewed_at` day)
--   with real `(ad_id, stat_date)` daily view & click fact rollups:
--
--   1. Create `public.ad_daily_stats` keyed by `(ad_id, stat_date)` (UTC date)
--      with:
--        - `views`        BIGINT NOT NULL DEFAULT 0  (paid impressions)
--        - `mutual_views` BIGINT NOT NULL DEFAULT 0  (separate mutual impressions)
--        - `clicks`       BIGINT NOT NULL DEFAULT 0  (ALL 11 canonical click types,
--                                                     including 'share', matching
--                                                     getTotalAdClicks semantics)
--        - `clicks_share` BIGINT NOT NULL DEFAULT 0  (subset of `clicks` for share
--                                                     actions; never inflates
--                                                     clicks_website)
--        - `updated_at`   TIMESTAMPTZ NOT NULL DEFAULT now()
--      RLS enabled, PUBLIC/anon/authenticated revoked, service_role granted.
--
--   2. Atomically upsert `public.ad_daily_stats` inside ALL impression & click
--      write RPCs (preserving ALL Rec #27 lock-ordering, pg_temp, timeouts,
--      REVOKE/GRANT, 20261213200000 mutual cap/mirroring, and Rec #6
--      `clicks_share` mapping):
--        - `increment_ad_impressions_batch(UUID[], INT[])`
--        - `increment_ad_impressions_bulk(UUID, INT, INT)`
--        - `increment_ad_mutual_impressions_batch(UUID[], INT[])`
--        - `increment_ad_mutual_impressions_bulk(UUID, INT)`
--        - `increment_ad_clicks_batch(UUID[], TEXT[], INT[])`
--        - `increment_ad_clicks_bulk(UUID, TEXT, INT)`
--        - `increment_ad_poll_votes_batch(UUID[], INT[], INT[])`
--        - `vote_ad_poll_atomic(UUID, TEXT, SMALLINT, BOOLEAN)`
--      Lock order: addsactive -> adds -> completed_ads (-> addscompleted) ->
--      ad_daily_stats, each sorted `ORDER BY ad_id ASC` (zero per-user hot rows).
--
--   3. Add `public.get_campaign_daily_stats_buckets(UUID[], TIMESTAMPTZ)` reading
--      strictly from `public.ad_daily_stats`.
--
--   4. Update `public.get_campaign_daily_impression_buckets(UUID[], TIMESTAMPTZ)`
--      (backward-compatible signature) to read strictly from
--      `public.ad_daily_stats` (returning `(views + mutual_views)::BIGINT`),
--      NEVER querying `public.ad_impressions.last_viewed_at`, and harden with
--      `SET search_path = public, pg_temp`, `statement_timeout = '10s'`,
--      `lock_timeout = '2s'`, and `service_role`-only EXECUTE.
--
--   Note on pre-migration history:
--     No synthetic backfill is fabricated for past dates because historical
--     per-day click/view breakdowns were never persisted in Postgres. Existing
--     campaigns start accruing exact daily rollups immediately after this
--     migration is applied; unrecorded prior days honestly return 0.
--
--   DEPLOY ORDER:
--     1. Apply this SQL migration FIRST (after Rec #6 20261225050000 & Rec #8
--        20261225060000).
--     2. Deploy Web API & Edge Functions (`campaigns-action`).
--     3. Deploy Mobile client fix for `adAnalyticsMap[id]`.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ------------------------------------------------------------------------------
-- 1. Daily Rollup Table: public.ad_daily_stats
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ad_daily_stats (
    ad_id UUID NOT NULL,
    stat_date DATE NOT NULL,
    views BIGINT NOT NULL DEFAULT 0,
    mutual_views BIGINT NOT NULL DEFAULT 0,
    clicks BIGINT NOT NULL DEFAULT 0,
    clicks_share BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    PRIMARY KEY (ad_id, stat_date)
);

-- PRIMARY KEY (ad_id, stat_date) already supports backwards B-tree scans for
-- ORDER BY ad_id, stat_date DESC without a redundant non-CONCURRENTLY index.

ALTER TABLE public.ad_daily_stats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ad_daily_stats FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ad_daily_stats TO service_role;

-- ------------------------------------------------------------------------------
-- 2. increment_ad_impressions_batch
--    Preserves ALL Rec #27 invariants (zero temp tables, canonical pre-lock
--    addsactive -> adds -> completed_ads ordered by id ASC, duplicate
--    aggregation, archive_completed_ad after loop, pg_temp, timeouts, grants)
--    and atomically increments public.ad_daily_stats.views for UTC today.
-- ------------------------------------------------------------------------------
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
    v_daily_ids UUID[] := '{}'::UUID[];
    v_daily_deltas INT[] := '{}'::INT[];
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
                agg.delta AS out_delta,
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
                agg.delta AS out_delta,
                COALESCE(ca.impression_count, 0)::BIGINT AS out_new_imp,
                COALESCE(ca.impressions, 0)::BIGINT AS out_target_imp,
                TRUE AS out_is_exhausted
        ),
        all_results AS (
            SELECT ua.out_ad_id, ua.out_delta, ua.out_new_imp, ua.out_target_imp, ua.out_is_exhausted, TRUE AS out_from_active
            FROM upd_active ua
            UNION ALL
            SELECT uc.out_ad_id, uc.out_delta, uc.out_new_imp, uc.out_target_imp, uc.out_is_exhausted, FALSE AS out_from_active
            FROM upd_completed uc
        )
        SELECT
            r.out_ad_id,
            r.out_delta,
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
        IF v_rec.out_delta > 0 THEN
            v_daily_ids := array_append(v_daily_ids, v_rec.out_ad_id);
            v_daily_deltas := array_append(v_daily_deltas, v_rec.out_delta);
        END IF;
        ad_id := v_rec.out_ad_id;
        new_impression_count := v_rec.out_new_imp;
        target_impressions := v_rec.out_target_imp;
        is_exhausted := v_rec.out_is_exhausted;
        RETURN NEXT;
    END LOOP;

    -- Lock-ordered daily rollup upsert: sorted by (ad_id ASC, stat_date = v_today)
    IF array_length(v_daily_ids, 1) IS NOT NULL THEN
        INSERT INTO public.ad_daily_stats (ad_id, stat_date, views, updated_at)
        SELECT u.a_id, v_today, u.d::BIGINT, timezone('utc'::text, now())
        FROM unnest(v_daily_ids, v_daily_deltas) AS u(a_id, d)
        ORDER BY u.a_id ASC
        ON CONFLICT (ad_id, stat_date) DO UPDATE SET
            views = public.ad_daily_stats.views + EXCLUDED.views,
            updated_at = timezone('utc'::text, now());
    END IF;

    IF array_length(v_exhausted_ids, 1) IS NOT NULL THEN
        FOREACH v_exhausted_id IN ARRAY v_exhausted_ids LOOP
            PERFORM public.archive_completed_ad(v_exhausted_id);
        END LOOP;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_impressions_batch(UUID[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_impressions_batch(UUID[], INT[]) TO service_role;

-- ------------------------------------------------------------------------------
-- 3. increment_ad_impressions_bulk (fallback single-item RPC)
--    Preserves 20261129050000 shard + rollover + archive logic, hardened with
--    pg_temp/timeouts, and records views in public.ad_daily_stats.
-- ------------------------------------------------------------------------------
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
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_shard INT := floor(random() * 16)::int;
    v_shard_total BIGINT := 0;
    v_new_total BIGINT := 0;
    v_target BIGINT := 0;
    v_exhausted BOOLEAN := FALSE;
    v_safe_delta INT := GREATEST(1, COALESCE(p_delta, p_count, 1));
    v_today DATE := (timezone('utc'::text, now()))::date;
    v_recorded BOOLEAN := FALSE;
BEGIN
    IF p_ad_id IS NULL THEN
        RETURN;
    END IF;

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
        IF to_regclass('public.completed_ads') IS NOT NULL THEN
            UPDATE public.completed_ads
            SET impression_count = COALESCE(impression_count, 0) + v_safe_delta
            WHERE id = p_ad_id
            RETURNING COALESCE(impression_count, 0)::BIGINT, COALESCE(impressions, 0)::BIGINT, TRUE
            INTO v_new_total, v_target, v_exhausted;
            IF FOUND THEN
                v_recorded := TRUE;
            END IF;
        END IF;

        IF v_new_total = 0 THEN
            UPDATE public.adds
            SET impression_count = COALESCE(impression_count, 0) + v_safe_delta
            WHERE id = p_ad_id
            RETURNING COALESCE(impression_count, 0)::BIGINT, COALESCE(impressions, 0)::BIGINT
            INTO v_new_total, v_target;
            IF FOUND THEN
                v_recorded := TRUE;
            END IF;
        ELSE
            UPDATE public.adds
            SET impression_count = GREATEST(COALESCE(impression_count, 0), v_new_total)::INT
            WHERE id = p_ad_id;
        END IF;

        IF v_recorded THEN
            INSERT INTO public.ad_daily_stats (ad_id, stat_date, views, updated_at)
            VALUES (p_ad_id, v_today, v_safe_delta::BIGINT, timezone('utc'::text, now()))
            ON CONFLICT (ad_id, stat_date) DO UPDATE SET
                views = public.ad_daily_stats.views + EXCLUDED.views,
                updated_at = timezone('utc'::text, now());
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

    INSERT INTO public.ad_daily_stats (ad_id, stat_date, views, updated_at)
    VALUES (p_ad_id, v_today, v_safe_delta::BIGINT, timezone('utc'::text, now()))
    ON CONFLICT (ad_id, stat_date) DO UPDATE SET
        views = public.ad_daily_stats.views + EXCLUDED.views,
        updated_at = timezone('utc'::text, now());

    IF v_exhausted THEN
        PERFORM public.archive_completed_ad(p_ad_id);
    END IF;

    RETURN QUERY SELECT v_new_total, v_target, v_exhausted;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_impressions_bulk(UUID, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_impressions_bulk(UUID, INT, INT) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. increment_ad_mutual_impressions_batch
--    Preserves ALL Rec #27 & 20261213200000 invariants (addsactive -> adds ->
--    completed_ads -> addscompleted, ORDER BY id ASC FOR UPDATE, mutual_targets
--    cap, never touches paid impression_count or completed_at) and records the
--    exact capped increment into public.ad_daily_stats.mutual_views.
-- ------------------------------------------------------------------------------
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
DECLARE
    v_today DATE := (timezone('utc'::text, now()))::date;
    v_rec RECORD;
    v_daily_ids UUID[] := '{}'::UUID[];
    v_daily_deltas BIGINT[] := '{}'::BIGINT[];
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

    FOR v_rec IN
        WITH agg AS (
            SELECT
                a_id AS id,
                SUM(GREATEST(1, COALESCE(d, 1)))::INT AS delta
            FROM unnest(p_ad_ids, p_deltas) AS t(a_id, d)
            WHERE a_id IS NOT NULL
            GROUP BY a_id
            ORDER BY a_id ASC
        ),
        prev_active AS (
            SELECT a.id, COALESCE(a.mutual_impression_count, 0)::BIGINT AS old_mutual
            FROM public.addsactive a
            JOIN agg ON agg.id = a.id
        ),
        prev_completed AS (
            SELECT ca.id, COALESCE(ca.mutual_impression_count, 0)::BIGINT AS old_mutual
            FROM public.completed_ads ca
            JOIN agg ON agg.id = ca.id
            WHERE NOT EXISTS (SELECT 1 FROM prev_active pa WHERE pa.id = agg.id)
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
            SELECT ua.ad_id, ua.new_mutual, ua.target_mutual, COALESCE(pa.old_mutual, 0)::BIGINT AS old_mutual
            FROM upd_active ua
            LEFT JOIN prev_active pa ON pa.id = ua.ad_id
            UNION ALL
            SELECT uc.ad_id, uc.new_mutual, uc.target_mutual, COALESCE(pc.old_mutual, 0)::BIGINT AS old_mutual
            FROM upd_completed uc
            LEFT JOIN prev_completed pc ON pc.id = uc.ad_id
        ),
        upd_adds AS (
            UPDATE public.adds a
            SET mutual_impression_count = GREATEST(COALESCE(a.mutual_impression_count, 0), c.new_mutual::INT)
            FROM combined c
            WHERE a.id = c.ad_id
            RETURNING a.id
        )
        SELECT
            c.ad_id,
            c.new_mutual,
            c.target_mutual,
            GREATEST(0, c.new_mutual - c.old_mutual)::BIGINT AS applied_delta
        FROM combined c
        ORDER BY c.ad_id ASC
    LOOP
        IF v_rec.applied_delta > 0 THEN
            v_daily_ids := array_append(v_daily_ids, v_rec.ad_id);
            v_daily_deltas := array_append(v_daily_deltas, v_rec.applied_delta);
        END IF;
        ad_id := v_rec.ad_id;
        new_mutual_impression_count := v_rec.new_mutual;
        mutual_target_count := v_rec.target_mutual;
        RETURN NEXT;
    END LOOP;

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

    IF array_length(v_daily_ids, 1) IS NOT NULL THEN
        INSERT INTO public.ad_daily_stats (ad_id, stat_date, mutual_views, updated_at)
        SELECT u.a_id, v_today, u.d, timezone('utc'::text, now())
        FROM unnest(v_daily_ids, v_daily_deltas) AS u(a_id, d)
        ORDER BY u.a_id ASC
        ON CONFLICT (ad_id, stat_date) DO UPDATE SET
            mutual_views = public.ad_daily_stats.mutual_views + EXCLUDED.mutual_views,
            updated_at = timezone('utc'::text, now());
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_mutual_impressions_batch(UUID[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_mutual_impressions_batch(UUID[], INT[]) TO service_role;

-- ------------------------------------------------------------------------------
-- 5. increment_ad_mutual_impressions_bulk (fallback single-item RPC)
--    Preserves 20261213200000 invariants, hardened with pg_temp/timeouts, and
--    records exact capped mutual_views increment in public.ad_daily_stats.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.increment_ad_mutual_impressions_bulk(
    p_ad_id UUID,
    p_delta INT DEFAULT 1
)
RETURNS TABLE (
    new_mutual_impression_count INT,
    mutual_target_count INT,
    paid_impression_count INT,
    paid_target_impressions INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_today DATE := (timezone('utc'::text, now()))::date;
    v_delta INT := GREATEST(1, COALESCE(p_delta, 1));
    v_old_mutual INT := 0;
    v_new_mutual INT := 0;
    v_applied_delta INT := 0;
    v_mutual_cap INT := 0;
    v_paid_count INT := 0;
    v_paid_target INT := 0;
    v_found_active BOOLEAN := FALSE;
BEGIN
    IF p_ad_id IS NULL THEN
        RETURN;
    END IF;

    SELECT COALESCE(a.mutual_impression_count, 0)
    INTO v_old_mutual
    FROM public.addsactive a
    WHERE a.id = p_ad_id
    FOR UPDATE;

    IF FOUND THEN
        UPDATE public.addsactive a
        SET mutual_impression_count = CASE
            WHEN COALESCE(array_length(a.mutual_targets, 1), 0) > 0
            THEN LEAST(
                COALESCE(array_length(a.mutual_targets, 1), 0),
                COALESCE(a.mutual_impression_count, 0) + v_delta
            )
            ELSE COALESCE(a.mutual_impression_count, 0) + v_delta
        END
        WHERE a.id = p_ad_id
        RETURNING
            COALESCE(a.mutual_impression_count, 0),
            COALESCE(array_length(a.mutual_targets, 1), 0),
            COALESCE(a.impression_count, 0),
            COALESCE(a.impressions, 0)
        INTO v_new_mutual, v_mutual_cap, v_paid_count, v_paid_target;

        v_found_active := TRUE;
        v_applied_delta := GREATEST(0, v_new_mutual - v_old_mutual);

        UPDATE public.adds
        SET mutual_impression_count = GREATEST(COALESCE(mutual_impression_count, 0), v_new_mutual)
        WHERE id = p_ad_id;
    ELSE
        IF to_regclass('public.completed_ads') IS NOT NULL THEN
            SELECT COALESCE(ca.mutual_impression_count, 0)
            INTO v_old_mutual
            FROM public.completed_ads ca
            WHERE ca.id = p_ad_id
            FOR UPDATE;

            IF FOUND THEN
                UPDATE public.completed_ads ca
                SET mutual_impression_count = CASE
                    WHEN COALESCE(array_length(ca.mutual_targets, 1), 0) > 0
                    THEN LEAST(
                        COALESCE(array_length(ca.mutual_targets, 1), 0),
                        COALESCE(ca.mutual_impression_count, 0) + v_delta
                    )
                    ELSE COALESCE(ca.mutual_impression_count, 0) + v_delta
                END
                WHERE ca.id = p_ad_id
                RETURNING
                    COALESCE(ca.mutual_impression_count, 0),
                    COALESCE(array_length(ca.mutual_targets, 1), 0),
                    COALESCE(ca.impression_count, 0),
                    COALESCE(ca.impressions, 0)
                INTO v_new_mutual, v_mutual_cap, v_paid_count, v_paid_target;

                v_applied_delta := GREATEST(0, v_new_mutual - v_old_mutual);
            END IF;
        END IF;

        IF to_regclass('public.addscompleted') IS NOT NULL THEN
            UPDATE public.addscompleted ac
            SET mutual_impression_count = GREATEST(
                COALESCE(ac.mutual_impression_count, 0),
                CASE
                    WHEN v_new_mutual > 0 THEN v_new_mutual
                    WHEN COALESCE(array_length(ac.mutual_targets, 1), 0) > 0
                    THEN LEAST(
                        COALESCE(array_length(ac.mutual_targets, 1), 0),
                        COALESCE(ac.mutual_impression_count, 0) + v_delta
                    )
                    ELSE COALESCE(ac.mutual_impression_count, 0) + v_delta
                END
            )
            WHERE ac.id = p_ad_id;
        END IF;

        IF to_regclass('public.adds') IS NOT NULL THEN
            UPDATE public.adds
            SET mutual_impression_count = GREATEST(COALESCE(mutual_impression_count, 0), v_new_mutual)
            WHERE id = p_ad_id;
        END IF;
    END IF;

    IF v_applied_delta > 0 THEN
        INSERT INTO public.ad_daily_stats (ad_id, stat_date, mutual_views, updated_at)
        VALUES (p_ad_id, v_today, v_applied_delta::BIGINT, timezone('utc'::text, now()))
        ON CONFLICT (ad_id, stat_date) DO UPDATE SET
            mutual_views = public.ad_daily_stats.mutual_views + EXCLUDED.mutual_views,
            updated_at = timezone('utc'::text, now());
    END IF;

    IF v_found_active OR v_new_mutual > 0 OR v_paid_target > 0 THEN
        RETURN QUERY SELECT v_new_mutual, v_mutual_cap, v_paid_count, v_paid_target;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_mutual_impressions_bulk(UUID, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_mutual_impressions_bulk(UUID, INT) TO service_role;

-- ------------------------------------------------------------------------------
-- 6. increment_ad_clicks_batch
--    Preserves ALL Rec #27 lock ordering/hardening AND Rec #6 `clicks_share`
--    mapping (`WHEN 'share' THEN 'share'`), and atomically increments
--    `public.ad_daily_stats.clicks` (all 11 canonical click types, matching
--    getTotalAdClicks) and `public.ad_daily_stats.clicks_share`.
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
    v_today DATE := (timezone('utc'::text, now()))::date;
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
    ),
    u4_daily AS (
        INSERT INTO public.ad_daily_stats (ad_id, stat_date, clicks, clicks_share, updated_at)
        SELECT
            agg.a_id,
            v_today,
            (
                agg.d_phone + agg.d_whatsapp + agg.d_website + agg.d_share + agg.d_email
                + agg.d_ios + agg.d_android + agg.d_watch_now + agg.d_read_more
                + agg.d_poll + agg.d_product_cta
            )::BIGINT,
            agg.d_share::BIGINT,
            timezone('utc'::text, now())
        FROM agg
        WHERE agg.a_id IN (
            SELECT id FROM u1
            UNION SELECT id FROM u2
            UNION SELECT id FROM u3
        )
        ORDER BY agg.a_id ASC
        ON CONFLICT (ad_id, stat_date) DO UPDATE SET
            clicks = public.ad_daily_stats.clicks + EXCLUDED.clicks,
            clicks_share = public.ad_daily_stats.clicks_share + EXCLUDED.clicks_share,
            updated_at = timezone('utc'::text, now())
        RETURNING ad_id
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
-- 7. increment_ad_clicks_bulk (fallback single-item RPC)
--    Preserves Rec #6 `'share' -> 'clicks_share'` mapping and atomically
--    increments public.ad_daily_stats.clicks (+ clicks_share when applicable).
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
    v_today DATE := (timezone('utc'::text, now()))::date;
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

    IF v_updated THEN
        INSERT INTO public.ad_daily_stats (ad_id, stat_date, clicks, clicks_share, updated_at)
        VALUES (
            p_ad_id,
            v_today,
            v_count::BIGINT,
            CASE WHEN v_col = 'clicks_share' THEN v_count::BIGINT ELSE 0::BIGINT END,
            timezone('utc'::text, now())
        )
        ON CONFLICT (ad_id, stat_date) DO UPDATE SET
            clicks = public.ad_daily_stats.clicks + EXCLUDED.clicks,
            clicks_share = public.ad_daily_stats.clicks_share + EXCLUDED.clicks_share,
            updated_at = timezone('utc'::text, now());
    END IF;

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
-- 8. increment_ad_poll_votes_batch
--    Preserves ALL Rec #27 invariants (canonical addsactive -> adds ->
--    completed_ads -> addscompleted table order, ORDER BY a_id ASC FOR UPDATE,
--    pg_temp, timeouts, grants) and atomically increments
--    public.ad_daily_stats.clicks ONCE per distinct updated ad_id (matching
--    getTotalAdClicks semantics, which includes clicks_poll).
-- ------------------------------------------------------------------------------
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
    v_today DATE := (timezone('utc'::text, now()))::date;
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
    v_daily_deltas BIGINT[] := '{}'::BIGINT[];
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
                        v_daily_deltas := array_append(v_daily_deltas, v_rec.d_total::BIGINT);
                    END IF;
                END IF;
            END LOOP;
        END IF;
    END LOOP;

    -- Record poll votes ONCE per distinct updated ad_id in canonical ASC order
    IF array_length(v_updated_ids, 1) IS NOT NULL THEN
        INSERT INTO public.ad_daily_stats (ad_id, stat_date, clicks, updated_at)
        SELECT u.a_id, v_today, u.d, timezone('utc'::text, now())
        FROM unnest(v_updated_ids, v_daily_deltas) AS u(a_id, d)
        WHERE u.d > 0
        ORDER BY u.a_id ASC
        ON CONFLICT (ad_id, stat_date) DO UPDATE SET
            clicks = public.ad_daily_stats.clicks + EXCLUDED.clicks,
            updated_at = timezone('utc'::text, now());
    END IF;

    RETURN jsonb_build_object('success', true, 'updated_count', COALESCE(array_length(v_updated_ids, 1), 0));
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_poll_votes_batch(UUID[], INT[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_poll_votes_batch(UUID[], INT[], INT[]) TO service_role;

-- ------------------------------------------------------------------------------
-- 9. vote_ad_poll_atomic
--    Preserves 20261205020000 behavior, hardened with pg_temp/timeouts/grants,
--    and increments public.ad_daily_stats.clicks ONCE when NOT p_skip_ad_counter
--    and at least one campaign row was updated.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.vote_ad_poll_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_option_index SMALLINT,
    p_skip_ad_counter BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_today DATE := (timezone('utc'::text, now()))::date;
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_poll_options JSONB := NULL;
    v_poll_counts JSONB := NULL;
    v_option_count INT := 0;
    v_counts INT[] := ARRAY[]::INT[];
    v_percentages INT[] := ARRAY[]::INT[];
    v_total_votes INT := 0;
    v_inserted_option SMALLINT := NULL;
    v_existing_option SMALLINT := NULL;
    v_idx INT;
    v_val INT;
    v_counts_json JSONB;
    v_percentages_json JSONB;
    v_table TEXT;
    v_tables TEXT[] := ARRAY['addsactive', 'adds', 'completed_ads', 'addscompleted'];
    v_found BOOLEAN := FALSE;
    v_updated BOOLEAN := FALSE;
BEGIN
    IF p_ad_id IS NULL OR v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'ad_id and user_email are required');
    END IF;

    IF p_option_index IS NULL OR p_option_index < 0 OR p_option_index >= 5 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid poll option index');
    END IF;

    IF to_regclass('public.addsactive') IS NOT NULL THEN
        SELECT poll_options, poll_vote_counts
        INTO v_poll_options, v_poll_counts
        FROM public.addsactive
        WHERE id = p_ad_id;
        IF FOUND THEN
            v_found := TRUE;
        END IF;
    END IF;

    IF NOT v_found AND to_regclass('public.adds') IS NOT NULL THEN
        SELECT poll_options, poll_vote_counts
        INTO v_poll_options, v_poll_counts
        FROM public.adds
        WHERE id = p_ad_id;
        IF FOUND THEN
            v_found := TRUE;
        END IF;
    END IF;

    IF NOT v_found AND to_regclass('public.completed_ads') IS NOT NULL THEN
        SELECT poll_options, poll_vote_counts
        INTO v_poll_options, v_poll_counts
        FROM public.completed_ads
        WHERE id = p_ad_id;
        IF FOUND THEN
            v_found := TRUE;
        END IF;
    END IF;

    IF NOT v_found THEN
        RETURN jsonb_build_object('success', false, 'error', 'Campaign not found');
    END IF;

    IF v_poll_options IS NULL OR jsonb_typeof(v_poll_options) <> 'array' THEN
        RETURN jsonb_build_object('success', false, 'error', 'This campaign does not have a poll');
    END IF;

    v_option_count := LEAST(5, jsonb_array_length(v_poll_options));
    IF v_option_count < 2 THEN
        RETURN jsonb_build_object('success', false, 'error', 'This campaign does not have a valid poll');
    END IF;

    IF p_option_index >= v_option_count THEN
        RETURN jsonb_build_object('success', false, 'error', 'Selected poll option does not exist');
    END IF;

    FOR v_idx IN 0..(v_option_count - 1) LOOP
        v_val := 0;
        IF v_poll_counts IS NOT NULL AND jsonb_typeof(v_poll_counts) = 'array' AND v_idx < jsonb_array_length(v_poll_counts) THEN
            BEGIN
                v_val := GREATEST(0, COALESCE((v_poll_counts ->> v_idx)::INT, 0));
            EXCEPTION WHEN others THEN
                v_val := 0;
            END;
        END IF;
        v_counts := array_append(v_counts, v_val);
        v_total_votes := v_total_votes + v_val;
    END LOOP;

    INSERT INTO public.ad_poll_votes (ad_id, user_email, option_index)
    VALUES (p_ad_id, v_email, p_option_index)
    ON CONFLICT (ad_id, user_email) DO NOTHING
    RETURNING option_index INTO v_inserted_option;

    IF v_inserted_option IS NULL THEN
        SELECT option_index
        INTO v_existing_option
        FROM public.ad_poll_votes
        WHERE ad_id = p_ad_id AND user_email = v_email
        LIMIT 1;

        v_counts_json := to_jsonb(v_counts);
        FOR v_idx IN 1..v_option_count LOOP
            IF v_total_votes > 0 THEN
                v_percentages := array_append(v_percentages, ROUND((v_counts[v_idx]::NUMERIC * 100.0) / v_total_votes)::INT);
            ELSE
                v_percentages := array_append(v_percentages, 0);
            END IF;
        END LOOP;
        v_percentages_json := to_jsonb(v_percentages);

        RETURN jsonb_build_object(
            'success', true,
            'already_voted', true,
            'option_index', COALESCE(v_existing_option, p_option_index),
            'counts', v_counts_json,
            'total_votes', v_total_votes,
            'percentages', v_percentages_json
        );
    END IF;

    v_counts[p_option_index + 1] := v_counts[p_option_index + 1] + 1;
    v_total_votes := v_total_votes + 1;
    v_counts_json := to_jsonb(v_counts);

    FOR v_idx IN 1..v_option_count LOOP
        IF v_total_votes > 0 THEN
            v_percentages := array_append(v_percentages, ROUND((v_counts[v_idx]::NUMERIC * 100.0) / v_total_votes)::INT);
        ELSE
            v_percentages := array_append(v_percentages, 0);
        END IF;
    END LOOP;
    v_percentages_json := to_jsonb(v_percentages);

    IF NOT COALESCE(p_skip_ad_counter, FALSE) THEN
        FOREACH v_table IN ARRAY v_tables LOOP
            IF to_regclass('public.' || v_table) IS NOT NULL THEN
                EXECUTE format(
                    'UPDATE public.%I SET poll_vote_counts = $1, poll_total_votes = GREATEST(COALESCE(poll_total_votes, 0) + 1, $2), clicks_poll = COALESCE(clicks_poll, 0) + 1 WHERE id = $3',
                    v_table
                ) USING v_counts_json, v_total_votes, p_ad_id;
                IF FOUND THEN
                    v_updated := TRUE;
                END IF;
            END IF;
        END LOOP;

        IF v_updated THEN
            INSERT INTO public.ad_daily_stats (ad_id, stat_date, clicks, updated_at)
            VALUES (p_ad_id, v_today, 1, timezone('utc'::text, now()))
            ON CONFLICT (ad_id, stat_date) DO UPDATE SET
                clicks = public.ad_daily_stats.clicks + EXCLUDED.clicks,
                updated_at = timezone('utc'::text, now());
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'already_voted', false,
        'option_index', p_option_index,
        'counts', v_counts_json,
        'total_votes', v_total_votes,
        'percentages', v_percentages_json
    );
END;
$$;

REVOKE ALL ON FUNCTION public.vote_ad_poll_atomic(UUID, TEXT, SMALLINT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.vote_ad_poll_atomic(UUID, TEXT, SMALLINT, BOOLEAN) TO service_role;

-- ------------------------------------------------------------------------------
-- 10. Daily Stats Bucket Reader RPC (real views + mutual_views + clicks + share)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_campaign_daily_stats_buckets(
    p_ad_ids UUID[],
    p_window_start TIMESTAMPTZ
)
RETURNS TABLE (
    ad_id UUID,
    day TEXT,
    views BIGINT,
    mutual_views BIGINT,
    clicks BIGINT,
    clicks_share BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_start_date DATE := COALESCE(
        (p_window_start AT TIME ZONE 'UTC')::DATE,
        (timezone('utc'::text, now()))::DATE - 13
    );
BEGIN
    IF p_ad_ids IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT
        s.ad_id,
        to_char(s.stat_date, 'YYYY-MM-DD') AS day,
        s.views,
        s.mutual_views,
        s.clicks,
        s.clicks_share
    FROM public.ad_daily_stats s
    WHERE s.ad_id = ANY(p_ad_ids)
      AND s.stat_date >= v_start_date
    ORDER BY s.ad_id ASC, s.stat_date ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_campaign_daily_stats_buckets(UUID[], TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_campaign_daily_stats_buckets(UUID[], TIMESTAMPTZ) TO service_role;

-- ------------------------------------------------------------------------------
-- 11. Backward-compatible wrapper: get_campaign_daily_impression_buckets
--    Now reads STRICTLY from public.ad_daily_stats (NEVER ad_impressions or
--    last_viewed_at), returning combined paid + mutual views per UTC day.
-- ------------------------------------------------------------------------------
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
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_start_date DATE := COALESCE(
        (p_window_start AT TIME ZONE 'UTC')::DATE,
        (timezone('utc'::text, now()))::DATE - 13
    );
BEGIN
    IF p_ad_ids IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT
        s.ad_id,
        to_char(s.stat_date, 'YYYY-MM-DD') AS day,
        (s.views + s.mutual_views)::BIGINT AS views
    FROM public.ad_daily_stats s
    WHERE s.ad_id = ANY(p_ad_ids)
      AND s.stat_date >= v_start_date
    ORDER BY s.ad_id ASC, s.stat_date ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_campaign_daily_impression_buckets(UUID[], TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_campaign_daily_impression_buckets(UUID[], TIMESTAMPTZ) TO service_role;

COMMIT;

-- ==============================================================================
-- Migration: 20261225120000_batched_user_impressions_and_progress_rec19.sql
-- Purpose (Recommendation #19 — P2 #4):
--   Move per-user `ad_impressions` upserts AND `monetization_clicks` increments
--   off `/api/seen`'s hot path into batched write-behind RPCs so viral seen
--   traffic no longer fires unawaited per-request Postgres RPC storms or
--   acquires `public.users FOR UPDATE` row locks on every single seen event.
--
--   1. `public.record_user_ad_impressions_batch(p_ad_ids UUID[], p_user_emails TEXT[], p_deltas INT[])`
--      - Validates array lengths strictly (rejects misaligned arrays).
--      - Deduplicates & aggregates duplicate `(ad_id, user_email)` pairs in-SQL
--        (`SUM(delta)`) so `ON CONFLICT (ad_id, user_email) DO UPDATE` never hits
--        PostgreSQL error 21000 (self-conflict).
--      - Enforces planner-independent canonical lock ordering matching Rec #28
--        (`record_ad_seen` / `claim_ad_earning_atomic`):
--          `ad_impressions (ad_id ASC, user_email ASC) -> ad_cohort_counters (ad_id ASC)`
--        with read-only `addsactive` lookup (zero row lock, zero AB-BA deadlock).
--      - Atomically keeps `public.ad_cohort_counters` (`enrolled_count`,
--        `reserved_slots`) in sync for newly-enrolled, progressing, and
--        graduating non-mutual viewers on paid active campaigns when
--        `effective_user_cap > 1` and `acc.effective_cap = rs.effective_user_cap`.
--      - Relies on existing `trg_sync_user_id_from_email` trigger (Rec #30 Phase 1)
--        to populate `ad_impressions.user_id` on INSERT while keeping repeat
--        counter updates HOT-eligible.
--
--   2. `public.increment_user_click_progress_batch(p_emails TEXT[], p_deltas INT[])`
--      - Validates array lengths strictly and aggregates duplicate emails in-SQL.
--      - Acquires `public.users` row locks in planner-independent canonical order:
--          `ORDER BY u.email ASC, u.created_at ASC, u.id ASC FOR UPDATE OF u`.
--      - Preserves ALL Rec #8 DB-driven exemptions (ZERO hardcoded emails!):
--          `is_affiliate`, `is_career`, `is_admin`, `role IN ('admin','super_admin')`,
--          active `public.admin_roles`, active `public.platform_affiliates`.
--      - Preserves exact 30-day inactivity reset, cancelled-monetization guard,
--        500-click unlock, `public.compute_atw_level`, and deduplicated milestone
--        notifications, returning per-user results JSONB for cache/webhook sync.
--
--   Security & Hygiene:
--     - `SECURITY DEFINER`
--     - `SET search_path = public, pg_temp`
--     - `SET statement_timeout = '10s'`
--     - `SET lock_timeout = '2s'`
--     - `REVOKE ALL ... FROM PUBLIC, anon, authenticated`
--     - `GRANT EXECUTE ... TO service_role`
--     - Zero `CREATE INDEX`, zero `ILIKE`, zero hardcoded emails.
--
--   DEPLOY ORDER:
--     1. Apply this SQL migration FIRST (`20261225120000` strictly after `20261225110000`).
--     2. Deploy Web API & flush worker changes referencing:
--        - `buffer:{user_ad_impressions}` -> `record_user_ad_impressions_batch`
--        - `buffer:{user_click_progress}` -> `increment_user_click_progress_batch`
--        (Flush worker also falls back safely to existing single-row RPCs if
--        deployed ahead of this migration.)
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ------------------------------------------------------------------------------
-- 1. Batched per-user ad_impressions upsert + ad_cohort_counters sync
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_user_ad_impressions_batch(
    p_ad_ids UUID[],
    p_user_emails TEXT[],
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
    v_len_ads INT := COALESCE(array_length(p_ad_ids, 1), 0);
    v_len_emails INT := COALESCE(array_length(p_user_emails, 1), 0);
    v_len_deltas INT := COALESCE(array_length(p_deltas, 1), 0);
    v_today DATE := (timezone('utc'::text, now()))::date;
    v_upserted_count INT := 0;
    v_inserted_count INT := 0;
    v_cohort_updated_count INT := 0;
BEGIN
    IF (p_ad_ids IS NULL OR p_user_emails IS NULL OR p_deltas IS NULL) THEN
        IF v_len_ads = 0 AND v_len_emails = 0 AND v_len_deltas = 0 THEN
            RETURN jsonb_build_object(
                'success', true,
                'upserted_count', 0,
                'inserted_count', 0,
                'cohort_updated_count', 0
            );
        END IF;
        RAISE EXCEPTION 'record_user_ad_impressions_batch: array lengths must match (ad_ids=%, user_emails=%, deltas=%)',
            v_len_ads, v_len_emails, v_len_deltas
            USING ERRCODE = '2202E';
    END IF;

    IF v_len_ads <> v_len_emails OR v_len_ads <> v_len_deltas THEN
        RAISE EXCEPTION 'record_user_ad_impressions_batch: array lengths must match (ad_ids=%, user_emails=%, deltas=%)',
            v_len_ads, v_len_emails, v_len_deltas
            USING ERRCODE = '2202E';
    END IF;

    IF v_len_ads = 0 THEN
        RETURN jsonb_build_object(
            'success', true,
            'upserted_count', 0,
            'inserted_count', 0,
            'cohort_updated_count', 0
        );
    END IF;

    -- Canonical lock order Step 1 (matching Rec #28 record_ad_seen / claim_ad_earning_atomic):
    -- Lock existing public.ad_impressions rows in planner-independent (ad_id ASC, user_email ASC) order.
    PERFORM t.ad_id
    FROM public.ad_impressions t
    JOIN (
        SELECT DISTINCT
            raw_pair.a_id AS ad_id,
            lower(trim(COALESCE(raw_pair.e_raw, ''))) AS user_email
        FROM unnest(p_ad_ids, p_user_emails, p_deltas) AS raw_pair(a_id, e_raw, d)
        WHERE raw_pair.a_id IS NOT NULL
          AND lower(trim(COALESCE(raw_pair.e_raw, ''))) <> ''
          AND COALESCE(raw_pair.d, 0) > 0
    ) pairs
      ON pairs.ad_id = t.ad_id
     AND pairs.user_email = t.user_email
    ORDER BY t.ad_id ASC, t.user_email ASC
    FOR UPDATE OF t;

    -- Canonical lock order Step 2 (matching Rec #28):
    -- Lock existing public.ad_cohort_counters rows in planner-independent (ad_id ASC) order.
    -- Read-only addsactive filter takes ACCESS SHARE only (zero row lock on addsactive).
    PERFORM acc.ad_id
    FROM public.ad_cohort_counters acc
    JOIN (
        SELECT DISTINCT raw_pair.a_id AS ad_id
        FROM unnest(p_ad_ids, p_user_emails, p_deltas) AS raw_pair(a_id, e_raw, d)
        WHERE raw_pair.a_id IS NOT NULL
          AND lower(trim(COALESCE(raw_pair.e_raw, ''))) <> ''
          AND COALESCE(raw_pair.d, 0) > 0
    ) touched
      ON touched.ad_id = acc.ad_id
    JOIN public.addsactive a
      ON a.id = acc.ad_id
     AND NOT COALESCE(a.is_admin_post, FALSE)
     AND COALESCE(a.cost_per_impression, 0) > 0
     AND COALESCE(a.impressions, 0) > 0
    ORDER BY acc.ad_id ASC
    FOR UPDATE OF acc;

    -- Aggregate duplicate (ad_id, user_email) pairs, upsert ad_impressions, and
    -- atomically sync ad_cohort_counters in a single deterministic statement.
    WITH raw_items AS (
        SELECT
            raw_t.a_id AS ad_id,
            lower(trim(COALESCE(raw_t.e_raw, ''))) AS user_email,
            raw_t.d::INT AS delta
        FROM unnest(p_ad_ids, p_user_emails, p_deltas) AS raw_t(a_id, e_raw, d)
        WHERE raw_t.a_id IS NOT NULL
          AND lower(trim(COALESCE(raw_t.e_raw, ''))) <> ''
          AND COALESCE(raw_t.d, 0) > 0
    ),
    agg AS (
        SELECT
            ad_id,
            user_email,
            LEAST(SUM(delta::BIGINT), 2147483647)::INT AS total_delta
        FROM raw_items
        GROUP BY ad_id, user_email
        ORDER BY ad_id ASC, user_email ASC
    ),
    upserted AS (
        INSERT INTO public.ad_impressions (
            ad_id,
            user_email,
            view_count,
            today_view_count,
            last_viewed_at
        )
        SELECT
            a.ad_id,
            a.user_email,
            a.total_delta,
            a.total_delta,
            now()
        FROM agg a
        ORDER BY a.ad_id ASC, a.user_email ASC
        ON CONFLICT (ad_id, user_email) DO UPDATE SET
            view_count = COALESCE(public.ad_impressions.view_count, 0) + EXCLUDED.view_count,
            today_view_count = CASE
                WHEN public.ad_impressions.last_viewed_at IS NOT NULL
                     AND (public.ad_impressions.last_viewed_at AT TIME ZONE 'utc')::date = v_today
                THEN COALESCE(public.ad_impressions.today_view_count, 0) + EXCLUDED.today_view_count
                ELSE EXCLUDED.today_view_count
            END,
            last_viewed_at = now()
        RETURNING
            public.ad_impressions.ad_id,
            public.ad_impressions.user_email,
            COALESCE(public.ad_impressions.view_count, 0) AS new_view_count,
            (xmax = 0) AS was_inserted
    ),
    active_ads AS (
        SELECT
            a.id AS ad_id,
            COALESCE(a.mutual_targets, '{}'::TEXT[]) AS mutual_targets,
            rs.effective_user_cap
        FROM public.addsactive a
        JOIN (SELECT DISTINCT ad_id FROM upserted) da ON da.ad_id = a.id
        CROSS JOIN LATERAL public.get_campaign_rollover_state(
            a.created_at,
            a.approved_at,
            a.scheduled_start_at,
            a.scheduled_end_at,
            COALESCE(a.campaign_days, 1),
            COALESCE(a.impressions, 0),
            COALESCE(a.impression_count, 0),
            COALESCE(a.cost_per_impression, 0),
            COALESCE(a.is_admin_post, FALSE),
            COALESCE(a.user_frequency_cap, 1),
            now()
        ) rs
        WHERE NOT COALESCE(a.is_admin_post, FALSE)
          AND COALESCE(a.cost_per_impression, 0) > 0
          AND COALESCE(a.impressions, 0) > 0
          AND rs.effective_user_cap > 1
    ),
    cohort_deltas AS (
        SELECT
            u.ad_id,
            SUM(
                CASE
                    WHEN u.prev_view_count = 0 AND u.new_view_count < aa.effective_user_cap THEN 1
                    WHEN u.prev_view_count > 0
                         AND u.prev_view_count < aa.effective_user_cap
                         AND u.new_view_count >= aa.effective_user_cap THEN -1
                    ELSE 0
                END
            )::INT AS d_enrolled,
            SUM(
                CASE
                    WHEN u.prev_view_count = 0 AND u.new_view_count < aa.effective_user_cap
                        THEN (aa.effective_user_cap - u.new_view_count)
                    WHEN u.prev_view_count > 0
                         AND u.prev_view_count < aa.effective_user_cap
                         AND u.new_view_count < aa.effective_user_cap
                        THEN -(u.new_view_count - u.prev_view_count)
                    WHEN u.prev_view_count > 0
                         AND u.prev_view_count < aa.effective_user_cap
                         AND u.new_view_count >= aa.effective_user_cap
                        THEN -(aa.effective_user_cap - u.prev_view_count)
                    ELSE 0
                END
            )::INT AS d_reserved
        FROM (
            SELECT
                up.ad_id,
                up.user_email,
                up.new_view_count,
                CASE
                    WHEN up.was_inserted THEN 0
                    ELSE GREATEST(0, up.new_view_count - ag.total_delta)
                END AS prev_view_count
            FROM upserted up
            JOIN agg ag
              ON ag.ad_id = up.ad_id
             AND ag.user_email = up.user_email
        ) u
        JOIN active_ads aa
          ON aa.ad_id = u.ad_id
        JOIN public.ad_cohort_counters acc
          ON acc.ad_id = aa.ad_id
         AND acc.effective_cap = aa.effective_user_cap
        WHERE NOT EXISTS (
            SELECT 1
            FROM unnest(aa.mutual_targets) AS mt
            WHERE lower(trim(COALESCE(mt, ''))) = u.user_email
        )
        GROUP BY u.ad_id
        HAVING
            SUM(
                CASE
                    WHEN u.prev_view_count = 0 AND u.new_view_count < aa.effective_user_cap THEN 1
                    WHEN u.prev_view_count > 0
                         AND u.prev_view_count < aa.effective_user_cap
                         AND u.new_view_count >= aa.effective_user_cap THEN -1
                    ELSE 0
                END
            ) <> 0
            OR SUM(
                CASE
                    WHEN u.prev_view_count = 0 AND u.new_view_count < aa.effective_user_cap
                        THEN (aa.effective_user_cap - u.new_view_count)
                    WHEN u.prev_view_count > 0
                         AND u.prev_view_count < aa.effective_user_cap
                         AND u.new_view_count < aa.effective_user_cap
                        THEN -(u.new_view_count - u.prev_view_count)
                    WHEN u.prev_view_count > 0
                         AND u.prev_view_count < aa.effective_user_cap
                         AND u.new_view_count >= aa.effective_user_cap
                        THEN -(aa.effective_user_cap - u.prev_view_count)
                    ELSE 0
                END
            ) <> 0
    ),
    cohort_upd AS (
        UPDATE public.ad_cohort_counters acc
        SET
            enrolled_count = GREATEST(0, acc.enrolled_count + cd.d_enrolled),
            reserved_slots = GREATEST(0, acc.reserved_slots + cd.d_reserved),
            updated_at = now()
        FROM cohort_deltas cd
        WHERE acc.ad_id = cd.ad_id
        RETURNING acc.ad_id
    )
    SELECT
        (SELECT COUNT(*)::INT FROM upserted),
        (SELECT COUNT(*)::INT FROM upserted WHERE was_inserted),
        (SELECT COUNT(*)::INT FROM cohort_upd)
    INTO v_upserted_count, v_inserted_count, v_cohort_updated_count;

    RETURN jsonb_build_object(
        'success', true,
        'upserted_count', COALESCE(v_upserted_count, 0),
        'inserted_count', COALESCE(v_inserted_count, 0),
        'cohort_updated_count', COALESCE(v_cohort_updated_count, 0)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.record_user_ad_impressions_batch(UUID[], TEXT[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_user_ad_impressions_batch(UUID[], TEXT[], INT[]) TO service_role;

-- ------------------------------------------------------------------------------
-- 2. Batched per-user click progress increment (preserves ALL Rec #8 rules)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.increment_user_click_progress_batch(
    p_emails TEXT[],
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
    v_len_emails INT := COALESCE(array_length(p_emails, 1), 0);
    v_len_deltas INT := COALESCE(array_length(p_deltas, 1), 0);
    v_now TIMESTAMPTZ := timezone('utc'::text, now());
    v_item RECORD;
    v_user_id UUID;
    v_prev_clicks INT;
    v_current_clicks INT;
    v_was_monetized BOOLEAN;
    v_is_monetized BOOLEAN;
    v_has_cancelled BOOLEAN;
    v_is_affiliate BOOLEAN;
    v_is_career BOOLEAN;
    v_is_db_admin BOOLEAN;
    v_is_exempt BOOLEAN;
    v_attention_score NUMERIC(12,4);
    v_prev_tier TEXT;
    v_current_tier TEXT;
    v_old_level INT;
    v_new_level INT;
    v_next_tier TEXT;
    v_last_active TIMESTAMPTZ;
    v_days_diff NUMERIC;
    v_was_reset BOOLEAN;
    v_mon_notified BOOLEAN;
    v_atw_notified BOOLEAN;
    v_inserted INT;
    v_processed_count INT := 0;
    v_results JSONB := '[]'::JSONB;
    v_has_notifications BOOLEAN := (to_regclass('public.notifications') IS NOT NULL);
BEGIN
    IF (p_emails IS NULL OR p_deltas IS NULL) THEN
        IF v_len_emails = 0 AND v_len_deltas = 0 THEN
            RETURN jsonb_build_object(
                'success', true,
                'processed_count', 0,
                'results', '[]'::JSONB
            );
        END IF;
        RAISE EXCEPTION 'increment_user_click_progress_batch: array lengths must match (emails=%, deltas=%)',
            v_len_emails, v_len_deltas
            USING ERRCODE = '2202E';
    END IF;

    IF v_len_emails <> v_len_deltas THEN
        RAISE EXCEPTION 'increment_user_click_progress_batch: array lengths must match (emails=%, deltas=%)',
            v_len_emails, v_len_deltas
            USING ERRCODE = '2202E';
    END IF;

    IF v_len_emails = 0 THEN
        RETURN jsonb_build_object(
            'success', true,
            'processed_count', 0,
            'results', '[]'::JSONB
        );
    END IF;

    -- Planner-independent canonical lock ordering on public.users (email ASC, created_at ASC, id ASC).
    PERFORM u.id
    FROM public.users u
    JOIN (
        SELECT DISTINCT lower(trim(COALESCE(raw_t.e_raw, ''))) AS email
        FROM unnest(p_emails, p_deltas) AS raw_t(e_raw, d)
        WHERE lower(trim(COALESCE(raw_t.e_raw, ''))) <> ''
          AND COALESCE(raw_t.d, 0) > 0
    ) emails
      ON emails.email = u.email
    ORDER BY u.email ASC, u.created_at ASC, u.id ASC
    FOR UPDATE OF u;

    FOR v_item IN
        SELECT
            lower(trim(COALESCE(raw_t.e_raw, ''))) AS email,
            LEAST(SUM(raw_t.d::BIGINT), 2147483647)::INT AS delta
        FROM unnest(p_emails, p_deltas) AS raw_t(e_raw, d)
        WHERE lower(trim(COALESCE(raw_t.e_raw, ''))) <> ''
          AND COALESCE(raw_t.d, 0) > 0
        GROUP BY lower(trim(COALESCE(raw_t.e_raw, '')))
        ORDER BY lower(trim(COALESCE(raw_t.e_raw, ''))) ASC
    LOOP
        v_prev_clicks := 0;
        v_current_clicks := 0;
        v_was_monetized := FALSE;
        v_is_monetized := FALSE;
        v_has_cancelled := FALSE;
        v_is_affiliate := FALSE;
        v_is_career := FALSE;
        v_is_db_admin := FALSE;
        v_is_exempt := FALSE;
        v_attention_score := 0.1000;
        v_prev_tier := 'ATW1';
        v_current_tier := 'ATW1';
        v_old_level := 1;
        v_new_level := 1;
        v_next_tier := 'ATW1';
        v_days_diff := 0;
        v_was_reset := FALSE;
        v_mon_notified := FALSE;
        v_atw_notified := FALSE;
        v_inserted := 0;

        SELECT
            u.id,
            COALESCE(u.monetization_clicks, 0),
            CASE
                WHEN lower(COALESCE(u.monetized::text, 'false')) IN ('true', 'yes', '1', 't') THEN TRUE
                ELSE FALSE
            END,
            COALESCE(u.has_cancelled_monetization, FALSE),
            COALESCE(u.is_affiliate, FALSE),
            COALESCE(u.is_career, FALSE),
            (
                CASE
                    WHEN lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) IN ('true', 't', '1', 'yes') THEN TRUE
                    ELSE FALSE
                END
                OR lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) IN ('admin', 'super_admin')
                OR EXISTS (
                    SELECT 1
                    FROM public.admin_roles ar
                    WHERE lower(trim(ar.email)) = v_item.email
                      AND ar.is_active = TRUE
                )
            ),
            COALESCE(u.attention_worth_score, 0.1000),
            COALESCE(u.atw_tier, 'ATW1'),
            COALESCE(u.last_active_at, v_now)
        INTO
            v_user_id,
            v_prev_clicks,
            v_was_monetized,
            v_has_cancelled,
            v_is_affiliate,
            v_is_career,
            v_is_db_admin,
            v_attention_score,
            v_prev_tier,
            v_last_active
        FROM public.users u
        WHERE u.email = v_item.email
        ORDER BY u.created_at ASC
        LIMIT 1;

        IF NOT FOUND THEN
            v_results := v_results || jsonb_build_array(
                jsonb_build_object(
                    'email', v_item.email,
                    'success', false,
                    'error', 'User not found.'
                )
            );
            CONTINUE;
        END IF;

        -- Strictly DB-driven exemption check (Rec #8 — zero hardcoded emails).
        v_is_exempt := (
            v_is_affiliate
            OR v_is_career
            OR v_is_db_admin
            OR EXISTS (
                SELECT 1
                FROM public.platform_affiliates pa
                WHERE lower(trim(pa.email)) = v_item.email
                  AND pa.is_active = TRUE
            )
        );

        v_current_clicks := v_prev_clicks;
        v_current_tier := v_prev_tier;
        v_old_level := public.compute_atw_level(v_prev_clicks, v_attention_score, v_prev_tier);
        v_days_diff := FLOOR(EXTRACT(EPOCH FROM (v_now - v_last_active)) / 86400.0);

        IF NOT v_is_exempt
           AND v_days_diff >= 30
           AND NOT v_has_cancelled
           AND (v_was_monetized OR v_prev_clicks > 0) THEN
            v_current_clicks := 0;
            v_was_monetized := FALSE;
            v_current_tier := 'ATW1';
            v_attention_score := 0.1000;
            v_old_level := 1;
            v_was_reset := TRUE;
        END IF;

        v_current_clicks := v_current_clicks + v_item.delta;
        v_new_level := public.compute_atw_level(v_current_clicks, v_attention_score, v_current_tier);
        v_next_tier := CASE WHEN v_is_exempt THEN 'Unlimited' ELSE 'ATW' || v_new_level::TEXT END;

        IF v_has_cancelled AND NOT v_is_exempt THEN
            v_is_monetized := FALSE;
            UPDATE public.users
            SET
                monetized = 'false',
                last_active_at = v_now
            WHERE id = v_user_id;
        ELSIF v_is_exempt OR v_current_clicks >= 500 THEN
            v_is_monetized := TRUE;
            UPDATE public.users
            SET
                monetization_clicks = v_current_clicks,
                monetized = 'true',
                atw_tier = v_next_tier,
                attention_worth_score = v_attention_score,
                monetized_at = CASE
                    WHEN v_was_reset THEN v_now
                    ELSE COALESCE(monetized_at, v_now)
                END,
                last_active_at = v_now
            WHERE id = v_user_id;
        ELSE
            v_is_monetized := v_was_monetized;
            UPDATE public.users
            SET
                monetization_clicks = v_current_clicks,
                monetized = CASE WHEN v_is_monetized THEN 'true' ELSE 'false' END,
                monetized_at = CASE WHEN v_was_reset THEN NULL ELSE monetized_at END,
                atw_tier = v_next_tier,
                attention_worth_score = v_attention_score,
                last_active_at = v_now
            WHERE id = v_user_id;
        END IF;

        IF NOT v_is_exempt
           AND NOT v_has_cancelled
           AND v_is_monetized
           AND v_current_clicks >= 500
           AND (NOT v_was_monetized OR v_prev_clicks < 500 OR v_was_reset)
           AND v_has_notifications THEN
            INSERT INTO public.notifications (user_email, title, message)
            SELECT
                v_item.email,
                'Monetization Unlocked! Welcome to ATW1',
                'Congratulations! You have reached 500 clicks and unlocked monetization (ATW1, ₦30,000 balance cap). Start earning on ads now, and remember to withdraw promptly.'
            WHERE NOT EXISTS (
                SELECT 1
                FROM public.notifications n
                WHERE n.user_email = v_item.email
                  AND n.title = 'Monetization Unlocked! Welcome to ATW1'
                  AND n.created_at >= now() - INTERVAL '7 days'
            );
            GET DIAGNOSTICS v_inserted = ROW_COUNT;
            v_mon_notified := (v_inserted > 0);
        END IF;

        IF NOT v_is_exempt
           AND NOT v_has_cancelled
           AND v_new_level >= 2
           AND v_new_level > v_old_level
           AND v_has_notifications THEN
            INSERT INTO public.notifications (user_email, title, message)
            SELECT
                v_item.email,
                'ATW Level Upgraded to ' || v_next_tier,
                'Congratulations! Your ATW level has increased to ' || v_next_tier ||
                ', raising your new balance cap to ₦' || trim(to_char(v_new_level * 30000, '999,999,990')) ||
                '. Please withdraw your earnings promptly so you don''t hit your limit.'
            WHERE NOT EXISTS (
                SELECT 1
                FROM public.notifications n
                WHERE n.user_email = v_item.email
                  AND n.title = 'ATW Level Upgraded to ' || v_next_tier
                  AND n.created_at >= now() - INTERVAL '180 days'
            );
            GET DIAGNOSTICS v_inserted = ROW_COUNT;
            v_atw_notified := (v_inserted > 0);
        END IF;

        v_processed_count := v_processed_count + 1;
        v_results := v_results || jsonb_build_array(
            jsonb_build_object(
                'email', v_item.email,
                'success', true,
                'prev_clicks', v_prev_clicks,
                'new_click_count', v_current_clicks,
                'prev_monetized', v_was_monetized,
                'is_now_monetized', v_is_monetized,
                'has_cancelled', v_has_cancelled,
                'is_exempt', v_is_exempt,
                'prev_atw_tier', v_prev_tier,
                'atw_tier', v_next_tier,
                'attention_worth_score', v_attention_score,
                'monetization_notified', v_mon_notified,
                'atw_notified', v_atw_notified,
                'was_reset', v_was_reset
            )
        );
    END LOOP;

    RETURN jsonb_build_object(
        'success', true,
        'processed_count', v_processed_count,
        'results', v_results
    );
END;
$$;

REVOKE ALL ON FUNCTION public.increment_user_click_progress_batch(TEXT[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_user_click_progress_batch(TEXT[], INT[]) TO service_role;

COMMIT;

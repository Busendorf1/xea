-- ==============================================================================
-- Step 3: Preserve admin-disabled `monetized = 'no'` inside click progress RPCs
-- ==============================================================================
-- Ensures neither `public.increment_user_click_progress(TEXT, INT)` nor
-- `public.increment_user_click_progress_batch(TEXT[], INT[])` overwrites an
-- administrator-revoked `monetized = 'no'` account back to `'true'` or `'false'`,
-- and never emits unlock notifications for admin-disabled accounts.
--
-- LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.increment_user_click_progress(
    p_email TEXT,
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
    v_email_lower TEXT := lower(trim(COALESCE(p_email, '')));
    v_increment INT := GREATEST(1, COALESCE(p_count, 1));
    v_user_id UUID;
    v_prev_clicks INT := 0;
    v_current_clicks INT := 0;
    v_monetized_str TEXT := 'false';
    v_is_admin_disabled BOOLEAN := FALSE;
    v_was_monetized BOOLEAN := FALSE;
    v_is_monetized BOOLEAN := FALSE;
    v_has_cancelled BOOLEAN := FALSE;
    v_is_affiliate BOOLEAN := FALSE;
    v_is_career BOOLEAN := FALSE;
    v_is_db_admin BOOLEAN := FALSE;
    v_is_exempt BOOLEAN := FALSE;
    v_attention_score NUMERIC(12,4) := 0.1000;
    v_prev_tier TEXT := 'ATW1';
    v_current_tier TEXT := 'ATW1';
    v_old_level INT := 1;
    v_new_level INT := 1;
    v_next_tier TEXT := 'ATW1';
    v_last_active TIMESTAMPTZ;
    v_days_diff NUMERIC := 0;
    v_was_reset BOOLEAN := FALSE;
    v_mon_notified BOOLEAN := FALSE;
    v_atw_notified BOOLEAN := FALSE;
    v_inserted INT := 0;
BEGIN
    IF v_email_lower = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Email is required.');
    END IF;

    SELECT
        u.id,
        COALESCE(u.monetization_clicks, 0),
        lower(trim(COALESCE(u.monetized::text, 'false'))),
        CASE
            WHEN lower(trim(COALESCE(u.monetized::text, 'false'))) IN ('true', 'yes', '1', 't') THEN TRUE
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
                WHERE lower(trim(ar.email)) = v_email_lower
                  AND ar.is_active = TRUE
            )
        ),
        COALESCE(u.attention_worth_score, 0.1000),
        COALESCE(u.atw_tier, 'ATW1'),
        COALESCE(u.last_active_at, timezone('utc'::text, now()))
    INTO
        v_user_id,
        v_prev_clicks,
        v_monetized_str,
        v_was_monetized,
        v_has_cancelled,
        v_is_affiliate,
        v_is_career,
        v_is_db_admin,
        v_attention_score,
        v_prev_tier,
        v_last_active
    FROM public.users u
    WHERE u.email = v_email_lower
    ORDER BY u.created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'User not found.');
    END IF;

    v_is_admin_disabled := (v_monetized_str = 'no');

    v_is_exempt := (
        v_is_affiliate
        OR v_is_career
        OR v_is_db_admin
        OR EXISTS (
            SELECT 1
            FROM public.platform_affiliates pa
            WHERE lower(trim(pa.email)) = v_email_lower
              AND pa.is_active = TRUE
        )
    );

    v_current_clicks := v_prev_clicks;
    v_current_tier := v_prev_tier;
    v_old_level := public.compute_atw_level(v_prev_clicks, v_attention_score, v_prev_tier);
    v_days_diff := FLOOR(EXTRACT(EPOCH FROM (timezone('utc'::text, now()) - v_last_active)) / 86400.0);

    IF NOT v_is_exempt AND v_days_diff >= 30 AND NOT v_has_cancelled AND (v_was_monetized OR v_prev_clicks > 0) THEN
        v_current_clicks := 0;
        v_was_monetized := FALSE;
        v_current_tier := 'ATW1';
        v_attention_score := 0.1000;
        v_old_level := 1;
        v_was_reset := TRUE;
    END IF;

    v_current_clicks := v_current_clicks + v_increment;
    v_new_level := public.compute_atw_level(v_current_clicks, v_attention_score, v_current_tier);
    v_next_tier := CASE WHEN v_is_exempt THEN 'Unlimited' ELSE 'ATW' || v_new_level::TEXT END;

    IF v_is_admin_disabled THEN
        v_is_monetized := FALSE;
        IF v_has_cancelled AND NOT v_is_exempt THEN
            UPDATE public.users
            SET
                monetized = 'no',
                last_active_at = timezone('utc'::text, now())
            WHERE id = v_user_id;
        ELSE
            UPDATE public.users
            SET
                monetization_clicks = v_current_clicks,
                monetized = 'no',
                monetized_at = CASE WHEN v_was_reset THEN NULL ELSE monetized_at END,
                atw_tier = v_next_tier,
                attention_worth_score = v_attention_score,
                last_active_at = timezone('utc'::text, now())
            WHERE id = v_user_id;
        END IF;
    ELSIF v_has_cancelled AND NOT v_is_exempt THEN
        v_is_monetized := FALSE;
        UPDATE public.users
        SET
            monetized = 'false',
            last_active_at = timezone('utc'::text, now())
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
                WHEN v_was_reset THEN timezone('utc'::text, now())
                ELSE COALESCE(monetized_at, timezone('utc'::text, now()))
            END,
            last_active_at = timezone('utc'::text, now())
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
            last_active_at = timezone('utc'::text, now())
        WHERE id = v_user_id;
    END IF;

    IF NOT v_is_exempt
       AND NOT v_has_cancelled
       AND NOT v_is_admin_disabled
       AND v_is_monetized
       AND v_current_clicks >= 500
       AND (NOT v_was_monetized OR v_prev_clicks < 500 OR v_was_reset)
       AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            v_email_lower,
            'Monetization Unlocked! Welcome to ATW1',
            'Congratulations! You have reached 500 clicks and unlocked monetization (ATW1, ₦30,000 balance cap). Start earning on ads now, and remember to withdraw promptly.'
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email_lower
              AND n.title = 'Monetization Unlocked! Welcome to ATW1'
              AND n.created_at >= now() - INTERVAL '7 days'
        );
        GET DIAGNOSTICS v_inserted = ROW_COUNT;
        v_mon_notified := (v_inserted > 0);
    END IF;

    IF NOT v_is_exempt
       AND NOT v_has_cancelled
       AND NOT v_is_admin_disabled
       AND v_new_level >= 2
       AND v_new_level > v_old_level
       AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            v_email_lower,
            'ATW Level Upgraded to ' || v_next_tier,
            'Congratulations! Your ATW level has increased to ' || v_next_tier ||
            ', raising your new balance cap to ₦' || trim(to_char(v_new_level * 30000, '999,999,990')) ||
            '. Please withdraw your earnings promptly so you don''t hit your limit.'
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email_lower
              AND n.title = 'ATW Level Upgraded to ' || v_next_tier
              AND n.created_at >= now() - INTERVAL '180 days'
        );
        GET DIAGNOSTICS v_inserted = ROW_COUNT;
        v_atw_notified := (v_inserted > 0);
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'prev_clicks', v_prev_clicks,
        'new_click_count', v_current_clicks,
        'prev_monetized', v_was_monetized,
        'is_now_monetized', v_is_monetized,
        'monetized', CASE WHEN v_is_admin_disabled THEN 'no' WHEN v_is_monetized THEN 'true' ELSE 'false' END,
        'monetization_disabled', v_is_admin_disabled,
        'has_cancelled', v_has_cancelled,
        'is_exempt', v_is_exempt,
        'prev_atw_tier', v_prev_tier,
        'atw_tier', v_next_tier,
        'attention_worth_score', v_attention_score,
        'monetization_notified', v_mon_notified,
        'atw_notified', v_atw_notified,
        'was_reset', v_was_reset
    );
END;
$$;

REVOKE ALL ON FUNCTION public.increment_user_click_progress(TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_user_click_progress(TEXT, INT) TO service_role;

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
    v_monetized_str TEXT;
    v_is_admin_disabled BOOLEAN;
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
        v_monetized_str := 'false';
        v_is_admin_disabled := FALSE;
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
            lower(trim(COALESCE(u.monetized::text, 'false'))),
            CASE
                WHEN lower(trim(COALESCE(u.monetized::text, 'false'))) IN ('true', 'yes', '1', 't') THEN TRUE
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
            v_monetized_str,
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

        v_is_admin_disabled := (v_monetized_str = 'no');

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

        IF v_is_admin_disabled THEN
            v_is_monetized := FALSE;
            IF v_has_cancelled AND NOT v_is_exempt THEN
                UPDATE public.users
                SET
                    monetized = 'no',
                    last_active_at = v_now
                WHERE id = v_user_id;
            ELSE
                UPDATE public.users
                SET
                    monetization_clicks = v_current_clicks,
                    monetized = 'no',
                    monetized_at = CASE WHEN v_was_reset THEN NULL ELSE monetized_at END,
                    atw_tier = v_next_tier,
                    attention_worth_score = v_attention_score,
                    last_active_at = v_now
                WHERE id = v_user_id;
            END IF;
        ELSIF v_has_cancelled AND NOT v_is_exempt THEN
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
           AND NOT v_is_admin_disabled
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
           AND NOT v_is_admin_disabled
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
                'monetized', CASE WHEN v_is_admin_disabled THEN 'no' WHEN v_is_monetized THEN 'true' ELSE 'false' END,
                'monetization_disabled', v_is_admin_disabled,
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

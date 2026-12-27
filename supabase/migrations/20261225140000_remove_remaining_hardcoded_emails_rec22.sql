-- ==============================================================================
-- Migration: 20261225140000_remove_remaining_hardcoded_emails_rec22.sql
-- Purpose (Recommendation #22 — Rec #8 / Rec #15 carry-over):
--   Remove remaining hardcoded personal/operator email exemptions from:
--     1. public.bulk_apply_atw_deltas(TEXT[], NUMERIC[])
--        (latest prior: 20261223160000_harden_batch_flush_rpcs_and_timeouts_rec27.sql)
--     2. public.apply_ad_rating_to_listeners(UUID, TEXT, INT)
--        (latest prior: 20261113120000_atw_milestone_notifications.sql)
--     3. public.apply_ad_rating_chunk(UUID, INT, INT, TEXT)
--        (latest prior: 20261113120000_atw_milestone_notifications.sql)
--     4. public.forfeit_single_dormant_user_60_days(TEXT)
--        (latest prior: 20261129030000_enterprise_500m_kora_security_and_scale.sql)
--
--   Replace hardcoded email literals with the exact DB-driven check from Rec #8:
--     - COALESCE(u.is_affiliate, FALSE)
--     - COALESCE(u.is_career, FALSE)
--     - to_jsonb(u)->>'is_admin' / to_jsonb(u)->>'role' IN ('admin', 'super_admin')
--     - active row in public.admin_roles (ar.is_active = TRUE)
--     - active row in public.platform_affiliates (pa.is_active = TRUE)
--
--   Preserves ALL existing parameter signatures, return shapes, Rec #27
--   deterministic lock ordering / duplicate aggregation / no-temp-tables
--   hardening, and Rec #15 search_path = public, pg_temp, statement_timeout,
--   lock_timeout, and service_role-only EXECUTE grants.
--
-- Idempotent & transaction-safe.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ------------------------------------------------------------------------------
-- 1. public.bulk_apply_atw_deltas(TEXT[], NUMERIC[])
-- ------------------------------------------------------------------------------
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
                OR (
                    CASE
                        WHEN lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) IN ('true', 't', '1', 'yes') THEN TRUE
                        ELSE FALSE
                    END
                )
                OR lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) IN ('admin', 'super_admin')
                OR EXISTS (
                    SELECT 1
                    FROM public.admin_roles ar
                    WHERE lower(trim(ar.email)) = d.norm_email
                      AND ar.is_active = TRUE
                )
                OR EXISTS (
                    SELECT 1
                    FROM public.platform_affiliates pa
                    WHERE lower(trim(pa.email)) = d.norm_email
                      AND pa.is_active = TRUE
                )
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

-- ------------------------------------------------------------------------------
-- 2. public.apply_ad_rating_to_listeners(UUID, TEXT, INT)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_ad_rating_to_listeners(
    p_ad_id UUID,
    p_advertiser_email TEXT,
    p_star_rating INT
)
RETURNS NUMERIC
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '30s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_increment NUMERIC(12,4);
    v_adv_email TEXT := lower(trim(COALESCE(p_advertiser_email, '')));
BEGIN
    IF p_star_rating < 1 OR p_star_rating > 5 THEN
        RAISE EXCEPTION 'Invalid star rating: %. Must be between 1 and 5.', p_star_rating;
    END IF;

    v_increment := CASE p_star_rating
        WHEN 1 THEN 0.0100
        WHEN 2 THEN 0.0200
        WHEN 3 THEN 0.0300
        WHEN 4 THEN 0.0400
        WHEN 5 THEN 0.0500
    END;

    IF to_regclass('public.completed_ads_ratings') IS NOT NULL THEN
        INSERT INTO public.completed_ads_ratings (ad_id, advertiser_email, star_rating, score_increment)
        VALUES (p_ad_id, v_adv_email, p_star_rating, v_increment)
        ON CONFLICT (ad_id, advertiser_email) DO NOTHING;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Ad % has already been rated.', p_ad_id;
        END IF;
    END IF;

    WITH pre_state AS (
        SELECT
            u.id,
            lower(trim(u.email)) AS norm_email,
            public.compute_atw_level(
                COALESCE(u.monetization_clicks, 0),
                COALESCE(u.attention_worth_score, 0.1000),
                COALESCE(u.atw_tier, 'ATW1')
            ) AS old_level,
            (
                COALESCE(u.is_affiliate, FALSE)
                OR COALESCE(u.is_career, FALSE)
                OR (
                    CASE
                        WHEN lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) IN ('true', 't', '1', 'yes') THEN TRUE
                        ELSE FALSE
                    END
                )
                OR lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) IN ('admin', 'super_admin')
                OR EXISTS (
                    SELECT 1
                    FROM public.admin_roles ar
                    WHERE lower(trim(ar.email)) = lower(trim(u.email))
                      AND ar.is_active = TRUE
                )
                OR EXISTS (
                    SELECT 1
                    FROM public.platform_affiliates pa
                    WHERE lower(trim(pa.email)) = lower(trim(u.email))
                      AND pa.is_active = TRUE
                )
            ) AS is_exempt
        FROM public.users u
        JOIN public.ad_impressions ai ON lower(u.email) = lower(ai.user_email)
        WHERE ai.ad_id = p_ad_id
    ),
    updated AS (
        UPDATE public.users u
        SET
            attention_worth_score = LEAST(1000000.0000, COALESCE(u.attention_worth_score, 0.1000) + v_increment),
            atw_tier = CASE
                WHEN ps.is_exempt THEN 'Unlimited'
                ELSE 'ATW' || public.compute_atw_level(
                    COALESCE(u.monetization_clicks, 0),
                    LEAST(1000000.0000, COALESCE(u.attention_worth_score, 0.1000) + v_increment),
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
            u.atw_tier
    )
    INSERT INTO public.notifications (user_email, title, message)
    SELECT
        up.norm_email,
        'ATW Level Upgraded to ' || up.atw_tier,
        'Congratulations! Your ATW level has increased to ' || up.atw_tier ||
        ', raising your new balance cap to ₦' || trim(to_char(up.new_level * 30000, '999,999,990')) ||
        '. Please withdraw your earnings promptly so you don''t hit your limit.'
    FROM updated up
    WHERE NOT up.is_exempt
      AND up.new_level >= 2
      AND up.new_level > up.old_level
      AND NOT EXISTS (
          SELECT 1 FROM public.notifications n
          WHERE lower(n.user_email) = up.norm_email
            AND n.title = 'ATW Level Upgraded to ' || up.atw_tier
            AND n.created_at >= now() - INTERVAL '180 days'
      );

    RETURN v_increment;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_ad_rating_to_listeners(UUID, TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_ad_rating_to_listeners(UUID, TEXT, INT) TO service_role;

-- ------------------------------------------------------------------------------
-- 3. public.apply_ad_rating_chunk(UUID, INT, INT, TEXT)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_ad_rating_chunk(
    p_ad_id UUID,
    p_star_rating INT,
    p_batch_size INT DEFAULT 5000,
    p_last_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '30s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_increment NUMERIC(12,4);
    v_updated_count INT := 0;
    v_max_email TEXT;
    v_has_more BOOLEAN := FALSE;
    v_upgraded JSONB := '[]'::jsonb;
BEGIN
    v_increment := CASE p_star_rating
        WHEN 1 THEN 0.0100
        WHEN 2 THEN 0.0200
        WHEN 3 THEN 0.0300
        WHEN 4 THEN 0.0400
        WHEN 5 THEN 0.0500
        ELSE 0.0000
    END;

    IF v_increment = 0.0000 THEN
        RETURN jsonb_build_object(
            'updated_count', 0,
            'last_email', NULL,
            'has_more', false,
            'increment', 0,
            'upgraded_users', '[]'::jsonb
        );
    END IF;

    WITH batch AS (
        SELECT lower(trim(ai.user_email)) AS norm_email
        FROM public.ad_impressions ai
        WHERE ai.ad_id = p_ad_id
          AND (p_last_email IS NULL OR lower(trim(ai.user_email)) > lower(trim(p_last_email)))
        ORDER BY lower(trim(ai.user_email)) ASC
        LIMIT GREATEST(1, LEAST(COALESCE(p_batch_size, 5000), 10000))
    ),
    pre_state AS (
        SELECT
            u.id,
            b.norm_email,
            public.compute_atw_level(
                COALESCE(u.monetization_clicks, 0),
                COALESCE(u.attention_worth_score, 0.1000),
                COALESCE(u.atw_tier, 'ATW1')
            ) AS old_level,
            (
                COALESCE(u.is_affiliate, FALSE)
                OR COALESCE(u.is_career, FALSE)
                OR (
                    CASE
                        WHEN lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) IN ('true', 't', '1', 'yes') THEN TRUE
                        ELSE FALSE
                    END
                )
                OR lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) IN ('admin', 'super_admin')
                OR EXISTS (
                    SELECT 1
                    FROM public.admin_roles ar
                    WHERE lower(trim(ar.email)) = b.norm_email
                      AND ar.is_active = TRUE
                )
                OR EXISTS (
                    SELECT 1
                    FROM public.platform_affiliates pa
                    WHERE lower(trim(pa.email)) = b.norm_email
                      AND pa.is_active = TRUE
                )
            ) AS is_exempt
        FROM batch b
        JOIN public.users u ON lower(trim(u.email)) = b.norm_email
    ),
    updated_users AS (
        UPDATE public.users u
        SET
            attention_worth_score = LEAST(1000000.0000, COALESCE(u.attention_worth_score, 0.1000) + v_increment),
            atw_tier = CASE
                WHEN ps.is_exempt THEN 'Unlimited'
                ELSE 'ATW' || public.compute_atw_level(
                    COALESCE(u.monetization_clicks, 0),
                    LEAST(1000000.0000, COALESCE(u.attention_worth_score, 0.1000) + v_increment),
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
            u.atw_tier
    ),
    leveled_up AS (
        SELECT norm_email, atw_tier, new_level
        FROM updated_users
        WHERE NOT is_exempt
          AND new_level >= 2
          AND new_level > old_level
    ),
    inserted_notifs AS (
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            lu.norm_email,
            'ATW Level Upgraded to ' || lu.atw_tier,
            'Congratulations! Your ATW level has increased to ' || lu.atw_tier ||
            ', raising your new balance cap to ₦' || trim(to_char(lu.new_level * 30000, '999,999,990')) ||
            '. Please withdraw your earnings promptly so you don''t hit your limit.'
        FROM leveled_up lu
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE lower(n.user_email) = lu.norm_email
              AND n.title = 'ATW Level Upgraded to ' || lu.atw_tier
              AND n.created_at >= now() - INTERVAL '180 days'
        )
    )
    SELECT
        (SELECT COUNT(*) FROM updated_users),
        (SELECT MAX(norm_email) FROM batch),
        COALESCE(
            (SELECT jsonb_agg(jsonb_build_object('email', lu.norm_email, 'atw_tier', lu.atw_tier, 'level', lu.new_level))
             FROM leveled_up lu),
            '[]'::jsonb
        )
    INTO v_updated_count, v_max_email, v_upgraded;

    IF v_max_email IS NOT NULL THEN
        SELECT EXISTS(
            SELECT 1
            FROM public.ad_impressions ai
            WHERE ai.ad_id = p_ad_id
              AND lower(trim(ai.user_email)) > v_max_email
            LIMIT 1
        ) INTO v_has_more;
    END IF;

    RETURN jsonb_build_object(
        'updated_count', v_updated_count,
        'last_email', v_max_email,
        'has_more', v_has_more,
        'increment', v_increment,
        'upgraded_users', COALESCE(v_upgraded, '[]'::jsonb)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_ad_rating_chunk(UUID, INT, INT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_ad_rating_chunk(UUID, INT, INT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. public.forfeit_single_dormant_user_60_days(TEXT)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.forfeit_single_dormant_user_60_days(p_email TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email TEXT := LOWER(TRIM(COALESCE(p_email, '')));
    v_user RECORD;
    v_is_db_admin BOOLEAN := FALSE;
    v_is_platform_affiliate BOOLEAN := FALSE;
    v_forfeited NUMERIC(15,2) := 0.00;
BEGIN
    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'forfeited', false, 'error', 'Email is required');
    END IF;

    SELECT
        u.id,
        LOWER(TRIM(u.email)) AS email_norm,
        u.username,
        COALESCE(u.balance, 0.00) AS balance,
        COALESCE(u.ad_account_status, 'active') AS ad_account_status,
        COALESCE(u.is_affiliate, FALSE) AS is_affiliate,
        COALESCE(u.is_career, FALSE) AS is_career,
        (
            CASE
                WHEN lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) IN ('true', 't', '1', 'yes') THEN TRUE
                ELSE FALSE
            END
            OR lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) IN ('admin', 'super_admin')
            OR EXISTS (
                SELECT 1
                FROM public.admin_roles ar
                WHERE lower(trim(ar.email)) = LOWER(TRIM(u.email))
                  AND ar.is_active = TRUE
            )
        ) AS is_db_admin,
        EXISTS (
            SELECT 1
            FROM public.platform_affiliates pa
            WHERE lower(trim(pa.email)) = LOWER(TRIM(u.email))
              AND pa.is_active = TRUE
        ) AS is_platform_affiliate,
        u.last_active_at
    INTO v_user
    FROM public.users u
    WHERE LOWER(u.email) = v_email
    ORDER BY u.created_at ASC
    LIMIT 1
    FOR UPDATE OF u;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', true, 'forfeited', false, 'reason', 'user_not_found');
    END IF;

    v_is_db_admin := COALESCE(v_user.is_db_admin, FALSE);
    v_is_platform_affiliate := COALESCE(v_user.is_platform_affiliate, FALSE);

    IF v_user.ad_account_status = 'deactivated'
       OR v_user.is_affiliate
       OR v_user.is_career
       OR v_is_db_admin
       OR v_is_platform_affiliate
       OR v_user.last_active_at IS NULL
       OR v_user.last_active_at >= NOW() - INTERVAL '60 days' THEN
        RETURN jsonb_build_object('success', true, 'forfeited', false, 'amount_forfeited', 0.00);
    END IF;

    IF v_user.balance > 0 THEN
        INSERT INTO public.forfeited_balances (
            user_email,
            username,
            amount,
            currency,
            reason,
            status,
            created_at
        ) VALUES (
            v_user.email_norm,
            v_user.username,
            v_user.balance,
            'NGN',
            '60-day dormant inactivity forfeiture',
            'PENDING',
            NOW()
        );
        v_forfeited := v_user.balance;
    END IF;

    UPDATE public.users
    SET balance = 0.00,
        monetized = 'false',
        monetization_clicks = 0,
        ad_account_status = 'deactivated'
    WHERE id = v_user.id;

    PERFORM public.deactivate_user_atomic(v_user.email_norm);

    RETURN jsonb_build_object(
        'success', true,
        'forfeited', true,
        'amount_forfeited', v_forfeited,
        'executed_at', NOW()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.forfeit_single_dormant_user_60_days(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.forfeit_single_dormant_user_60_days(TEXT) TO service_role;

COMMIT;

-- ==============================================================================
-- Migration: 20261225180000_sargable_apply_ad_rating_chunk_mam5.sql
-- Purpose (MAM #5 / P1 #1):
--   Harden public.apply_ad_rating_chunk(UUID, INT, INT, TEXT) for sargable
--   index usage and deadlock-free row locking on viral campaigns:
--     1. Replace non-sargable lower(trim(ai.user_email)) in WHERE/ORDER BY/
--        EXISTS with lower(ai.user_email) so PostgreSQL uses surviving index
--        idx_ad_impressions_ad_user_lower (ad_id, lower(user_email)).
--     2. Deduplicate each cursor batch (DISTINCT) and keep cursor strictly
--        monotonic via ORDER BY e ASC.
--     3. Replace non-sargable lower(trim(u.email)) join with exact
--        u.email = ANY(v_norm_emails) (matching surviving idx_users_email_btree;
--        idx_users_email_exact was dropped in 20261213140000, matching
--        bulk_apply_atw_deltas convention from Rec #22).
--     4. Lock matched public.users rows in canonical u.id ASC order FOR UPDATE
--        to prevent deadlocks under concurrent ratings or ATW flushes.
--     5. Replace non-sargable lower(n.user_email) with exact n.user_email =
--        lu.norm_email (matching idx_notifications_user_email_created_btree)
--        and guard with to_regclass('public.notifications') IS NOT NULL.
--
--   Preserves exact signature, return JSONB shape, Rec #22 DB-driven RBAC
--   exemption checks (zero hardcoded emails), Rec #15 search_path = public,
--   pg_temp, statement_timeout, lock_timeout, and service_role-only EXECUTE.
--
-- Idempotent & transaction-safe.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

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
    v_limit INT := GREATEST(1, LEAST(COALESCE(p_batch_size, 5000), 10000));
    v_last_email TEXT := NULLIF(lower(trim(p_last_email)), '');
    v_batch_emails TEXT[];
    v_norm_emails TEXT[];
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

    -- 1. Bounded cursor batch using idx_ad_impressions_ad_user_lower (ad_id, lower(user_email))
    SELECT ARRAY_AGG(sub.e ORDER BY sub.e ASC)
    INTO v_batch_emails
    FROM (
        SELECT DISTINCT lower(ai.user_email) AS e
        FROM public.ad_impressions ai
        WHERE ai.ad_id = p_ad_id
          AND ai.user_email IS NOT NULL
          AND ai.user_email <> ''
          AND (v_last_email IS NULL OR lower(ai.user_email) > v_last_email)
        ORDER BY e ASC
        LIMIT v_limit
    ) sub;

    IF COALESCE(array_length(v_batch_emails, 1), 0) = 0 THEN
        RETURN jsonb_build_object(
            'updated_count', 0,
            'last_email', NULL,
            'has_more', false,
            'increment', v_increment,
            'upgraded_users', '[]'::jsonb
        );
    END IF;

    v_max_email := v_batch_emails[array_length(v_batch_emails, 1)];

    SELECT ARRAY_AGG(sub.norm_e ORDER BY sub.norm_e ASC)
    INTO v_norm_emails
    FROM (
        SELECT DISTINCT trim(e) AS norm_e
        FROM unnest(v_batch_emails) AS t(e)
        WHERE e IS NOT NULL AND trim(e) <> ''
    ) sub;

    IF COALESCE(array_length(v_norm_emails, 1), 0) > 0 THEN
        -- 2. Canonical lock order on public.users by id ASC using sargable exact email match
        PERFORM u.id
        FROM public.users u
        WHERE u.email = ANY(v_norm_emails)
        ORDER BY u.id ASC
        FOR UPDATE OF u;

        WITH pre_state AS (
            SELECT
                u.id,
                u.email AS norm_email,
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
                        WHERE lower(trim(ar.email)) = u.email
                          AND ar.is_active = TRUE
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.platform_affiliates pa
                        WHERE lower(trim(pa.email)) = u.email
                          AND pa.is_active = TRUE
                    )
                ) AS is_exempt
            FROM public.users u
            WHERE u.email = ANY(v_norm_emails)
            ORDER BY u.id ASC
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
            ORDER BY norm_email ASC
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
            WHERE to_regclass('public.notifications') IS NOT NULL
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.notifications n
                  WHERE n.user_email = lu.norm_email
                    AND n.title = 'ATW Level Upgraded to ' || lu.atw_tier
                    AND n.created_at >= now() - INTERVAL '180 days'
              )
        )
        SELECT
            (SELECT COUNT(*)::INT FROM updated_users),
            COALESCE(
                (SELECT jsonb_agg(jsonb_build_object(
                    'email', lu.norm_email,
                    'atw_tier', lu.atw_tier,
                    'level', lu.new_level
                ) ORDER BY lu.norm_email ASC) FROM leveled_up lu),
                '[]'::jsonb
            )
        INTO v_updated_count, v_upgraded;
    END IF;

    IF v_max_email IS NOT NULL THEN
        SELECT EXISTS(
            SELECT 1
            FROM public.ad_impressions ai
            WHERE ai.ad_id = p_ad_id
              AND ai.user_email IS NOT NULL
              AND ai.user_email <> ''
              AND lower(ai.user_email) > v_max_email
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

COMMIT;

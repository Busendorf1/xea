-- ==============================================================================
-- Migration: 20261227020000_fix_mutual_impression_separation_p03.sql
-- Purpose (P0 #3 — Mutual+ impression separation & progress dedup):
--   Update public.record_mutual_click_atomic to:
--     1. NEVER increment paid addsactive.impression_count or adds.impression_count.
--        Route non-skipped mutual views strictly to mutual_impression_count
--        (capped by array_length(mutual_targets, 1) when mutual_targets is non-empty,
--        matching increment_ad_mutual_impressions_batch).
--     2. Add p_skip_progress_counter BOOLEAN DEFAULT FALSE so Mutual+ calls made
--        after /api/seen, CTA click, or Poll vote already burned used:feed_progress
--        for the same feed token still record the mutual connection and
--        mutual_adds_count (+1), WITHOUT double-incrementing monetization_clicks,
--        atw_tier, monetized, or mutual_impression_count.
--     3. Drop the prior 3-arg signature before creating the 4-arg signature with
--        defaults so PostgREST never raises PGRST203 ambiguous overload when
--        legacy callers invoke it with 3 arguments.
--     4. Preserve ALL MAM #2 invariants: ALREADY_MUTUAL early return, cancelled
--        monetization click freeze, single source of truth for mutual_adds_count,
--        DB-driven RBAC (zero hardcoded emails), function-header timeouts
--        (statement_timeout='5s', lock_timeout='2s', search_path=public, pg_temp),
--        and service_role-only EXECUTE grant.
--
-- Manual Execution Required:
--   npx supabase db query --remote --yes -f supabase/migrations/20261227020000_fix_mutual_impression_separation_p03.sql
--
-- Idempotent & transaction-safe.
-- ==============================================================================

BEGIN;

DROP FUNCTION IF EXISTS public.record_mutual_click_atomic(UUID, TEXT, BOOLEAN);

CREATE OR REPLACE FUNCTION public.record_mutual_click_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_skip_ad_impression BOOLEAN DEFAULT FALSE,
    p_skip_progress_counter BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email_lower TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_skip_progress BOOLEAN := COALESCE(p_skip_progress_counter, FALSE);
    v_user_id UUID;
    v_balance NUMERIC(12,2);
    v_prev_clicks INT;
    v_next_clicks INT;
    v_attention_score NUMERIC(12,4);
    v_prev_tier TEXT;
    v_next_tier TEXT;
    v_next_level INT;
    v_monetized_val TEXT;
    v_is_affiliate BOOLEAN;
    v_is_career BOOLEAN;
    v_is_db_admin BOOLEAN := FALSE;
    v_has_cancelled BOOLEAN;
    v_suspended_until TIMESTAMPTZ;
    v_is_exempt BOOLEAN := FALSE;
    v_prev_monetized BOOLEAN := FALSE;
    v_next_monetized BOOLEAN := FALSE;
    v_mutuals TEXT[];
    v_mutual_count INT := 0;

    v_publisher_email TEXT;
    v_ad_paused BOOLEAN;
    v_ad_completed BOOLEAN;
    v_is_mutual_target BOOLEAN := FALSE;
    v_next_imp INT := 0;
    v_next_mutual_imp INT := 0;
    v_next_mut_adds INT := 0;
    v_already_mutual BOOLEAN := FALSE;
BEGIN
    IF v_email_lower = '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_USER',
            'error', 'Invalid user identity.'
        );
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_email_lower) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ACCOUNT_DEACTIVATED',
            'error', 'Account is deactivated.'
        );
    END IF;

    SELECT
        lower(trim(COALESCE(user_email, ''))),
        COALESCE(is_paused, FALSE),
        (completed_at IS NOT NULL),
        EXISTS (
            SELECT 1
            FROM unnest(COALESCE(mutual_targets, '{}'::TEXT[])) AS mt
            WHERE lower(trim(COALESCE(mt, ''))) = v_email_lower
        ),
        COALESCE(impression_count, 0),
        COALESCE(mutual_impression_count, 0)
    INTO
        v_publisher_email,
        v_ad_paused,
        v_ad_completed,
        v_is_mutual_target,
        v_next_imp,
        v_next_mutual_imp
    FROM public.addsactive
    WHERE id = p_ad_id;

    IF NOT FOUND OR v_ad_paused OR v_ad_completed THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CAMPAIGN_NOT_FOUND',
            'error', 'Active campaign not found.'
        );
    END IF;

    IF v_publisher_email <> '' AND v_publisher_email = v_email_lower THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'SELF_MUTUAL_FORBIDDEN',
            'error', 'You cannot add mutual from your own advertisement.'
        );
    END IF;

    SELECT
        u.id,
        COALESCE(u.balance, 0),
        COALESCE(u.monetization_clicks, 0),
        COALESCE(u.attention_worth_score, 0.1000),
        COALESCE(u.atw_tier, 'ATW1'),
        lower(COALESCE(u.monetized::TEXT, 'false')),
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
        COALESCE(u.has_cancelled_monetization, FALSE),
        u.suspended_until,
        COALESCE(u.mutuals, '{}'::TEXT[]),
        COALESCE(u.mutual_count, 0)
    INTO
        v_user_id,
        v_balance,
        v_prev_clicks,
        v_attention_score,
        v_prev_tier,
        v_monetized_val,
        v_is_affiliate,
        v_is_career,
        v_is_db_admin,
        v_has_cancelled,
        v_suspended_until,
        v_mutuals,
        v_mutual_count
    FROM public.users u
    WHERE u.email = v_email_lower
    ORDER BY u.created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_NOT_FOUND',
            'error', 'User account not found.'
        );
    END IF;

    IF v_suspended_until IS NOT NULL AND v_suspended_until > now() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_SUSPENDED',
            'error', 'Account is currently suspended.'
        );
    END IF;

    SELECT COALESCE(array_agg(DISTINCT lower(trim(m))), '{}'::TEXT[])
    INTO v_mutuals
    FROM unnest(v_mutuals) AS m
    WHERE trim(m) <> '';

    v_mutual_count := GREATEST(v_mutual_count, COALESCE(array_length(v_mutuals, 1), 0));
    v_already_mutual := (v_publisher_email <> '' AND v_publisher_email = ANY(v_mutuals));

    -- Stop ALREADY_MUTUAL click farming: exit immediately before any counter mutation
    IF v_already_mutual THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ALREADY_MUTUAL',
            'already_mutual', true,
            'error', 'You are already mutual with this advertiser.',
            'balance', v_balance,
            'clicks', v_prev_clicks,
            'mutual_count', v_mutual_count,
            'mutuals', v_mutuals
        );
    END IF;

    IF v_publisher_email <> '' AND v_mutual_count >= 50 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MUTUAL_LIMIT_REACHED',
            'error', 'Mutual limit reached (50 max).',
            'balance', v_balance,
            'clicks', v_prev_clicks
        );
    END IF;

    IF v_publisher_email <> '' AND COALESCE(array_length(v_mutuals, 1), 0) < 50 THEN
        v_mutuals := array_append(v_mutuals, v_publisher_email);
    END IF;

    v_mutual_count := LEAST(50, GREATEST(v_mutual_count, COALESCE(array_length(v_mutuals, 1), 0)));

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

    -- Cancelled users and already-counted feed tokens (p_skip_progress_counter = TRUE)
    -- can still add mutuals, but NEVER increment monetization_clicks or flip monetized.
    v_next_clicks := CASE
        WHEN v_has_cancelled OR v_skip_progress THEN v_prev_clicks
        ELSE v_prev_clicks + 1
    END;

    v_prev_monetized := (
        NOT v_has_cancelled
        AND (
            v_is_exempt
            OR v_monetized_val IN ('true', 'yes', '1', 't')
        )
    );
    v_next_monetized := CASE
        WHEN v_has_cancelled THEN FALSE
        WHEN v_skip_progress THEN v_prev_monetized
        ELSE (v_prev_monetized OR v_next_clicks >= 500)
    END;

    v_next_level := public.compute_atw_level(v_next_clicks, v_attention_score, v_prev_tier);
    v_next_tier := CASE
        WHEN v_has_cancelled OR v_skip_progress THEN v_prev_tier
        WHEN v_is_exempt THEN 'Unlimited'
        ELSE 'ATW' || v_next_level::TEXT
    END;

    UPDATE public.users
    SET
        mutuals = v_mutuals,
        mutual_count = v_mutual_count,
        monetization_clicks = CASE
            WHEN v_has_cancelled OR v_skip_progress THEN monetization_clicks
            ELSE v_next_clicks
        END,
        atw_tier = CASE
            WHEN v_has_cancelled OR v_skip_progress THEN atw_tier
            ELSE v_next_tier
        END,
        monetized = CASE
            WHEN v_has_cancelled THEN 'false'
            WHEN v_skip_progress THEN monetized
            WHEN v_next_monetized THEN 'true'
            ELSE monetized
        END,
        monetized_at = CASE
            WHEN NOT v_has_cancelled AND NOT v_skip_progress AND v_next_monetized AND NOT v_prev_monetized
                THEN COALESCE(monetized_at, now())
            ELSE monetized_at
        END,
        last_active_at = now()
    WHERE id = v_user_id;

    -- Single source of truth: increment mutual_adds_count by +1 directly in Postgres
    -- regardless of p_skip_ad_impression. Callers must NOT also buffer buffer:{ad_mutual_adds}.
    -- Paid impression_count is NEVER touched by Mutual+; mutual_impression_count is
    -- incremented strictly for viewers already in mutual_targets (capped at mutual_targets
    -- length) so non-mutual Mutual+ clicks never corrupt the advertiser's mutual reach metric.
    UPDATE public.addsactive
    SET
        mutual_adds_count = COALESCE(mutual_adds_count, 0) + 1,
        mutual_impression_count = CASE
            WHEN NOT v_is_mutual_target OR COALESCE(p_skip_ad_impression, FALSE) OR v_skip_progress
                THEN COALESCE(mutual_impression_count, 0)
            WHEN COALESCE(array_length(mutual_targets, 1), 0) > 0
                THEN LEAST(COALESCE(array_length(mutual_targets, 1), 0), COALESCE(mutual_impression_count, 0) + 1)
            ELSE COALESCE(mutual_impression_count, 0) + 1
        END
    WHERE id = p_ad_id
    RETURNING COALESCE(impression_count, 0), COALESCE(mutual_impression_count, 0), COALESCE(mutual_adds_count, 0)
    INTO v_next_imp, v_next_mutual_imp, v_next_mut_adds;

    UPDATE public.adds
    SET
        mutual_adds_count = COALESCE(mutual_adds_count, 0) + 1,
        mutual_impression_count = CASE
            WHEN NOT v_is_mutual_target OR COALESCE(p_skip_ad_impression, FALSE) OR v_skip_progress
                THEN COALESCE(mutual_impression_count, 0)
            WHEN COALESCE(array_length(mutual_targets, 1), 0) > 0
                THEN LEAST(COALESCE(array_length(mutual_targets, 1), 0), COALESCE(mutual_impression_count, 0) + 1)
            ELSE COALESCE(mutual_impression_count, 0) + 1
        END
    WHERE id = p_ad_id;

    RETURN jsonb_build_object(
        'success', true,
        'code', 'MUTUAL_RECORDED',
        'already_mutual', false,
        'is_mutual_target', v_is_mutual_target,
        'balance', v_balance,
        'prev_clicks', v_prev_clicks,
        'clicks', v_next_clicks,
        'progress_skipped', v_skip_progress,
        'prev_monetized', v_prev_monetized,
        'monetized', v_next_monetized,
        'has_cancelled_monetization', v_has_cancelled,
        'prev_atw_tier', v_prev_tier,
        'atw_tier', v_next_tier,
        'attention_worth_score', v_attention_score,
        'is_exempt', v_is_exempt,
        'publisher_email', NULLIF(v_publisher_email, ''),
        'mutual_count', v_mutual_count,
        'mutuals', v_mutuals,
        'impression_count', v_next_imp,
        'mutual_impression_count', v_next_mutual_imp,
        'mutual_adds_count', v_next_mut_adds
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
    WHEN query_canceled THEN
        RETURN jsonb_build_object('success', false, 'code', 'STATEMENT_TIMEOUT', 'error', 'Request timed out, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.record_mutual_click_atomic(UUID, TEXT, BOOLEAN, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_mutual_click_atomic(UUID, TEXT, BOOLEAN, BOOLEAN) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

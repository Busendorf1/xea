-- ==============================================================================
-- Migration: 20261225150000_fix_record_mutual_click_atomic_mam2.sql
-- Purpose (MAM #2 / P0 #2 — Mutual-click correctness & hardening):
--   Update public.record_mutual_click_atomic(UUID, TEXT, BOOLEAN)
--   (latest prior body: 20261221020000_permanent_deactivation_hmac_and_biz_hardening.sql,
--    latest timeouts via ALTER FUNCTION: 20261223160000_harden_batch_flush_rpcs_and_timeouts_rec27.sql):
--
--   1. Stop ALREADY_MUTUAL click farming:
--      When v_already_mutual = TRUE, return early cleanly with
--      success=false, code='ALREADY_MUTUAL', already_mutual=true WITHOUT
--      incrementing monetization_clicks, mutual_adds_count, impression_count,
--      or mutating users / addsactive / adds / ad_impressions.
--
--   2. Stop incrementing monetization_clicks for cancelled users:
--      When v_has_cancelled = TRUE, preserve the mutual connection addition
--      (if legitimate and under 50 mutuals), keep monetization_clicks unchanged,
--      keep atw_tier unchanged, and keep monetized = 'false' (never flip back on).
--
--   3. Single source of truth for mutual_adds_count (+1, not +2):
--      This RPC atomically increments mutual_adds_count by +1 on addsactive and
--      adds regardless of p_skip_ad_impression. Callers (Web lib/earn/mutualHandler.ts
--      and Edge supabase/functions/earn-payout/engagementActions.ts) must NOT also
--      HINCRBY buffer:{ad_mutual_adds} when this RPC handled the request.
--      p_skip_ad_impression continues to govern ONLY impression_count.
--
--   4. Remove inner SET LOCAL lock_timeout = '3s' / statement_timeout = '10s'
--      overrides so function-header timeouts (statement_timeout='5s',
--      lock_timeout='2s', search_path=public, pg_temp) actually take effect.
--
--   5. Keep privilege/RBAC checks strictly DB-driven (zero hardcoded emails),
--      matching Rec #8 / Rec #22 (is_affiliate, is_career, to_jsonb is_admin/role,
--      active public.admin_roles, active public.platform_affiliates).
--
-- Deploy Order:
--   1. Apply this migration (20261225150000) to Postgres FIRST (safe with old
--      callers because existing callers already handle ALREADY_MUTUAL -> 409).
--   2. Deploy Edge Function `earn-payout` (stops duplicate buffer:{ad_mutual_adds}
--      HINCRBY and stops user:live_clicks:v2 writes for cancelled users).
--   3. Deploy Web app (same fixes in lib/earn/mutualHandler.ts).
--   4. Release Mobile update (handles ALREADY_MUTUAL & MUTUAL_LIMIT_REACHED cleanly).
--
-- Idempotent & transaction-safe.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.record_mutual_click_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_skip_ad_impression BOOLEAN DEFAULT FALSE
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
    v_next_imp INT := 0;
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
        (completed_at IS NOT NULL)
    INTO
        v_publisher_email,
        v_ad_paused,
        v_ad_completed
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

    -- Cancelled users can still add mutuals, but never increment monetization_clicks
    -- or flip monetized back on.
    v_next_clicks := CASE
        WHEN v_has_cancelled THEN v_prev_clicks
        ELSE v_prev_clicks + 1
    END;

    v_prev_monetized := (
        NOT v_has_cancelled
        AND (
            v_is_exempt
            OR v_monetized_val IN ('true', 'yes', '1', 't')
        )
    );
    v_next_monetized := (
        NOT v_has_cancelled
        AND (
            v_prev_monetized
            OR v_next_clicks >= 500
        )
    );

    v_next_level := public.compute_atw_level(v_next_clicks, v_attention_score, v_prev_tier);
    v_next_tier := CASE
        WHEN v_has_cancelled THEN v_prev_tier
        WHEN v_is_exempt THEN 'Unlimited'
        ELSE 'ATW' || v_next_level::TEXT
    END;

    UPDATE public.users
    SET
        mutuals = v_mutuals,
        mutual_count = v_mutual_count,
        monetization_clicks = CASE
            WHEN v_has_cancelled THEN monetization_clicks
            ELSE v_next_clicks
        END,
        atw_tier = CASE
            WHEN v_has_cancelled THEN atw_tier
            ELSE v_next_tier
        END,
        monetized = CASE
            WHEN v_has_cancelled THEN 'false'
            WHEN v_next_monetized THEN 'true'
            ELSE monetized
        END,
        monetized_at = CASE
            WHEN NOT v_has_cancelled AND v_next_monetized AND NOT v_prev_monetized THEN COALESCE(monetized_at, now())
            ELSE monetized_at
        END,
        last_active_at = now()
    WHERE id = v_user_id;

    -- Single source of truth: increment mutual_adds_count by +1 directly in Postgres
    -- regardless of p_skip_ad_impression. Callers must NOT also buffer buffer:{ad_mutual_adds}.
    UPDATE public.addsactive
    SET
        mutual_adds_count = COALESCE(mutual_adds_count, 0) + 1,
        impression_count = CASE
            WHEN COALESCE(p_skip_ad_impression, FALSE) THEN COALESCE(impression_count, 0)
            ELSE COALESCE(impression_count, 0) + 1
        END
    WHERE id = p_ad_id
    RETURNING COALESCE(impression_count, 0), COALESCE(mutual_adds_count, 0)
    INTO v_next_imp, v_next_mut_adds;

    UPDATE public.adds
    SET
        mutual_adds_count = COALESCE(mutual_adds_count, 0) + 1,
        impression_count = CASE
            WHEN COALESCE(p_skip_ad_impression, FALSE) THEN COALESCE(impression_count, 0)
            ELSE COALESCE(impression_count, 0) + 1
        END
    WHERE id = p_ad_id;

    RETURN jsonb_build_object(
        'success', true,
        'code', 'MUTUAL_RECORDED',
        'already_mutual', false,
        'balance', v_balance,
        'prev_clicks', v_prev_clicks,
        'clicks', v_next_clicks,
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
        'mutual_adds_count', v_next_mut_adds
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
    WHEN query_canceled THEN
        RETURN jsonb_build_object('success', false, 'code', 'STATEMENT_TIMEOUT', 'error', 'Request timed out, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.record_mutual_click_atomic(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_mutual_click_atomic(UUID, TEXT, BOOLEAN) TO service_role;

COMMIT;

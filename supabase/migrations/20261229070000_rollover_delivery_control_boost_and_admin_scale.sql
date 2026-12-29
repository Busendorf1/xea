-- ==============================================================================
-- Migration: 20261229070000_rollover_delivery_control_boost_and_admin_scale.sql
-- Purpose:
--   Forward migration resolving verified rollover, delivery control, boost,
--   new-signup supply, and claim-atomicity defects:
--     1. Adds delivery control columns to public.completed_ads so completed
--        snapshots and archive_completed_ad preserve all 4 fields cleanly.
--     2. Updates public.apply_ad_delivery_control(...) to:
--          - Clear rollover_notified_at when exiting rollover (both addsactive
--            and adds) so subsequent re-entry triggers notifications & eviction.
--          - Return exited_rollover and in_rollover_extension_required so toggle
--            changes while in Stage 2 (extend_days = 0) warn explicitly instead
--            of acting as a silent no-op.
--     3. Updates public.count_eligible_new_signups_for_ad(...) to:
--          - Guard against whitespace-only u.state turning into LIKE '%%'.
--          - Apply a bounded scan window (<= 10,000 newest active users), run
--            targeting + impression exhaustion filters, THEN LIMIT v_cap so
--            eligible new sign-ups are not dropped before filtering.
--     4. Updates public.process_ad_rollover_batch(UUID, INT) to:
--          - Restore daily cap rollover (v_today, daily_due / daily_updated,
--            rollover_balance carry-forward) and 'success': true.
--          - Include ad_type, is_admin_post, country in newly_entered and
--            include ALL Stage 2 transitions (caller filters notifications by
--            rollover_notified_at IS NULL while evicting caches for all).
--          - Return stage1_transitioned so Stage 1 transitions evict caches.
--          - Preserve Extend-Days-only Stage 0 override (0.8..1.0 elapsed).
--     5. Updates public.apply_ad_boost_atomic(...) to:
--          - Preserve extension_days_used (never clamp extended campaigns down
--            to 90 when add_days = 0; cap paid base days at 90 so total <= 90 +
--            extension_days_used, max 120).
--          - Update scheduled_end_at and recalculate/reset rollover & broadening
--            state (and clear rollover_notified_at on exit) + tighten
--            ad_cohort_counters when add_days > 0.
--          - Reset stale schedule/extension/delivery-control fields and strip
--            prior extension_days_used from campaign_days (clamped 1..90 when
--            prior extension_days_used > 0) on completed_ads reactivation.
--     6. Updates public.claim_ad_earning_atomic(...) to fix the dead SQL branch
--        where v_broadening_stage was mutated 1 -> 0 before checking
--        v_broadening_stage = 1 in the UPDATE public.addsactive CASE clause.
--
--   LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

-- 1. Delivery control columns on completed_ads (instant metadata-only defaults in PG 11+)
DO $$
BEGIN
    IF to_regclass('public.completed_ads') IS NOT NULL THEN
        ALTER TABLE public.completed_ads
            ADD COLUMN IF NOT EXISTS extension_days_used INTEGER NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS allow_new_signups BOOLEAN NOT NULL DEFAULT FALSE,
            ADD COLUMN IF NOT EXISTS allow_smart_broadening BOOLEAN NOT NULL DEFAULT TRUE,
            ADD COLUMN IF NOT EXISTS broadening_control_updated_at TIMESTAMPTZ NULL;
    END IF;
END;
$$;

-- 2. Atomic RPC: apply_ad_delivery_control (clears rollover_notified_at on exit,
--    flags in_rollover_extension_required when toggles change during Stage 2 with extend_days = 0)
CREATE OR REPLACE FUNCTION public.apply_ad_delivery_control(
    p_ad_id UUID,
    p_actor_email TEXT,
    p_is_admin BOOLEAN DEFAULT FALSE,
    p_extend_days INT DEFAULT 0,
    p_allow_new_signups BOOLEAN DEFAULT NULL,
    p_allow_smart_broadening BOOLEAN DEFAULT NULL,
    p_apply_all BOOLEAN DEFAULT FALSE,
    p_now TIMESTAMPTZ DEFAULT now()
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '3s'
AS $$
DECLARE
    v_ad public.addsactive%ROWTYPE;
    v_actor TEXT := lower(btrim(COALESCE(p_actor_email, '')));
    v_used INT;
    v_remaining_ext INT;
    v_req_extend INT := COALESCE(p_extend_days, 0);
    v_next_used INT;
    v_prev_new_signups BOOLEAN;
    v_prev_smart BOOLEAN;
    v_next_new_signups BOOLEAN;
    v_next_smart BOOLEAN;
    v_base_launch TIMESTAMPTZ;
    v_start_at TIMESTAMPTZ;
    v_cur_days INT;
    v_cur_end TIMESTAMPTZ;
    v_next_end TIMESTAMPTZ;
    v_next_days INT;
    v_dur_sec NUMERIC;
    v_elap_sec NUMERIC;
    v_dur_ratio NUMERIC;
    v_imp_ratio NUMERIC;
    v_reset_rollover BOOLEAN := FALSE;
    v_exited_rollover BOOLEAN := FALSE;
    v_in_rollover_ext_required BOOLEAN := FALSE;
    v_prev_stage SMALLINT;
    v_prev_rollover BOOLEAN;
    v_next_stage SMALLINT;
    v_next_rollover BOOLEAN;
    v_next_rollover_started_at TIMESTAMPTZ;
    v_next_rollover_notified_at TIMESTAMPTZ;
BEGIN
    IF p_ad_id IS NULL THEN
        RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_AD_ID', 'error', 'Campaign ID is required.');
    END IF;

    IF v_actor = '' AND NOT COALESCE(p_is_admin, FALSE) THEN
        RETURN jsonb_build_object('success', FALSE, 'code', 'UNAUTHORIZED', 'error', 'Authentication required.');
    END IF;

    IF NOT COALESCE(p_apply_all, FALSE)
       AND v_req_extend = 0
       AND p_allow_new_signups IS NULL
       AND p_allow_smart_broadening IS NULL THEN
        RETURN jsonb_build_object('success', FALSE, 'code', 'NO_CHANGES', 'error', 'Choose at least one option to update.');
    END IF;

    SELECT *
    INTO v_ad
    FROM public.addsactive
    WHERE id = p_ad_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', FALSE, 'code', 'NOT_FOUND', 'error', 'Active campaign not found.');
    END IF;

    IF NOT COALESCE(p_is_admin, FALSE) AND lower(btrim(COALESCE(v_ad.user_email, ''))) <> v_actor THEN
        RETURN jsonb_build_object('success', FALSE, 'code', 'FORBIDDEN', 'error', 'You do not own this campaign.');
    END IF;

    IF v_ad.completed_at IS NOT NULL OR (
        NOT COALESCE(v_ad.is_admin_post, FALSE)
        AND COALESCE(v_ad.impressions, 0) > 0
        AND COALESCE(v_ad.impression_count, 0) >= COALESCE(v_ad.impressions, 0)
    ) THEN
        RETURN jsonb_build_object('success', FALSE, 'code', 'CAMPAIGN_COMPLETED', 'error', 'Completed campaigns cannot be extended.');
    END IF;

    IF COALESCE(v_ad.is_admin_post, FALSE) OR COALESCE(v_ad.cost_per_impression, 0) <= 0 OR COALESCE(v_ad.impressions, 0) <= 0 THEN
        RETURN jsonb_build_object('success', FALSE, 'code', 'PLATFORM_POST', 'error', 'Delivery controls apply to paid campaigns only.');
    END IF;

    v_used := GREATEST(0, LEAST(30, COALESCE(v_ad.extension_days_used, 0)));
    v_remaining_ext := GREATEST(0, 30 - v_used);
    v_prev_new_signups := COALESCE(v_ad.allow_new_signups, FALSE);
    v_prev_smart := COALESCE(v_ad.allow_smart_broadening, TRUE);

    IF COALESCE(p_apply_all, FALSE) THEN
        v_req_extend := LEAST(3, v_remaining_ext);
        v_next_new_signups := TRUE;
        v_next_smart := TRUE;
    ELSE
        IF v_req_extend < 0 OR v_req_extend > 3 THEN
            RETURN jsonb_build_object(
                'success', FALSE,
                'code', 'INVALID_EXTENSION_STEP',
                'error', 'You can only extend a campaign by 1 to 3 days at a time.'
            );
        END IF;
        IF v_req_extend > v_remaining_ext THEN
            RETURN jsonb_build_object(
                'success', FALSE,
                'code', 'EXTENSION_LIMIT_REACHED',
                'error', CASE
                    WHEN v_remaining_ext = 0 THEN 'Maximum total extension of 30 days (1 month) has been reached.'
                    ELSE format('Only %s extension %s remaining (30-day maximum).', v_remaining_ext, CASE WHEN v_remaining_ext = 1 THEN 'day is' ELSE 'days are' END)
                END
            );
        END IF;
        v_next_new_signups := COALESCE(p_allow_new_signups, v_prev_new_signups);
        v_next_smart := COALESCE(p_allow_smart_broadening, v_prev_smart);
    END IF;

    v_next_used := v_used + v_req_extend;
    v_base_launch := COALESCE(v_ad.approved_at::TIMESTAMPTZ, v_ad.created_at::TIMESTAMPTZ, p_now);
    v_start_at := CASE
        WHEN v_ad.scheduled_start_at IS NOT NULL THEN GREATEST(v_base_launch, v_ad.scheduled_start_at::TIMESTAMPTZ)
        ELSE v_base_launch
    END;
    v_cur_days := GREATEST(1, LEAST(365, COALESCE(v_ad.campaign_days, 1)));
    v_cur_end := CASE
        WHEN v_ad.scheduled_end_at IS NOT NULL AND v_ad.scheduled_end_at::TIMESTAMPTZ > v_start_at THEN v_ad.scheduled_end_at::TIMESTAMPTZ
        ELSE v_start_at + make_interval(days => v_cur_days)
    END;

    IF v_req_extend > 0 THEN
        v_next_end := GREATEST(v_cur_end, p_now) + make_interval(days => v_req_extend);
        v_next_days := LEAST(365, GREATEST(v_cur_days + v_req_extend, CEIL(EXTRACT(EPOCH FROM (v_next_end - v_start_at)) / 86400.0)::INT));
    ELSE
        v_next_end := v_cur_end;
        v_next_days := v_cur_days;
    END IF;

    v_dur_sec := GREATEST(3600.0, EXTRACT(EPOCH FROM (v_next_end - v_start_at)));
    v_elap_sec := CASE
        WHEN v_ad.scheduled_start_at IS NOT NULL AND v_ad.scheduled_start_at::TIMESTAMPTZ > p_now THEN 0.0
        ELSE GREATEST(0.0, EXTRACT(EPOCH FROM (p_now - v_start_at)))
    END;
    v_dur_ratio := v_elap_sec / v_dur_sec;
    v_imp_ratio := LEAST(1.0, GREATEST(0, COALESCE(v_ad.impression_count, 0))::NUMERIC / GREATEST(1, COALESCE(v_ad.impressions, 0))::NUMERIC);

    v_prev_stage := COALESCE(v_ad.broadening_stage, 0)::SMALLINT;
    v_prev_rollover := COALESCE(v_ad.is_rollover, FALSE);
    v_next_stage := v_prev_stage;
    v_next_rollover := v_prev_rollover;

    IF v_dur_ratio < 0.8 THEN
        v_reset_rollover := (v_prev_rollover OR v_prev_stage > 0);
        v_next_stage := 0;
        v_next_rollover := FALSE;
    ELSIF v_dur_ratio < 1.0 THEN
        v_reset_rollover := (v_prev_rollover OR v_prev_stage >= 2);
        v_next_rollover := FALSE;
        IF (NOT v_next_smart AND NOT v_next_new_signups) OR v_imp_ratio >= 0.8 THEN
            v_next_stage := 0;
        ELSIF v_next_stage >= 2 THEN
            v_next_stage := 1;
        END IF;
    END IF;

    v_exited_rollover := (v_prev_rollover AND NOT v_next_rollover);
    v_in_rollover_ext_required := (
        v_dur_ratio >= 1.0
        AND v_req_extend = 0
        AND (v_next_new_signups IS DISTINCT FROM v_prev_new_signups OR v_next_smart IS DISTINCT FROM v_prev_smart)
    );

    v_next_rollover_started_at := CASE
        WHEN v_next_rollover THEN v_ad.rollover_started_at
        ELSE NULL
    END;
    -- Clear rollover_notified_at on rollover exit so future re-entry sends fresh notification
    -- and triggers cache eviction in rolloverService.ts.
    v_next_rollover_notified_at := CASE
        WHEN v_next_rollover THEN v_ad.rollover_notified_at
        ELSE NULL
    END;

    UPDATE public.addsactive
    SET
        campaign_days = v_next_days,
        scheduled_end_at = v_next_end,
        extension_days_used = v_next_used,
        allow_new_signups = v_next_new_signups,
        allow_smart_broadening = v_next_smart,
        broadening_control_updated_at = p_now,
        is_rollover = v_next_rollover,
        rollover_started_at = v_next_rollover_started_at,
        rollover_notified_at = v_next_rollover_notified_at,
        broadening_stage = v_next_stage
    WHERE id = p_ad_id;

    UPDATE public.adds
    SET
        campaign_days = v_next_days,
        scheduled_end_at = v_next_end,
        extension_days_used = v_next_used,
        allow_new_signups = v_next_new_signups,
        allow_smart_broadening = v_next_smart,
        broadening_control_updated_at = p_now,
        is_rollover = v_next_rollover,
        rollover_started_at = v_next_rollover_started_at,
        rollover_notified_at = v_next_rollover_notified_at,
        broadening_stage = v_next_stage
    WHERE id = p_ad_id;

    IF to_regclass('public.ad_cohort_counters') IS NOT NULL
       AND (v_next_stage < v_prev_stage OR (NOT v_next_smart AND NOT v_next_new_signups AND v_dur_ratio < 1.0)) THEN
        UPDATE public.ad_cohort_counters
        SET broadening_stage = v_next_stage,
            stale_synced_at = NULL,
            updated_at = p_now
        WHERE ad_id = p_ad_id
          AND COALESCE(broadening_stage, 0) > v_next_stage;
    END IF;

    RETURN jsonb_build_object(
        'success', TRUE,
        'ad_id', p_ad_id,
        'user_email', v_ad.user_email,
        'ad_type', v_ad.ad_type,
        'country', v_ad.country,
        'targeting_all', COALESCE(v_ad.targeting_all, FALSE),
        'campaign_days', v_next_days,
        'scheduled_end_at', v_next_end,
        'extension_days_used', v_next_used,
        'remaining_extension_days', GREATEST(0, 30 - v_next_used),
        'applied_extend_days', v_req_extend,
        'allow_new_signups', v_next_new_signups,
        'allow_smart_broadening', v_next_smart,
        'broadening_control_updated_at', p_now,
        'is_rollover', v_next_rollover,
        'rollover_started_at', v_next_rollover_started_at,
        'rollover_notified_at', v_next_rollover_notified_at,
        'broadening_stage', v_next_stage,
        'reset_rollover', v_reset_rollover,
        'exited_rollover', v_exited_rollover,
        'in_rollover_extension_required', v_in_rollover_ext_required
    );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_ad_delivery_control(UUID, TEXT, BOOLEAN, INT, BOOLEAN, BOOLEAN, BOOLEAN, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_ad_delivery_control(UUID, TEXT, BOOLEAN, INT, BOOLEAN, BOOLEAN, BOOLEAN, TIMESTAMPTZ) TO service_role;

-- 3. Bounded niche-matched new-signup counter:
--    - Fixes whitespace-only u.state matching LIKE '%%'
--    - Applies targeting + impression filters BEFORE LIMIT v_cap (within a bounded scan pool)
CREATE OR REPLACE FUNCTION public.count_eligible_new_signups_for_ad(
    p_ad_id UUID,
    p_window_days INT DEFAULT 14,
    p_cap INT DEFAULT 500
)
RETURNS INT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '2s'
AS $$
DECLARE
    v_ad public.addsactive%ROWTYPE;
    v_days INT := GREATEST(1, LEAST(90, COALESCE(p_window_days, 14)));
    v_cap INT := GREATEST(1, LEAST(2000, COALESCE(p_cap, 500)));
    v_scan_cap INT := LEAST(GREATEST(v_cap * 10, 2000), 10000);
    v_cutoff TIMESTAMPTZ := now() - make_interval(days => v_days);
    v_owner TEXT;
    v_eff_cap INT;
    v_targeting_all BOOLEAN;
    v_country_unrestricted BOOLEAN;
    v_countries TEXT[] := ARRAY[]::TEXT[];
    v_state_unrestricted BOOLEAN;
    v_gender_unrestricted BOOLEAN;
    v_emp_unrestricted BOOLEAN;
    v_persona_unrestricted BOOLEAN;
    v_count INT := 0;
BEGIN
    IF p_ad_id IS NULL THEN
        RETURN 0;
    END IF;

    SELECT * INTO v_ad FROM public.addsactive WHERE id = p_ad_id;
    IF NOT FOUND OR v_ad.completed_at IS NOT NULL OR COALESCE(v_ad.is_paused, FALSE) THEN
        RETURN 0;
    END IF;

    v_owner := lower(btrim(COALESCE(v_ad.user_email, '')));
    v_eff_cap := GREATEST(1, COALESCE(v_ad.user_frequency_cap, 1));
    v_targeting_all := COALESCE(v_ad.targeting_all, FALSE);

    IF v_targeting_all
       OR v_ad.country IS NULL
       OR btrim(v_ad.country) = ''
       OR lower(btrim(v_ad.country)) IN ('all', 'any', 'global', 'worldwide', 'placeholder') THEN
        v_country_unrestricted := TRUE;
    ELSE
        SELECT COALESCE(array_agg(DISTINCT lower(btrim(x))), ARRAY[]::TEXT[])
        INTO v_countries
        FROM unnest(string_to_array(v_ad.country, ',')) x
        WHERE btrim(x) <> '';

        v_country_unrestricted := (
            cardinality(v_countries) = 0
            OR v_countries && ARRAY['all', 'any', 'global', 'worldwide', 'placeholder']::TEXT[]
        );
    END IF;

    v_state_unrestricted := (
        v_targeting_all
        OR (
            (v_ad.state IS NULL OR btrim(v_ad.state) = '' OR lower(btrim(v_ad.state)) IN ('all', 'any'))
            AND (v_ad.province IS NULL OR btrim(v_ad.province) = '' OR lower(btrim(v_ad.province)) IN ('all', 'any'))
        )
    );
    v_gender_unrestricted := (
        v_targeting_all
        OR v_ad.gender IS NULL
        OR btrim(v_ad.gender) = ''
        OR lower(btrim(v_ad.gender)) IN ('all', 'any', 'both')
    );
    v_emp_unrestricted := (
        v_targeting_all
        OR v_ad.employment_status IS NULL
        OR btrim(v_ad.employment_status) = ''
        OR lower(btrim(v_ad.employment_status)) IN ('all', 'any')
    );
    v_persona_unrestricted := (
        v_targeting_all
        OR (
            (v_ad.interest IS NULL OR cardinality(v_ad.interest) = 0)
            AND (v_ad.industry IS NULL OR cardinality(v_ad.industry) = 0)
            AND (v_ad.lifestyle IS NULL OR cardinality(v_ad.lifestyle) = 0)
            AND (v_ad.personality IS NULL OR cardinality(v_ad.personality) = 0)
            AND (v_ad.behavior IS NULL OR cardinality(v_ad.behavior) = 0)
        )
    );

    IF v_country_unrestricted THEN
        WITH recent_pool AS (
            SELECT
                u.email,
                u.country,
                u.state,
                u.gender,
                u.dob,
                COALESCE(NULLIF(btrim(u.employment_status), ''), NULLIF(btrim(u.employment), '')) AS employment,
                u.interest,
                u.industry,
                u.lifestyle,
                u.personality,
                u.behavior
            FROM public.users u
            WHERE u.created_at >= v_cutoff
              AND COALESCE(u.ad_account_status, '') <> 'deactivated'
              AND lower(btrim(COALESCE(u.email, ''))) <> v_owner
            ORDER BY u.created_at DESC
            LIMIT v_scan_cap
        ),
        matched AS (
            SELECT 1
            FROM recent_pool u
            WHERE (
                v_state_unrestricted
                OR (
                    NULLIF(btrim(u.state), '') IS NOT NULL
                    AND EXISTS (
                        SELECT 1
                        FROM unnest(regexp_split_to_array(COALESCE(v_ad.state, '') || ',' || COALESCE(v_ad.province, ''), '[,;]')) s
                        WHERE btrim(s) <> ''
                          AND lower(btrim(s)) NOT IN ('all', 'any')
                          AND (
                              lower(btrim(u.state)) = lower(btrim(s))
                              OR lower(btrim(s)) LIKE '%' || lower(btrim(u.state)) || '%'
                          )
                    )
                )
            )
            AND (
                v_gender_unrestricted
                OR lower(btrim(COALESCE(u.gender, ''))) = ANY(
                    SELECT lower(btrim(x)) FROM unnest(string_to_array(v_ad.gender, ',')) x
                )
            )
            AND (
                v_targeting_all
                OR public.matches_ad_age_range(
                    CASE
                        WHEN u.dob IS NOT NULL AND u.dob::TEXT ~ '^\d{4}-\d{2}-\d{2}$' AND u.dob::TEXT <> '1970-01-01'
                            THEN EXTRACT(YEAR FROM age(current_date, (u.dob::TEXT)::DATE))::INT
                        ELSE NULL
                    END,
                    v_ad.age_range::TEXT
                )
            )
            AND (
                v_emp_unrestricted
                OR lower(btrim(COALESCE(u.employment, ''))) = ANY(
                    SELECT lower(btrim(x)) FROM unnest(string_to_array(v_ad.employment_status, ',')) x
                )
            )
            AND (
                v_persona_unrestricted
                OR public.array_lower_overlap(v_ad.interest, COALESCE(u.interest, ARRAY[]::TEXT[]))
                OR public.array_lower_overlap(v_ad.industry, COALESCE(u.industry, ARRAY[]::TEXT[]))
                OR public.array_lower_overlap(v_ad.lifestyle, COALESCE(u.lifestyle, ARRAY[]::TEXT[]))
                OR public.array_lower_overlap(v_ad.personality, COALESCE(u.personality, ARRAY[]::TEXT[]))
                OR public.array_lower_overlap(v_ad.behavior, COALESCE(u.behavior, ARRAY[]::TEXT[]))
            )
            AND NOT EXISTS (
                SELECT 1
                FROM public.ad_impressions ai
                WHERE ai.ad_id = v_ad.id
                  AND lower(ai.user_email) = lower(btrim(COALESCE(u.email, '')))
                  AND ai.view_count >= v_eff_cap
            )
            LIMIT v_cap
        )
        SELECT COUNT(*)::INT INTO v_count FROM matched;
    ELSIF cardinality(v_countries) = 1 THEN
        WITH recent_pool AS (
            SELECT
                u.email,
                u.country,
                u.state,
                u.gender,
                u.dob,
                COALESCE(NULLIF(btrim(u.employment_status), ''), NULLIF(btrim(u.employment), '')) AS employment,
                u.interest,
                u.industry,
                u.lifestyle,
                u.personality,
                u.behavior
            FROM public.users u
            WHERE u.created_at >= v_cutoff
              AND COALESCE(u.ad_account_status, '') <> 'deactivated'
              AND lower(btrim(COALESCE(u.country, ''))) = v_countries[1]
              AND lower(btrim(COALESCE(u.email, ''))) <> v_owner
            ORDER BY u.created_at DESC
            LIMIT v_scan_cap
        ),
        matched AS (
            SELECT 1
            FROM recent_pool u
            WHERE (
                v_state_unrestricted
                OR (
                    NULLIF(btrim(u.state), '') IS NOT NULL
                    AND EXISTS (
                        SELECT 1
                        FROM unnest(regexp_split_to_array(COALESCE(v_ad.state, '') || ',' || COALESCE(v_ad.province, ''), '[,;]')) s
                        WHERE btrim(s) <> ''
                          AND lower(btrim(s)) NOT IN ('all', 'any')
                          AND (
                              lower(btrim(u.state)) = lower(btrim(s))
                              OR lower(btrim(s)) LIKE '%' || lower(btrim(u.state)) || '%'
                          )
                    )
                )
            )
            AND (
                v_gender_unrestricted
                OR lower(btrim(COALESCE(u.gender, ''))) = ANY(
                    SELECT lower(btrim(x)) FROM unnest(string_to_array(v_ad.gender, ',')) x
                )
            )
            AND (
                v_targeting_all
                OR public.matches_ad_age_range(
                    CASE
                        WHEN u.dob IS NOT NULL AND u.dob::TEXT ~ '^\d{4}-\d{2}-\d{2}$' AND u.dob::TEXT <> '1970-01-01'
                            THEN EXTRACT(YEAR FROM age(current_date, (u.dob::TEXT)::DATE))::INT
                        ELSE NULL
                    END,
                    v_ad.age_range::TEXT
                )
            )
            AND (
                v_emp_unrestricted
                OR lower(btrim(COALESCE(u.employment, ''))) = ANY(
                    SELECT lower(btrim(x)) FROM unnest(string_to_array(v_ad.employment_status, ',')) x
                )
            )
            AND (
                v_persona_unrestricted
                OR public.array_lower_overlap(v_ad.interest, COALESCE(u.interest, ARRAY[]::TEXT[]))
                OR public.array_lower_overlap(v_ad.industry, COALESCE(u.industry, ARRAY[]::TEXT[]))
                OR public.array_lower_overlap(v_ad.lifestyle, COALESCE(u.lifestyle, ARRAY[]::TEXT[]))
                OR public.array_lower_overlap(v_ad.personality, COALESCE(u.personality, ARRAY[]::TEXT[]))
                OR public.array_lower_overlap(v_ad.behavior, COALESCE(u.behavior, ARRAY[]::TEXT[]))
            )
            AND NOT EXISTS (
                SELECT 1
                FROM public.ad_impressions ai
                WHERE ai.ad_id = v_ad.id
                  AND lower(ai.user_email) = lower(btrim(COALESCE(u.email, '')))
                  AND ai.view_count >= v_eff_cap
            )
            LIMIT v_cap
        )
        SELECT COUNT(*)::INT INTO v_count FROM matched;
    ELSE
        WITH recent_pool AS (
            SELECT
                u.email,
                u.country,
                u.state,
                u.gender,
                u.dob,
                COALESCE(NULLIF(btrim(u.employment_status), ''), NULLIF(btrim(u.employment), '')) AS employment,
                u.interest,
                u.industry,
                u.lifestyle,
                u.personality,
                u.behavior
            FROM public.users u
            WHERE u.created_at >= v_cutoff
              AND COALESCE(u.ad_account_status, '') <> 'deactivated'
              AND lower(btrim(COALESCE(u.country, ''))) = ANY(v_countries)
              AND lower(btrim(COALESCE(u.email, ''))) <> v_owner
            ORDER BY u.created_at DESC
            LIMIT v_scan_cap
        ),
        matched AS (
            SELECT 1
            FROM recent_pool u
            WHERE (
                v_state_unrestricted
                OR (
                    NULLIF(btrim(u.state), '') IS NOT NULL
                    AND EXISTS (
                        SELECT 1
                        FROM unnest(regexp_split_to_array(COALESCE(v_ad.state, '') || ',' || COALESCE(v_ad.province, ''), '[,;]')) s
                        WHERE btrim(s) <> ''
                          AND lower(btrim(s)) NOT IN ('all', 'any')
                          AND (
                              lower(btrim(u.state)) = lower(btrim(s))
                              OR lower(btrim(s)) LIKE '%' || lower(btrim(u.state)) || '%'
                          )
                    )
                )
            )
            AND (
                v_gender_unrestricted
                OR lower(btrim(COALESCE(u.gender, ''))) = ANY(
                    SELECT lower(btrim(x)) FROM unnest(string_to_array(v_ad.gender, ',')) x
                )
            )
            AND (
                v_targeting_all
                OR public.matches_ad_age_range(
                    CASE
                        WHEN u.dob IS NOT NULL AND u.dob::TEXT ~ '^\d{4}-\d{2}-\d{2}$' AND u.dob::TEXT <> '1970-01-01'
                            THEN EXTRACT(YEAR FROM age(current_date, (u.dob::TEXT)::DATE))::INT
                        ELSE NULL
                    END,
                    v_ad.age_range::TEXT
                )
            )
            AND (
                v_emp_unrestricted
                OR lower(btrim(COALESCE(u.employment, ''))) = ANY(
                    SELECT lower(btrim(x)) FROM unnest(string_to_array(v_ad.employment_status, ',')) x
                )
            )
            AND (
                v_persona_unrestricted
                OR public.array_lower_overlap(v_ad.interest, COALESCE(u.interest, ARRAY[]::TEXT[]))
                OR public.array_lower_overlap(v_ad.industry, COALESCE(u.industry, ARRAY[]::TEXT[]))
                OR public.array_lower_overlap(v_ad.lifestyle, COALESCE(u.lifestyle, ARRAY[]::TEXT[]))
                OR public.array_lower_overlap(v_ad.personality, COALESCE(u.personality, ARRAY[]::TEXT[]))
                OR public.array_lower_overlap(v_ad.behavior, COALESCE(u.behavior, ARRAY[]::TEXT[]))
            )
            AND NOT EXISTS (
                SELECT 1
                FROM public.ad_impressions ai
                WHERE ai.ad_id = v_ad.id
                  AND lower(ai.user_email) = lower(btrim(COALESCE(u.email, '')))
                  AND ai.view_count >= v_eff_cap
            )
            LIMIT v_cap
        )
        SELECT COUNT(*)::INT INTO v_count FROM matched;
    END IF;

    RETURN COALESCE(v_count, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.count_eligible_new_signups_for_ad(UUID, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.count_eligible_new_signups_for_ad(UUID, INT, INT) TO service_role;

-- 4. process_ad_rollover_batch(UUID, INT):
--    Restores daily cap rollover (v_today, daily_due/daily_updated, rollover_balance)
--    and 'success': true, includes ad_type/is_admin_post/country in newly_entered,
--    returns stage1_transitioned for Stage 1 cache eviction, and keeps Extend-Days-only
--    Stage 0 override inside 0.8..1.0 elapsed.
CREATE OR REPLACE FUNCTION public.process_ad_rollover_batch(
    p_last_id UUID DEFAULT NULL,
    p_batch_size INT DEFAULT 200
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_safe_limit INT := GREATEST(1, LEAST(COALESCE(p_batch_size, 200), 500));
    v_now TIMESTAMPTZ := now();
    v_today DATE := (now() AT TIME ZONE 'UTC')::DATE;
    v_processed_count INT := 0;
    v_transitioned_count INT := 0;
    v_stage1_updated INT := 0;
    v_daily_rolled_count INT := 0;
    v_next_cursor UUID := NULL;
    v_has_more BOOLEAN := FALSE;
    v_newly_entered JSONB := '[]'::jsonb;
    v_stage1_transitioned JSONB := '[]'::jsonb;
BEGIN
    CREATE TEMP TABLE IF NOT EXISTS _rollover_scan_chunk (
        id UUID PRIMARY KEY,
        user_email TEXT,
        ad_type TEXT,
        is_admin_post BOOLEAN,
        country TEXT,
        product_name TEXT,
        ad_content TEXT,
        impressions INT,
        impression_count INT,
        prev_stage SMALLINT,
        prev_rollover BOOLEAN,
        new_stage SMALLINT,
        new_rollover BOOLEAN,
        rollover_notified_at TIMESTAMPTZ
    ) ON COMMIT DROP;

    TRUNCATE _rollover_scan_chunk;

    INSERT INTO _rollover_scan_chunk (
        id,
        user_email,
        ad_type,
        is_admin_post,
        country,
        product_name,
        ad_content,
        impressions,
        impression_count,
        prev_stage,
        prev_rollover,
        new_stage,
        new_rollover,
        rollover_notified_at
    )
    SELECT
        a.id,
        a.user_email,
        a.ad_type,
        COALESCE(a.is_admin_post, FALSE)::BOOLEAN,
        a.country::TEXT,
        a.product_name,
        a.ad_content,
        COALESCE(a.impressions, 0)::INT,
        COALESCE(a.impression_count, 0)::INT,
        COALESCE(a.broadening_stage, 0)::SMALLINT,
        COALESCE(a.is_rollover, FALSE)::BOOLEAN,
        CASE
            WHEN a.broadening_control_updated_at IS NOT NULL
                 AND COALESCE(a.allow_smart_broadening, TRUE) = FALSE
                 AND COALESCE(a.allow_new_signups, FALSE) = FALSE
                 AND rs.broadening_stage = 1
                 AND rs.duration_ratio < 1.0
            THEN 0::SMALLINT
            ELSE rs.broadening_stage
        END,
        rs.is_rollover,
        a.rollover_notified_at::TIMESTAMPTZ
    FROM (
        SELECT a0.*
        FROM public.addsactive a0
        WHERE a0.completed_at IS NULL
          AND COALESCE(a0.is_paused, FALSE) = FALSE
          AND COALESCE(a0.is_rollover, FALSE) = FALSE
          AND COALESCE(a0.is_admin_post, FALSE) = FALSE
          AND COALESCE(a0.impressions, 0) > 0
          AND COALESCE(a0.cost_per_impression, 0) > 0
          AND (p_last_id IS NULL OR a0.id > p_last_id)
        ORDER BY a0.id ASC
        LIMIT v_safe_limit
        FOR UPDATE OF a0 SKIP LOCKED
    ) a
    CROSS JOIN LATERAL public.get_campaign_rollover_state(
        a.created_at::TIMESTAMPTZ,
        a.approved_at::TIMESTAMPTZ,
        a.scheduled_start_at::TIMESTAMPTZ,
        a.scheduled_end_at::TIMESTAMPTZ,
        COALESCE(a.campaign_days, 1)::INT,
        COALESCE(a.impressions, 0)::INT,
        COALESCE(a.impression_count, 0)::INT,
        COALESCE(a.cost_per_impression, 0)::NUMERIC,
        COALESCE(a.is_admin_post, FALSE)::BOOLEAN,
        COALESCE(a.user_frequency_cap, 1)::INT,
        v_now
    ) rs;

    SELECT COUNT(*), MAX(id)
    INTO v_processed_count, v_next_cursor
    FROM _rollover_scan_chunk;

    IF v_processed_count = v_safe_limit AND v_next_cursor IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.addsactive a_more
            WHERE a_more.completed_at IS NULL
              AND COALESCE(a_more.is_paused, FALSE) = FALSE
              AND COALESCE(a_more.is_rollover, FALSE) = FALSE
              AND COALESCE(a_more.is_admin_post, FALSE) = FALSE
              AND COALESCE(a_more.impressions, 0) > 0
              AND COALESCE(a_more.cost_per_impression, 0) > 0
              AND a_more.id > v_next_cursor
        ) INTO v_has_more;
    END IF;

    WITH updated AS (
        UPDATE public.addsactive a
        SET
            is_rollover = c.new_rollover,
            broadening_stage = c.new_stage,
            rollover_started_at = CASE
                WHEN c.new_rollover THEN COALESCE(a.rollover_started_at, v_now)
                ELSE a.rollover_started_at
            END
        FROM _rollover_scan_chunk c
        WHERE a.id = c.id
          AND (
              COALESCE(a.is_rollover, FALSE) IS DISTINCT FROM c.new_rollover
              OR COALESCE(a.broadening_stage, 0) IS DISTINCT FROM c.new_stage
          )
        RETURNING
            a.id,
            a.user_email,
            a.ad_type,
            COALESCE(a.is_admin_post, FALSE) AS is_admin_post,
            a.country::TEXT AS country,
            a.product_name,
            a.ad_content,
            a.impressions,
            a.impression_count,
            a.is_rollover,
            a.broadening_stage,
            a.rollover_started_at,
            a.rollover_notified_at,
            c.prev_rollover,
            c.prev_stage
    )
    SELECT
        COUNT(*) FILTER (WHERE is_rollover = TRUE AND prev_rollover = FALSE),
        COUNT(*) FILTER (WHERE broadening_stage = 1 AND is_rollover = FALSE),
        COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'id', id,
                    'user_email', user_email,
                    'ad_type', ad_type,
                    'is_admin_post', is_admin_post,
                    'country', country,
                    'product_name', product_name,
                    'ad_content', LEFT(COALESCE(ad_content, ''), 80),
                    'impressions', COALESCE(impressions, 0),
                    'impression_count', COALESCE(impression_count, 0),
                    'remaining_impressions', GREATEST(0, COALESCE(impressions, 0) - COALESCE(impression_count, 0)),
                    'rollover_notified_at', rollover_notified_at
                )
            ) FILTER (WHERE is_rollover = TRUE AND prev_rollover = FALSE),
            '[]'::jsonb
        ),
        COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'id', id,
                    'user_email', user_email,
                    'ad_type', ad_type,
                    'is_admin_post', is_admin_post,
                    'country', country,
                    'broadening_stage', broadening_stage
                )
            ) FILTER (WHERE is_rollover = FALSE AND broadening_stage IS DISTINCT FROM prev_stage),
            '[]'::jsonb
        )
    INTO v_transitioned_count, v_stage1_updated, v_newly_entered, v_stage1_transitioned
    FROM updated;

    UPDATE public.adds a
    SET
        is_rollover = act.is_rollover,
        broadening_stage = act.broadening_stage,
        rollover_started_at = act.rollover_started_at
    FROM public.addsactive act
    JOIN _rollover_scan_chunk c ON c.id = act.id
    WHERE a.id = act.id
      AND (
          COALESCE(a.is_rollover, FALSE) IS DISTINCT FROM act.is_rollover
          OR COALESCE(a.broadening_stage, 0) IS DISTINCT FROM act.broadening_stage
      );

    -- Restored daily cap rollover (matches 20261114200000)
    WITH daily_due AS (
        SELECT d.id
        FROM public.addsactive d
        WHERE d.completed_at IS NULL
          AND COALESCE(d.is_paused, FALSE) = FALSE
          AND d.daily_impression_cap IS NOT NULL
          AND d.daily_impression_cap > 0
          AND (d.last_reset_date IS NULL OR d.last_reset_date < v_today)
        ORDER BY d.last_reset_date ASC NULLS FIRST, d.id ASC
        LIMIT v_safe_limit
        FOR UPDATE OF d SKIP LOCKED
    ),
    daily_updated AS (
        UPDATE public.addsactive a
        SET
            rollover_balance = CASE
                WHEN COALESCE(a.impressions, 0) > 0 THEN
                    LEAST(
                        GREATEST(0, COALESCE(a.impressions, 0) - COALESCE(a.impression_count, 0)),
                        COALESCE(a.rollover_balance, 0) + GREATEST(0, COALESCE(a.daily_impression_cap, 0) - COALESCE(a.daily_impression_count, 0))
                    )
                ELSE
                    COALESCE(a.rollover_balance, 0) + GREATEST(0, COALESCE(a.daily_impression_cap, 0) - COALESCE(a.daily_impression_count, 0))
            END,
            daily_impression_count = 0,
            last_reset_date = v_today
        FROM daily_due
        WHERE a.id = daily_due.id
        RETURNING a.id
    )
    SELECT COUNT(*) INTO v_daily_rolled_count FROM daily_updated;

    RETURN jsonb_build_object(
        'success', TRUE,
        'processed_count', COALESCE(v_processed_count, 0),
        'transitioned_count', COALESCE(v_transitioned_count, 0),
        'stage1_updated', COALESCE(v_stage1_updated, 0),
        'daily_rolled_count', COALESCE(v_daily_rolled_count, 0),
        'newly_entered', COALESCE(v_newly_entered, '[]'::jsonb),
        'stage1_transitioned', COALESCE(v_stage1_transitioned, '[]'::jsonb),
        'next_cursor_id', v_next_cursor,
        'has_more', COALESCE(v_has_more, FALSE)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.process_ad_rollover_batch(UUID, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_ad_rollover_batch(UUID, INT) TO service_role;

-- 5. Atomic boost RPC: preserves extension_days_used (never shrinks extended campaigns
--    down to 90), updates scheduled_end_at & rollover/broadening state when add_days > 0,
--    clears rollover_notified_at on exit, tightens ad_cohort_counters, and resets stale
--    schedule/extension/delivery-control fields on completed_ads reactivation.
CREATE OR REPLACE FUNCTION public.apply_ad_boost_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_source_table TEXT DEFAULT 'addsactive',
    p_add_impressions INT DEFAULT 0,
    p_add_days INT DEFAULT 0,
    p_boost_amount NUMERIC DEFAULT 0,
    p_new_cpi NUMERIC DEFAULT 0,
    p_is_bidded BOOLEAN DEFAULT FALSE,
    p_is_admin_post BOOLEAN DEFAULT FALSE,
    p_patch JSONB DEFAULT '{}'::jsonb,
    p_reference TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_ref TEXT := NULLIF(trim(COALESCE(p_reference, '')), '');
    v_source_req TEXT := lower(trim(COALESCE(p_source_table, 'addsactive')));
    v_add_imps INT := COALESCE(p_add_impressions, 0);
    v_add_days INT := COALESCE(p_add_days, 0);
    v_boost_amt NUMERIC(12,2);
    v_new_cpi NUMERIC(12,4);
    v_patch JSONB := CASE WHEN jsonb_typeof(p_patch) = 'object' THEN p_patch ELSE '{}'::jsonb END;
    v_effective_table TEXT := NULL;
    v_peer_table TEXT := NULL;
    v_matched_completed BOOLEAN := FALSE;
    v_inserted_rows INT := 0;
    v_reactivated BOOLEAN := FALSE;
    v_row JSONB := NULL;
    v_owner_email TEXT := '';
    v_existing_is_admin BOOLEAN := FALSE;
    v_effective_is_admin BOOLEAN := FALSE;
    v_existing_is_bidded BOOLEAN := FALSE;
    v_now TIMESTAMPTZ := NOW();
    v_ext_used INT := 0;
    v_prev_ext_used INT := 0;
    v_base_days INT := 1;
    v_cur_days INT := 1;
    v_max_total_days INT := 90;
    v_base_launch TIMESTAMPTZ;
    v_start_at TIMESTAMPTZ;
    v_cur_end TIMESTAMPTZ;
    v_final_end TIMESTAMPTZ;
    v_dur_sec NUMERIC;
    v_elap_sec NUMERIC;
    v_dur_ratio NUMERIC;
    v_imp_ratio NUMERIC;
    v_prev_rollover BOOLEAN := FALSE;
    v_prev_stage SMALLINT := 0;
    v_final_rollover BOOLEAN := FALSE;
    v_final_stage SMALLINT := 0;
    v_final_rollover_started_at TIMESTAMPTZ := NULL;
    v_final_rollover_notified_at TIMESTAMPTZ := NULL;
    v_exited_rollover BOOLEAN := FALSE;
    v_allow_new_signups BOOLEAN := FALSE;
    v_allow_smart_broadening BOOLEAN := TRUE;
    v_final_impressions INT;
    v_final_days INT;
    v_final_boosted NUMERIC(12,2);
    v_final_cpi NUMERIC(12,4);
    v_final_bid NUMERIC(12,4);
    v_final_is_bidded BOOLEAN;
    v_final_is_boosted BOOLEAN;
    v_final_boosted_at TIMESTAMPTZ;
    v_final_total_cost NUMERIC(12,2);
    v_final_ad_type TEXT;
    v_final_industry JSONB;
    v_final_country TEXT;
    v_insert_cols TEXT := NULL;
    v_select_exprs TEXT := NULL;
    v_col RECORD;
    v_sel_expr TEXT;
    v_patch_col TEXT;
    v_patch_val JSONB;
    v_col_type TEXT;
    v_peer_col_type TEXT;
    v_text_arr TEXT[];
    v_freq_cap INT;
    v_already_applied_ref TEXT;
    v_already_applied_target UUID;
    v_already_applied_type TEXT;
    v_already_applied_email TEXT;
BEGIN
    IF p_ad_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'p_ad_id is required');
    END IF;

    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'p_user_email is required');
    END IF;

    IF v_source_req NOT IN ('addsactive', 'completed_ads', 'adds') THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid p_source_table');
    END IF;

    IF v_add_imps < 0 OR v_add_imps > 50000000 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'p_add_impressions out of bounds');
    END IF;

    IF v_add_days < 0 OR v_add_days > 90 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'p_add_days out of bounds');
    END IF;

    IF p_boost_amount IS NULL
       OR p_boost_amount::text IN ('NaN', 'Infinity', '-Infinity')
       OR p_boost_amount < 0
       OR p_boost_amount > 9999999999.99 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid p_boost_amount');
    END IF;

    IF p_new_cpi IS NULL
       OR p_new_cpi::text IN ('NaN', 'Infinity', '-Infinity')
       OR p_new_cpi < 0
       OR p_new_cpi > 99999999.9999 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid p_new_cpi');
    END IF;

    v_boost_amt := ROUND(p_boost_amount::numeric, 2);
    v_new_cpi := ROUND(p_new_cpi::numeric, 4);

    PERFORM pg_advisory_xact_lock(hashtextextended('boost_ad:' || p_ad_id::text, 0));

    IF v_ref IS NOT NULL THEN
        SELECT reference, target_id, target_type, user_email
          INTO v_already_applied_ref, v_already_applied_target, v_already_applied_type, v_already_applied_email
        FROM public.boost_applied_ops
        WHERE reference = v_ref
        LIMIT 1;

        IF v_already_applied_ref IS NOT NULL THEN
            IF v_already_applied_target <> p_ad_id
               OR v_already_applied_type <> 'ad'
               OR lower(trim(COALESCE(v_already_applied_email, ''))) <> v_email THEN
                RETURN jsonb_build_object(
                    'success', false,
                    'code', 'IDEMPOTENCY_CONFLICT',
                    'error', 'Boost reference conflict'
                );
            END IF;

            SELECT to_jsonb(a) INTO v_row
            FROM public.addsactive a
            WHERE a.id = p_ad_id
            LIMIT 1;
            IF v_row IS NOT NULL THEN
                v_effective_table := 'addsactive';
            ELSE
                SELECT to_jsonb(c) INTO v_row
                FROM public.completed_ads c
                WHERE c.id = p_ad_id
                LIMIT 1;
                IF v_row IS NOT NULL THEN
                    v_effective_table := 'completed_ads';
                ELSE
                    SELECT to_jsonb(q) INTO v_row
                    FROM public.adds q
                    WHERE q.id = p_ad_id
                    LIMIT 1;
                    v_effective_table := 'adds';
                END IF;
            END IF;

            RETURN jsonb_build_object(
                'success', true,
                'already_applied', true,
                'source_table', COALESCE(v_effective_table, v_source_req),
                'id', p_ad_id,
                'impressions', COALESCE((v_row->>'impressions')::int, 0),
                'campaign_days', COALESCE((v_row->>'campaign_days')::int, 1),
                'scheduled_end_at', v_row->>'scheduled_end_at',
                'is_rollover', COALESCE((v_row->>'is_rollover')::boolean, FALSE),
                'broadening_stage', COALESCE((v_row->>'broadening_stage')::int, 0),
                'rollover_started_at', v_row->>'rollover_started_at',
                'rollover_notified_at', v_row->>'rollover_notified_at',
                'boosted_amount', COALESCE((v_row->>'boosted_amount')::numeric, 0),
                'cost_per_impression', COALESCE((v_row->>'cost_per_impression')::numeric, 0),
                'bid_price', COALESCE((v_row->>'bid_price')::numeric, 0),
                'is_bidded', COALESCE((v_row->>'is_bidded')::boolean, FALSE),
                'is_admin_post', COALESCE((v_row->>'is_admin_post')::boolean, FALSE),
                'ad_type', v_row->>'ad_type',
                'industry', v_row->'industry',
                'country', v_row->>'country',
                'user_email', v_row->>'user_email'
            );
        END IF;
    END IF;

    SELECT to_jsonb(a) INTO v_row
    FROM public.addsactive a
    WHERE a.id = p_ad_id
    FOR UPDATE;

    IF v_row IS NOT NULL THEN
        v_effective_table := 'addsactive';
        v_peer_table := 'adds';
    ELSE
        SELECT to_jsonb(c) INTO v_row
        FROM public.completed_ads c
        WHERE c.id = p_ad_id
        FOR UPDATE;

        IF v_row IS NOT NULL THEN
            v_owner_email := lower(trim(COALESCE(v_row->>'user_email', '')));
            IF v_owner_email <> v_email AND NOT COALESCE(p_is_admin_post, FALSE) THEN
                RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'Unauthorized campaign boost');
            END IF;

            -- Strip prior manual extension days before reactivation so extended campaigns
            -- relaunch at their base paid duration (1..90 when prior extension_days_used > 0),
            -- matching lib/payment/processPaymentAdActions.ts and avoiding premature DURATION_LIMIT.
            v_prev_ext_used := GREATEST(0, LEAST(30, COALESCE((v_row->>'extension_days_used')::int, 0)));
            v_base_days := CASE
                WHEN v_prev_ext_used > 0
                    THEN GREATEST(1, LEAST(90, COALESCE((v_row->>'campaign_days')::int, 1) - v_prev_ext_used))
                ELSE GREATEST(1, LEAST(365, COALESCE((v_row->>'campaign_days')::int, 1)))
            END;

            IF v_add_days > 0 AND (v_base_days + v_add_days) > 90 THEN
                RETURN jsonb_build_object(
                    'success', false,
                    'code', 'DURATION_LIMIT',
                    'error', 'Maximum paid campaign duration is 90 days.'
                );
            END IF;

            FOR v_col IN
                SELECT tgt.column_name
                FROM information_schema.columns tgt
                JOIN information_schema.columns src
                  ON src.table_schema = 'public'
                 AND src.table_name = 'completed_ads'
                 AND src.column_name = tgt.column_name
                WHERE tgt.table_schema = 'public'
                  AND tgt.table_name = 'addsactive'
                  AND tgt.is_generated = 'NEVER'
                ORDER BY tgt.ordinal_position
            LOOP
                IF v_col.column_name = 'completed_at' THEN
                    v_sel_expr := 'NULL';
                ELSIF v_col.column_name = 'is_paused' THEN
                    v_sel_expr := 'FALSE';
                ELSIF v_col.column_name = 'is_rollover' THEN
                    v_sel_expr := 'FALSE';
                ELSIF v_col.column_name = 'broadening_stage' THEN
                    v_sel_expr := '0';
                ELSIF v_col.column_name IN ('rollover_started_at', 'rollover_notified_at', 'scheduled_start_at', 'scheduled_end_at', 'broadening_control_updated_at') THEN
                    v_sel_expr := 'NULL';
                ELSIF v_col.column_name = 'campaign_days' THEN
                    v_sel_expr := v_base_days::text;
                ELSIF v_col.column_name = 'extension_days_used' THEN
                    v_sel_expr := '0';
                ELSIF v_col.column_name = 'allow_new_signups' THEN
                    v_sel_expr := 'FALSE';
                ELSIF v_col.column_name = 'allow_smart_broadening' THEN
                    v_sel_expr := 'TRUE';
                ELSIF v_col.column_name = 'rollover_balance' THEN
                    v_sel_expr := '0';
                ELSIF v_col.column_name = 'daily_impression_count' THEN
                    v_sel_expr := '0';
                ELSIF v_col.column_name = 'last_reset_date' THEN
                    v_sel_expr := '(NOW() AT TIME ZONE ''UTC'')::DATE';
                ELSIF v_col.column_name IN ('approved_at', 'created_at') THEN
                    v_sel_expr := 'NOW()';
                ELSE
                    v_sel_expr := format('src.%I', v_col.column_name);
                END IF;

                v_insert_cols := CASE
                    WHEN v_insert_cols IS NULL THEN quote_ident(v_col.column_name)
                    ELSE v_insert_cols || ', ' || quote_ident(v_col.column_name)
                END;
                v_select_exprs := CASE
                    WHEN v_select_exprs IS NULL THEN v_sel_expr
                    ELSE v_select_exprs || ', ' || v_sel_expr
                END;
            END LOOP;

            IF v_insert_cols IS NULL THEN
                RETURN jsonb_build_object('success', false, 'code', 'SCHEMA_ERROR', 'error', 'No overlapping columns between completed_ads and addsactive');
            END IF;

            EXECUTE format(
                'INSERT INTO public.addsactive (%s) SELECT %s FROM public.completed_ads src WHERE src.id = $1 ON CONFLICT (id) DO NOTHING',
                v_insert_cols,
                v_select_exprs
            ) USING p_ad_id;
            GET DIAGNOSTICS v_inserted_rows = ROW_COUNT;

            SELECT to_jsonb(a) INTO v_row
            FROM public.addsactive a
            WHERE a.id = p_ad_id
            FOR UPDATE;

            v_effective_table := 'addsactive';
            v_peer_table := 'adds';
            v_matched_completed := TRUE;
            v_reactivated := (v_inserted_rows > 0);
        ELSE
            SELECT to_jsonb(q) INTO v_row
            FROM public.adds q
            WHERE q.id = p_ad_id
            FOR UPDATE;

            IF v_row IS NOT NULL THEN
                v_effective_table := 'adds';
                v_peer_table := 'addsactive';
            END IF;
        END IF;
    END IF;

    IF v_row IS NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Campaign not found');
    END IF;

    v_owner_email := lower(trim(COALESCE(v_row->>'user_email', '')));
    v_existing_is_admin := COALESCE((v_row->>'is_admin_post')::boolean, FALSE);
    v_existing_is_bidded := COALESCE((v_row->>'is_bidded')::boolean, FALSE);
    v_effective_is_admin := COALESCE(p_is_admin_post, FALSE) OR v_existing_is_admin;

    IF v_owner_email <> v_email AND NOT COALESCE(p_is_admin_post, FALSE) THEN
        RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'Unauthorized campaign boost');
    END IF;

    v_ext_used := CASE WHEN v_reactivated THEN 0 ELSE GREATEST(0, LEAST(30, COALESCE((v_row->>'extension_days_used')::int, 0))) END;
    v_cur_days := CASE
        WHEN v_reactivated THEN v_base_days
        ELSE GREATEST(1, LEAST(365, COALESCE((v_row->>'campaign_days')::int, 1)))
    END;
    v_max_total_days := 90 + v_ext_used;

    IF v_add_days > 0 AND (v_cur_days + v_add_days) > v_max_total_days THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'DURATION_LIMIT',
            'error', format('Maximum paid campaign duration is 90 days (+%s extended days = %s max).', v_ext_used, v_max_total_days)
        );
    END IF;

    IF v_matched_completed THEN
        DELETE FROM public.completed_ads WHERE id = p_ad_id;
        IF to_regclass('public.addscompleted') IS NOT NULL THEN
            DELETE FROM public.addscompleted WHERE id = p_ad_id;
        END IF;
    END IF;

    IF v_ref IS NOT NULL THEN
        INSERT INTO public.boost_applied_ops (reference, target_id, target_type, user_email, boost_amount)
        VALUES (v_ref, p_ad_id, 'ad', v_email, CASE WHEN v_effective_is_admin THEN 0 ELSE v_boost_amt END);
    END IF;

    v_final_impressions := LEAST(
        2147483647,
        COALESCE((v_row->>'impressions')::bigint, 100) + v_add_imps::bigint
    )::int;
    -- Preserve existing extended campaign_days (up to 365) when add_days = 0!
    v_final_days := CASE
        WHEN v_add_days > 0 THEN LEAST(365, v_cur_days + v_add_days)
        ELSE v_cur_days
    END;

    v_prev_rollover := COALESCE((v_row->>'is_rollover')::boolean, FALSE);
    v_prev_stage := COALESCE((v_row->>'broadening_stage')::int, 0)::smallint;
    v_allow_new_signups := COALESCE((v_row->>'allow_new_signups')::boolean, FALSE);
    v_allow_smart_broadening := COALESCE((v_row->>'allow_smart_broadening')::boolean, TRUE);

    v_base_launch := CASE
        WHEN v_reactivated THEN v_now
        ELSE COALESCE(
            public.safe_parse_timestamptz(v_row->>'approved_at'),
            public.safe_parse_timestamptz(v_row->>'created_at'),
            v_now
        )
    END;
    v_start_at := CASE
        WHEN v_reactivated THEN v_now
        WHEN public.safe_parse_timestamptz(v_row->>'scheduled_start_at') IS NOT NULL
            THEN GREATEST(v_base_launch, public.safe_parse_timestamptz(v_row->>'scheduled_start_at'))
        ELSE v_base_launch
    END;
    v_cur_end := CASE
        WHEN v_reactivated THEN v_now + make_interval(days => v_final_days)
        WHEN public.safe_parse_timestamptz(v_row->>'scheduled_end_at') IS NOT NULL
             AND public.safe_parse_timestamptz(v_row->>'scheduled_end_at') > v_start_at
            THEN public.safe_parse_timestamptz(v_row->>'scheduled_end_at')
        ELSE v_start_at + make_interval(days => v_cur_days)
    END;

    IF v_reactivated THEN
        v_final_end := v_now + make_interval(days => v_final_days);
        v_final_rollover := FALSE;
        v_final_stage := 0;
        v_final_rollover_started_at := NULL;
        v_final_rollover_notified_at := NULL;
    ELSIF v_add_days > 0 THEN
        v_final_end := GREATEST(v_cur_end, v_now) + make_interval(days => v_add_days);
        v_final_days := LEAST(365, GREATEST(v_final_days, CEIL(EXTRACT(EPOCH FROM (v_final_end - v_start_at)) / 86400.0)::int));
        v_dur_sec := GREATEST(3600.0, EXTRACT(EPOCH FROM (v_final_end - v_start_at)));
        v_elap_sec := CASE
            WHEN public.safe_parse_timestamptz(v_row->>'scheduled_start_at') IS NOT NULL
                 AND public.safe_parse_timestamptz(v_row->>'scheduled_start_at') > v_now
                THEN 0.0
            ELSE GREATEST(0.0, EXTRACT(EPOCH FROM (v_now - v_start_at)))
        END;
        v_dur_ratio := v_elap_sec / v_dur_sec;
        v_imp_ratio := LEAST(1.0, GREATEST(0, COALESCE((v_row->>'impression_count')::int, 0))::numeric / GREATEST(1, v_final_impressions)::numeric);

        v_final_rollover := v_prev_rollover;
        v_final_stage := v_prev_stage;
        IF v_dur_ratio < 0.8 THEN
            v_final_rollover := FALSE;
            v_final_stage := 0;
        ELSIF v_dur_ratio < 1.0 THEN
            v_final_rollover := FALSE;
            IF (NOT v_allow_smart_broadening AND NOT v_allow_new_signups) OR v_imp_ratio >= 0.8 THEN
                v_final_stage := 0;
            ELSIF v_final_stage >= 2 THEN
                v_final_stage := 1;
            END IF;
        END IF;
        v_final_rollover_started_at := CASE WHEN v_final_rollover THEN public.safe_parse_timestamptz(v_row->>'rollover_started_at') ELSE NULL END;
        v_final_rollover_notified_at := CASE WHEN v_final_rollover THEN public.safe_parse_timestamptz(v_row->>'rollover_notified_at') ELSE NULL END;
    ELSE
        v_final_end := public.safe_parse_timestamptz(v_row->>'scheduled_end_at');
        v_final_rollover := v_prev_rollover;
        v_final_stage := v_prev_stage;
        v_final_rollover_started_at := public.safe_parse_timestamptz(v_row->>'rollover_started_at');
        v_final_rollover_notified_at := public.safe_parse_timestamptz(v_row->>'rollover_notified_at');
    END IF;

    v_exited_rollover := (v_prev_rollover AND NOT v_final_rollover);

    v_final_boosted := CASE
        WHEN v_effective_is_admin THEN 0.00
        ELSE ROUND((COALESCE((v_row->>'boosted_amount')::numeric, 0) + v_boost_amt)::numeric, 2)
    END;
    v_final_total_cost := CASE
        WHEN v_effective_is_admin THEN 0.00
        ELSE COALESCE((v_row->>'total_cost')::numeric, 0)
    END;
    v_final_cpi := CASE
        WHEN v_effective_is_admin THEN 0.0000
        ELSE GREATEST(COALESCE((v_row->>'cost_per_impression')::numeric, 0), v_new_cpi)
    END;
    v_final_is_bidded := CASE
        WHEN v_effective_is_admin THEN FALSE
        ELSE (v_existing_is_bidded OR COALESCE(p_is_bidded, FALSE))
    END;
    v_final_bid := CASE
        WHEN v_effective_is_admin THEN 0.0000
        WHEN v_final_is_bidded THEN GREATEST(COALESCE((v_row->>'bid_price')::numeric, 0), v_final_cpi)
        ELSE COALESCE((v_row->>'bid_price')::numeric, 0)
    END;
    v_final_is_boosted := CASE
        WHEN v_effective_is_admin THEN COALESCE((v_row->>'is_boosted')::boolean, FALSE)
        WHEN v_boost_amt > 0 THEN TRUE
        ELSE COALESCE((v_row->>'is_boosted')::boolean, FALSE)
    END;
    v_final_boosted_at := CASE
        WHEN v_effective_is_admin THEN NULLIF(v_row->>'boosted_at', '')::timestamptz
        WHEN v_boost_amt > 0 THEN v_now
        ELSE NULLIF(v_row->>'boosted_at', '')::timestamptz
    END;

    EXECUTE format(
        $sql$
        UPDATE public.%I
        SET impressions = $1,
            campaign_days = $2,
            scheduled_end_at = $3,
            is_rollover = $4,
            broadening_stage = $5,
            rollover_started_at = $6,
            rollover_notified_at = $7,
            boosted_amount = $8,
            total_cost = $9,
            cost_per_impression = $10,
            bid_price = $11,
            is_bidded = $12,
            is_boosted = $13,
            boosted_at = $14,
            is_admin_post = $15,
            completed_at = NULL,
            is_paused = FALSE
        WHERE id = $16
        $sql$,
        v_effective_table
    ) USING
        v_final_impressions,
        v_final_days,
        v_final_end,
        v_final_rollover,
        v_final_stage,
        v_final_rollover_started_at,
        v_final_rollover_notified_at,
        v_final_boosted,
        v_final_total_cost,
        v_final_cpi,
        v_final_bid,
        v_final_is_bidded,
        v_final_is_boosted,
        v_final_boosted_at,
        v_effective_is_admin,
        p_ad_id;

    IF v_peer_table IS NOT NULL THEN
        EXECUTE format(
            $sql$
            UPDATE public.%I
            SET impressions = $1,
                campaign_days = $2,
                scheduled_end_at = $3,
                is_rollover = $4,
                broadening_stage = $5,
                rollover_started_at = $6,
                rollover_notified_at = $7,
                boosted_amount = $8,
                total_cost = $9,
                cost_per_impression = $10,
                bid_price = $11,
                is_bidded = $12,
                is_boosted = $13,
                boosted_at = $14,
                is_admin_post = $15,
                completed_at = NULL,
                is_paused = FALSE
            WHERE id = $16
            $sql$,
            v_peer_table
        ) USING
            v_final_impressions,
            v_final_days,
            v_final_end,
            v_final_rollover,
            v_final_stage,
            v_final_rollover_started_at,
            v_final_rollover_notified_at,
            v_final_boosted,
            v_final_total_cost,
            v_final_cpi,
            v_final_bid,
            v_final_is_bidded,
            v_final_is_boosted,
            v_final_boosted_at,
            v_effective_is_admin,
            p_ad_id;

        IF v_reactivated AND v_peer_table = 'adds' THEN
            UPDATE public.adds
            SET scheduled_start_at = NULL,
                extension_days_used = 0,
                allow_new_signups = FALSE,
                allow_smart_broadening = TRUE,
                broadening_control_updated_at = NULL,
                rollover_balance = 0,
                daily_impression_count = 0,
                last_reset_date = (v_now AT TIME ZONE 'UTC')::DATE,
                approved_at = v_now,
                created_at = v_now
            WHERE id = p_ad_id;
        END IF;
    END IF;

    IF to_regclass('public.ad_cohort_counters') IS NOT NULL
       AND v_effective_table = 'addsactive'
       AND (v_reactivated OR v_final_stage < v_prev_stage) THEN
        UPDATE public.ad_cohort_counters
        SET broadening_stage = v_final_stage,
            stale_synced_at = NULL,
            updated_at = v_now
        WHERE ad_id = p_ad_id
          AND COALESCE(broadening_stage, 0) > v_final_stage;
    END IF;

    IF v_patch ? 'user_frequency_cap'
       AND (
           jsonb_typeof(v_patch->'user_frequency_cap') = 'number'
           OR (
               jsonb_typeof(v_patch->'user_frequency_cap') = 'string'
               AND (v_patch->>'user_frequency_cap') ~ '^[0-9]+(\.[0-9]+)?$'
           )
       ) THEN
        v_freq_cap := LEAST(5000000, GREATEST(1, FLOOR((v_patch->>'user_frequency_cap')::numeric)::int));
        EXECUTE format('UPDATE public.%I SET user_frequency_cap = $1 WHERE id = $2', v_effective_table)
            USING v_freq_cap, p_ad_id;
        IF v_peer_table IS NOT NULL THEN
            EXECUTE format('UPDATE public.%I SET user_frequency_cap = $1 WHERE id = $2', v_peer_table)
                USING v_freq_cap, p_ad_id;
        END IF;
    END IF;

    FOREACH v_patch_col IN ARRAY ARRAY['gender', 'country', 'state', 'province', 'industry', 'interest'] LOOP
        IF NOT (v_patch ? v_patch_col) THEN
            CONTINUE;
        END IF;
        v_patch_val := v_patch->v_patch_col;
        SELECT data_type INTO v_col_type
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = v_effective_table
          AND column_name = v_patch_col
        LIMIT 1;

        IF v_col_type IS NOT NULL THEN
            IF jsonb_typeof(v_patch_val) = 'null' THEN
                EXECUTE format('UPDATE public.%I SET %I = NULL WHERE id = $1', v_effective_table, v_patch_col) USING p_ad_id;
            ELSIF v_col_type = 'jsonb' THEN
                EXECUTE format('UPDATE public.%I SET %I = $1::jsonb WHERE id = $2', v_effective_table, v_patch_col)
                    USING (CASE WHEN v_patch_col IN ('industry', 'interest') AND jsonb_typeof(v_patch_val) <> 'array' THEN jsonb_build_array(v_patch_val) ELSE v_patch_val END), p_ad_id;
            ELSIF v_col_type = 'ARRAY' THEN
                IF jsonb_typeof(v_patch_val) = 'array' THEN
                    SELECT COALESCE(array_agg(x), ARRAY[]::text[]) INTO v_text_arr
                    FROM jsonb_array_elements_text(v_patch_val) AS t(x);
                ELSE
                    v_text_arr := ARRAY[v_patch_val #>> '{}'];
                END IF;
                EXECUTE format('UPDATE public.%I SET %I = $1::text[] WHERE id = $2', v_effective_table, v_patch_col) USING v_text_arr, p_ad_id;
            ELSE
                EXECUTE format('UPDATE public.%I SET %I = $1::text WHERE id = $2', v_effective_table, v_patch_col) USING (v_patch_val #>> '{}'), p_ad_id;
            END IF;
        END IF;

        IF v_peer_table IS NOT NULL THEN
            SELECT data_type INTO v_peer_col_type
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = v_peer_table
              AND column_name = v_patch_col
            LIMIT 1;

            IF v_peer_col_type IS NOT NULL THEN
                IF jsonb_typeof(v_patch_val) = 'null' THEN
                    EXECUTE format('UPDATE public.%I SET %I = NULL WHERE id = $1', v_peer_table, v_patch_col) USING p_ad_id;
                ELSIF v_peer_col_type = 'jsonb' THEN
                    EXECUTE format('UPDATE public.%I SET %I = $1::jsonb WHERE id = $2', v_peer_table, v_patch_col)
                        USING (CASE WHEN v_patch_col IN ('industry', 'interest') AND jsonb_typeof(v_patch_val) <> 'array' THEN jsonb_build_array(v_patch_val) ELSE v_patch_val END), p_ad_id;
                ELSIF v_peer_col_type = 'ARRAY' THEN
                    IF jsonb_typeof(v_patch_val) = 'array' THEN
                        SELECT COALESCE(array_agg(x), ARRAY[]::text[]) INTO v_text_arr
                        FROM jsonb_array_elements_text(v_patch_val) AS t(x);
                    ELSE
                        v_text_arr := ARRAY[v_patch_val #>> '{}'];
                    END IF;
                    EXECUTE format('UPDATE public.%I SET %I = $1::text[] WHERE id = $2', v_peer_table, v_patch_col) USING v_text_arr, p_ad_id;
                ELSE
                    EXECUTE format('UPDATE public.%I SET %I = $1::text WHERE id = $2', v_peer_table, v_patch_col) USING (v_patch_val #>> '{}'), p_ad_id;
                END IF;
            END IF;
        END IF;
    END LOOP;

    EXECUTE format('SELECT to_jsonb(t) FROM public.%I t WHERE t.id = $1 LIMIT 1', v_effective_table)
        INTO v_row
        USING p_ad_id;
    v_final_ad_type := v_row->>'ad_type';
    v_final_industry := v_row->'industry';
    v_final_country := v_row->>'country';

    RETURN jsonb_build_object(
        'success', true,
        'already_applied', false,
        'reactivated', v_reactivated,
        'source_table', v_effective_table,
        'id', p_ad_id,
        'user_email', v_owner_email,
        'impressions', v_final_impressions,
        'campaign_days', v_final_days,
        'scheduled_end_at', v_final_end,
        'is_rollover', v_final_rollover,
        'broadening_stage', v_final_stage,
        'rollover_started_at', v_final_rollover_started_at,
        'rollover_notified_at', v_final_rollover_notified_at,
        'exited_rollover', v_exited_rollover,
        'boosted_amount', v_final_boosted,
        'total_cost', v_final_total_cost,
        'cost_per_impression', v_final_cpi,
        'bid_price', v_final_bid,
        'is_bidded', v_final_is_bidded,
        'is_admin_post', v_effective_is_admin,
        'ad_type', v_final_ad_type,
        'industry', v_final_industry,
        'country', v_final_country
    );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_ad_boost_atomic(UUID, TEXT, TEXT, INT, INT, NUMERIC, NUMERIC, BOOLEAN, BOOLEAN, JSONB, TEXT)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_ad_boost_atomic(UUID, TEXT, TEXT, INT, INT, NUMERIC, NUMERIC, BOOLEAN, BOOLEAN, JSONB, TEXT)
    TO service_role;

-- 6. claim_ad_earning_atomic (appended cleanly from 20261229020000 with dead branch fixed)

CREATE OR REPLACE FUNCTION public.claim_ad_earning_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_expected_rate NUMERIC DEFAULT NULL, -- DEPRECATED & IGNORED (Rec #11): rate is computed authoritatively in SQL
    p_device_id TEXT DEFAULT NULL,
    p_skip_ad_counter BOOLEAN DEFAULT FALSE,
    p_bonus_seconds INT DEFAULT 0,
    p_skip_progress_counter BOOLEAN DEFAULT FALSE -- Rec #15: TRUE when used:feed_progress was already burned for this token
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email_lower TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_user_id UUID;
    v_current_bal NUMERIC(12,2);
    v_current_clicks INT;
    v_attention_score NUMERIC(12,4);
    v_current_tier TEXT;
    v_old_level INT;
    v_monetized_val TEXT;
    v_is_affiliate BOOLEAN;
    v_is_career BOOLEAN;
    v_is_db_admin BOOLEAN := FALSE;
    v_is_admin_role BOOLEAN := FALSE;
    v_is_platform_affiliate BOOLEAN := FALSE;
    v_earner_is_agent BOOLEAN := FALSE;
    v_has_cancelled BOOLEAN;
    v_suspended_until TIMESTAMPTZ;
    v_acct_status TEXT;
    v_is_exempt BOOLEAN := FALSE;
    v_is_monetized BOOLEAN := FALSE;

    -- Read-only agent referral pre-flight (Phase 1 — zero FOR UPDATE on agent row)
    v_ref_id BIGINT := NULL;
    v_agent_email TEXT := NULL;
    v_agent_user_id UUID := NULL;
    v_agent_is_agent BOOLEAN := FALSE;
    v_agent_banned_until TIMESTAMPTZ := NULL;
    v_agent_suspended_until TIMESTAMPTZ := NULL;
    v_agent_acct_status TEXT := 'active';
    v_agent_ad_ban_until TIMESTAMPTZ := NULL;
    v_agent_eligible BOOLEAN := FALSE;
    v_agent_rate NUMERIC(6,4) := 0.0100;
    v_agent_commission NUMERIC(12,2) := 0.00;
    v_agent_shard SMALLINT := 0;
    v_agent_sharded BOOLEAN := FALSE;
    v_comm_tx_ref TEXT := NULL;
    v_comm_meta JSONB := '{}'::jsonb;
    v_agent_comm_kobo BIGINT := 0;

    v_raw_cpi NUMERIC(12,2);
    v_user_freq_cap INT;
    v_impressions_target INT;
    v_impressions_count INT;
    v_ad_completed BOOLEAN;
    v_ad_completed_at TIMESTAMPTZ := NULL;
    v_is_final_seen_completion BOOLEAN := FALSE;
    v_from_completed_ads BOOLEAN := FALSE;
    v_ad_paused BOOLEAN;
    v_ad_is_admin BOOLEAN;
    v_ad_admin_stmt TEXT;
    v_ad_created_at TIMESTAMPTZ;
    v_ad_approved_at TIMESTAMPTZ;
    v_sched_start TIMESTAMPTZ;
    v_sched_end TIMESTAMPTZ;
    v_campaign_days INT;
    v_ad_owner_email TEXT;
    v_ad_mutual_targets TEXT[] := '{}'::TEXT[];
    v_ad_category TEXT;
    v_ad_is_bidded BOOLEAN := FALSE;
    v_ad_poll_options JSONB := NULL;
    v_ad_custom_brand TEXT;
    v_ad_custom_sponsor TEXT;
    v_ad_product_name TEXT;

    v_is_platform BOOLEAN := FALSE;
    v_is_future BOOLEAN := FALSE;
    v_dur_ratio NUMERIC := 0;
    v_imp_ratio NUMERIC := 0;
    v_broadening_stage SMALLINT := 0;
    v_raw_broadening_stage SMALLINT := 0;
    v_is_rollover BOOLEAN := FALSE;
    v_allow_new_signups BOOLEAN := FALSE;
    v_allow_smart_broadening BOOLEAN := TRUE;
    v_broadening_ctrl_updated_at TIMESTAMPTZ := NULL;
    v_hold_strict_targeting BOOLEAN := FALSE;
    v_effective_cap INT := 1;
    v_cohort_cap INT := 1;
    v_cohort_min_spacing_ms NUMERIC := 0;
    v_is_expired_platform BOOLEAN := FALSE;
    v_eff_start TIMESTAMPTZ;
    v_eff_end TIMESTAMPTZ;

    v_duration_ms NUMERIC := 86400000;
    v_elapsed_ms NUMERIC := 0;
    v_safe_days INT := 1;
    v_base_daily_cap INT := 1;
    v_remaining_days INT := 1;
    v_daily_user_cap INT := 1;
    v_min_spacing_ms NUMERIC := 0;
    v_elapsed_since_last_ms NUMERIC := 0;
    v_retry_after_sec INT := 0;

    v_stale_cutoff TIMESTAMPTZ := NULL;
    v_remaining_budget INT := 0;
    v_reserved_slots INT := 0;
    v_unreserved_slots INT := 0;
    v_cc_enrolled_count INT := 0;
    v_cc_reserved_slots INT := 0;
    v_cc_effective_cap INT := 1;
    v_cc_stage SMALLINT := 0;
    v_cc_stale_synced_at TIMESTAMPTZ := NULL;
    v_counter_locked BOOLEAN := FALSE;

    v_imp_found BOOLEAN := FALSE;
    v_is_fresh_enrollment BOOLEAN := FALSE;
    v_existing_views INT := NULL;
    v_existing_today_views INT := 0;
    v_last_viewed_at TIMESTAMPTZ := NULL;
    v_last_earned_at TIMESTAMPTZ := NULL;
    v_earned_count INT := 0;
    v_today_earned_count INT := 0;
    v_total_earned NUMERIC(12,2) := 0.00;
    v_has_prior_earn BOOLEAN := FALSE;
    v_effective_earned_count INT := 0;
    v_effective_last_earned_at TIMESTAMPTZ := NULL;
    v_effective_today_earns INT := 0;
    v_skip_progress BOOLEAN := COALESCE(p_skip_progress_counter, FALSE);
    v_today_utc DATE := (timezone('utc'::text, now()))::date;

    v_next_clicks INT;
    v_next_level INT;
    v_next_tier TEXT;
    v_holding_cap NUMERIC(12,2);
    v_bonus_seconds INT := 0;
    v_attention_share NUMERIC(10,6) := 0.492000;
    v_earn_rate NUMERIC(12,2) := 0.00;
    v_next_bal NUMERIC(12,2);
    v_gross_credited NUMERIC(12,2) := 0.00;
    v_earner_net NUMERIC(12,2) := 0.00;
    v_platform_fee NUMERIC(12,2) := 0.00;
    v_is_capped BOOLEAN := FALSE;
    v_effective_cpi NUMERIC(12,2) := 0.00;
    v_aff_res JSONB := NULL;
    v_affiliate_credited BOOLEAN := FALSE;
    v_next_monetized TEXT;
    v_next_monetized_bool BOOLEAN := FALSE;
    v_monetization_notified BOOLEAN := FALSE;
    v_atw_notified BOOLEAN := FALSE;
    v_notifications_to_emit JSONB := '[]'::jsonb;
    v_updated_ad RECORD;
    v_is_exhausted BOOLEAN := FALSE;

    v_owner_user_id UUID := NULL;
    v_ad_owner_user_id UUID := NULL;
    v_ad_retarget_spec JSONB := NULL;
    v_ad_saved_enrolled INT := 0;
    v_retarget_mode TEXT := '';
    v_retarget_adv_text TEXT := '';
    v_retarget_adv_id UUID := NULL;
    v_expected_adv_id UUID := NULL;
    v_claimant_id_pre UUID := NULL;
    v_saved_cap_raw TEXT := '';
    v_saved_freq_cap INT := 1;
    v_target_count_raw TEXT := '';
    v_retarget_target_count INT := NULL;
    v_aud_flags SMALLINT := 0;
    v_aud_cta_mask SMALLINT := 0;
    v_aud_cat_mask SMALLINT := 0;
    v_aud_view_count INT := 0;
    v_aud_last_seen_at TIMESTAMPTZ := NULL;
    v_aud_last_engaged_at TIMESTAMPTZ := NULL;
    v_aud_first_seen_at TIMESTAMPTZ := NULL;
    v_is_saved_match BOOLEAN := FALSE;
    v_retarget_active BOOLEAN := FALSE;
    v_retarget_include_new BOOLEAN := TRUE;
    v_retarget_auto_broaden BOOLEAN := TRUE;
    v_retarget_exclude_mask INT := 0;
    v_aud_row_found BOOLEAN := FALSE;
    v_retarget_grace_ok BOOLEAN := FALSE;
    v_saved_enrolled_now BIGINT := 0;
    v_saved_daily_cap INT := 1;
    v_owner_biz_name TEXT;
    v_owner_first_name TEXT;
    v_owner_username TEXT;
    v_payer_email TEXT := 'platform@paayh.com';
    v_earner_net_kobo BIGINT := 0;
    v_ledger_written BOOLEAN := FALSE;
    v_brand_name TEXT := 'Advertiser';
    v_category_key TEXT := 'business';
    v_category_label TEXT := 'Business';
    v_is_bidded BOOLEAN := FALSE;
    v_is_poll BOOLEAN := FALSE;
    v_source_kind TEXT := 'ad';
    v_source_label TEXT := 'Ad View';
    v_tx_ref TEXT := NULL;
    v_description TEXT;
    v_earning_meta JSONB := '{}'::jsonb;
BEGIN
    IF v_email_lower = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_USER', 'error', 'Invalid user identity.');
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_email_lower AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_DEACTIVATED', 'error', 'Account is deactivated.');
    END IF;

    -- ========================================================================
    -- PHASE 1: READ-ONLY PRE-FLIGHT, EXEMPTION, REFERRAL & ADVERTISER LOOKUPS
    -- Executed strictly BEFORE acquiring claimant public.users FOR UPDATE so
    -- the row-lock hold window is kept as short as possible (Rec #28).
    -- ========================================================================
    SELECT
        cost_per_impression,
        COALESCE(user_frequency_cap, 1),
        COALESCE(impressions, 0),
        COALESCE(impression_count, 0),
        (completed_at IS NOT NULL),
        completed_at,
        COALESCE(is_paused, FALSE),
        COALESCE(is_admin_post, FALSE),
        admin_statement,
        created_at,
        approved_at,
        scheduled_start_at,
        scheduled_end_at,
        COALESCE(campaign_days, 1),
        user_email,
        COALESCE(mutual_targets, '{}'::TEXT[]),
        ad_type,
        COALESCE(is_bidded, FALSE),
        poll_options,
        custom_brand_name,
        custom_sponsor_name,
        product_name,
        CASE WHEN (to_jsonb(addsactive)->>'user_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             THEN (to_jsonb(addsactive)->>'user_id')::UUID ELSE NULL END,
        to_jsonb(addsactive)->'retarget_spec',
        CASE WHEN COALESCE(to_jsonb(addsactive)->>'saved_audience_enrolled', '') ~ '^[0-9]{1,9}$'
             THEN (to_jsonb(addsactive)->>'saved_audience_enrolled')::INT ELSE 0 END,
        COALESCE(allow_new_signups, FALSE),
        COALESCE(allow_smart_broadening, TRUE),
        broadening_control_updated_at
    INTO
        v_raw_cpi,
        v_user_freq_cap,
        v_impressions_target,
        v_impressions_count,
        v_ad_completed,
        v_ad_completed_at,
        v_ad_paused,
        v_ad_is_admin,
        v_ad_admin_stmt,
        v_ad_created_at,
        v_ad_approved_at,
        v_sched_start,
        v_sched_end,
        v_campaign_days,
        v_ad_owner_email,
        v_ad_mutual_targets,
        v_ad_category,
        v_ad_is_bidded,
        v_ad_poll_options,
        v_ad_custom_brand,
        v_ad_custom_sponsor,
        v_ad_product_name,
        v_ad_owner_user_id,
        v_ad_retarget_spec,
        v_ad_saved_enrolled,
        v_allow_new_signups,
        v_allow_smart_broadening,
        v_broadening_ctrl_updated_at
    FROM public.addsactive
    WHERE id = p_ad_id;

    IF NOT FOUND THEN
        IF v_skip_progress AND to_regclass('public.completed_ads') IS NOT NULL THEN
            SELECT
                ca.cost_per_impression,
                COALESCE(ca.user_frequency_cap, 1),
                COALESCE(ca.impressions, 0),
                COALESCE(ca.impression_count, 0),
                (ca.completed_at IS NOT NULL),
                ca.completed_at,
                COALESCE((to_jsonb(ca)->>'is_paused')::boolean, FALSE),
                COALESCE(ca.is_admin_post, FALSE),
                to_jsonb(ca)->>'admin_statement',
                ca.created_at,
                public.safe_parse_timestamptz(to_jsonb(ca)->>'approved_at'),
                public.safe_parse_timestamptz(to_jsonb(ca)->>'scheduled_start_at'),
                public.safe_parse_timestamptz(to_jsonb(ca)->>'scheduled_end_at'),
                COALESCE(ca.campaign_days, 1),
                ca.user_email,
                CASE
                    WHEN jsonb_typeof(to_jsonb(ca)->'mutual_targets') = 'array'
                    THEN ARRAY(SELECT jsonb_array_elements_text(to_jsonb(ca)->'mutual_targets'))
                    ELSE '{}'::TEXT[]
                END,
                ca.ad_type,
                COALESCE((to_jsonb(ca)->>'is_bidded')::boolean, FALSE),
                to_jsonb(ca)->'poll_options',
                to_jsonb(ca)->>'custom_brand_name',
                to_jsonb(ca)->>'custom_sponsor_name',
                to_jsonb(ca)->>'product_name',
                CASE WHEN (to_jsonb(ca)->>'user_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                     THEN (to_jsonb(ca)->>'user_id')::UUID ELSE NULL END,
                to_jsonb(ca)->'retarget_spec',
                CASE WHEN COALESCE(to_jsonb(ca)->>'saved_audience_enrolled', '') ~ '^[0-9]{1,9}$'
                     THEN (to_jsonb(ca)->>'saved_audience_enrolled')::INT ELSE 0 END,
                COALESCE((to_jsonb(ca)->>'allow_new_signups')::boolean, FALSE),
                COALESCE((to_jsonb(ca)->>'allow_smart_broadening')::boolean, TRUE),
                public.safe_parse_timestamptz(to_jsonb(ca)->>'broadening_control_updated_at')
            INTO
                v_raw_cpi,
                v_user_freq_cap,
                v_impressions_target,
                v_impressions_count,
                v_ad_completed,
                v_ad_completed_at,
                v_ad_paused,
                v_ad_is_admin,
                v_ad_admin_stmt,
                v_ad_created_at,
                v_ad_approved_at,
                v_sched_start,
                v_sched_end,
                v_campaign_days,
                v_ad_owner_email,
                v_ad_mutual_targets,
                v_ad_category,
                v_ad_is_bidded,
                v_ad_poll_options,
                v_ad_custom_brand,
                v_ad_custom_sponsor,
                v_ad_product_name,
                v_ad_owner_user_id,
                v_ad_retarget_spec,
                v_ad_saved_enrolled,
                v_allow_new_signups,
                v_allow_smart_broadening,
                v_broadening_ctrl_updated_at
            FROM public.completed_ads ca
            WHERE ca.id = p_ad_id;

            IF FOUND THEN
                IF NOT v_ad_paused
                   AND NOT v_ad_is_admin
                   AND COALESCE(v_raw_cpi, 0) > 0
                   AND v_impressions_target > 0
                   AND v_impressions_count = v_impressions_target
                   AND v_ad_completed_at IS NOT NULL
                   AND v_ad_completed_at >= now() - INTERVAL '10 minutes'
                   AND v_ad_completed_at <= now() + INTERVAL '1 minute' THEN
                    v_from_completed_ads := TRUE;
                ELSE
                    RETURN jsonb_build_object(
                        'success', false,
                        'code', 'CAMPAIGN_COMPLETED',
                        'error', 'Campaign has finished, is paused, or is outside its active schedule.'
                    );
                END IF;
            END IF;
        END IF;

        IF NOT v_from_completed_ads THEN
            RETURN jsonb_build_object('success', false, 'code', 'CAMPAIGN_NOT_FOUND', 'error', 'Ad campaign is not active or does not exist.');
        END IF;
    END IF;

    IF upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'REJECTED:%'
       OR upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'BLOCKED:%' THEN
        RETURN jsonb_build_object('success', false, 'code', 'CAMPAIGN_COMPLETED', 'error', 'Campaign has been moderated and is not eligible for rewards.');
    END IF;

    IF v_ad_is_admin OR COALESCE(v_raw_cpi, 0) <= 0 OR COALESCE(v_impressions_target, 0) <= 0 THEN
        RETURN jsonb_build_object('success', false, 'code', 'PLATFORM_POST', 'error', 'Platform announcements do not pay direct earning rewards.');
    END IF;

    IF v_ad_owner_email IS NOT NULL AND lower(trim(v_ad_owner_email)) = v_email_lower THEN
        RETURN jsonb_build_object('success', false, 'code', 'SELF_EARN_FORBIDDEN', 'error', 'You cannot earn from your own campaign.');
    END IF;

    IF EXISTS (
        SELECT 1
        FROM unnest(COALESCE(v_ad_mutual_targets, '{}'::TEXT[])) AS mt
        WHERE lower(trim(COALESCE(mt, ''))) = v_email_lower
    ) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MUTUAL_AD_NOT_EARNABLE',
            'error', 'Mutual ads do not pay earning rewards.'
        );
    END IF;

    SELECT
        rs.is_platform_post,
        rs.is_scheduled_future,
        rs.duration_ratio,
        rs.impression_ratio,
        rs.broadening_stage,
        rs.is_rollover,
        rs.effective_user_cap,
        rs.is_expired_platform,
        rs.effective_start_at,
        rs.effective_end_at
    INTO
        v_is_platform,
        v_is_future,
        v_dur_ratio,
        v_imp_ratio,
        v_broadening_stage,
        v_is_rollover,
        v_effective_cap,
        v_is_expired_platform,
        v_eff_start,
        v_eff_end
    FROM public.get_campaign_rollover_state(
        v_ad_created_at,
        v_ad_approved_at,
        v_sched_start,
        v_sched_end,
        v_campaign_days,
        v_impressions_target,
        v_impressions_count,
        v_raw_cpi,
        v_ad_is_admin,
        v_user_freq_cap,
        now()
    ) rs;

    IF v_is_platform THEN
        RETURN jsonb_build_object('success', false, 'code', 'PLATFORM_POST', 'error', 'Platform announcements do not pay direct earning rewards.');
    END IF;

    -- Stage 0 holdStrictTargeting override (matches broadeningPlan.ts, get_ads_reserved_slots,
    -- and process_ad_rollover_batch): when advertiser explicitly saved Extend-Days-only
    -- (allow_smart_broadening = FALSE AND allow_new_signups = FALSE) inside 0.8..1.0 elapsed,
    -- hold strict Stage 0 so pacing, spacing, and ad_cohort_counters stay aligned with Stage 0.
    v_hold_strict_targeting := (
        v_broadening_ctrl_updated_at IS NOT NULL
        AND NOT v_allow_smart_broadening
        AND NOT v_allow_new_signups
        AND v_dur_ratio < 1.0
    );
    v_raw_broadening_stage := v_broadening_stage;
    IF v_hold_strict_targeting AND v_broadening_stage = 1 THEN
        v_broadening_stage := 0;
        v_is_rollover := FALSE;
        v_effective_cap := GREATEST(1, LEAST(5000000, COALESCE(v_user_freq_cap, 1)));
    END IF;

    -- MAM #3: Enforce DB remaining-budget check even when p_skip_ad_counter = TRUE.
    -- When v_skip_progress = TRUE, /api/seen -> record_ad_seen -> increment_ad_impressions_bulk
    -- may have just incremented impression_count to equal impressions AND stamped completed_at = now()
    -- for the legitimate final viewer (allow = target within 10m when not paused; reject > or stale).
    -- When v_skip_progress = FALSE, reject completed_at or impression_count >= impressions.
    v_is_final_seen_completion := (
        v_skip_progress
        AND NOT v_ad_paused
        AND NOT v_ad_is_admin
        AND v_impressions_target > 0
        AND v_impressions_count = v_impressions_target
        AND v_ad_completed_at IS NOT NULL
        AND v_ad_completed_at >= now() - INTERVAL '10 minutes'
        AND v_ad_completed_at <= now() + INTERVAL '1 minute'
    );
    IF (v_ad_completed AND NOT v_is_final_seen_completion)
       OR v_ad_paused
       OR v_is_future
       OR v_is_expired_platform
       OR (
           NOT v_ad_is_admin
           AND v_impressions_target > 0
           AND (
               CASE
                   WHEN v_skip_progress THEN v_impressions_count > v_impressions_target
                   ELSE v_impressions_count >= v_impressions_target
               END
           )
       ) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CAMPAIGN_COMPLETED',
            'error', 'Campaign has finished, is paused, or is outside its active schedule.'
        );
    END IF;

    v_safe_days := GREATEST(1, LEAST(365, COALESCE(v_campaign_days, 1)));
    v_duration_ms := GREATEST(3600000.0, EXTRACT(EPOCH FROM (v_eff_end - v_eff_start)) * 1000.0);
    v_elapsed_ms := GREATEST(0.0, EXTRACT(EPOCH FROM (now() - v_eff_start)) * 1000.0);
    v_remaining_days := GREATEST(1, CEIL((v_duration_ms - LEAST(v_elapsed_ms, v_duration_ms * 0.95)) / 86400000.0)::INT);
    v_base_daily_cap := GREATEST(1, CEIL(GREATEST(1, COALESCE(v_user_freq_cap, 1))::DOUBLE PRECISION / v_safe_days::DOUBLE PRECISION)::INT);

    IF v_broadening_stage >= 2 THEN
        v_daily_user_cap := GREATEST(v_base_daily_cap + 1, CEIL(v_effective_cap::DOUBLE PRECISION / GREATEST(1, v_remaining_days)::DOUBLE PRECISION)::INT);
    ELSIF v_broadening_stage = 1 THEN
        v_daily_user_cap := GREATEST(v_base_daily_cap, CEIL(v_effective_cap::DOUBLE PRECISION / GREATEST(1, v_remaining_days)::DOUBLE PRECISION)::INT);
    ELSE
        v_daily_user_cap := v_base_daily_cap;
    END IF;

    IF v_effective_cap <= 1 THEN
        v_min_spacing_ms := v_duration_ms * 2.0;
    ELSIF v_daily_user_cap > 12 THEN
        v_min_spacing_ms := GREATEST(300000.0, FLOOR(86400000.0 / GREATEST(1, v_daily_user_cap)));
    ELSE
        v_min_spacing_ms := GREATEST(7200000.0, LEAST(86400000.0, FLOOR(86400000.0 / GREATEST(1, v_daily_user_cap))));
    END IF;
    v_cohort_cap := v_effective_cap;
    v_cohort_min_spacing_ms := v_min_spacing_ms;

    -- Read-only DB-driven exemption checks (zero hardcoded emails — matches Rec #8 / Rec #22 / MAM #2)
    SELECT EXISTS (
        SELECT 1
        FROM public.admin_roles ar
        WHERE lower(trim(ar.email)) = v_email_lower
          AND ar.is_active = TRUE
    ) INTO v_is_admin_role;

    SELECT EXISTS (
        SELECT 1
        FROM public.platform_affiliates pa
        WHERE lower(trim(pa.email)) = v_email_lower
          AND pa.is_active = TRUE
    ) INTO v_is_platform_affiliate;

    -- Read-only active referral & agent eligibility lookup (strictly NO FOR UPDATE on agent row)
    SELECT r.id, lower(trim(r.referrer_email))
    INTO v_ref_id, v_agent_email
    FROM public.referrals r
    WHERE r.referee_email = v_email_lower
      AND r.status IS DISTINCT FROM 'opted_out'
      AND COALESCE(r.is_opted_out, FALSE) = FALSE
      AND COALESCE(r.opt_out_status, 'none') NOT IN ('accepted', 'forced')
    LIMIT 1;

    IF v_ref_id IS NOT NULL
       AND v_agent_email IS NOT NULL
       AND v_agent_email <> ''
       AND v_agent_email <> v_email_lower
       AND NOT EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_agent_email AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
        SELECT
            u.id,
            COALESCE(u.is_agent, FALSE),
            u.agent_banned_until,
            u.suspended_until,
            lower(trim(COALESCE(u.ad_account_status, 'active'))),
            public.safe_parse_timestamptz(to_jsonb(u)->>'ad_ban_until')
        INTO
            v_agent_user_id,
            v_agent_is_agent,
            v_agent_banned_until,
            v_agent_suspended_until,
            v_agent_acct_status,
            v_agent_ad_ban_until
        FROM public.users u
        WHERE u.email = v_agent_email
        ORDER BY u.created_at ASC
        LIMIT 1;

        v_agent_eligible := (
            v_agent_user_id IS NOT NULL
            AND COALESCE(v_agent_is_agent, FALSE) = TRUE
            AND (v_agent_banned_until IS NULL OR v_agent_banned_until <= now())
            AND (v_agent_suspended_until IS NULL OR v_agent_suspended_until <= now())
            AND v_agent_acct_status NOT IN ('perm_banned', 'banned', 'deactivated')
            AND NOT (
                v_agent_acct_status IN ('temp_banned', 'temp_blocked', 'suspended')
                AND (v_agent_ad_ban_until IS NULL OR v_agent_ad_ban_until > now())
            )
            AND (v_agent_ad_ban_until IS NULL OR v_agent_ad_ban_until <= now())
        );
    END IF;

    -- Read-only advertiser & statement enrichment lookups (strictly BEFORE users FOR UPDATE)
    v_is_bidded := COALESCE(v_ad_is_bidded, FALSE);
    IF NOT v_is_bidded AND to_regclass('public.bidded_ads') IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 FROM public.bidded_ads ba
            WHERE ba.ad_id = p_ad_id AND COALESCE(ba.is_active, TRUE) = TRUE
        ) INTO v_is_bidded;
    END IF;

    v_is_poll := (
        v_ad_poll_options IS NOT NULL
        AND jsonb_typeof(v_ad_poll_options) = 'array'
        AND jsonb_array_length(v_ad_poll_options) >= 2
    );
    IF NOT v_is_poll AND to_regclass('public.ad_poll_votes') IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 FROM public.ad_poll_votes pv
            WHERE pv.ad_id = p_ad_id AND pv.user_email = v_email_lower
        ) INTO v_is_poll;
    END IF;

    IF v_ad_owner_email IS NOT NULL AND trim(v_ad_owner_email) <> '' THEN
        v_payer_email := lower(trim(v_ad_owner_email));
        SELECT id, business_name, "firstName", username
        INTO v_owner_user_id, v_owner_biz_name, v_owner_first_name, v_owner_username
        FROM public.users
        WHERE email = v_payer_email
        ORDER BY created_at ASC
        LIMIT 1;
    ELSE
        v_payer_email := 'platform@paayh.com';
    END IF;

    -- Saved-audience match check (read-only PK lookup in Phase 1; skipped when retarget_spec is NULL).
    -- Never promotes cold/new viewers and never overrides excluded viewers.
    IF v_ad_retarget_spec IS NOT NULL
       AND jsonb_typeof(v_ad_retarget_spec) = 'object'
       AND to_regclass('public.advertiser_audience') IS NOT NULL
       AND to_regprocedure('public.paayh_saved_audience_row_matches(jsonb,smallint,smallint,smallint,integer,timestamp with time zone,timestamp with time zone,timestamp with time zone,timestamp with time zone)') IS NOT NULL THEN
        v_retarget_mode := lower(trim(COALESCE(v_ad_retarget_spec->>'mode', '')));
        v_retarget_adv_text := lower(trim(COALESCE(v_ad_retarget_spec->>'advertiserId', '')));
        IF v_retarget_mode IN ('all', 'all_plus_new', 'custom')
           AND v_retarget_adv_text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            v_retarget_adv_id := v_retarget_adv_text::UUID;
            v_expected_adv_id := COALESCE(v_ad_owner_user_id, v_owner_user_id);
            v_saved_cap_raw := trim(COALESCE(v_ad_retarget_spec->>'savedFrequencyCap', ''));
            IF v_saved_cap_raw ~ '^[0-9]{1,9}(\.[0-9]+)?$' THEN
                v_saved_freq_cap := LEAST(5000000, GREATEST(1, FLOOR(v_saved_cap_raw::NUMERIC)::INT));
            ELSIF v_saved_cap_raw ~ '^[0-9]+(\.[0-9]+)?$' THEN
                v_saved_freq_cap := 5000000;
            ELSE
                v_saved_freq_cap := 1;
            END IF;

            IF v_retarget_mode = 'custom' THEN
                v_target_count_raw := trim(COALESCE(v_ad_retarget_spec->>'targetCount', ''));
                IF v_target_count_raw ~ '^[0-9]{1,9}(\.[0-9]+)?$' THEN
                    v_retarget_target_count := LEAST(5000000, GREATEST(1, FLOOR(v_target_count_raw::NUMERIC)::INT));
                ELSIF v_target_count_raw ~ '^[0-9]+(\.[0-9]+)?$' THEN
                    v_retarget_target_count := 5000000;
                ELSE
                    v_retarget_target_count := 1;
                END IF;
            END IF;

            SELECT u.id INTO v_claimant_id_pre
            FROM public.users u
            WHERE u.email IS NOT NULL AND u.email <> '' AND lower(u.email) = v_email_lower
            ORDER BY u.created_at ASC
            LIMIT 1;

            IF v_claimant_id_pre IS NOT NULL
               AND v_expected_adv_id IS NOT NULL
               AND v_retarget_adv_id = v_expected_adv_id
               AND v_retarget_adv_id <> v_claimant_id_pre THEN
                v_retarget_active := TRUE;
                v_retarget_include_new := (
                    v_retarget_mode = 'all_plus_new'
                    OR (
                        v_retarget_mode = 'custom'
                        AND lower(trim(COALESCE(v_ad_retarget_spec->>'includeNew', v_ad_retarget_spec->>'include_new', 'false'))) IN ('true', 't', '1')
                    )
                );
                v_retarget_auto_broaden := (
                    lower(trim(COALESCE(v_ad_retarget_spec->>'autoBroaden', v_ad_retarget_spec->>'auto_broaden', 'true'))) <> 'false'
                );
                v_retarget_exclude_mask := GREATEST(0, COALESCE(
                    CASE WHEN trim(COALESCE(v_ad_retarget_spec->>'excludeMask', '')) ~ '^[0-9]+$'
                         THEN (v_ad_retarget_spec->>'excludeMask')::INT ELSE 0 END,
                    0
                )) & 2047;

                SELECT a.flags, a.cta_mask, a.category_mask, a.view_count, a.last_seen_at, a.last_engaged_at, a.first_seen_at
                INTO v_aud_flags, v_aud_cta_mask, v_aud_cat_mask, v_aud_view_count, v_aud_last_seen_at, v_aud_last_engaged_at, v_aud_first_seen_at
                FROM public.advertiser_audience a
                LEFT JOIN public.advertiser_audience_stats st ON st.advertiser_id = a.advertiser_id
                WHERE a.advertiser_id = v_retarget_adv_id
                  AND a.viewer_id = v_claimant_id_pre
                  AND (st.cleared_at IS NULL OR a.last_seen_at > st.cleared_at)
                LIMIT 1;
                v_aud_row_found := FOUND;

                IF v_aud_row_found AND public.paayh_saved_audience_row_matches(
                    v_ad_retarget_spec,
                    v_aud_flags,
                    v_aud_cta_mask,
                    v_aud_cat_mask,
                    v_aud_view_count,
                    v_aud_last_seen_at,
                    v_aud_last_engaged_at,
                    v_aud_first_seen_at,
                    v_ad_created_at
                ) THEN
                    v_is_saved_match := TRUE;
                END IF;
            END IF;
        END IF;
    END IF;

    v_brand_name := COALESCE(
        NULLIF(CASE WHEN COALESCE(v_ad_custom_brand, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_ad_custom_brand, '') NOT LIKE 'enc:v2:%' THEN trim(v_ad_custom_brand) ELSE '' END, ''),
        NULLIF(CASE WHEN COALESCE(v_ad_custom_sponsor, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_ad_custom_sponsor, '') NOT LIKE 'enc:v2:%' THEN trim(v_ad_custom_sponsor) ELSE '' END, ''),
        NULLIF(CASE WHEN COALESCE(v_owner_biz_name, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_owner_biz_name, '') NOT LIKE 'enc:v2:%' THEN trim(v_owner_biz_name) ELSE '' END, ''),
        NULLIF(CASE WHEN COALESCE(v_owner_first_name, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_owner_first_name, '') NOT LIKE 'enc:v2:%' THEN trim(v_owner_first_name) ELSE '' END, ''),
        NULLIF(regexp_replace(trim(COALESCE(v_owner_username, '')), '^@+', ''), ''),
        NULLIF(trim(COALESCE(v_ad_product_name, '')), ''),
        CASE WHEN v_ad_is_admin THEN 'Paayh' ELSE 'Advertiser' END
    );

    v_category_key := COALESCE(NULLIF(lower(trim(COALESCE(v_ad_category, ''))), ''), 'business');
    v_category_label := CASE v_category_key
        WHEN 'individual' THEN 'Individual'
        WHEN 'creators_and_artist' THEN 'Creators and Artist'
        WHEN 'business' THEN 'Business'
        WHEN 'product_sales' THEN 'Product Sales'
        WHEN 'government' THEN 'Government'
        WHEN 'politics' THEN 'Politics'
        WHEN 'religion' THEN 'Religion (Legacy)'
        ELSE initcap(replace(v_category_key, '_', ' '))
    END;

    IF v_is_bidded AND v_is_poll THEN
        v_source_kind := 'bidded_poll';
        v_source_label := 'Bidded Ad • From Poll';
    ELSIF v_is_bidded THEN
        v_source_kind := 'bidded_ad';
        v_source_label := 'Bidded Ad';
    ELSIF v_is_poll THEN
        v_source_kind := 'poll';
        v_source_label := 'From Poll';
    ELSE
        v_source_kind := 'ad';
        v_source_label := 'Ad View';
    END IF;

    -- ========================================================================
    -- PHASE 2: MINIMAL CRITICAL SECTION (claimant users FOR UPDATE)
    -- ========================================================================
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
            lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) IN ('true', 't', '1', 'yes')
            OR lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) IN ('admin', 'super_admin')
        ),
        COALESCE(u.is_agent, FALSE),
        COALESCE(u.has_cancelled_monetization, FALSE),
        u.suspended_until,
        lower(trim(COALESCE(u.ad_account_status, 'active')))
    INTO
        v_user_id,
        v_current_bal,
        v_current_clicks,
        v_attention_score,
        v_current_tier,
        v_monetized_val,
        v_is_affiliate,
        v_is_career,
        v_is_db_admin,
        v_earner_is_agent,
        v_has_cancelled,
        v_suspended_until,
        v_acct_status
    FROM public.users u
    WHERE u.email = v_email_lower
    ORDER BY u.created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'USER_NOT_FOUND', 'error', 'User account not found.');
    END IF;

    IF v_acct_status IN ('banned', 'perm_banned', 'temp_blocked', 'temp_banned', 'suspended', 'deactivated') THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_SUSPENDED',
            'error', 'Account is currently restricted from earning.'
        );
    END IF;

    IF v_suspended_until IS NOT NULL AND v_suspended_until > now() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_SUSPENDED',
            'error', 'Account is currently suspended.',
            'suspended_until', v_suspended_until
        );
    END IF;

    -- MAM #3: Full DB-driven exemption parity (zero hardcoded emails)
    v_is_exempt := (v_is_affiliate OR v_is_career OR v_is_db_admin OR v_is_admin_role OR v_is_platform_affiliate);

    v_is_monetized := (
        NOT COALESCE(v_has_cancelled, FALSE)
        AND v_monetized_val <> 'no'
        AND (
            v_monetized_val IN ('true', 'yes', '1', 't')
            OR v_current_clicks >= 500
            OR v_is_exempt
        )
    );

    IF NOT v_is_monetized THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MONETIZATION_REQUIRED',
            'error', 'Account is not yet monetized.',
            'monetized', false,
            'has_cancelled_monetization', v_has_cancelled
        );
    END IF;

    v_old_level := public.compute_atw_level(v_current_clicks, v_attention_score, v_current_tier);

    SELECT
        COALESCE(view_count, 0),
        CASE
            WHEN last_viewed_at IS NOT NULL AND (last_viewed_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN COALESCE(today_view_count, 0)
            ELSE 0
        END,
        last_viewed_at,
        last_earned_at,
        COALESCE(earned_count, 0),
        CASE
            WHEN last_earned_at IS NOT NULL AND (last_earned_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN COALESCE(today_earned_count, 0)
            ELSE 0
        END,
        COALESCE(total_earned, 0.00)
    INTO
        v_existing_views,
        v_existing_today_views,
        v_last_viewed_at,
        v_last_earned_at,
        v_earned_count,
        v_today_earned_count,
        v_total_earned
    FROM public.ad_impressions
    WHERE ad_id = p_ad_id
      AND user_email = v_email_lower
    FOR UPDATE;

    v_imp_found := FOUND;
    v_is_fresh_enrollment := (NOT v_imp_found OR COALESCE(v_existing_views, 0) = 0);

    -- Rec #15: Derive authoritative earn-only history so prior /api/seen, CTA clicks, or Poll votes
    -- NEVER falsely trigger FREQUENCY_CAP_REACHED or 429 RETARGET_COOLDOWN on a user's first Earn+.
    v_has_prior_earn := (
        v_last_earned_at IS NOT NULL
        OR COALESCE(v_earned_count, 0) > 0
        OR (COALESCE(v_existing_views, 0) > 0 AND COALESCE(v_total_earned, 0.00) > 0)
    );
    v_effective_earned_count := CASE
        WHEN COALESCE(v_earned_count, 0) > 0 THEN v_earned_count
        WHEN v_last_earned_at IS NOT NULL THEN GREATEST(1, COALESCE(v_existing_views, 1))
        WHEN COALESCE(v_existing_views, 0) > 0 AND COALESCE(v_total_earned, 0.00) > 0 THEN GREATEST(1, v_existing_views)
        ELSE 0
    END;
    v_effective_last_earned_at := COALESCE(
        v_last_earned_at,
        CASE WHEN COALESCE(v_total_earned, 0.00) > 0 THEN v_last_viewed_at ELSE NULL END
    );
    v_effective_today_earns := CASE
        WHEN v_effective_last_earned_at IS NOT NULL AND (v_effective_last_earned_at AT TIME ZONE 'utc')::date = v_today_utc
        THEN CASE
            WHEN COALESCE(v_today_earned_count, 0) > 0 THEN v_today_earned_count
            ELSE COALESCE(v_existing_today_views, 0)
        END
        ELSE 0
    END;

    -- Step 4 / P0-5: When reading from archived completed_ads inside the 10-minute
    -- final-viewer grace window, require database-level ad_impressions seen proof
    -- so only a viewer who actually recorded a view within 10 minutes can earn.
    IF v_from_completed_ads THEN
        IF NOT v_imp_found
           OR COALESCE(v_existing_views, 0) <= 0
           OR v_last_viewed_at IS NULL
           OR v_last_viewed_at < now() - INTERVAL '10 minutes'
           OR v_last_viewed_at > now() + INTERVAL '1 minute'
           OR (v_has_prior_earn AND COALESCE(v_existing_views, 0) <= v_effective_earned_count) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'CAMPAIGN_COMPLETED',
                'error', 'Campaign has finished and final-viewer eligibility could not be verified.'
            );
        END IF;
    END IF;

    -- Enforce custom saved-audience targetCount on fresh enrollment, then apply savedFrequencyCap
    -- strictly to matched saved viewers (never cold/new or excluded viewers) without inflating v_cohort_cap.
    IF v_is_saved_match
       AND v_retarget_mode = 'custom'
       AND v_retarget_target_count IS NOT NULL
       AND COALESCE(v_existing_views, 0) = 0 THEN
        v_saved_enrolled_now := GREATEST(0, COALESCE(v_ad_saved_enrolled, 0))::BIGINT;
        IF to_regclass('public.ad_saved_audience_shards') IS NOT NULL THEN
            SELECT v_saved_enrolled_now + COALESCE(SUM(s.enrolled_delta), 0)::BIGINT
            INTO v_saved_enrolled_now
            FROM public.ad_saved_audience_shards s
            WHERE s.ad_id = p_ad_id;
        END IF;
        IF v_saved_enrolled_now >= v_retarget_target_count THEN
            v_is_saved_match := FALSE;
        END IF;
    END IF;

    -- Enforce autoBroaden=false parity with Web/Edge delivery evaluators:
    -- when a legacy/direct row has autoBroaden=false and includeNew=false, reject non-saved
    -- viewers even at Stage 1/2 broadening (preserving enrolled-viewer grace only).
    IF v_retarget_active
       AND NOT v_is_saved_match
       AND NOT v_retarget_include_new
       AND NOT v_retarget_auto_broaden THEN
        v_retarget_grace_ok := (
            COALESCE(v_existing_views, 0) > 0
            AND v_aud_row_found
            AND v_aud_first_seen_at IS NOT NULL
            AND v_ad_created_at IS NOT NULL
            AND v_aud_first_seen_at < v_ad_created_at
            AND (v_retarget_exclude_mask = 0 OR (COALESCE(v_aud_flags, 0)::INT & v_retarget_exclude_mask) = 0)
            AND COALESCE(v_existing_views, 0) < v_saved_freq_cap
        );
        IF NOT v_retarget_grace_ok THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'RETARGET_ONLY',
                'error', 'This campaign is restricted to saved audience matches.'
            );
        END IF;
        v_is_saved_match := TRUE;
    END IF;

    IF v_is_saved_match THEN
        v_effective_cap := LEAST(5000000, GREATEST(v_effective_cap, GREATEST(1, COALESCE(v_user_freq_cap, 1)), v_saved_freq_cap));
        v_saved_daily_cap := GREATEST(1, CEIL(v_effective_cap::DOUBLE PRECISION / v_safe_days::DOUBLE PRECISION)::INT);
        IF v_saved_daily_cap > v_daily_user_cap OR v_effective_cap > v_cohort_cap THEN
            v_daily_user_cap := GREATEST(v_daily_user_cap, v_saved_daily_cap);
            IF v_effective_cap <= 1 THEN
                v_min_spacing_ms := v_duration_ms * 2.0;
            ELSIF v_daily_user_cap > 12 THEN
                v_min_spacing_ms := GREATEST(300000.0, FLOOR(86400000.0 / GREATEST(1, v_daily_user_cap)));
            ELSE
                v_min_spacing_ms := GREATEST(7200000.0, LEAST(86400000.0, FLOOR(86400000.0 / GREATEST(1, v_daily_user_cap))));
            END IF;
        END IF;
    END IF;

    -- Rec #28: O(1) Cohort Lock-In Guard via public.ad_cohort_counters (uses v_cohort_cap so
    -- a matched saved viewer's higher savedFrequencyCap never inflates cold-viewer reservations).
    IF NOT v_skip_progress AND v_is_fresh_enrollment AND v_cohort_cap > 1 THEN
        IF v_broadening_stage >= 2 THEN
            v_stale_cutoff := now() - make_interval(secs => GREATEST(21600.0, v_cohort_min_spacing_ms / 1000.0));
        ELSIF v_broadening_stage = 1 THEN
            v_stale_cutoff := now() - make_interval(secs => GREATEST(86400.0, (v_cohort_min_spacing_ms * 2.0) / 1000.0));
        ELSE
            v_stale_cutoff := NULL;
        END IF;

        SELECT acc.enrolled_count, acc.reserved_slots, acc.effective_cap, acc.broadening_stage, acc.stale_synced_at
        INTO v_cc_enrolled_count, v_cc_reserved_slots, v_cc_effective_cap, v_cc_stage, v_cc_stale_synced_at
        FROM public.ad_cohort_counters acc
        WHERE acc.ad_id = p_ad_id
        FOR UPDATE;

        v_counter_locked := FOUND;

        IF NOT v_counter_locked THEN
            INSERT INTO public.ad_cohort_counters (
                ad_id, enrolled_count, reserved_slots, effective_cap, broadening_stage, stale_synced_at, updated_at
            )
            SELECT
                p_ad_id,
                COUNT(*)::INT,
                COALESCE(SUM(v_cohort_cap - ai.view_count), 0)::INT,
                v_cohort_cap,
                v_broadening_stage,
                CASE WHEN v_broadening_stage >= 1 THEN now() ELSE NULL END,
                now()
            FROM public.ad_impressions ai
            WHERE ai.ad_id = p_ad_id
              AND ai.view_count > 0
              AND ai.view_count < v_cohort_cap
              AND (v_stale_cutoff IS NULL OR ai.last_viewed_at >= v_stale_cutoff)
              AND NOT EXISTS (
                  SELECT 1 FROM public.deactivated_users du
                  WHERE du.email = ai.user_email
                    AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))
              )
            ON CONFLICT (ad_id) DO NOTHING;

            SELECT acc.enrolled_count, acc.reserved_slots, acc.effective_cap, acc.broadening_stage, acc.stale_synced_at
            INTO v_cc_enrolled_count, v_cc_reserved_slots, v_cc_effective_cap, v_cc_stage, v_cc_stale_synced_at
            FROM public.ad_cohort_counters acc
            WHERE acc.ad_id = p_ad_id
            FOR UPDATE;

            v_counter_locked := FOUND;
        ELSIF v_cc_effective_cap <> v_cohort_cap
              OR v_cc_stage < v_broadening_stage
              OR (v_hold_strict_targeting AND v_cc_stage <> v_broadening_stage)
              OR (v_broadening_stage >= 1 AND (v_cc_stale_synced_at IS NULL OR v_cc_stale_synced_at < now() - INTERVAL '1 hour')) THEN
            SELECT
                COUNT(*)::INT,
                COALESCE(SUM(v_cohort_cap - ai.view_count), 0)::INT
            INTO v_cc_enrolled_count, v_cc_reserved_slots
            FROM public.ad_impressions ai
            WHERE ai.ad_id = p_ad_id
              AND ai.view_count > 0
              AND ai.view_count < v_cohort_cap
              AND (v_stale_cutoff IS NULL OR ai.last_viewed_at >= v_stale_cutoff)
              AND NOT EXISTS (
                  SELECT 1 FROM public.deactivated_users du
                  WHERE du.email = ai.user_email
                    AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))
              );

            UPDATE public.ad_cohort_counters
            SET enrolled_count = v_cc_enrolled_count,
                reserved_slots = v_cc_reserved_slots,
                effective_cap = v_cohort_cap,
                broadening_stage = CASE
                    WHEN v_hold_strict_targeting THEN v_broadening_stage
                    ELSE GREATEST(broadening_stage, v_broadening_stage)
                END,
                stale_synced_at = CASE
                    WHEN v_broadening_stage >= 1 THEN now()
                    WHEN v_hold_strict_targeting THEN NULL
                    ELSE stale_synced_at
                END,
                updated_at = now()
            WHERE ad_id = p_ad_id;
            v_cc_effective_cap := v_cohort_cap;
        END IF;

        SELECT GREATEST(0, COALESCE(impressions, 0) - COALESCE(impression_count, 0))
        INTO v_remaining_budget
        FROM public.addsactive
        WHERE id = p_ad_id;

        v_reserved_slots := LEAST(v_remaining_budget, GREATEST(0, COALESCE(v_cc_reserved_slots, 0)));
        v_unreserved_slots := GREATEST(0, v_remaining_budget - v_reserved_slots);

        IF v_remaining_budget <= 0 THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'CAMPAIGN_COMPLETED',
                'error', 'Campaign has reached its impression budget.'
            );
        END IF;

        IF NOT v_is_saved_match
           AND v_unreserved_slots < v_cohort_cap
           AND v_broadening_stage < 2
           AND NOT ((v_impressions_target < v_cohort_cap OR v_reserved_slots = 0) AND v_unreserved_slots > 0) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'SLOTS_RESERVED',
                'error', 'This campaign''s remaining slots are currently reserved for enrolled viewers.',
                'reserved_slots', v_reserved_slots,
                'unreserved_slots', v_unreserved_slots,
                'effective_user_cap', v_cohort_cap,
                'broadening_stage', v_broadening_stage
            );
        END IF;
    ELSIF NOT v_skip_progress AND v_cohort_cap > 1 THEN
        SELECT acc.effective_cap
        INTO v_cc_effective_cap
        FROM public.ad_cohort_counters acc
        WHERE acc.ad_id = p_ad_id
        FOR UPDATE;

        v_counter_locked := FOUND;
    END IF;

    IF v_effective_earned_count >= v_effective_cap THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'FREQUENCY_CAP_REACHED',
            'error', 'Frequency cap reached for this campaign.',
            'views', COALESCE(v_existing_views, v_effective_earned_count),
            'views_used', COALESCE(v_existing_views, v_effective_earned_count),
            'earned_count', v_effective_earned_count,
            'cap', v_effective_cap,
            'max_views', v_effective_cap,
            'daily_user_cap', v_daily_user_cap,
            'is_rollover', v_is_rollover,
            'broadening_stage', v_broadening_stage
        );
    END IF;

    IF v_has_prior_earn AND v_effective_today_earns >= v_daily_user_cap THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'RETARGET_COOLDOWN',
            'error', 'Daily retarget earn limit reached for this campaign. Please try again tomorrow.',
            'views', COALESCE(v_existing_views, 0),
            'views_used', COALESCE(v_existing_views, 0),
            'earned_count', v_effective_earned_count,
            'cap', v_effective_cap,
            'daily_user_cap', v_daily_user_cap,
            'retryAfterSeconds', 3600
        );
    END IF;

    IF v_has_prior_earn AND v_effective_last_earned_at IS NOT NULL THEN
        v_elapsed_since_last_ms := GREATEST(0.0, EXTRACT(EPOCH FROM (now() - v_effective_last_earned_at)) * 1000.0);
        IF (v_elapsed_since_last_ms + 120000.0) < v_min_spacing_ms THEN
            v_retry_after_sec := GREATEST(1, CEIL((v_min_spacing_ms - v_elapsed_since_last_ms) / 1000.0)::INT);
            RETURN jsonb_build_object(
                'success', false,
                'code', 'RETARGET_COOLDOWN',
                'error', 'Retarget earn reward is spaced across 24 hours. Please try again later.',
                'views', COALESCE(v_existing_views, 0),
                'views_used', COALESCE(v_existing_views, 0),
                'earned_count', v_effective_earned_count,
                'cap', v_effective_cap,
                'daily_user_cap', v_daily_user_cap,
                'retryAfterSeconds', v_retry_after_sec
            );
        END IF;
    END IF;

    IF NOT v_from_completed_ads AND NOT COALESCE(p_skip_ad_counter, FALSE) THEN
        UPDATE public.addsactive
        SET
            impression_count = COALESCE(impression_count, 0) + 1,
            is_rollover = v_is_rollover,
            broadening_stage = CASE
                WHEN broadening_control_updated_at IS NOT NULL
                     AND COALESCE(allow_smart_broadening, TRUE) = FALSE
                     AND COALESCE(allow_new_signups, FALSE) = FALSE
                     AND v_dur_ratio < 1.0
                     AND (v_raw_broadening_stage = 1 OR COALESCE(broadening_stage, 0) = 1)
                THEN 0::SMALLINT
                ELSE GREATEST(COALESCE(broadening_stage, 0), v_broadening_stage)
            END,
            rollover_started_at = CASE
                WHEN v_is_rollover THEN COALESCE(rollover_started_at, now())
                ELSE rollover_started_at
            END,
            completed_at = CASE
                WHEN (impressions > 0 AND (COALESCE(impression_count, 0) + 1) >= impressions) THEN now()
                ELSE completed_at
            END
        WHERE id = p_ad_id
          AND completed_at IS NULL
          AND (is_paused IS NULL OR is_paused = FALSE)
          AND (COALESCE(impressions, 0) <= 0 OR COALESCE(impression_count, 0) < impressions)
        RETURNING * INTO v_updated_ad;

        IF NOT FOUND THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'CAMPAIGN_COMPLETED',
                'error', 'Campaign has finished, is paused, or reached its impression budget.'
            );
        END IF;

        v_is_exhausted := (v_updated_ad.completed_at IS NOT NULL);
        IF v_is_exhausted THEN
            PERFORM public.archive_completed_ad(p_ad_id);
        END IF;
    ELSE
        -- MAM #3: Live DB remaining-budget guard even when p_skip_ad_counter = TRUE
        -- (does NOT increment impression_count, does NOT take FOR UPDATE hot-row lock).
        -- When v_skip_progress = TRUE (/api/seen already reserved/counted this exact view),
        -- impression_count = impressions is allowed for the legitimate final viewer;
        -- strictly reject when impression_count > impressions.
        IF v_from_completed_ads THEN
            SELECT
                COALESCE(ca.impressions, 0),
                COALESCE(ca.impression_count, 0),
                (ca.completed_at IS NOT NULL),
                ca.completed_at,
                COALESCE((to_jsonb(ca)->>'is_paused')::boolean, FALSE)
            INTO
                v_impressions_target,
                v_impressions_count,
                v_ad_completed,
                v_ad_completed_at,
                v_ad_paused
            FROM public.completed_ads ca
            WHERE ca.id = p_ad_id;
        ELSE
            SELECT
                COALESCE(impressions, 0),
                COALESCE(impression_count, 0),
                (completed_at IS NOT NULL),
                completed_at,
                COALESCE(is_paused, FALSE)
            INTO
                v_impressions_target,
                v_impressions_count,
                v_ad_completed,
                v_ad_completed_at,
                v_ad_paused
            FROM public.addsactive
            WHERE id = p_ad_id;

            IF NOT FOUND AND v_skip_progress AND to_regclass('public.completed_ads') IS NOT NULL THEN
                SELECT
                    COALESCE(ca.impressions, 0),
                    COALESCE(ca.impression_count, 0),
                    (ca.completed_at IS NOT NULL),
                    ca.completed_at,
                    COALESCE((to_jsonb(ca)->>'is_paused')::boolean, FALSE),
                    COALESCE(ca.is_admin_post, FALSE),
                    ca.cost_per_impression,
                    to_jsonb(ca)->>'admin_statement'
                INTO
                    v_impressions_target,
                    v_impressions_count,
                    v_ad_completed,
                    v_ad_completed_at,
                    v_ad_paused,
                    v_ad_is_admin,
                    v_raw_cpi,
                    v_ad_admin_stmt
                FROM public.completed_ads ca
                WHERE ca.id = p_ad_id;

                IF FOUND THEN
                    IF upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'REJECTED:%'
                       OR upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'BLOCKED:%'
                       OR v_ad_is_admin
                       OR COALESCE(v_raw_cpi, 0) <= 0
                       OR NOT v_imp_found
                       OR COALESCE(v_existing_views, 0) <= 0
                       OR v_last_viewed_at IS NULL
                       OR v_last_viewed_at < now() - INTERVAL '10 minutes'
                       OR v_last_viewed_at > now() + INTERVAL '1 minute'
                       OR (v_has_prior_earn AND COALESCE(v_existing_views, 0) <= v_effective_earned_count) THEN
                        RETURN jsonb_build_object(
                            'success', false,
                            'code', 'CAMPAIGN_COMPLETED',
                            'error', 'Campaign has finished and final-viewer eligibility could not be verified.'
                        );
                    END IF;
                    v_from_completed_ads := TRUE;
                END IF;
            END IF;
        END IF;

        v_is_final_seen_completion := (
            v_skip_progress
            AND NOT v_ad_paused
            AND NOT v_ad_is_admin
            AND v_impressions_target > 0
            AND v_impressions_count = v_impressions_target
            AND v_ad_completed_at IS NOT NULL
            AND v_ad_completed_at >= now() - INTERVAL '10 minutes'
            AND v_ad_completed_at <= now() + INTERVAL '1 minute'
        );

        IF NOT FOUND
           OR (v_ad_completed AND NOT v_is_final_seen_completion)
           OR v_ad_paused
           OR (
               NOT v_ad_is_admin
               AND v_impressions_target > 0
               AND (
                   CASE
                       WHEN v_skip_progress THEN v_impressions_count > v_impressions_target
                       ELSE v_impressions_count >= v_impressions_target
                   END
               )
           ) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'CAMPAIGN_COMPLETED',
                'error', 'Campaign has finished, is paused, or reached its impression budget.'
            );
        END IF;
        IF v_is_final_seen_completion THEN
            v_is_exhausted := TRUE;
        END IF;
    END IF;

    -- Rec #15: Do not double-increment monetization_clicks when /api/seen, click, or poll
    -- already credited progress for this exact feed token.
    v_next_clicks := CASE WHEN v_skip_progress THEN v_current_clicks ELSE v_current_clicks + 1 END;
    v_next_level := public.compute_atw_level(v_next_clicks, v_attention_score, v_current_tier);
    v_next_tier := CASE WHEN v_is_exempt THEN 'Unlimited' ELSE 'ATW' || v_next_level::TEXT END;
    v_holding_cap := CASE WHEN v_is_exempt THEN 999999999.00 ELSE (v_next_level * 30000.00)::NUMERIC(12,2) END;

    -- Rec #11: Authoritative payout rate from addsactive.cost_per_impression and bounded
    -- server-verified p_bonus_seconds. Caller-supplied p_expected_rate is NEVER trusted.
    -- Mandate: 18% minimum platform charge (49.2% mandatory 20s -> 82.0% max w/ optional 20s).
    v_raw_cpi := GREATEST(0.00, COALESCE(v_raw_cpi, 25.00));
    v_bonus_seconds := LEAST(GREATEST(COALESCE(p_bonus_seconds, 0), 0), 20);
    IF v_has_prior_earn AND v_effective_last_earned_at IS NOT NULL THEN
        v_bonus_seconds := LEAST(
            v_bonus_seconds,
            LEAST(20, GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - v_effective_last_earned_at))) - 20))::INT
        );
    END IF;
    v_attention_share := 0.492 + (v_bonus_seconds::NUMERIC / 20.0) * 0.328;
    v_earn_rate := ROUND((v_raw_cpi * v_attention_share)::numeric, 2);

    IF v_current_bal >= v_holding_cap THEN
        v_is_capped := TRUE;
        v_gross_credited := 0.00;
    ELSE
        v_gross_credited := GREATEST(
            0.00,
            ROUND((LEAST(v_holding_cap, ROUND((v_current_bal + v_earn_rate)::numeric, 2)) - v_current_bal)::numeric, 2)
        );
        v_is_capped := ((v_current_bal + v_gross_credited) >= v_holding_cap AND v_gross_credited < v_earn_rate);
    END IF;

    -- MAM #3: Atomic agent commission calculation (deducted from earner's gross share).
    -- Conservation invariant: v_earner_net + v_agent_commission = v_gross_credited (kobo-exact).
    -- Mandate: 1% if earner is NOT an agent, 2% if earner IS an agent.
    v_agent_rate := CASE WHEN v_earner_is_agent THEN 0.0200 ELSE 0.0100 END;
    IF v_is_monetized AND v_gross_credited > 0 AND v_agent_eligible THEN
        v_agent_commission := LEAST(v_gross_credited, ROUND(v_gross_credited * v_agent_rate, 2));
    ELSE
        v_agent_commission := 0.00;
    END IF;
    v_earner_net := GREATEST(0.00, ROUND(v_gross_credited - v_agent_commission, 2));
    v_next_bal := ROUND(v_current_bal + v_earner_net, 2);

    -- Platform fee & affiliate pool basis (computed from gross_credited so agent cut never shrinks 1.8% pool)
    IF v_gross_credited > 0 AND v_earn_rate > 0 THEN
        v_effective_cpi := ROUND(v_raw_cpi * (v_gross_credited / v_earn_rate), 2);
        v_platform_fee := GREATEST(0.00, ROUND(v_effective_cpi - v_gross_credited, 2));
    ELSE
        v_effective_cpi := 0.00;
        v_platform_fee := 0.00;
    END IF;

    -- MAM #3: Fix ad_impressions.view_count double-count race.
    -- When v_skip_progress = TRUE (/api/seen already buffered +1 in Redis), insert
    -- initial view_count = 0 & today_view_count = 0 (and do NOT force GREATEST(1, ...)
    -- on conflict) so the flush worker's +1 lands at exactly 1 (never 2).
    INSERT INTO public.ad_impressions (
        ad_id, user_email, view_count, today_view_count, last_viewed_at,
        last_earned_at, earned_count, today_earned_count
    )
    VALUES (
        p_ad_id,
        v_email_lower,
        CASE WHEN v_skip_progress THEN 0 ELSE 1 END,
        CASE WHEN v_skip_progress THEN 0 ELSE 1 END,
        now(),
        now(),
        1,
        1
    )
    ON CONFLICT (ad_id, user_email) DO UPDATE SET
        view_count = CASE
            WHEN v_skip_progress THEN COALESCE(public.ad_impressions.view_count, 0)
            ELSE COALESCE(public.ad_impressions.view_count, 0) + 1
        END,
        today_view_count = CASE
            WHEN v_skip_progress THEN COALESCE(public.ad_impressions.today_view_count, 0)
            WHEN public.ad_impressions.last_viewed_at IS NOT NULL
                 AND (public.ad_impressions.last_viewed_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN COALESCE(public.ad_impressions.today_view_count, 0) + 1
            ELSE 1
        END,
        last_viewed_at = CASE
            WHEN v_skip_progress THEN COALESCE(public.ad_impressions.last_viewed_at, now())
            ELSE now()
        END,
        last_earned_at = now(),
        earned_count = GREATEST(COALESCE(public.ad_impressions.earned_count, 0), v_effective_earned_count) + 1,
        today_earned_count = CASE
            WHEN v_effective_last_earned_at IS NOT NULL
                 AND (v_effective_last_earned_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN v_effective_today_earns + 1
            ELSE 1
        END;

    -- Rec #28: Atomic O(1) cohort counter maintenance (uses v_cohort_cap for non-saved parity).
    IF NOT v_skip_progress AND v_cohort_cap > 1 AND v_counter_locked THEN
        IF v_is_exhausted THEN
            UPDATE public.ad_cohort_counters
            SET enrolled_count = 0,
                reserved_slots = 0,
                effective_cap = v_cohort_cap,
                broadening_stage = CASE
                    WHEN v_hold_strict_targeting THEN v_broadening_stage
                    ELSE GREATEST(broadening_stage, v_broadening_stage)
                END,
                updated_at = now()
            WHERE ad_id = p_ad_id;
        ELSIF v_is_fresh_enrollment THEN
            UPDATE public.ad_cohort_counters
            SET enrolled_count = enrolled_count + 1,
                reserved_slots = reserved_slots + GREATEST(0, v_cohort_cap - 1),
                updated_at = now()
            WHERE ad_id = p_ad_id
              AND effective_cap = v_cohort_cap;
        ELSIF v_cc_effective_cap = v_cohort_cap AND COALESCE(v_existing_views, 0) < v_cohort_cap THEN
            IF (COALESCE(v_existing_views, 0) + 1) >= v_cohort_cap THEN
                UPDATE public.ad_cohort_counters
                SET enrolled_count = GREATEST(0, enrolled_count - 1),
                    reserved_slots = GREATEST(0, reserved_slots - 1),
                    updated_at = now()
                WHERE ad_id = p_ad_id;
            ELSE
                UPDATE public.ad_cohort_counters
                SET reserved_slots = GREATEST(0, reserved_slots - 1),
                    updated_at = now()
                WHERE ad_id = p_ad_id;
            END IF;
        END IF;
    END IF;

    v_next_monetized_bool := (NOT v_has_cancelled AND (v_is_monetized OR v_next_clicks >= 500));
    v_next_monetized := CASE WHEN v_next_monetized_bool THEN 'true' ELSE 'false' END;

    -- Updates strictly the claimant's own row (never any agent or affiliate row)
    UPDATE public.users
    SET
        balance = v_next_bal,
        monetization_clicks = v_next_clicks,
        atw_tier = v_next_tier,
        monetized = v_next_monetized,
        monetized_at = CASE WHEN v_next_monetized_bool THEN COALESCE(monetized_at, now()) ELSE monetized_at END,
        last_active_at = now()
    WHERE id = v_user_id;

    -- MANDATORY statement + balanced double-entry ledger writes (Rec #5 & MAM #3 — ZERO silent swallows)
    IF v_gross_credited > 0 THEN
        IF to_regclass('public.payments') IS NULL THEN
            RAISE EXCEPTION 'Cannot credit user earning: public.payments statement table is missing.'
                USING ERRCODE = '42P01';
        END IF;

        v_tx_ref := 'earn_' || replace(gen_random_uuid()::text, '-', '');
        IF v_agent_commission > 0 THEN
            v_comm_tx_ref := v_tx_ref || '_agent_comm';
        END IF;

        v_description := 'Earned from ' || v_brand_name || ' (' || v_category_label || ' • ' || v_source_label || ')';
        v_earning_meta := jsonb_build_object(
            'ad_id', p_ad_id::TEXT,
            'transaction_id', v_tx_ref,
            'brand_name', v_brand_name,
            'advertiser_email', lower(trim(COALESCE(v_ad_owner_email, ''))),
            'ad_category', v_category_key,
            'ad_category_label', v_category_label,
            'is_bidded', v_is_bidded,
            'is_poll', v_is_poll,
            'earning_source', v_source_kind,
            'earning_source_label', v_source_label,
            'raw_cpi', v_raw_cpi,
            'bonus_seconds', v_bonus_seconds,
            'focus_duration_seconds', 20 + v_bonus_seconds,
            'attention_share', ROUND(v_attention_share, 4),
            'gross_amount', v_gross_credited,
            'net_amount', v_earner_net,
            'platform_fee', v_platform_fee,
            'agent_commission_deducted', v_agent_commission,
            'agent_commission_rate', CASE WHEN v_agent_commission > 0 THEN v_agent_rate ELSE 0 END,
            'agent_email', CASE WHEN v_agent_commission > 0 THEN v_agent_email ELSE NULL END,
            'agent_commission_reference', v_comm_tx_ref
        );

        -- 1. Earner net payments row + balanced double-entry ledger pair (exact match: earner_net)
        IF v_earner_net > 0 THEN
            INSERT INTO public.payments (
                user_email, reference, amount, currency, status, type, description, metadata, created_at
            ) VALUES (
                v_email_lower, v_tx_ref, v_earner_net, 'NGN', 'success', 'earning', v_description, v_earning_meta, now()
            )
            ON CONFLICT (reference) DO NOTHING;

            v_earner_net_kobo := ROUND(v_earner_net * 100)::BIGINT;
            PERFORM public.write_double_entry_ledger_pair(
                v_tx_ref,
                v_payer_email,
                v_email_lower,
                v_earner_net_kobo,
                v_owner_user_id,
                v_user_id,
                NULL,
                ROUND(v_next_bal * 100)::BIGINT,
                v_earning_meta || jsonb_build_object('source_type', 'ad_earning')
            );
            v_ledger_written := TRUE;
        END IF;

        -- 2. Agent commission: 64-way sharded credit + referral stats + log + payments row + ledger pair
        IF v_agent_commission > 0 THEN
            IF to_regclass('public.agent_commission_shards') IS NULL THEN
                RAISE EXCEPTION 'Cannot credit agent commission: public.agent_commission_shards table is missing.'
                    USING ERRCODE = '42P01';
            END IF;

            v_agent_sharded := TRUE;
            v_agent_shard := (
                (hashtextextended(v_email_lower || ':' || COALESCE(p_ad_id::TEXT, ''), 0) & 9223372036854775807) % 64
            )::SMALLINT;

            INSERT INTO public.agent_commission_shards (agent_email, shard_id, pending_amount, updated_at)
            VALUES (v_agent_email, v_agent_shard, v_agent_commission, timezone('utc'::text, now()))
            ON CONFLICT (agent_email, shard_id)
            DO UPDATE SET
                pending_amount = ROUND(public.agent_commission_shards.pending_amount + EXCLUDED.pending_amount, 4),
                updated_at = timezone('utc'::text, now());

            UPDATE public.referrals
            SET total_commission_earned = ROUND(COALESCE(total_commission_earned, 0) + v_agent_commission, 2),
                commission_rate = v_agent_rate
            WHERE id = v_ref_id;

            IF to_regclass('public.agent_commission_logs') IS NOT NULL THEN
                INSERT INTO public.agent_commission_logs (
                    agent_email, referee_email, source_type, ad_id, gross_earning, deducted_commission, net_referee_earning, commission_rate
                ) VALUES (
                    v_agent_email, v_email_lower, 'ad_earn', p_ad_id, v_gross_credited, v_agent_commission, v_earner_net, v_agent_rate
                );
            END IF;

            v_comm_meta := jsonb_build_object(
                'ad_id', p_ad_id::TEXT,
                'parent_earning_reference', v_tx_ref,
                'referee_email', v_email_lower,
                'gross_earning', v_gross_credited,
                'net_referee_earning', v_earner_net,
                'commission_amount', v_agent_commission,
                'commission_rate', v_agent_rate,
                'sharded', TRUE
            );

            INSERT INTO public.payments (
                user_email, reference, amount, currency, status, type, description, metadata, created_at
            ) VALUES (
                v_agent_email, v_comm_tx_ref, v_agent_commission, 'NGN', 'success', 'agent_commission',
                'Agent commission from ad earning', v_comm_meta, now()
            )
            ON CONFLICT (reference) DO NOTHING;

            v_agent_comm_kobo := ROUND(v_agent_commission * 100)::BIGINT;
            PERFORM public.write_double_entry_ledger_pair(
                v_comm_tx_ref,
                v_payer_email,
                v_agent_email,
                v_agent_comm_kobo,
                v_owner_user_id,
                v_agent_user_id,
                NULL,
                NULL,
                v_comm_meta || jsonb_build_object('source_type', 'agent_commission')
            );
            v_ledger_written := TRUE;
        END IF;
    END IF;

    -- Rec #28: Always write affiliate yield (1.8% of effective CPI) to 64-way affiliate_yield_shards
    IF v_is_monetized AND v_gross_credited > 0 AND v_effective_cpi > 0 THEN
        v_aff_res := public.credit_affiliate_platform_share_atomic(v_effective_cpi, p_ad_id::TEXT, v_email_lower);
        v_affiliate_credited := COALESCE((v_aff_res->>'success')::boolean, FALSE);
    END IF;

    -- MAM #10: Populate public.user_monetization_daily atomically with committed earn claims.
    -- Zero double-count:
    --   - When v_skip_progress = TRUE (/api/seen already buffered +1 view & +20s base in Redis),
    --     only add bonus focus seconds [0..20] and exact earner net payout (matches payments.amount).
    --   - When v_skip_progress = FALSE (direct earn without prior /api/seen),
    --     also record +1 click and +20s mandatory base attention.
    IF v_skip_progress THEN
        IF v_earner_net > 0 OR v_bonus_seconds > 0 THEN
            INSERT INTO public.user_monetization_daily (
                user_email, day_date, time_spent_seconds, clicks_count, cta_clicks_count, amount_earned_ngn, updated_at
            )
            VALUES (
                v_email_lower,
                v_today_utc,
                GREATEST(0, v_bonus_seconds)::BIGINT,
                0,
                0,
                GREATEST(0, v_earner_net)::NUMERIC(18, 4),
                now()
            )
            ON CONFLICT (user_email, day_date) DO UPDATE SET
                time_spent_seconds = public.user_monetization_daily.time_spent_seconds + EXCLUDED.time_spent_seconds,
                amount_earned_ngn = public.user_monetization_daily.amount_earned_ngn + EXCLUDED.amount_earned_ngn,
                updated_at = now();
        END IF;
    ELSE
        INSERT INTO public.user_monetization_daily (
            user_email, day_date, time_spent_seconds, clicks_count, cta_clicks_count, amount_earned_ngn, updated_at
        )
        VALUES (
            v_email_lower,
            v_today_utc,
            (20 + GREATEST(0, v_bonus_seconds))::BIGINT,
            1,
            0,
            GREATEST(0, v_earner_net)::NUMERIC(18, 4),
            now()
        )
        ON CONFLICT (user_email, day_date) DO UPDATE SET
            time_spent_seconds = public.user_monetization_daily.time_spent_seconds + EXCLUDED.time_spent_seconds,
            clicks_count = LEAST(
                2147483647,
                public.user_monetization_daily.clicks_count::BIGINT + EXCLUDED.clicks_count::BIGINT
            )::INTEGER,
            amount_earned_ngn = public.user_monetization_daily.amount_earned_ngn + EXCLUDED.amount_earned_ngn,
            updated_at = now();
    END IF;

    -- ========================================================================
    -- PHASE 3: ASYNC MILESTONE NOTIFICATION PAYLOAD (Rec #28)
    -- ========================================================================
    IF NOT v_skip_progress
       AND NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_monetized_bool
       AND v_next_clicks >= 500
       AND (NOT v_is_monetized OR v_current_clicks < 500 OR v_next_clicks = 500) THEN
        v_notifications_to_emit := v_notifications_to_emit || jsonb_build_array(
            jsonb_build_object(
                'type', 'monetization_unlocked',
                'title', 'Monetization Unlocked! Welcome to ATW1',
                'message', 'Congratulations! You have reached 500 clicks and unlocked monetization (ATW1, ₦30,000 balance cap). Start earning on ads now, and remember to withdraw promptly.',
                'dedup_lookback_days', 7
            )
        );
    END IF;

    IF NOT v_skip_progress
       AND NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_level >= 2
       AND v_next_level > v_old_level THEN
        v_notifications_to_emit := v_notifications_to_emit || jsonb_build_array(
            jsonb_build_object(
                'type', 'atw_upgraded',
                'title', 'ATW Level Upgraded to ' || v_next_tier,
                'message', 'Congratulations! Your ATW level has increased to ' || v_next_tier ||
                ', raising your new balance cap to ₦' || trim(to_char(v_next_level * 30000, '999,999,990')) ||
                '. Please withdraw your earnings promptly so you don''t hit your limit.',
                'dedup_lookback_days', 180
            )
        );
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'code', 'CLAIMED',
        'new_balance', v_next_bal,
        'credited', v_earner_net,
        'net_credited', v_earner_net,
        'earner_net_amount', v_earner_net,
        'gross_credited', v_gross_credited,
        'platform_fee', v_platform_fee,
        'agent_commission_applied', TRUE,
        'agent_commission_amount', v_agent_commission,
        'agent_commission_rate', CASE WHEN v_agent_commission > 0 THEN v_agent_rate ELSE 0 END,
        'agent_email', CASE WHEN v_agent_commission > 0 THEN v_agent_email ELSE NULL END,
        'agent_commission_reference', v_comm_tx_ref,
        'agent_commission_sharded', v_agent_sharded,
        'raw_cpi', v_raw_cpi,
        'raw_earn_rate', v_earn_rate,
        'bonus_seconds', v_bonus_seconds,
        'attention_share', ROUND(v_attention_share, 4),
        'affiliate_credited', v_affiliate_credited,
        'ledger_entries_written', v_ledger_written,
        'is_exempt', v_is_exempt,
        'is_capped', v_is_capped,
        'holding_cap', v_holding_cap,
        'clicks', v_next_clicks,
        'atw_tier', v_next_tier,
        'atw_level', v_next_level,
        'prev_atw_tier', v_current_tier,
        'prev_monetized', v_is_monetized,
        'is_monetized', v_next_monetized_bool,
        'monetized', v_next_monetized_bool,
        'has_cancelled_monetization', v_has_cancelled,
        'attention_worth_score', v_attention_score,
        'monetization_notified', v_monetization_notified,
        'atw_notified', v_atw_notified,
        'notifications_to_emit', v_notifications_to_emit,
        'is_exhausted', v_is_exhausted,
        'from_completed_ads', v_from_completed_ads,
        'progress_skipped', v_skip_progress,
        'last_earned_at', now(),
        'earned_count', v_effective_earned_count + 1,
        'views_used', CASE WHEN v_skip_progress THEN GREATEST(1, COALESCE(v_existing_views, 1)) ELSE COALESCE(v_existing_views, 0) + 1 END,
        'today_views_used', CASE WHEN v_skip_progress THEN GREATEST(1, COALESCE(v_existing_today_views, 1)) ELSE COALESCE(v_existing_today_views, 0) + 1 END,
        'max_views', v_effective_cap,
        'effective_user_cap', v_effective_cap,
        'daily_user_cap', v_daily_user_cap,
        'min_spacing_ms', v_min_spacing_ms,
        'is_rollover', v_is_rollover,
        'broadening_stage', v_broadening_stage,
        'transaction_reference', v_tx_ref,
        'earning_metadata', v_earning_meta
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Campaign or account busy, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

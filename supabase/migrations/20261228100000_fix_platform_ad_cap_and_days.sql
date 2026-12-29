-- ==============================================================================
-- Migration: 20261228100000_fix_platform_ad_cap_and_days.sql
-- Purpose:
--   1. Remove hardcoded baseUserCap = 10 for unpaid admin/platform posts in
--      public.get_campaign_rollover_state so the configured user_frequency_cap
--      (1..5,000,000) is enforced consistently across SQL, Web, and Edge.
--   2. Raise campaign_days ceiling in public.get_campaign_rollover_state from
--      90 to 365 days so admin direct posts / edited campaigns (1..365 days)
--      do not expire silently at 90 days. Paid advertiser creation/boost flows
--      continue enforcing MAX_AD_DURATION_DAYS = 90 at the application layer.
--
--   Preserves the exact signature, return columns, STABLE attribute, and
--   rollover behavior from 20261115000000_increase_frequency_cap_limit.sql.
--   Also adds SET search_path = public, pg_temp for hygiene.
--
--   LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.get_campaign_rollover_state(
    p_created_at TIMESTAMPTZ,
    p_approved_at TIMESTAMPTZ,
    p_scheduled_start_at TIMESTAMPTZ,
    p_scheduled_end_at TIMESTAMPTZ,
    p_campaign_days INT,
    p_impressions INT,
    p_impression_count INT,
    p_cost_per_impression NUMERIC,
    p_is_admin_post BOOLEAN,
    p_user_frequency_cap INT,
    p_now TIMESTAMPTZ DEFAULT now()
)
RETURNS TABLE (
    is_platform_post BOOLEAN,
    is_scheduled_future BOOLEAN,
    duration_ratio NUMERIC,
    impression_ratio NUMERIC,
    broadening_stage SMALLINT,
    is_rollover BOOLEAN,
    effective_user_cap INT,
    is_expired_platform BOOLEAN,
    effective_start_at TIMESTAMPTZ,
    effective_end_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_is_platform BOOLEAN;
    v_base_launch TIMESTAMPTZ;
    v_start_at TIMESTAMPTZ;
    v_is_future BOOLEAN;
    v_days INT;
    v_end_at TIMESTAMPTZ;
    v_dur_sec NUMERIC;
    v_elap_sec NUMERIC;
    v_dur_ratio NUMERIC;
    v_imp_ratio NUMERIC;
    v_stage SMALLINT := 0;
    v_rollover BOOLEAN := FALSE;
    v_base_cap INT;
    v_cap_expansion INT := 0;
    v_exp_plat BOOLEAN := FALSE;
    v_target_imps INT := GREATEST(0, COALESCE(p_impressions, 0));
    v_deliv_imps INT := GREATEST(0, COALESCE(p_impression_count, 0));
BEGIN
    v_is_platform := (
        COALESCE(p_is_admin_post, FALSE)
        OR COALESCE(p_cost_per_impression, 0) <= 0
        OR v_target_imps <= 0
    );

    v_base_launch := COALESCE(p_approved_at, p_created_at, p_now);
    v_start_at := CASE
        WHEN p_scheduled_start_at IS NOT NULL THEN GREATEST(v_base_launch, p_scheduled_start_at)
        ELSE v_base_launch
    END;
    v_is_future := (p_scheduled_start_at IS NOT NULL AND p_scheduled_start_at > p_now);

    v_days := GREATEST(1, LEAST(365, COALESCE(p_campaign_days, 1)));
    v_end_at := CASE
        WHEN p_scheduled_end_at IS NOT NULL AND p_scheduled_end_at > v_start_at THEN p_scheduled_end_at
        ELSE v_start_at + make_interval(days => v_days)
    END;

    v_dur_sec := GREATEST(3600.0, EXTRACT(EPOCH FROM (v_end_at - v_start_at)));
    v_elap_sec := CASE WHEN v_is_future THEN 0.0 ELSE GREATEST(0.0, EXTRACT(EPOCH FROM (p_now - v_start_at))) END;
    v_dur_ratio := v_elap_sec / v_dur_sec;

    v_base_cap := GREATEST(1, LEAST(5000000, COALESCE(p_user_frequency_cap, 1)));

    IF v_is_platform THEN
        v_imp_ratio := 1.0;
        v_stage := 0;
        v_rollover := FALSE;
        v_cap_expansion := 0;
        v_exp_plat := (NOT v_is_future AND p_now >= v_end_at);
    ELSE
        v_imp_ratio := LEAST(1.0, v_deliv_imps::NUMERIC / GREATEST(1, v_target_imps)::NUMERIC);

        IF NOT v_is_future AND v_dur_ratio >= 1.0 AND v_deliv_imps < v_target_imps THEN
            v_stage := 2;
            v_rollover := TRUE;
            IF v_imp_ratio < 0.50 THEN
                v_cap_expansion := 2;
            ELSIF v_imp_ratio < 0.85 THEN
                v_cap_expansion := 1;
            END IF;
        ELSIF NOT v_is_future AND v_dur_ratio >= 0.8 AND v_imp_ratio < 0.8 THEN
            v_stage := 1;
            v_rollover := FALSE;
            IF v_imp_ratio < 0.65 THEN
                v_cap_expansion := 1;
            END IF;
        ELSE
            v_stage := 0;
            v_rollover := FALSE;
            v_cap_expansion := 0;
        END IF;
    END IF;

    RETURN QUERY SELECT
        v_is_platform,
        v_is_future,
        v_dur_ratio,
        v_imp_ratio,
        v_stage,
        v_rollover,
        LEAST(5000000, v_base_cap + v_cap_expansion)::INT,
        v_exp_plat,
        v_start_at,
        v_end_at;
END;
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;

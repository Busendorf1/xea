-- ==============================================================================
-- MIGRATION: 20261129040000_creators_85_15_split_fraud_and_p2p_atomic.sql
-- Purpose:
--   1. Add `fraud_intercepted_count BIGINT NOT NULL DEFAULT 0` across ad tables
--      (`adds`, `addsactive`, `completed_ads`, `addscompleted`, and `ads` if present)
--      + `increment_ad_fraud_intercepted_atomic(p_ad_id UUID, p_delta BIGINT DEFAULT 1)` RPC
--      + preserve `fraud_intercepted_count` in `archive_completed_ad`.
--   2. Update `claim_ad_earning_atomic` to the 85/15 revenue split:
--      85% max earner share (`0.85` cap), 51% base fallback (`0.51`), 15 NGN floor fallback.
--   3. Update `credit_affiliate_platform_share_atomic` & `flush_affiliate_yield_shards_atomic`
--      to 10% of the 15% platform fee (`0.015` = 1.5% of CPI) with 4-decimal `ROUND(..., 4)`
--      precision so small slices (e.g. ₦15 * 0.015 / 2 = 0.1125) are never truncated to 0.
--   4. Create single-transaction `execute_p2p_transfer_atomic(...)` RPC with canonical
--      `ORDER BY id ASC FOR UPDATE` row locking, `wallet_atomic_ops` idempotency,
--      negative balance & 20% limit guards, atomic debit/credit, and dual ledger +
--      notification inserts in one ACID commit.
--   5. Update `initiate_atomic_withdrawal` minimum default to ₦100 (`100.00`, with `$1` =
--      `1500.00` NGN for non-NG accounts) and update `get_industry_attention_prices()` to
--      replace `religion` with `creators_and_artist` and set the new NGN floor rates.
--
-- Self-contained & Idempotent: Safe to run multiple times.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ==============================================================================
-- SECTION 1: FRAUD INTERCEPTED TELEMETRY COLUMN & ATOMIC INCREMENT RPC
-- ==============================================================================

ALTER TABLE IF EXISTS public.adds
    ADD COLUMN IF NOT EXISTS fraud_intercepted_count BIGINT NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.addsactive
    ADD COLUMN IF NOT EXISTS fraud_intercepted_count BIGINT NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.completed_ads
    ADD COLUMN IF NOT EXISTS fraud_intercepted_count BIGINT NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.addscompleted
    ADD COLUMN IF NOT EXISTS fraud_intercepted_count BIGINT NOT NULL DEFAULT 0;

DO $$
BEGIN
    IF to_regclass('public.ads') IS NOT NULL THEN
        EXECUTE 'ALTER TABLE public.ads ADD COLUMN IF NOT EXISTS fraud_intercepted_count BIGINT NOT NULL DEFAULT 0';
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.increment_ad_fraud_intercepted_atomic(
    p_ad_id UUID,
    p_delta BIGINT DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_delta BIGINT := GREATEST(1, COALESCE(p_delta, 1));
    v_count BIGINT := 0;
    v_tmp BIGINT;
    v_updated BOOLEAN := FALSE;
BEGIN
    IF p_ad_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'p_ad_id is required');
    END IF;

    IF to_regclass('public.addsactive') IS NOT NULL THEN
        UPDATE public.addsactive
        SET fraud_intercepted_count = COALESCE(fraud_intercepted_count, 0) + v_delta
        WHERE id = p_ad_id
        RETURNING fraud_intercepted_count INTO v_tmp;
        IF FOUND THEN
            v_updated := TRUE;
            v_count := GREATEST(v_count, COALESCE(v_tmp, 0));
        END IF;
    END IF;

    IF to_regclass('public.adds') IS NOT NULL THEN
        UPDATE public.adds
        SET fraud_intercepted_count = COALESCE(fraud_intercepted_count, 0) + v_delta
        WHERE id = p_ad_id
        RETURNING fraud_intercepted_count INTO v_tmp;
        IF FOUND THEN
            v_updated := TRUE;
            v_count := GREATEST(v_count, COALESCE(v_tmp, 0));
        END IF;
    END IF;

    IF to_regclass('public.completed_ads') IS NOT NULL THEN
        UPDATE public.completed_ads
        SET fraud_intercepted_count = COALESCE(fraud_intercepted_count, 0) + v_delta
        WHERE id = p_ad_id
        RETURNING fraud_intercepted_count INTO v_tmp;
        IF FOUND THEN
            v_updated := TRUE;
            v_count := GREATEST(v_count, COALESCE(v_tmp, 0));
        END IF;
    END IF;

    IF to_regclass('public.addscompleted') IS NOT NULL THEN
        UPDATE public.addscompleted
        SET fraud_intercepted_count = COALESCE(fraud_intercepted_count, 0) + v_delta
        WHERE id = p_ad_id
        RETURNING fraud_intercepted_count INTO v_tmp;
        IF FOUND THEN
            v_updated := TRUE;
            v_count := GREATEST(v_count, COALESCE(v_tmp, 0));
        END IF;
    END IF;

    IF to_regclass('public.ads') IS NOT NULL THEN
        EXECUTE 'UPDATE public.ads SET fraud_intercepted_count = COALESCE(fraud_intercepted_count, 0) + $1 WHERE id = $2 RETURNING fraud_intercepted_count'
        INTO v_tmp
        USING v_delta, p_ad_id;
        IF v_tmp IS NOT NULL THEN
            v_updated := TRUE;
            v_count := GREATEST(v_count, v_tmp);
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'success', v_updated,
        'ad_id', p_ad_id,
        'delta', v_delta,
        'fraud_intercepted_count', v_count
    );
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_fraud_intercepted_atomic(UUID, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_fraud_intercepted_atomic(UUID, BIGINT) TO service_role;

CREATE OR REPLACE FUNCTION public.archive_completed_ad(p_ad_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_common_cols TEXT;
BEGIN
    IF to_regclass('public.completed_ads') IS NOT NULL THEN
        INSERT INTO public.completed_ads (
            id, ad_type, industry, interest, lifestyle, behavior, personality, age_range,
            targeting_all, impressions, country, state, province, gender, employment_status,
            ad_media_type, ad_content, ad_media_url, ad_action_buttons, action_phone,
            action_whatsapp, action_website, action_email, cost_per_impression, total_cost,
            created_at, completed_at, user_id, user_email, impression_count, fraud_intercepted_count
        )
        SELECT
            id, ad_type, industry, interest, lifestyle, behavior, personality, age_range,
            targeting_all, impressions, country, state, province, gender, employment_status,
            ad_media_type, ad_content, ad_media, ad_action_buttons, action_phone,
            action_whatsapp, action_website, action_email, cost_per_impression, total_cost,
            created_at, COALESCE(completed_at, timezone('utc'::text, now())), user_id, user_email,
            COALESCE(impression_count, 0), COALESCE(fraud_intercepted_count, 0)
        FROM public.addsactive
        WHERE id = p_ad_id
        ON CONFLICT (id) DO UPDATE SET
            completed_at = COALESCE(EXCLUDED.completed_at, timezone('utc'::text, now())),
            impression_count = GREATEST(COALESCE(public.completed_ads.impression_count, 0), COALESCE(EXCLUDED.impression_count, 0)),
            fraud_intercepted_count = GREATEST(COALESCE(public.completed_ads.fraud_intercepted_count, 0), COALESCE(EXCLUDED.fraud_intercepted_count, 0));
    END IF;

    IF to_regclass('public.addscompleted') IS NOT NULL THEN
        SELECT string_agg(quote_ident(c1.column_name), ', ' ORDER BY c1.ordinal_position)
        INTO v_common_cols
        FROM information_schema.columns c1
        JOIN information_schema.columns c2
          ON c1.table_schema = c2.table_schema
         AND c1.column_name = c2.column_name
        WHERE c1.table_schema = 'public'
          AND c1.table_name = 'addscompleted'
          AND c2.table_name = 'addsactive';

        IF v_common_cols IS NOT NULL AND v_common_cols <> '' THEN
            EXECUTE format(
                'INSERT INTO public.addscompleted (%s) SELECT %s FROM public.addsactive WHERE id = $1 ' ||
                'ON CONFLICT (id) DO UPDATE SET ' ||
                'completed_at = COALESCE(EXCLUDED.completed_at, timezone(''utc''::text, now())), ' ||
                'impression_count = GREATEST(COALESCE(public.addscompleted.impression_count, 0), COALESCE(EXCLUDED.impression_count, 0)), ' ||
                'fraud_intercepted_count = GREATEST(COALESCE(public.addscompleted.fraud_intercepted_count, 0), COALESCE(EXCLUDED.fraud_intercepted_count, 0))',
                v_common_cols,
                v_common_cols
            ) USING p_ad_id;
        END IF;
    END IF;

    IF to_regclass('public.bidded_ads') IS NOT NULL THEN
        DELETE FROM public.bidded_ads WHERE ad_id = p_ad_id;
    END IF;

    DELETE FROM public.addsactive WHERE id = p_ad_id;
END;
$$;

REVOKE ALL ON FUNCTION public.archive_completed_ad(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.archive_completed_ad(UUID) TO service_role;

-- ==============================================================================
-- SECTION 2: 1.5% AFFILIATE POOL (10% OF 15% FEE) WITH 4-DECIMAL ROUNDING
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.credit_affiliate_platform_share_atomic(
    p_raw_cpi NUMERIC,
    p_ad_id TEXT DEFAULT NULL,
    p_earner_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_cpi NUMERIC(15,4);
    v_aff_emails TEXT[];
    v_aff_count INT;
    v_per_aff_cut NUMERIC(15,4);
    v_email TEXT;
    v_lock_key BIGINT;
    v_shard_id INT;
    v_credited_count INT := 0;
    v_sharded_count INT := 0;
BEGIN
    v_cpi := COALESCE(p_raw_cpi, 0);
    IF v_cpi <= 0 THEN
        RETURN jsonb_build_object('success', true, 'credited', 0, 'per_affiliate_cut', 0);
    END IF;

    -- Read ONLY tiny O(1) platform_affiliates roster (never scans public.users)
    SELECT ARRAY_AGG(pa.email ORDER BY pa.email)
    INTO v_aff_emails
    FROM public.platform_affiliates pa
    WHERE pa.is_active = TRUE
      AND NOT EXISTS (
          SELECT 1 FROM public.deactivated_users du
          WHERE LOWER(du.email) = pa.email
      );

    v_aff_count := COALESCE(array_length(v_aff_emails, 1), 0);
    IF v_aff_count = 0 THEN
        RETURN jsonb_build_object('success', true, 'credited', 0, 'affiliate_count', 0, 'per_affiliate_cut', 0);
    END IF;

    -- 10% of the 15% platform fee = 1.5% (0.015) of raw CPI divided across all active affiliates.
    -- Uses ROUND(..., 4) so small slices (e.g. ₦15 * 0.015 / 2 = 0.1125) are never truncated to 0.
    v_per_aff_cut := ROUND((v_cpi * 0.015) / v_aff_count, 4);
    IF v_per_aff_cut <= 0 THEN
        RETURN jsonb_build_object('success', true, 'credited', 0, 'affiliate_count', v_aff_count, 'per_affiliate_cut', 0);
    END IF;

    FOREACH v_email IN ARRAY v_aff_emails LOOP
        v_lock_key := hashtext('aff_bal:' || v_email)::BIGINT;
        IF pg_try_advisory_xact_lock(v_lock_key) THEN
            UPDATE public.users
            SET balance = ROUND(COALESCE(balance, 0) + v_per_aff_cut, 4),
                affiliate_earned_total = ROUND(COALESCE(affiliate_earned_total, 0) + v_per_aff_cut, 4),
                monetized = 'true'
            WHERE LOWER(email) = v_email;
            IF FOUND THEN
                v_credited_count := v_credited_count + 1;
            END IF;
        ELSE
            IF to_regclass('public.affiliate_yield_shards') IS NOT NULL THEN
                v_shard_id := (ABS(hashtext(COALESCE(p_earner_email, '') || ':' || COALESCE(p_ad_id, '') || ':' || clock_timestamp()::TEXT)) % 64);
                INSERT INTO public.affiliate_yield_shards (affiliate_email, shard_id, pending_amount, updated_at)
                VALUES (v_email, v_shard_id, v_per_aff_cut, NOW())
                ON CONFLICT (affiliate_email, shard_id)
                DO UPDATE SET
                    pending_amount = ROUND(public.affiliate_yield_shards.pending_amount + EXCLUDED.pending_amount, 4),
                    updated_at = NOW();
                v_sharded_count := v_sharded_count + 1;
            END IF;
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'success', true,
        'affiliate_count', v_aff_count,
        'total_pool_share_pct', 1.5,
        'platform_fee_share_pct', 10,
        'per_affiliate_cut', v_per_aff_cut,
        'credited_direct', v_credited_count,
        'credited_sharded', v_sharded_count
    );
END;
$$;

REVOKE ALL ON FUNCTION public.credit_affiliate_platform_share_atomic(NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.credit_affiliate_platform_share_atomic(NUMERIC, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.flush_affiliate_yield_shards_atomic(
    p_target_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_aff RECORD;
    v_drained NUMERIC(14,4);
    v_flushed_count INT := 0;
BEGIN
    IF to_regclass('public.affiliate_yield_shards') IS NULL THEN
        RETURN jsonb_build_object('success', true, 'flushed', 0);
    END IF;

    FOR v_aff IN
        SELECT DISTINCT affiliate_email
        FROM public.affiliate_yield_shards
        WHERE pending_amount > 0
          AND (p_target_email IS NULL OR affiliate_email = lower(trim(p_target_email)))
    LOOP
        IF pg_try_advisory_xact_lock(hashtext('aff_yield_' || v_aff.affiliate_email)) THEN
            WITH drained AS (
                UPDATE public.affiliate_yield_shards
                SET pending_amount = 0,
                    updated_at = now()
                WHERE affiliate_email = v_aff.affiliate_email
                  AND pending_amount > 0
                RETURNING pending_amount
            )
            SELECT ROUND(COALESCE(SUM(pending_amount), 0), 4)
            INTO v_drained
            FROM drained;

            IF v_drained > 0 THEN
                UPDATE public.users
                SET balance = ROUND(COALESCE(balance, 0) + v_drained, 4),
                    affiliate_earned_total = ROUND(COALESCE(affiliate_earned_total, 0) + v_drained, 4),
                    monetized = 'true'
                WHERE lower(trim(email)) = v_aff.affiliate_email;
                v_flushed_count := v_flushed_count + 1;
            END IF;
        END IF;
    END LOOP;

    RETURN jsonb_build_object('success', true, 'flushed', v_flushed_count);
END;
$$;

REVOKE ALL ON FUNCTION public.flush_affiliate_yield_shards_atomic(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flush_affiliate_yield_shards_atomic(TEXT) TO service_role;

-- ==============================================================================
-- SECTION 3: 85/15 SPLIT IN claim_ad_earning_atomic (0.85 CAP, 0.51 FALLBACK)
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.claim_ad_earning_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_expected_rate NUMERIC DEFAULT NULL,
    p_device_id TEXT DEFAULT NULL,
    p_skip_ad_counter BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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
    v_ref_downloads INT;
    v_is_affiliate BOOLEAN;
    v_is_career BOOLEAN;
    v_has_cancelled BOOLEAN;
    v_suspended_until TIMESTAMPTZ;
    v_is_exempt BOOLEAN := FALSE;
    v_is_monetized BOOLEAN := FALSE;

    v_raw_cpi NUMERIC(12,2);
    v_user_freq_cap INT;
    v_impressions_target INT;
    v_impressions_count INT;
    v_ad_completed BOOLEAN;
    v_ad_paused BOOLEAN;
    v_ad_is_admin BOOLEAN;
    v_ad_created_at TIMESTAMPTZ;
    v_ad_approved_at TIMESTAMPTZ;
    v_sched_start TIMESTAMPTZ;
    v_sched_end TIMESTAMPTZ;
    v_campaign_days INT;

    v_is_platform BOOLEAN := FALSE;
    v_is_future BOOLEAN := FALSE;
    v_dur_ratio NUMERIC := 0;
    v_imp_ratio NUMERIC := 0;
    v_broadening_stage SMALLINT := 0;
    v_is_rollover BOOLEAN := FALSE;
    v_effective_cap INT := 1;
    v_is_expired_platform BOOLEAN := FALSE;
    v_eff_start TIMESTAMPTZ;
    v_eff_end TIMESTAMPTZ;

    v_existing_views INT := NULL;
    v_next_clicks INT;
    v_next_level INT;
    v_next_tier TEXT;
    v_holding_cap NUMERIC(12,2);
    v_earn_rate NUMERIC(12,2) := 0.00;
    v_next_bal NUMERIC(12,2);
    v_net_credited NUMERIC(12,2) := 0.00;
    v_is_capped BOOLEAN := FALSE;
    v_effective_cpi NUMERIC(12,2) := 0.00;
    v_affiliate_credited BOOLEAN := FALSE;
    v_next_monetized TEXT;
    v_next_monetized_bool BOOLEAN := FALSE;
    v_monetization_notified BOOLEAN := FALSE;
    v_atw_notified BOOLEAN := FALSE;
    v_inserted_rows INT := 0;
    v_updated_ad RECORD;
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
        id,
        COALESCE(balance, 0),
        COALESCE(monetization_clicks, 0),
        COALESCE(attention_worth_score, 0.1000),
        COALESCE(atw_tier, 'ATW1'),
        lower(COALESCE(monetized::TEXT, 'false')),
        COALESCE(referral_downloads_count, 0),
        COALESCE(is_affiliate, FALSE),
        COALESCE(is_career, FALSE),
        COALESCE(has_cancelled_monetization, FALSE),
        suspended_until
    INTO
        v_user_id,
        v_current_bal,
        v_current_clicks,
        v_attention_score,
        v_current_tier,
        v_monetized_val,
        v_ref_downloads,
        v_is_affiliate,
        v_is_career,
        v_has_cancelled,
        v_suspended_until
    FROM public.users
    WHERE lower(email) = v_email_lower
    ORDER BY created_at ASC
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
            'error', 'Account is currently suspended.',
            'suspended_until', v_suspended_until
        );
    END IF;

    v_is_exempt := (
        v_is_affiliate
        OR v_is_career
        OR v_email_lower IN ('nonsom019@gmail.com', 'nonsom2023@gmail.com', 'admin@paayh.com', 'support@paayh.com')
    );

    v_is_monetized := (
        NOT v_has_cancelled
        AND (
            v_monetized_val IN ('true', 'yes', '1', 't')
            OR v_current_clicks >= 500
            OR v_ref_downloads >= 12
            OR v_is_exempt
        )
    );
    v_old_level := public.compute_atw_level(v_current_clicks, v_attention_score, v_current_tier);

    SELECT
        cost_per_impression,
        COALESCE(user_frequency_cap, 1),
        COALESCE(impressions, 0),
        COALESCE(impression_count, 0),
        (completed_at IS NOT NULL),
        COALESCE(is_paused, FALSE),
        COALESCE(is_admin_post, FALSE),
        created_at,
        approved_at,
        scheduled_start_at,
        scheduled_end_at,
        COALESCE(campaign_days, 1)
    INTO
        v_raw_cpi,
        v_user_freq_cap,
        v_impressions_target,
        v_impressions_count,
        v_ad_completed,
        v_ad_paused,
        v_ad_is_admin,
        v_ad_created_at,
        v_ad_approved_at,
        v_sched_start,
        v_sched_end,
        v_campaign_days
    FROM public.addsactive
    WHERE id = p_ad_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CAMPAIGN_NOT_FOUND',
            'error', 'Ad campaign is not active or does not exist.'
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

    IF v_ad_completed
       OR v_ad_paused
       OR v_is_future
       OR v_is_expired_platform
       OR (v_impressions_target > 0 AND v_impressions_count >= v_impressions_target) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CAMPAIGN_COMPLETED',
            'error', 'Campaign has finished, is paused, or is outside its active schedule.'
        );
    END IF;

    SELECT COALESCE(view_count, 0)
    INTO v_existing_views
    FROM public.ad_impressions
    WHERE ad_id = p_ad_id
      AND lower(user_email) = v_email_lower
    FOR UPDATE;

    IF FOUND AND v_existing_views >= v_effective_cap THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'FREQUENCY_CAP_REACHED',
            'error', 'Frequency cap reached for this campaign.',
            'views', v_existing_views,
            'views_used', v_existing_views,
            'cap', v_effective_cap,
            'max_views', v_effective_cap,
            'is_rollover', v_is_rollover,
            'broadening_stage', v_broadening_stage
        );
    END IF;

    -- Atomically guard and claim campaign budget BEFORE mutating ad_impressions or user balance
    IF NOT COALESCE(p_skip_ad_counter, FALSE) THEN
        UPDATE public.addsactive
        SET
            impression_count = COALESCE(impression_count, 0) + 1,
            is_rollover = v_is_rollover,
            broadening_stage = GREATEST(COALESCE(broadening_stage, 0), v_broadening_stage),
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
    END IF;

    v_next_clicks := v_current_clicks + 1;
    v_next_level := public.compute_atw_level(v_next_clicks, v_attention_score, v_current_tier);
    v_next_tier := CASE WHEN v_is_exempt THEN 'Unlimited' ELSE 'ATW' || v_next_level::TEXT END;
    v_holding_cap := CASE
        WHEN v_is_exempt THEN 999999999.00
        ELSE (v_next_level * 30000.00)::NUMERIC(12,2)
    END;

    -- 85/15 Split: Max 85% earner share (0.51 base at 16s + up to 0.34 focus bonus); 0.51 default fallback
    v_raw_cpi := GREATEST(0.00, COALESCE(v_raw_cpi, 15.00));
    IF NOT v_is_monetized THEN
        v_earn_rate := 0.00;
        v_net_credited := 0.00;
        v_next_bal := v_current_bal;
    ELSE
        IF p_expected_rate IS NOT NULL AND p_expected_rate > 0 THEN
            v_earn_rate := LEAST(
                ROUND((v_raw_cpi * 0.85)::numeric, 2),
                ROUND(p_expected_rate::numeric, 2)
            );
        ELSE
            v_earn_rate := ROUND((v_raw_cpi * 0.51)::numeric, 2);
        END IF;

        IF v_current_bal >= v_holding_cap THEN
            v_is_capped := TRUE;
            v_next_bal := v_current_bal;
            v_net_credited := 0.00;
        ELSE
            v_next_bal := LEAST(v_holding_cap, ROUND((v_current_bal + v_earn_rate)::numeric, 2));
            v_net_credited := GREATEST(0.00, ROUND((v_next_bal - v_current_bal)::numeric, 2));
            v_is_capped := (v_next_bal >= v_holding_cap AND v_net_credited < v_earn_rate);
        END IF;
    END IF;

    IF v_existing_views IS NOT NULL THEN
        UPDATE public.ad_impressions
        SET
            view_count = COALESCE(view_count, 0) + 1,
            today_view_count = CASE
                WHEN last_viewed_at::date = CURRENT_DATE THEN COALESCE(today_view_count, 0) + 1
                ELSE 1
            END,
            last_viewed_at = now()
        WHERE ad_id = p_ad_id AND lower(user_email) = v_email_lower;
    ELSE
        INSERT INTO public.ad_impressions (
            ad_id,
            user_email,
            view_count,
            today_view_count,
            last_viewed_at
        ) VALUES (
            p_ad_id,
            v_email_lower,
            1,
            1,
            now()
        );
    END IF;

    v_next_monetized_bool := (NOT v_has_cancelled AND (v_is_monetized OR v_next_clicks >= 500));
    v_next_monetized := CASE WHEN v_next_monetized_bool THEN 'true' ELSE 'false' END;

    UPDATE public.users
    SET
        balance = v_next_bal,
        monetization_clicks = v_next_clicks,
        atw_tier = v_next_tier,
        monetized = v_next_monetized,
        monetized_at = CASE
            WHEN v_next_monetized_bool THEN COALESCE(monetized_at, now())
            ELSE monetized_at
        END,
        last_active_at = now()
    WHERE id = v_user_id;

    -- Deduplicated monetization unlock notification at 500 clicks
    IF NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_monetized_bool
       AND v_next_clicks >= 500
       AND (NOT v_is_monetized OR v_current_clicks < 500 OR v_next_clicks = 500)
       AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            v_email_lower,
            'Monetization Unlocked! Welcome to ATW1',
            'Congratulations! You have reached 500 clicks and unlocked monetization (ATW1, ₦30,000 balance cap). Start earning on ads now, and remember to withdraw promptly.'
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE lower(n.user_email) = v_email_lower
              AND n.title = 'Monetization Unlocked! Welcome to ATW1'
              AND n.created_at >= now() - INTERVAL '7 days'
        );
        GET DIAGNOSTICS v_inserted_rows = ROW_COUNT;
        v_monetization_notified := (v_inserted_rows > 0);
    END IF;

    -- Deduplicated ATW upgrade notification for ATW2..ATW14
    IF NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_level >= 2
       AND v_next_level > v_old_level
       AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            v_email_lower,
            'ATW Level Upgraded to ' || v_next_tier,
            'Congratulations! Your ATW level has increased to ' || v_next_tier ||
            ', raising your new balance cap to ₦' || trim(to_char(v_next_level * 30000, '999,999,990')) ||
            '. Please withdraw your earnings promptly so you don''t hit your limit.'
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE lower(n.user_email) = v_email_lower
              AND n.title = 'ATW Level Upgraded to ' || v_next_tier
              AND n.created_at >= now() - INTERVAL '180 days'
        );
        GET DIAGNOSTICS v_inserted_rows = ROW_COUNT;
        v_atw_notified := (v_inserted_rows > 0);
    END IF;

    IF v_is_monetized AND v_net_credited > 0 AND v_earn_rate > 0 THEN
        v_effective_cpi := ROUND(v_raw_cpi * (v_net_credited / v_earn_rate), 2);
        IF v_effective_cpi > 0 THEN
            PERFORM public.credit_affiliate_platform_share_atomic(v_effective_cpi, p_ad_id::TEXT, v_email_lower);
            v_affiliate_credited := TRUE;
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'code', 'CLAIMED',
        'new_balance', v_next_bal,
        'credited', v_net_credited,
        'net_credited', v_net_credited,
        'raw_cpi', v_raw_cpi,
        'affiliate_credited', v_affiliate_credited,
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
        'views_used', COALESCE(v_existing_views, 0) + 1,
        'max_views', v_effective_cap,
        'effective_user_cap', v_effective_cap,
        'is_rollover', v_is_rollover,
        'broadening_stage', v_broadening_stage
    );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN) TO service_role;

-- ==============================================================================
-- SECTION 4: SINGLE-TRANSACTION ATOMIC P2P TRANSFER RPC
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.wallet_atomic_ops (
    id BIGSERIAL PRIMARY KEY,
    op_reference TEXT NOT NULL,
    idempotency_key TEXT,
    op_type TEXT NOT NULL,
    user_email TEXT NOT NULL,
    amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_wallet_atomic_ops_ref_type UNIQUE (op_reference, op_type)
);

ALTER TABLE public.wallet_atomic_ops ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.wallet_atomic_ops FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.wallet_atomic_ops TO service_role;

CREATE OR REPLACE FUNCTION public.execute_p2p_transfer_atomic(
    p_sender_email TEXT,
    p_recipient_email TEXT,
    p_amount_kobo BIGINT,
    p_idempotency_key TEXT,
    p_sender_username TEXT DEFAULT NULL,
    p_recipient_username TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_sender_email TEXT := LOWER(TRIM(COALESCE(p_sender_email, '')));
    v_recipient_email TEXT := LOWER(TRIM(COALESCE(p_recipient_email, '')));
    v_idempotency_key TEXT := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');
    v_row RECORD;
    v_sender_id UUID := NULL;
    v_sender_balance NUMERIC(12,2) := 0.00;
    v_sender_hold TIMESTAMPTZ := NULL;
    v_sender_status TEXT := NULL;
    v_sender_suspended TIMESTAMPTZ := NULL;
    v_sender_uname TEXT := NULL;
    v_recipient_id UUID := NULL;
    v_recipient_balance NUMERIC(12,2) := 0.00;
    v_recipient_hold TIMESTAMPTZ := NULL;
    v_recipient_status TEXT := NULL;
    v_recipient_suspended TIMESTAMPTZ := NULL;
    v_recipient_uname TEXT := NULL;
    v_sender_handle TEXT;
    v_recipient_handle TEXT;
    v_amount_naira NUMERIC(12,2);
    v_new_sender_balance NUMERIC(12,2);
    v_new_recipient_balance NUMERIC(12,2);
    v_max_allowed_kobo BIGINT;
    v_sender_acct UUID;
    v_recipient_acct UUID;
    v_sender_ref TEXT;
    v_recipient_ref TEXT;
    v_formatted_naira TEXT;
BEGIN
    IF v_idempotency_key IS NULL OR char_length(v_idempotency_key) < 8 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_INPUT',
            'error', 'A valid idempotency key (minimum 8 characters) is required'
        );
    END IF;

    IF v_sender_email = '' OR v_recipient_email = '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_INPUT',
            'error', 'Sender and recipient emails are required'
        );
    END IF;

    IF v_sender_email = v_recipient_email THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_INPUT',
            'error', 'Sender and recipient cannot be identical'
        );
    END IF;

    IF p_amount_kobo IS NULL OR p_amount_kobo <= 0 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_INPUT',
            'error', 'Amount must be greater than zero'
        );
    END IF;

    v_amount_naira := ROUND((p_amount_kobo::NUMERIC / 100.0), 2);
    v_sender_ref := v_idempotency_key;
    v_recipient_ref := v_sender_ref || '_rcv';

    -- 1. Atomic idempotency claim via wallet_atomic_ops BEFORE touching balances
    INSERT INTO public.wallet_atomic_ops (
        op_reference,
        idempotency_key,
        op_type,
        user_email,
        amount,
        reason
    ) VALUES (
        v_sender_ref,
        v_idempotency_key,
        'transfer',
        v_sender_email,
        v_amount_naira,
        'p2p_transfer'
    )
    ON CONFLICT (op_reference, op_type) DO NOTHING;

    IF NOT FOUND THEN
        SELECT user_email, amount
        INTO v_row
        FROM public.wallet_atomic_ops
        WHERE op_reference = v_sender_ref
          AND op_type = 'transfer'
        LIMIT 1;

        IF v_row IS NOT NULL AND LOWER(TRIM(COALESCE(v_row.user_email, ''))) <> v_sender_email THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'IDEMPOTENCY_CONFLICT',
                'error', 'Idempotency key has already been used by another account'
            );
        END IF;

        SELECT COALESCE(balance, 0.00), username
        INTO v_sender_balance, v_sender_uname
        FROM public.users
        WHERE LOWER(email) = v_sender_email
        LIMIT 1;

        SELECT COALESCE(balance, 0.00), username
        INTO v_recipient_balance, v_recipient_uname
        FROM public.users
        WHERE LOWER(email) = v_recipient_email
        LIMIT 1;

        v_sender_handle := '@' || ltrim(COALESCE(NULLIF(TRIM(COALESCE(p_sender_username, v_sender_uname, '')), ''), split_part(v_sender_email, '@', 1)), '@');
        v_recipient_handle := '@' || ltrim(COALESCE(NULLIF(TRIM(COALESCE(p_recipient_username, v_recipient_uname, '')), ''), split_part(v_recipient_email, '@', 1)), '@');

        RETURN jsonb_build_object(
            'success', true,
            'already_processed', true,
            'reference', v_sender_ref,
            'idempotency_key', v_idempotency_key,
            'sender_email', v_sender_email,
            'recipient_email', v_recipient_email,
            'sender_handle', v_sender_handle,
            'recipient_handle', v_recipient_handle,
            'amount_naira', COALESCE(v_row.amount, v_amount_naira),
            'amount_kobo', ROUND(COALESCE(v_row.amount, v_amount_naira) * 100)::BIGINT,
            'new_sender_balance', COALESCE(v_sender_balance, 0.00),
            'new_recipient_balance', COALESCE(v_recipient_balance, 0.00)
        );
    END IF;

    -- 2. Canonical ordered row-level locking (ORDER BY id ASC FOR UPDATE) prevents deadlocks & race conditions
    FOR v_row IN
        SELECT
            id,
            LOWER(TRIM(email)) AS email_norm,
            username,
            COALESCE(balance, 0.00) AS balance,
            security_hold_until,
            LOWER(COALESCE(ad_account_status, 'active')) AS acct_status,
            suspended_until
        FROM public.users
        WHERE LOWER(email) IN (v_sender_email, v_recipient_email)
        ORDER BY id ASC
        FOR UPDATE
    LOOP
        IF v_row.email_norm = v_sender_email THEN
            v_sender_id := v_row.id;
            v_sender_balance := v_row.balance;
            v_sender_hold := v_row.security_hold_until;
            v_sender_status := v_row.acct_status;
            v_sender_suspended := v_row.suspended_until;
            v_sender_uname := v_row.username;
        ELSIF v_row.email_norm = v_recipient_email THEN
            v_recipient_id := v_row.id;
            v_recipient_balance := v_row.balance;
            v_recipient_hold := v_row.security_hold_until;
            v_recipient_status := v_row.acct_status;
            v_recipient_suspended := v_row.suspended_until;
            v_recipient_uname := v_row.username;
        END IF;
    END LOOP;

    IF v_sender_id IS NULL THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object('success', false, 'code', 'SENDER_NOT_FOUND', 'error', 'Sender account not found');
    END IF;

    IF v_recipient_id IS NULL THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object('success', false, 'code', 'RECIPIENT_NOT_FOUND', 'error', 'Recipient account not found');
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE LOWER(du.email) IN (v_sender_email, v_recipient_email)) THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_RESTRICTED', 'error', 'One of the accounts is deactivated');
    END IF;

    IF v_sender_status IN ('banned', 'perm_banned', 'temp_blocked', 'deactivated')
       OR (v_sender_suspended IS NOT NULL AND v_sender_suspended > NOW()) THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_RESTRICTED', 'error', 'Sender account is restricted from transfers');
    END IF;

    IF v_recipient_status IN ('banned', 'perm_banned', 'temp_blocked', 'deactivated')
       OR (v_recipient_suspended IS NOT NULL AND v_recipient_suspended > NOW()) THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_RESTRICTED', 'error', 'Recipient account cannot receive transfers');
    END IF;

    IF v_sender_hold IS NOT NULL AND v_sender_hold > NOW() THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object(
            'success', false,
            'code', 'SECURITY_HOLD',
            'error', 'Account is on a temporary 24-hour security hold following a PIN reset'
        );
    END IF;

    IF v_recipient_hold IS NOT NULL AND v_recipient_hold > NOW() THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object(
            'success', false,
            'code', 'SECURITY_HOLD',
            'error', 'Recipient account is currently on a temporary security hold'
        );
    END IF;

    IF v_sender_balance < v_amount_naira OR (v_sender_balance * 100.0) < p_amount_kobo THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object('success', false, 'code', 'INSUFFICIENT_BALANCE', 'error', 'Insufficient balance');
    END IF;

    v_max_allowed_kobo := FLOOR((v_sender_balance * 100.0) * 0.20);
    IF p_amount_kobo > v_max_allowed_kobo THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object(
            'success', false,
            'code', 'TRANSFER_LIMIT_EXCEEDED',
            'error', format('Transfer exceeds 20%% balance limit (Max: ₦%s)', ROUND(v_max_allowed_kobo::NUMERIC / 100.0, 2))
        );
    END IF;

    v_new_sender_balance := ROUND(v_sender_balance - v_amount_naira, 2);
    v_new_recipient_balance := ROUND(v_recipient_balance + v_amount_naira, 2);

    IF v_new_sender_balance < 0 THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object('success', false, 'code', 'INSUFFICIENT_BALANCE', 'error', 'Insufficient balance');
    END IF;

    v_sender_handle := '@' || ltrim(COALESCE(NULLIF(TRIM(COALESCE(p_sender_username, v_sender_uname, '')), ''), split_part(v_sender_email, '@', 1)), '@');
    v_recipient_handle := '@' || ltrim(COALESCE(NULLIF(TRIM(COALESCE(p_recipient_username, v_recipient_uname, '')), ''), split_part(v_recipient_email, '@', 1)), '@');

    -- 3. Atomic debit & credit in one commit
    UPDATE public.users SET balance = v_new_sender_balance, last_active_at = NOW() WHERE id = v_sender_id;
    UPDATE public.users SET balance = v_new_recipient_balance WHERE id = v_recipient_id;

    -- 4. Both statement ledger records (`transfer_sent` and `transfer_received`, using handles for privacy)
    INSERT INTO public.payments (
        user_email, reference, amount, status, type, description, metadata, created_at
    ) VALUES (
        v_sender_email,
        v_sender_ref,
        v_amount_naira,
        'success',
        'transfer_sent',
        'Sent money to ' || v_recipient_handle,
        jsonb_build_object(
            'recipient_email', v_recipient_email,
            'recipientEmail', v_recipient_email,
            'counterparty_email', v_recipient_email,
            'recipient_username', v_recipient_handle,
            'counterparty_username', v_recipient_handle,
            'amount', v_amount_naira,
            'amount_kobo', p_amount_kobo,
            'transfer_type', 'outbound',
            'idempotency_key', v_idempotency_key
        ),
        NOW()
    )
    ON CONFLICT (reference) DO UPDATE
    SET status = 'success';

    INSERT INTO public.payments (
        user_email, reference, amount, status, type, description, metadata, created_at
    ) VALUES (
        v_recipient_email,
        v_recipient_ref,
        v_amount_naira,
        'success',
        'transfer_received',
        'Received money from ' || v_sender_handle,
        jsonb_build_object(
            'sender_email', v_sender_email,
            'senderEmail', v_sender_email,
            'counterparty_email', v_sender_email,
            'sender_username', v_sender_handle,
            'counterparty_username', v_sender_handle,
            'amount', v_amount_naira,
            'amount_kobo', p_amount_kobo,
            'transfer_type', 'inbound',
            'idempotency_key', v_idempotency_key
        ),
        NOW()
    )
    ON CONFLICT (reference) DO UPDATE
    SET status = 'success';

    -- 5. Double-entry ledger tables when present
    IF to_regclass('public.ledger_accounts') IS NOT NULL AND to_regclass('public.ledger_entries') IS NOT NULL THEN
        INSERT INTO public.ledger_accounts (user_id, user_email, balance_kobo)
        VALUES (v_sender_id, v_sender_email, ROUND(v_new_sender_balance * 100))
        ON CONFLICT (user_email) DO UPDATE
        SET balance_kobo = ROUND(v_new_sender_balance * 100), updated_at = NOW()
        RETURNING id INTO v_sender_acct;

        INSERT INTO public.ledger_accounts (user_id, user_email, balance_kobo)
        VALUES (v_recipient_id, v_recipient_email, ROUND(v_new_recipient_balance * 100))
        ON CONFLICT (user_email) DO UPDATE
        SET balance_kobo = ROUND(v_new_recipient_balance * 100), updated_at = NOW()
        RETURNING id INTO v_recipient_acct;

        IF v_sender_acct IS NOT NULL AND v_recipient_acct IS NOT NULL THEN
            INSERT INTO public.ledger_entries (account_id, counterparty_account_id, entry_type, amount_kobo, reference)
            VALUES
                (v_sender_acct, v_recipient_acct, 'DEBIT', p_amount_kobo, v_sender_ref || '_debit'),
                (v_recipient_acct, v_sender_acct, 'CREDIT', p_amount_kobo, v_sender_ref || '_credit')
            ON CONFLICT (reference) DO NOTHING;
        END IF;
    END IF;

    -- 6. In-App Notifications (using handles, never leaking raw email)
    IF to_regclass('public.notifications') IS NOT NULL THEN
        v_formatted_naira := '₦' || TO_CHAR(v_amount_naira, 'FM999,999,990.00');

        INSERT INTO public.notifications (user_email, title, message, created_at)
        VALUES
            (
                v_sender_email,
                'Money Sent',
                'You successfully sent ' || v_formatted_naira || ' to ' || v_recipient_handle,
                NOW()
            ),
            (
                v_recipient_email,
                'Money Received',
                'You received ' || v_formatted_naira || ' from ' || v_sender_handle,
                NOW()
            );
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'already_processed', false,
        'reference', v_sender_ref,
        'idempotency_key', v_idempotency_key,
        'sender_email', v_sender_email,
        'recipient_email', v_recipient_email,
        'sender_handle', v_sender_handle,
        'recipient_handle', v_recipient_handle,
        'amount_naira', v_amount_naira,
        'amount_kobo', p_amount_kobo,
        'new_sender_balance', v_new_sender_balance,
        'new_recipient_balance', v_new_recipient_balance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.execute_p2p_transfer_atomic(TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.execute_p2p_transfer_atomic(TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT) TO service_role;

-- Delegate legacy process_ledger_transfer directly to execute_p2p_transfer_atomic
CREATE OR REPLACE FUNCTION public.process_ledger_transfer(
    p_sender_email TEXT,
    p_recipient_email TEXT,
    p_amount_kobo BIGINT,
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    RETURN public.execute_p2p_transfer_atomic(
        p_sender_email,
        p_recipient_email,
        p_amount_kobo,
        p_idempotency_key,
        NULL,
        NULL
    );
END;
$$;

REVOKE ALL ON FUNCTION public.process_ledger_transfer(TEXT, TEXT, BIGINT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_ledger_transfer(TEXT, TEXT, BIGINT, TEXT) TO service_role;

-- ==============================================================================
-- SECTION 5: WITHDRAWAL MINIMUMS (₦100 NGN / $1 = ₦1,500 USD) & MARKET RATES
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.initiate_atomic_withdrawal(
    p_email TEXT,
    p_amount NUMERIC(12, 2),
    p_min_amount NUMERIC(12, 2) DEFAULT NULL,
    p_is_admin BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_user RECORD;
    v_email_clean TEXT;
    v_current_bal NUMERIC(12, 2);
    v_current_withdrawn NUMERIC(12, 2);
    v_new_bal NUMERIC(12, 2);
    v_new_withdrawn NUMERIC(12, 2);
    v_effective_min NUMERIC(12, 2);
    v_country_clean TEXT;
BEGIN
    v_email_clean := LOWER(TRIM(COALESCE(p_email, '')));

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid withdrawal amount');
    END IF;

    SELECT id, email, country, balance, withdrawal, phone, monetized, monetization_clicks, atw_tier
    INTO v_user
    FROM public.users
    WHERE LOWER(email) = v_email_clean
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'User account not found');
    END IF;

    v_country_clean := LOWER(TRIM(COALESCE(v_user.country, 'nigeria')));
    IF p_min_amount IS NOT NULL AND p_min_amount > 0 THEN
        v_effective_min := p_min_amount;
    ELSIF v_country_clean = ''
       OR v_country_clean IN ('nigeria', 'ng', 'nga', 'ngn', 'federal republic of nigeria', 'null', 'undefined', 'placeholder')
       OR v_country_clean ~* '\mnigeria\M' THEN
        v_effective_min := 100.00;
    ELSE
        -- $1 USD = ₦1,500 NGN at NGN_PER_USD = 1500
        v_effective_min := 1500.00;
    END IF;

    v_current_bal := COALESCE(v_user.balance, 0.00);
    v_current_withdrawn := COALESCE(v_user.withdrawal, 0.00);

    IF NOT p_is_admin AND v_current_bal < v_effective_min THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Minimum wallet balance required is ₦' || TO_CHAR(v_effective_min, 'FM999,999,990.00') || '. Current balance is ₦' || TO_CHAR(v_current_bal, 'FM999,999,990.00')
        );
    END IF;

    IF NOT p_is_admin AND p_amount < v_effective_min THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Minimum withdrawal amount per transaction is ₦' || TO_CHAR(v_effective_min, 'FM999,999,990.00')
        );
    END IF;

    IF p_amount > v_current_bal THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Insufficient available balance. Your balance is ₦' || TO_CHAR(v_current_bal, 'FM999,999,990.00')
        );
    END IF;

    v_new_bal := ROUND(v_current_bal - p_amount, 2);
    v_new_withdrawn := ROUND(v_current_withdrawn + p_amount, 2);

    UPDATE public.users
    SET balance = v_new_bal,
        withdrawal = v_new_withdrawn
    WHERE id = v_user.id;

    RETURN jsonb_build_object(
        'success', true,
        'previous_balance', v_current_bal,
        'new_balance', v_new_bal,
        'new_withdrawal', v_new_withdrawn,
        'phone', v_user.phone
    );
END;
$$;

REVOKE ALL ON FUNCTION public.initiate_atomic_withdrawal(TEXT, NUMERIC, NUMERIC, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.initiate_atomic_withdrawal(TEXT, NUMERIC, NUMERIC, BOOLEAN) TO service_role;

-- Update category attention floor rates (`religion` removed, `creators_and_artist` added)
CREATE OR REPLACE FUNCTION public.get_industry_attention_prices()
RETURNS TABLE (
    industry_name text,
    floor_price numeric,
    highest_bid numeric,
    total_active_bids bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    RETURN QUERY
    WITH baseline_industries(ind_name, floor_amt) AS (
        VALUES
            ('politics', 675.00::numeric),
            ('government', 599.00::numeric),
            ('product_sales', 48.00::numeric),
            ('business', 33.00::numeric),
            ('creators_and_artist', 20.00::numeric),
            ('individual', 15.00::numeric)
    )
    SELECT
        b.ind_name AS industry_name,
        b.floor_amt AS floor_price,
        GREATEST(b.floor_amt, COALESCE(MAX(ba.bid_price), b.floor_amt)) AS highest_bid,
        COUNT(ba.id) FILTER (WHERE ba.is_active = true) AS total_active_bids
    FROM baseline_industries b
    LEFT JOIN public.bidded_ads ba
        ON LOWER(ba.industry) = b.ind_name AND ba.is_active = true
    GROUP BY b.ind_name, b.floor_amt
    ORDER BY b.floor_amt DESC;
END;
$$;

COMMIT;

NOTIFY pgrst, 'reload schema';

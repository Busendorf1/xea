-- ==============================================================================
-- Migration: 20261225160000_atomic_claim_commission_ledger_mam3.sql
-- Purpose (MAM #3 / P0 #3 — Atomic Claim Commission, Double-Entry Ledger
--          Integrity, Exemption Parity, DB Budget Guard & view_count Race Fix):
--
--   1. Merge agent commission calculation & sharded credit atomically inside
--      public.claim_ad_earning_atomic (latest prior: 20261223180000 Rec #28):
--      - Read-only referral + deactivated_users + agent eligibility lookup in
--        Phase 1 strictly BEFORE acquiring claimant public.users FOR UPDATE.
--      - Enforces is_agent = TRUE, NOT deactivated, NOT agent-banned
--        (agent_banned_until > now()), NOT suspended (suspended_until > now()),
--        and NOT ad-banned (ad_account_status IN ('perm_banned','banned',
--        'deactivated') or temp_banned/temp_blocked/suspended with NULL/future
--        ad_ban_until, or future ad_ban_until).
--      - Keeps ZERO direct UPDATE public.users targeting agent or affiliate
--        rows (credits 64-way public.agent_commission_shards atomically,
--        drained continuously by flush_agent_commission_shards_atomic).
--      - Preserves exact arithmetic conservation (kobo-exact):
--          gross_credited = earner_net + agent_commission
--          effective_cpi  = gross_credited + platform_fee
--          (affiliate pool 1.8% of effective_cpi is funded inside platform_fee,
--           computed from gross_credited so agent commission never shrinks it)
--      - Writes matching public.payments rows AND balanced double-entry
--        public.ledger_entries pairs via canonical static
--        public.write_double_entry_ledger_pair (Rec #16) in the SAME tx:
--          * Earner: payments.amount = earner_net, ledger pair = earner_net_kobo
--            (eliminates rewriting payments.amount from gross to net post-RPC).
--          * Agent:  payments.amount = agent_commission (type='agent_commission'),
--            ledger pair = agent_commission_kobo (NULL balance snapshots to
--            prevent hot-row contention on agent/advertiser ledger_accounts).
--      - Returns explicit agent_commission_applied = true,
--        agent_commission_amount, agent_commission_rate, agent_email,
--        agent_commission_reference, agent_commission_sharded,
--        earner_net_amount, gross_credited, platform_fee, and is_exempt so
--        Web/Edge callers NEVER double-apply apply_agent_commission_atomic or
--        overwrite payments.amount post-RPC.
--
--   2. Harden public.apply_agent_commission_atomic (legacy/fallback safety):
--      - Exact same 3-arg signature (TEXT, NUMERIC, UUID).
--      - Adds is_agent = TRUE, agent_banned_until, suspended_until,
--        ad_account_status, and ad_ban_until checks.
--      - Adds active public.admin_roles & public.platform_affiliates exemption
--        checks alongside is_affiliate/is_career/is_admin/role (zero hardcoded
--        emails).
--      - Uses search_path = pg_catalog, public, pg_temp, header timeouts
--        (statement_timeout = '10s', lock_timeout = '2s'), zero inner SET LOCAL,
--        service_role-only EXECUTE grant.
--
--   3. Exemption parity inside public.claim_ad_earning_atomic:
--      - Adds active public.admin_roles and public.platform_affiliates lookups
--        (zero hardcoded emails) matching Rec #8 / Rec #22 / MAM #2.
--
--   4. DB remaining-budget check even when p_skip_ad_counter = TRUE:
--      - Phase 1 and Phase 2 live reads on public.addsactive prevent
--        over-crediting past impressions even if Redis ad:budget_rem drifted
--        or Edge /seen failed open.
--      - Keeps p_skip_ad_counter = TRUE skipping the impression_count + 1
--        increment.
--      - When p_skip_progress_counter = TRUE (/api/seen already ran for this
--        exact token and may have incremented impression_count to impressions
--        for the legitimate final viewer), allows impression_count <= impressions
--        and rejects strictly when impression_count > impressions.
--      - When p_skip_progress_counter = FALSE, rejects when
--        impression_count >= impressions.
--
--   5. Fix ad_impressions.view_count double-count race:
--      - When p_skip_progress_counter = TRUE, inserts initial view_count = 0
--        and today_view_count = 0 (and preserves existing view_count/
--        today_view_count on conflict instead of forcing GREATEST(1, ...)) so
--        the buffered /api/seen +1 flush produces final view_count = 1 (never 2).
--
--   Preserves ALL Rec #28 optimizations & Rec #5/#11/#15/#16/#27 hardening:
--     - O(1) public.ad_cohort_counters (no ad_cohort advisory lock, no scans)
--     - 64-way public.affiliate_yield_shards (1.8% CPI mandate)
--     - Read-only Phase 1 lookups strictly BEFORE claimant users FOR UPDATE
--     - ZERO public.notifications reads/INSERTs inside the transaction
--     - Authoritative payout strictly from addsactive.cost_per_impression +
--       clamped p_bonus_seconds [0, 20]; p_expected_rate deprecated & ignored
--     - Zero EXCEPTION WHEN OTHERS swallows, zero non-CONCURRENTLY CREATE INDEX
--
-- Deploy Order:
--   1. Apply this migration (20261225160000) to Postgres FIRST.
--      (Backward-compatible: old Web/Edge callers already honor
--       agent_commission_applied = true and skip the 2nd commission RPC.)
--   2. Deploy Edge Function `earn-payout` (reads agent_commission_amount /
--      gross_credited / agent_email / is_exempt from RPC; skips overwriting
--      payments.amount when agent_commission_applied = true).
--   3. Deploy Web app (same updates in lib/earn/claimProcessor.ts,
--      lib/earn/claimPostProcess.ts, and lib/earn/claimFallback.ts).
--
-- Idempotent & transaction-safe.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ------------------------------------------------------------------------------
-- 1. Hardened public.apply_agent_commission_atomic (legacy/fallback safety)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_agent_commission_atomic(
    p_earner_email TEXT,
    p_gross_amount NUMERIC,
    p_ad_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_earner_email TEXT := lower(trim(COALESCE(p_earner_email, '')));
    v_ref_row RECORD;
    v_agent_email TEXT;
    v_earner_id UUID;
    v_earner_bal NUMERIC(12,2);
    v_earner_is_agent BOOLEAN;
    v_earner_monetized BOOLEAN;
    v_is_admin_role BOOLEAN := FALSE;
    v_is_platform_affiliate BOOLEAN := FALSE;
    v_agent_id UUID;
    v_agent_is_agent BOOLEAN := FALSE;
    v_agent_banned_until TIMESTAMPTZ;
    v_agent_suspended_until TIMESTAMPTZ;
    v_agent_acct_status TEXT := 'active';
    v_agent_ad_ban_until TIMESTAMPTZ;
    v_rate NUMERIC(6,4);
    v_requested_deduct NUMERIC(12,2);
    v_deducted NUMERIC(12,2);
    v_net_earner NUMERIC(12,2);
    v_earner_new_bal NUMERIC(12,2);
    v_agent_new_bal NUMERIC(12,2) := NULL;
    v_drained NUMERIC(14,2) := 0.00;
    v_shard SMALLINT;
    v_sharded BOOLEAN := FALSE;
BEGIN
    IF v_earner_email = '' OR p_gross_amount IS NULL OR p_gross_amount <= 0 THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0);
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users WHERE email = v_earner_email) THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'EARNER_DEACTIVATED');
    END IF;

    SELECT id, lower(trim(referrer_email)) AS referrer_email, status, opt_out_status, is_opted_out
    INTO v_ref_row
    FROM public.referrals
    WHERE referee_email = v_earner_email
      AND status IS DISTINCT FROM 'opted_out'
      AND COALESCE(is_opted_out, FALSE) = FALSE
      AND COALESCE(opt_out_status, 'none') NOT IN ('accepted', 'forced')
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0);
    END IF;

    v_agent_email := v_ref_row.referrer_email;
    IF v_agent_email IS NULL OR v_agent_email = '' OR v_agent_email = v_earner_email THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0);
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users WHERE email = v_agent_email) THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'REFERRER_DEACTIVATED');
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM public.admin_roles ar
        WHERE lower(trim(ar.email)) = v_earner_email
          AND ar.is_active = TRUE
    ) INTO v_is_admin_role;

    SELECT EXISTS (
        SELECT 1
        FROM public.platform_affiliates pa
        WHERE lower(trim(pa.email)) = v_earner_email
          AND pa.is_active = TRUE
    ) INTO v_is_platform_affiliate;

    SELECT
        u.id,
        GREATEST(0, COALESCE(u.balance, 0.00)),
        COALESCE(u.is_agent, FALSE),
        (
            COALESCE(u.has_cancelled_monetization, FALSE) = FALSE
            AND (
                COALESCE(u.monetized::text, 'false') IN ('true', 'yes', '1', 't')
                OR COALESCE(u.monetization_clicks, 0) >= 500
                OR COALESCE(u.is_affiliate, FALSE) = TRUE
                OR COALESCE(u.is_career, FALSE) = TRUE
                OR lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) IN ('true', 't', '1', 'yes')
                OR lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) IN ('admin', 'super_admin')
                OR v_is_admin_role
                OR v_is_platform_affiliate
            )
        )
    INTO v_earner_id, v_earner_bal, v_earner_is_agent, v_earner_monetized
    FROM public.users u
    WHERE u.email = v_earner_email
    ORDER BY u.created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND OR NOT COALESCE(v_earner_monetized, FALSE) THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'EARNER_NOT_MONETIZED');
    END IF;

    SELECT
        u.id,
        COALESCE(u.is_agent, FALSE),
        u.agent_banned_until,
        u.suspended_until,
        lower(trim(COALESCE(u.ad_account_status, 'active'))),
        public.safe_parse_timestamptz(to_jsonb(u)->>'ad_ban_until')
    INTO
        v_agent_id,
        v_agent_is_agent,
        v_agent_banned_until,
        v_agent_suspended_until,
        v_agent_acct_status,
        v_agent_ad_ban_until
    FROM public.users u
    WHERE u.email = v_agent_email
    ORDER BY u.created_at ASC
    LIMIT 1;

    IF v_agent_id IS NULL THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'REFERRER_NOT_FOUND');
    END IF;

    IF NOT COALESCE(v_agent_is_agent, FALSE) THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'REFERRER_NOT_AGENT');
    END IF;

    IF (v_agent_banned_until IS NOT NULL AND v_agent_banned_until > now())
       OR (v_agent_suspended_until IS NOT NULL AND v_agent_suspended_until > now())
       OR v_agent_acct_status IN ('perm_banned', 'banned', 'deactivated')
       OR (
           v_agent_acct_status IN ('temp_banned', 'temp_blocked', 'suspended')
           AND (v_agent_ad_ban_until IS NULL OR v_agent_ad_ban_until > now())
       )
       OR (v_agent_ad_ban_until IS NOT NULL AND v_agent_ad_ban_until > now()) THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'REFERRER_BANNED_OR_SUSPENDED');
    END IF;

    -- Mandate: keep earnerIsAgent (1% if earner NOT agent, 2% if earner IS agent), deducted from earner's share
    v_rate := CASE WHEN v_earner_is_agent THEN 0.0200 ELSE 0.0100 END;
    v_requested_deduct := ROUND(p_gross_amount * v_rate, 2);
    v_deducted := LEAST(v_earner_bal, v_requested_deduct);

    IF v_deducted <= 0 THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'INSUFFICIENT_EARNER_BALANCE');
    END IF;

    v_net_earner := ROUND(p_gross_amount - v_deducted, 2);

    UPDATE public.users
    SET balance = ROUND(COALESCE(balance, 0) - v_deducted, 2)
    WHERE id = v_earner_id
    RETURNING balance INTO v_earner_new_bal;

    IF pg_try_advisory_xact_lock(hashtextextended('agent_yield_' || v_agent_email, 0)) THEN
        WITH drained AS (
            UPDATE public.agent_commission_shards
            SET pending_amount = 0,
                updated_at = timezone('utc'::text, now())
            WHERE agent_email = v_agent_email
              AND pending_amount > 0
            RETURNING pending_amount
        )
        SELECT ROUND(COALESCE(SUM(pending_amount), 0), 2)
        INTO v_drained
        FROM drained;

        UPDATE public.users
        SET balance = ROUND(COALESCE(balance, 0) + v_deducted + COALESCE(v_drained, 0), 2),
            agent_total_earned = ROUND(COALESCE(agent_total_earned, 0) + v_deducted + COALESCE(v_drained, 0), 2)
        WHERE id = v_agent_id
        RETURNING balance INTO v_agent_new_bal;
    ELSE
        v_sharded := TRUE;
        v_shard := ((hashtextextended(v_earner_email, 0) & 9223372036854775807) % 64)::SMALLINT;
        INSERT INTO public.agent_commission_shards (agent_email, shard_id, pending_amount, updated_at)
        VALUES (v_agent_email, v_shard, v_deducted, timezone('utc'::text, now()))
        ON CONFLICT (agent_email, shard_id)
        DO UPDATE SET
            pending_amount = ROUND(public.agent_commission_shards.pending_amount + EXCLUDED.pending_amount, 2),
            updated_at = timezone('utc'::text, now());
    END IF;

    UPDATE public.referrals
    SET total_commission_earned = ROUND(COALESCE(total_commission_earned, 0) + v_deducted, 2),
        commission_rate = v_rate
    WHERE id = v_ref_row.id;

    IF to_regclass('public.agent_commission_logs') IS NOT NULL THEN
        INSERT INTO public.agent_commission_logs (
            agent_email, referee_email, source_type, ad_id, gross_earning, deducted_commission, net_referee_earning, commission_rate
        ) VALUES (
            v_agent_email, v_earner_email, 'ad_earn', p_ad_id, p_gross_amount, v_deducted, v_net_earner, v_rate
        );
    END IF;

    RETURN jsonb_build_object(
        'applied', true,
        'deducted', v_deducted,
        'net_earner_amount', v_net_earner,
        'earner_new_balance', v_earner_new_bal,
        'agent1_email', v_agent_email,
        'agent1_credit', v_deducted,
        'agent1_new_balance', v_agent_new_bal,
        'sharded', v_sharded,
        'rate', v_rate
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'LOCK_TIMEOUT');
END;
$$;

REVOKE ALL ON FUNCTION public.apply_agent_commission_atomic(TEXT, NUMERIC, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_agent_commission_atomic(TEXT, NUMERIC, UUID) TO service_role;

-- ------------------------------------------------------------------------------
-- 2. MAM #3: Atomic claim_ad_earning_atomic with merged sharded agent commission,
--    matching double-entry ledger & payments rows, exemption parity, DB budget
--    guard (even when p_skip_ad_counter = TRUE), and view_count race fix.
-- ------------------------------------------------------------------------------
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
    v_is_rollover BOOLEAN := FALSE;
    v_effective_cap INT := 1;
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

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_email_lower) THEN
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
        product_name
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
        v_ad_product_name
    FROM public.addsactive
    WHERE id = p_ad_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'CAMPAIGN_NOT_FOUND', 'error', 'Ad campaign is not active or does not exist.');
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

    v_safe_days := GREATEST(1, LEAST(90, COALESCE(v_campaign_days, 1)));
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
       AND NOT EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_agent_email) THEN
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

    -- Rec #28: O(1) Cohort Lock-In Guard via public.ad_cohort_counters.
    IF NOT v_skip_progress AND v_is_fresh_enrollment AND v_effective_cap > 1 THEN
        IF v_broadening_stage >= 2 THEN
            v_stale_cutoff := now() - make_interval(secs => GREATEST(21600.0, v_min_spacing_ms / 1000.0));
        ELSIF v_broadening_stage = 1 THEN
            v_stale_cutoff := now() - make_interval(secs => GREATEST(86400.0, (v_min_spacing_ms * 2.0) / 1000.0));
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
                COALESCE(SUM(v_effective_cap - ai.view_count), 0)::INT,
                v_effective_cap,
                v_broadening_stage,
                CASE WHEN v_broadening_stage >= 1 THEN now() ELSE NULL END,
                now()
            FROM public.ad_impressions ai
            WHERE ai.ad_id = p_ad_id
              AND ai.view_count > 0
              AND ai.view_count < v_effective_cap
              AND (v_stale_cutoff IS NULL OR ai.last_viewed_at >= v_stale_cutoff)
              AND NOT EXISTS (
                  SELECT 1 FROM public.deactivated_users du
                  WHERE du.email = ai.user_email
              )
            ON CONFLICT (ad_id) DO NOTHING;

            SELECT acc.enrolled_count, acc.reserved_slots, acc.effective_cap, acc.broadening_stage, acc.stale_synced_at
            INTO v_cc_enrolled_count, v_cc_reserved_slots, v_cc_effective_cap, v_cc_stage, v_cc_stale_synced_at
            FROM public.ad_cohort_counters acc
            WHERE acc.ad_id = p_ad_id
            FOR UPDATE;

            v_counter_locked := FOUND;
        ELSIF v_cc_effective_cap <> v_effective_cap
              OR v_cc_stage < v_broadening_stage
              OR (v_broadening_stage >= 1 AND (v_cc_stale_synced_at IS NULL OR v_cc_stale_synced_at < now() - INTERVAL '1 hour')) THEN
            SELECT
                COUNT(*)::INT,
                COALESCE(SUM(v_effective_cap - ai.view_count), 0)::INT
            INTO v_cc_enrolled_count, v_cc_reserved_slots
            FROM public.ad_impressions ai
            WHERE ai.ad_id = p_ad_id
              AND ai.view_count > 0
              AND ai.view_count < v_effective_cap
              AND (v_stale_cutoff IS NULL OR ai.last_viewed_at >= v_stale_cutoff)
              AND NOT EXISTS (
                  SELECT 1 FROM public.deactivated_users du
                  WHERE du.email = ai.user_email
              );

            UPDATE public.ad_cohort_counters
            SET enrolled_count = v_cc_enrolled_count,
                reserved_slots = v_cc_reserved_slots,
                effective_cap = v_effective_cap,
                broadening_stage = GREATEST(broadening_stage, v_broadening_stage),
                stale_synced_at = CASE WHEN v_broadening_stage >= 1 THEN now() ELSE stale_synced_at END,
                updated_at = now()
            WHERE ad_id = p_ad_id;
            v_cc_effective_cap := v_effective_cap;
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

        IF v_unreserved_slots < v_effective_cap
           AND v_broadening_stage < 2
           AND NOT ((v_impressions_target < v_effective_cap OR v_reserved_slots = 0) AND v_unreserved_slots > 0) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'SLOTS_RESERVED',
                'error', 'This campaign''s remaining slots are currently reserved for enrolled viewers.',
                'reserved_slots', v_reserved_slots,
                'unreserved_slots', v_unreserved_slots,
                'effective_user_cap', v_effective_cap,
                'broadening_stage', v_broadening_stage
            );
        END IF;
    ELSIF NOT v_skip_progress AND v_effective_cap > 1 THEN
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

        v_is_final_seen_completion := (
            v_skip_progress
            AND NOT v_ad_paused
            AND NOT v_ad_is_admin
            AND v_impressions_target > 0
            AND v_impressions_count = v_impressions_target
            AND v_ad_completed_at IS NOT NULL
            AND v_ad_completed_at >= now() - INTERVAL '10 minutes'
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

    -- Rec #28: Atomic O(1) cohort counter maintenance.
    IF NOT v_skip_progress AND v_effective_cap > 1 AND v_counter_locked THEN
        IF v_is_exhausted THEN
            UPDATE public.ad_cohort_counters
            SET enrolled_count = 0,
                reserved_slots = 0,
                effective_cap = v_effective_cap,
                broadening_stage = GREATEST(broadening_stage, v_broadening_stage),
                updated_at = now()
            WHERE ad_id = p_ad_id;
        ELSIF v_is_fresh_enrollment THEN
            UPDATE public.ad_cohort_counters
            SET enrolled_count = enrolled_count + 1,
                reserved_slots = reserved_slots + GREATEST(0, v_effective_cap - 1),
                updated_at = now()
            WHERE ad_id = p_ad_id
              AND effective_cap = v_effective_cap;
        ELSIF v_cc_effective_cap = v_effective_cap AND COALESCE(v_existing_views, 0) < v_effective_cap THEN
            IF (COALESCE(v_existing_views, 0) + 1) >= v_effective_cap THEN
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

COMMIT;

NOTIFY pgrst, 'reload schema';

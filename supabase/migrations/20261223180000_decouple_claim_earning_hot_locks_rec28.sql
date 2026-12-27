-- ============================================================================
-- Migration: 20261223180000_decouple_claim_earning_hot_locks_rec28.sql
-- Purpose:
--   Recommendation #28:
--     Decouple hot locks and per-claim full scans from claim_ad_earning_atomic:
--     1. Replace global pg_advisory_xact_lock('ad_cohort:' || p_ad_id) and
--        per-claim SUM/COUNT scan of public.ad_impressions with an isolated,
--        O(1) per-campaign counter table public.ad_cohort_counters.
--        - Legacy campaigns with pre-existing ad_impressions rows initialize
--          lazily ONCE on first fresh claim (ON CONFLICT DO NOTHING), and
--          every subsequent claim checks/updates the single PK row in O(1).
--        - Enforces clean increments on enrollment, decrements on retarget
--          views & completion (GREATEST(0, ...)), and zeroes on exhaustion.
--        - Keeps get_ads_reserved_slots(UUID[]) pure STABLE with O(1) counter
--          reads (LATERAL fallback to ad_impressions only for uninitialized or
--          stale Stage 1/2 rows) and syncs record_ad_seen(UUID, TEXT) for
--          existing counter rows so /api/seen and /api/earn stay aligned.
--     2. Remove ALL direct UPDATE public.users writes targeting affiliate rows
--        from credit_affiliate_platform_share_atomic. ALL affiliate yield
--        (preserving the exact 1.8% CPI pool mandate) now writes strictly to
--        64-way public.affiliate_yield_shards, drained by the existing 10s/15s
--        workers & flush_affiliate_yield_shards_atomic RPC (upgraded to 64-bit
--        hashtextextended lock + exact email lookup).
--     3. Shrink claimant users FOR UPDATE hold time inside
--        claim_ad_earning_atomic:
--        - Perform read-only campaign, rollover, bidded_ads, ad_poll_votes,
--          and advertiser public.users lookups STRICTLY BEFORE acquiring
--          SELECT ... FROM public.users ... FOR UPDATE.
--        - Move milestone public.notifications reads/INSERTs OUT of the SQL
--          transaction entirely (returned as notifications_to_emit JSONB for
--          async emission by Web claimPostProcess / Edge claimProcessor, which
--          already emit deduplicated notifications post-RPC).
--          NOTE (PostgreSQL locking semantics): A row lock acquired by
--          FOR UPDATE is held until transaction COMMIT/ROLLBACK; it cannot be
--          released mid-function. Therefore moving read-only lookups BEFORE
--          FOR UPDATE reduces lock-hold duration, and moving notifications out
--          of the RPC removes notification I/O from the transaction entirely.
--
--   Strictly preserves ALL prior remediation invariants:
--     - Rec #2:  Never sets agent_commission_applied = true (Web/Edge apply
--                agent commission once via apply_agent_commission_atomic).
--     - Rec #5:  write_double_entry_ledger_pair, fail-closed public.payments
--                existence check (42P01), ZERO EXCEPTION WHEN OTHERS swallows.
--     - Rec #11: Authoritative payout strictly from addsactive.cost_per_impression
--                + clamped p_bonus_seconds [0, 20], overflow-safe ::INT clamp,
--                p_expected_rate deprecated & completely ignored in body.
--     - Rec #15: last_earned_at, earned_count, today_earned_count, and
--                p_skip_progress_counter guard.
--     - Rec #27: SET search_path = public, pg_temp,
--                SET statement_timeout = '10s', SET lock_timeout = '2s',
--                REVOKE ALL FROM PUBLIC, anon, authenticated;
--                GRANT EXECUTE TO service_role.
--
-- Idempotent & transaction-safe. Zero table rewrites on addsactive/users.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. Isolated O(1) Cohort Counter Table (avoids dirtying addsactive HOT pages)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ad_cohort_counters (
    ad_id UUID PRIMARY KEY,
    enrolled_count INT NOT NULL DEFAULT 0 CHECK (enrolled_count >= 0),
    reserved_slots INT NOT NULL DEFAULT 0 CHECK (reserved_slots >= 0),
    effective_cap INT NOT NULL DEFAULT 1 CHECK (effective_cap >= 1),
    broadening_stage SMALLINT NOT NULL DEFAULT 0,
    stale_synced_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.ad_cohort_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ad_cohort_counters FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ad_cohort_counters TO service_role;

-- Ensure 64-way affiliate_yield_shards exists with strict RLS & grants
CREATE TABLE IF NOT EXISTS public.affiliate_yield_shards (
    affiliate_email TEXT NOT NULL,
    shard_id INT NOT NULL CHECK (shard_id >= 0 AND shard_id < 64),
    pending_amount NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    PRIMARY KEY (affiliate_email, shard_id)
);

ALTER TABLE public.affiliate_yield_shards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.affiliate_yield_shards FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.affiliate_yield_shards TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Always-Sharded Affiliate Pool Credit RPC (ZERO direct UPDATE public.users)
--    Preserves the exact 1.8% CPI mandate (10% of the 18% platform fee).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.credit_affiliate_platform_share_atomic(
    p_raw_cpi NUMERIC,
    p_ad_id TEXT DEFAULT NULL,
    p_earner_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_cpi NUMERIC(15,4);
    v_aff_emails TEXT[];
    v_aff_count INT;
    v_per_aff_cut NUMERIC(15,4);
    v_email TEXT;
    v_shard_id INT;
    v_sharded_count INT := 0;
BEGIN
    v_cpi := COALESCE(p_raw_cpi, 0);
    IF v_cpi <= 0 THEN
        RETURN jsonb_build_object(
            'success', true,
            'credited', 0,
            'per_affiliate_cut', 0,
            'credited_direct', 0,
            'credited_sharded', 0
        );
    END IF;

    IF to_regclass('public.affiliate_yield_shards') IS NULL THEN
        RAISE EXCEPTION 'Cannot credit affiliate yield: public.affiliate_yield_shards table is missing.'
            USING ERRCODE = '42P01';
    END IF;

    SELECT ARRAY_AGG(pa.email ORDER BY pa.email)
    INTO v_aff_emails
    FROM public.platform_affiliates pa
    WHERE pa.is_active = TRUE
      AND NOT EXISTS (
          SELECT 1 FROM public.deactivated_users du
          WHERE du.email = pa.email
      );

    v_aff_count := COALESCE(array_length(v_aff_emails, 1), 0);
    IF v_aff_count = 0 THEN
        RETURN jsonb_build_object(
            'success', true,
            'credited', 0,
            'affiliate_count', 0,
            'per_affiliate_cut', 0,
            'credited_direct', 0,
            'credited_sharded', 0
        );
    END IF;

    -- Mandate: Affiliate pool stays status quo (1.8% of ad CPI, shared evenly across active affiliates)
    v_per_aff_cut := ROUND((v_cpi * 0.018) / v_aff_count, 4);
    IF v_per_aff_cut <= 0 THEN
        RETURN jsonb_build_object(
            'success', true,
            'credited', 0,
            'affiliate_count', v_aff_count,
            'per_affiliate_cut', 0,
            'credited_direct', 0,
            'credited_sharded', 0
        );
    END IF;

    -- Deterministic 64-way shard routing: NEVER locks or updates affiliate rows in public.users
    v_shard_id := (
        (hashtextextended(
            COALESCE(lower(trim(p_earner_email)), '') || ':' || COALESCE(p_ad_id, ''),
            0
        ) & 9223372036854775807) % 64
    )::INT;

    FOREACH v_email IN ARRAY v_aff_emails LOOP
        INSERT INTO public.affiliate_yield_shards (affiliate_email, shard_id, pending_amount, updated_at)
        VALUES (v_email, v_shard_id, v_per_aff_cut, NOW())
        ON CONFLICT (affiliate_email, shard_id)
        DO UPDATE SET
            pending_amount = ROUND(public.affiliate_yield_shards.pending_amount + EXCLUDED.pending_amount, 4),
            updated_at = NOW();
        v_sharded_count := v_sharded_count + 1;
    END LOOP;

    RETURN jsonb_build_object(
        'success', true,
        'affiliate_count', v_aff_count,
        'total_pool_share_pct', 1.8,
        'platform_fee_share_pct', 10,
        'per_affiliate_cut', v_per_aff_cut,
        'credited_direct', 0,
        'credited_sharded', v_sharded_count
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'LOCK_TIMEOUT',
            'credited_direct', 0,
            'credited_sharded', 0
        );
END;
$$;

REVOKE ALL ON FUNCTION public.credit_affiliate_platform_share_atomic(NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.credit_affiliate_platform_share_atomic(NUMERIC, TEXT, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Harden flush_affiliate_yield_shards_atomic (64-bit lock + exact email lookup)
--    Drained continuously by lifecycle worker (15s), cronOrchestrator (10s),
--    databaseCleanupTasks, run_database_cleanup_cron, and affiliate withdrawals.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.flush_affiliate_yield_shards_atomic(
    p_target_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_target TEXT := NULLIF(lower(trim(COALESCE(p_target_email, ''))), '');
    v_aff RECORD;
    v_aff_user_id UUID;
    v_drained NUMERIC(14,4);
    v_flush_amount NUMERIC(14,2);
    v_remainder NUMERIC(14,4);
    v_flushed_count INT := 0;
BEGIN
    IF to_regclass('public.affiliate_yield_shards') IS NULL THEN
        RETURN jsonb_build_object('success', true, 'flushed', 0);
    END IF;

    FOR v_aff IN
        SELECT DISTINCT affiliate_email
        FROM public.affiliate_yield_shards
        WHERE pending_amount > 0
          AND (v_target IS NULL OR affiliate_email = v_target)
        ORDER BY affiliate_email ASC
    LOOP
        IF pg_try_advisory_xact_lock(hashtextextended('aff_yield:' || v_aff.affiliate_email, 0)) THEN
            -- Canonical lock ordering: users -> affiliate_yield_shards (prevents AB-BA
            -- deadlock if an affiliate claims an ad concurrently with their own flush).
            -- Multi-affiliate background sweeps (v_target IS NULL) use SKIP LOCKED so a
            -- busy affiliate never deadlocks behind an earlier iteration's shard lock.
            IF v_target IS NULL THEN
                SELECT id INTO v_aff_user_id
                FROM public.users
                WHERE email = v_aff.affiliate_email
                ORDER BY created_at ASC
                LIMIT 1
                FOR UPDATE SKIP LOCKED;
            ELSE
                SELECT id INTO v_aff_user_id
                FROM public.users
                WHERE email = v_aff.affiliate_email
                ORDER BY created_at ASC
                LIMIT 1
                FOR UPDATE;
            END IF;

            IF v_aff_user_id IS NOT NULL THEN
                -- Pre-check pending total before zeroing so sub-kobo dust is never lost
                -- and background sweeps skip rounding below ₦0.01.
                SELECT ROUND(COALESCE(SUM(pending_amount), 0), 4)
                INTO v_drained
                FROM public.affiliate_yield_shards
                WHERE affiliate_email = v_aff.affiliate_email
                  AND pending_amount > 0;

                v_flush_amount := FLOOR(COALESCE(v_drained, 0) * 100.0) / 100.0;
                IF v_flush_amount >= 0.01 THEN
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

                    v_flush_amount := FLOOR(COALESCE(v_drained, 0) * 100.0) / 100.0;
                    v_remainder := ROUND(GREATEST(0, COALESCE(v_drained, 0) - v_flush_amount), 4);

                    -- Preserve sub-kobo remainder in shard 0 so 100% of yield is conserved
                    -- across 10s/15s flushes (zero dust evaporation, zero half-up overpay drift).
                    IF v_remainder > 0 THEN
                        INSERT INTO public.affiliate_yield_shards (affiliate_email, shard_id, pending_amount, updated_at)
                        VALUES (v_aff.affiliate_email, 0, v_remainder, now())
                        ON CONFLICT (affiliate_email, shard_id)
                        DO UPDATE SET
                            pending_amount = ROUND(public.affiliate_yield_shards.pending_amount + EXCLUDED.pending_amount, 4),
                            updated_at = now();
                    END IF;

                    IF v_flush_amount > 0 THEN
                        UPDATE public.users
                        SET balance = ROUND(COALESCE(balance, 0) + v_flush_amount, 2),
                            affiliate_earned_total = ROUND(COALESCE(affiliate_earned_total, 0) + v_flush_amount, 2),
                            monetized = 'true'
                        WHERE id = v_aff_user_id;
                        v_flushed_count := v_flushed_count + 1;
                    END IF;
                END IF;
            END IF;
        END IF;
    END LOOP;

    RETURN jsonb_build_object('success', true, 'flushed', v_flushed_count);
END;
$$;

REVOKE ALL ON FUNCTION public.flush_affiliate_yield_shards_atomic(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flush_affiliate_yield_shards_atomic(TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. Update get_ads_reserved_slots(UUID[]) to read O(1) ad_cohort_counters
--    Remains pure STABLE (replica-safe); falls back to ad_impressions via
--    LATERAL ONLY when a campaign has no fresh counter row yet.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_ads_reserved_slots(
    p_ad_ids UUID[]
)
RETURNS TABLE (
    ad_id UUID,
    reserved_slots INTEGER,
    enrolled_active_count INTEGER,
    effective_user_cap INTEGER,
    broadening_stage INTEGER
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
    IF p_ad_ids IS NULL OR cardinality(p_ad_ids) = 0 THEN
        RETURN;
    END IF;

    RETURN QUERY
    WITH target_ads AS (
        SELECT
            a.id,
            GREATEST(1, COALESCE(a.user_frequency_cap, 1)) AS base_cap,
            rs.effective_user_cap AS eff_cap,
            GREATEST(COALESCE(a.broadening_stage, 0), rs.broadening_stage::INTEGER) AS eff_stage,
            GREATEST(1, LEAST(90, COALESCE(a.campaign_days, 1))) AS safe_days,
            GREATEST(3600000.0, EXTRACT(EPOCH FROM (rs.effective_end_at - rs.effective_start_at)) * 1000.0) AS duration_ms,
            GREATEST(0.0, EXTRACT(EPOCH FROM (v_now - rs.effective_start_at)) * 1000.0) AS elapsed_ms
        FROM public.addsactive a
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
        ) rs
        WHERE a.id = ANY(p_ad_ids)
          AND a.completed_at IS NULL
          AND COALESCE(a.is_paused, FALSE) = FALSE
          AND COALESCE(a.is_admin_post, FALSE) = FALSE
          AND rs.effective_user_cap > 1
    ),
    ad_pacing AS (
        SELECT
            t.id,
            t.eff_cap,
            t.eff_stage,
            GREATEST(1, CEIL(t.base_cap::DOUBLE PRECISION / t.safe_days::DOUBLE PRECISION)::INT) AS base_daily_cap,
            GREATEST(1, CEIL((t.duration_ms - LEAST(t.elapsed_ms, t.duration_ms * 0.95)) / 86400000.0)::INT) AS remaining_days
        FROM target_ads t
    ),
    ad_cutoffs AS (
        SELECT
            p.id,
            p.eff_cap,
            p.eff_stage,
            CASE
                WHEN p.eff_stage >= 2 THEN
                    GREATEST(p.base_daily_cap + 1, CEIL(p.eff_cap::DOUBLE PRECISION / GREATEST(1, p.remaining_days)::DOUBLE PRECISION)::INT)
                WHEN p.eff_stage = 1 THEN
                    GREATEST(p.base_daily_cap, CEIL(p.eff_cap::DOUBLE PRECISION / GREATEST(1, p.remaining_days)::DOUBLE PRECISION)::INT)
                ELSE
                    p.base_daily_cap
            END AS eff_daily_cap
        FROM ad_pacing p
    ),
    ad_thresholds AS (
        SELECT
            c.id,
            c.eff_cap,
            c.eff_stage,
            CASE
                WHEN c.eff_daily_cap > 12 THEN GREATEST(300000.0, FLOOR(86400000.0 / GREATEST(1, c.eff_daily_cap)))
                ELSE GREATEST(7200000.0, LEAST(86400000.0, FLOOR(86400000.0 / GREATEST(1, c.eff_daily_cap))))
            END AS eff_spacing_ms
        FROM ad_cutoffs c
    ),
    ad_stale AS (
        SELECT
            th.id,
            th.eff_cap,
            th.eff_stage,
            CASE
                WHEN th.eff_stage >= 2 THEN
                    v_now - make_interval(secs => GREATEST(21600.0, th.eff_spacing_ms / 1000.0))
                WHEN th.eff_stage = 1 THEN
                    v_now - make_interval(secs => GREATEST(86400.0, (th.eff_spacing_ms * 2.0) / 1000.0))
                ELSE NULL
            END AS stale_cutoff_at
        FROM ad_thresholds th
    ),
    ad_with_counter AS (
        SELECT
            s.id,
            s.eff_cap,
            s.eff_stage,
            s.stale_cutoff_at,
            acc.reserved_slots AS cc_reserved_slots,
            acc.enrolled_count AS cc_enrolled_count,
            (
                acc.ad_id IS NOT NULL
                AND acc.effective_cap = s.eff_cap
                AND (
                    s.eff_stage = 0
                    OR (
                        acc.stale_synced_at IS NOT NULL
                        AND acc.stale_synced_at >= v_now - INTERVAL '1 hour'
                    )
                )
            ) AS acc_fresh
        FROM ad_stale s
        LEFT JOIN public.ad_cohort_counters acc ON acc.ad_id = s.id
    )
    SELECT
        awc.id AS ad_id,
        CASE
            WHEN awc.acc_fresh THEN GREATEST(0, awc.cc_reserved_slots)::INTEGER
            ELSE COALESCE(fb.reserved_slots, 0)::INTEGER
        END AS reserved_slots,
        CASE
            WHEN awc.acc_fresh THEN GREATEST(0, awc.cc_enrolled_count)::INTEGER
            ELSE COALESCE(fb.enrolled_active_count, 0)::INTEGER
        END AS enrolled_active_count,
        awc.eff_cap::INTEGER AS effective_user_cap,
        awc.eff_stage::INTEGER AS broadening_stage
    FROM ad_with_counter awc
    LEFT JOIN LATERAL (
        SELECT
            COALESCE(SUM(awc.eff_cap - ai.view_count), 0)::INTEGER AS reserved_slots,
            COUNT(ai.id)::INTEGER AS enrolled_active_count
        FROM public.ad_impressions ai
        WHERE NOT awc.acc_fresh
          AND ai.ad_id = awc.id
          AND ai.view_count > 0
          AND ai.view_count < awc.eff_cap
          AND (awc.stale_cutoff_at IS NULL OR ai.last_viewed_at >= awc.stale_cutoff_at)
          AND NOT EXISTS (
              SELECT 1 FROM public.deactivated_users du
              WHERE du.email = ai.user_email
          )
    ) fb ON TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.get_ads_reserved_slots(UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_ads_reserved_slots(UUID[]) TO service_role;

-- ----------------------------------------------------------------------------
-- 5. Sync public.record_ad_seen(UUID, TEXT) with existing ad_cohort_counters
--    Preserves exact mutual separation, return contract, and Rec #27 timeouts.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_ad_seen(
    p_ad_id UUID,
    p_user_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email_clean TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_today DATE := (timezone('utc'::text, now()))::date;
    v_mutual_targets TEXT[] := '{}'::TEXT[];
    v_existing_mutual_count INT := 0;
    v_existing_paid_count INT := 0;
    v_paid_target INT := 0;
    v_user_freq_cap INT := 1;
    v_ad_is_admin BOOLEAN := FALSE;
    v_raw_cpi NUMERIC(12,2) := 0;
    v_ad_created_at TIMESTAMPTZ;
    v_ad_approved_at TIMESTAMPTZ;
    v_sched_start TIMESTAMPTZ;
    v_sched_end TIMESTAMPTZ;
    v_campaign_days INT := 1;
    v_effective_cap INT := 1;
    v_broadening_stage SMALLINT := 0;
    v_cc_effective_cap INT := NULL;
    v_counter_locked BOOLEAN := FALSE;
    v_found_active BOOLEAN := FALSE;
    v_is_mutual_view BOOLEAN := FALSE;
    v_new_user_views INT := 0;
    v_mutual_res RECORD;
    v_res RECORD;
BEGIN
    IF p_ad_id IS NULL OR v_email_clean = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'ad_id and user_email are required');
    END IF;

    SELECT
        COALESCE(mutual_targets, '{}'::TEXT[]),
        COALESCE(mutual_impression_count, 0),
        COALESCE(impression_count, 0),
        COALESCE(impressions, 0),
        COALESCE(user_frequency_cap, 1),
        COALESCE(is_admin_post, FALSE),
        COALESCE(cost_per_impression, 0),
        created_at,
        approved_at,
        scheduled_start_at,
        scheduled_end_at,
        COALESCE(campaign_days, 1)
    INTO
        v_mutual_targets,
        v_existing_mutual_count,
        v_existing_paid_count,
        v_paid_target,
        v_user_freq_cap,
        v_ad_is_admin,
        v_raw_cpi,
        v_ad_created_at,
        v_ad_approved_at,
        v_sched_start,
        v_sched_end,
        v_campaign_days
    FROM public.addsactive
    WHERE id = p_ad_id
    LIMIT 1;

    v_found_active := FOUND;

    IF NOT v_found_active AND to_regclass('public.completed_ads') IS NOT NULL THEN
        SELECT
            COALESCE(mutual_targets, '{}'::TEXT[]),
            COALESCE(mutual_impression_count, 0),
            COALESCE(impression_count, 0),
            COALESCE(impressions, 0)
        INTO
            v_mutual_targets,
            v_existing_mutual_count,
            v_existing_paid_count,
            v_paid_target
        FROM public.completed_ads
        WHERE id = p_ad_id
        LIMIT 1;
    END IF;

    v_is_mutual_view := EXISTS (
        SELECT 1
        FROM unnest(COALESCE(v_mutual_targets, '{}'::TEXT[])) AS mt
        WHERE lower(trim(COALESCE(mt, ''))) = v_email_clean
    );

    -- If ad is no longer active and viewer is not a mutual target, do not increment paid impressions.
    IF NOT v_found_active AND NOT v_is_mutual_view THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CAMPAIGN_NOT_ACTIVE',
            'error', 'Active campaign not found.',
            'ad_id', p_ad_id
        );
    END IF;

    INSERT INTO public.ad_impressions (ad_id, user_email, view_count, today_view_count, last_viewed_at)
    VALUES (p_ad_id, v_email_clean, 1, 1, now())
    ON CONFLICT (ad_id, user_email) DO UPDATE SET
        view_count = COALESCE(public.ad_impressions.view_count, 0) + 1,
        today_view_count = CASE
            WHEN public.ad_impressions.last_viewed_at IS NOT NULL
                 AND (public.ad_impressions.last_viewed_at AT TIME ZONE 'utc')::date = v_today
            THEN COALESCE(public.ad_impressions.today_view_count, 0) + 1
            ELSE 1
        END,
        last_viewed_at = now()
    RETURNING view_count INTO v_new_user_views;

    IF v_is_mutual_view THEN
        IF COALESCE(v_new_user_views, 0) = 1 THEN
            SELECT
                new_mutual_impression_count,
                mutual_target_count,
                paid_impression_count,
                paid_target_impressions
            INTO v_mutual_res
            FROM public.increment_ad_mutual_impressions_bulk(p_ad_id, 1)
            LIMIT 1;

            RETURN jsonb_build_object(
                'success', true,
                'ad_id', p_ad_id,
                'is_mutual_view', true,
                'already_seen', false,
                'mutual_impression_count', COALESCE(v_mutual_res.new_mutual_impression_count, v_existing_mutual_count + 1),
                'mutual_target_count', COALESCE(v_mutual_res.mutual_target_count, COALESCE(array_length(v_mutual_targets, 1), 0)),
                'impression_count', COALESCE(v_mutual_res.paid_impression_count, v_existing_paid_count),
                'target_impressions', COALESCE(v_mutual_res.paid_target_impressions, v_paid_target),
                'is_exhausted', false
            );
        END IF;

        RETURN jsonb_build_object(
            'success', true,
            'ad_id', p_ad_id,
            'is_mutual_view', true,
            'already_seen', true,
            'mutual_impression_count', v_existing_mutual_count,
            'mutual_target_count', COALESCE(array_length(v_mutual_targets, 1), 0),
            'impression_count', v_existing_paid_count,
            'target_impressions', v_paid_target,
            'is_exhausted', false
        );
    END IF;

    -- Canonical lock ordering matching claim_ad_earning_atomic:
    -- ad_impressions -> ad_cohort_counters -> addsactive (zero AB-BA deadlock).
    -- Always lock any existing counter row BEFORE increment_ad_impressions_bulk
    -- locks addsactive so cap changes, K=1 rollovers, and exhaustion zeroing
    -- NEVER invert lock order. If no counter row exists yet, claim_ad_earning_atomic
    -- seeds it lazily from ad_impressions.
    IF v_found_active AND NOT v_ad_is_admin AND COALESCE(v_raw_cpi, 0) > 0 AND COALESCE(v_paid_target, 0) > 0 THEN
        SELECT acc.effective_cap
        INTO v_cc_effective_cap
        FROM public.ad_cohort_counters acc
        WHERE acc.ad_id = p_ad_id
        FOR UPDATE;

        v_counter_locked := FOUND;

        IF v_counter_locked THEN
            SELECT rs.effective_user_cap, rs.broadening_stage
            INTO v_effective_cap, v_broadening_stage
            FROM public.get_campaign_rollover_state(
                v_ad_created_at,
                v_ad_approved_at,
                v_sched_start,
                v_sched_end,
                v_campaign_days,
                v_paid_target,
                v_existing_paid_count,
                v_raw_cpi,
                v_ad_is_admin,
                v_user_freq_cap,
                now()
            ) rs;

            IF v_effective_cap > 1 AND v_cc_effective_cap = v_effective_cap THEN
                IF v_new_user_views = 1 THEN
                    UPDATE public.ad_cohort_counters
                    SET enrolled_count = enrolled_count + 1,
                        reserved_slots = reserved_slots + GREATEST(0, v_effective_cap - 1),
                        updated_at = now()
                    WHERE ad_id = p_ad_id;
                ELSIF v_new_user_views = v_effective_cap THEN
                    UPDATE public.ad_cohort_counters
                    SET enrolled_count = GREATEST(0, enrolled_count - 1),
                        reserved_slots = GREATEST(0, reserved_slots - 1),
                        updated_at = now()
                    WHERE ad_id = p_ad_id;
                ELSIF v_new_user_views > 1 AND v_new_user_views < v_effective_cap THEN
                    UPDATE public.ad_cohort_counters
                    SET reserved_slots = GREATEST(0, reserved_slots - 1),
                        updated_at = now()
                    WHERE ad_id = p_ad_id;
                END IF;
            END IF;
        END IF;
    END IF;

    SELECT new_impression_count, target_impressions, is_exhausted
    INTO v_res
    FROM public.increment_ad_impressions_bulk(p_ad_id, 1, NULL)
    LIMIT 1;

    -- Zero out counter row on campaign exhaustion ONLY when its lock was already
    -- acquired prior to increment_ad_impressions_bulk (guarantees zero 40P01).
    IF v_counter_locked AND COALESCE(v_res.is_exhausted, FALSE) THEN
        UPDATE public.ad_cohort_counters
        SET enrolled_count = 0,
            reserved_slots = 0,
            updated_at = now()
        WHERE ad_id = p_ad_id;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'ad_id', p_ad_id,
        'is_mutual_view', false,
        'already_seen', false,
        'mutual_impression_count', v_existing_mutual_count,
        'mutual_target_count', COALESCE(array_length(v_mutual_targets, 1), 0),
        'impression_count', COALESCE(v_res.new_impression_count, 0),
        'target_impressions', COALESCE(v_res.target_impressions, 0),
        'is_exhausted', COALESCE(v_res.is_exhausted, false)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.record_ad_seen(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_ad_seen(UUID, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 6. Rec #28: Decoupled public.claim_ad_earning_atomic (7-arg signature)
--    - Read-only campaign/rollover/bidded/poll/advertiser lookups BEFORE
--      acquiring claimant users FOR UPDATE.
--    - O(1) ad_cohort_counters row instead of global ad_cohort advisory lock
--      + full ad_impressions scan (lazy one-time seed for legacy campaigns).
--    - ZERO direct UPDATE public.users on affiliate rows (all affiliate yield
--      goes to 64-way affiliate_yield_shards via credit_affiliate_platform_share_atomic).
--    - ZERO public.notifications reads/INSERTs inside the transaction
--      (returned in notifications_to_emit JSONB for async Web/Edge emission).
--    - Preserves Rec #2, #5, #11, #15, and #27 invariants verbatim.
-- ----------------------------------------------------------------------------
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
SET search_path = public, pg_temp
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
    v_has_cancelled BOOLEAN;
    v_suspended_until TIMESTAMPTZ;
    v_acct_status TEXT;
    v_is_exempt BOOLEAN := FALSE;
    v_is_monetized BOOLEAN := FALSE;

    v_raw_cpi NUMERIC(12,2);
    v_user_freq_cap INT;
    v_impressions_target INT;
    v_impressions_count INT;
    v_ad_completed BOOLEAN;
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
    v_net_credited NUMERIC(12,2) := 0.00;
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
    v_ledger_amount_kobo BIGINT := 0;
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
    -- PHASE 1: READ-ONLY PRE-FLIGHT & ADVERTISER LOOKUPS
    -- Executed strictly BEFORE acquiring claimant public.users FOR UPDATE so
    -- the row-lock hold window is kept as short as possible.
    -- ========================================================================
    SELECT
        cost_per_impression,
        COALESCE(user_frequency_cap, 1),
        COALESCE(impressions, 0),
        COALESCE(impression_count, 0),
        (completed_at IS NOT NULL),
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

    IF v_ad_completed
       OR v_ad_paused
       OR v_is_future
       OR v_is_expired_platform
       OR (NOT v_skip_progress AND v_impressions_target > 0 AND v_impressions_count >= v_impressions_target) THEN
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
        (COALESCE((to_jsonb(u)->>'is_admin')::boolean, FALSE) OR lower(COALESCE(to_jsonb(u)->>'role', '')) = 'admin'),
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

    v_is_exempt := (v_is_affiliate OR v_is_career OR v_is_db_admin);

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
    -- Replaces global pg_advisory_xact_lock('ad_cohort:' || p_ad_id) and
    -- steady-state SUM/COUNT scan of public.ad_impressions.
    -- Legacy campaigns without a counter row initialize lazily ONCE.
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
            -- One-time lazy seed for legacy campaigns with pre-existing ad_impressions rows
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
            -- Rare resync only on effective_cap change, broadening stage advance, or >=1h stale cutoff release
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
        -- Returning retarget claim: acquire ad_cohort_counters lock BEFORE UPDATE addsactive
        -- so canonical lock order (users -> ad_impressions -> ad_cohort_counters -> addsactive)
        -- is strictly preserved across BOTH normal updates and exhaustion zeroing.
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
    -- Defense-in-depth on retarget claims: bonus seconds cannot exceed elapsed seconds
    -- since the previous EARN (last_earned_at), NOT last_viewed_at, minus mandatory 20s dwell.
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
        v_next_bal := v_current_bal;
        v_net_credited := 0.00;
    ELSE
        v_next_bal := LEAST(v_holding_cap, ROUND((v_current_bal + v_earn_rate)::numeric, 2));
        v_net_credited := GREATEST(0.00, ROUND((v_next_bal - v_current_bal)::numeric, 2));
        v_is_capped := (v_next_bal >= v_holding_cap AND v_net_credited < v_earn_rate);
    END IF;

    INSERT INTO public.ad_impressions (
        ad_id, user_email, view_count, today_view_count, last_viewed_at,
        last_earned_at, earned_count, today_earned_count
    )
    VALUES (p_ad_id, v_email_lower, 1, 1, now(), now(), 1, 1)
    ON CONFLICT (ad_id, user_email) DO UPDATE SET
        view_count = CASE
            WHEN v_skip_progress THEN GREATEST(1, COALESCE(public.ad_impressions.view_count, 1))
            ELSE COALESCE(public.ad_impressions.view_count, 0) + 1
        END,
        today_view_count = CASE
            WHEN v_skip_progress THEN GREATEST(1, COALESCE(public.ad_impressions.today_view_count, 1))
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

    -- Rec #28: Atomic O(1) cohort counter maintenance (no scan, no advisory lock).
    -- Row lock was already acquired BEFORE UPDATE public.addsactive whenever v_counter_locked = TRUE.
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

    -- Updates strictly the claimant's own row (never any affiliate/referrer row)
    UPDATE public.users
    SET
        balance = v_next_bal,
        monetization_clicks = v_next_clicks,
        atw_tier = v_next_tier,
        monetized = v_next_monetized,
        monetized_at = CASE WHEN v_next_monetized_bool THEN COALESCE(monetized_at, now()) ELSE monetized_at END,
        last_active_at = now()
    WHERE id = v_user_id;

    -- MANDATORY statement + balanced double-entry ledger writes (Rec #5 — ZERO silent swallows)
    IF v_net_credited > 0 THEN
        IF to_regclass('public.payments') IS NULL THEN
            RAISE EXCEPTION 'Cannot credit user earning: public.payments statement table is missing.'
                USING ERRCODE = '42P01';
        END IF;

        v_tx_ref := 'earn_' || replace(gen_random_uuid()::text, '-', '');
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
            'gross_amount', v_net_credited
        );

        -- Any failure aborts and rolls back the entire transaction atomically
        INSERT INTO public.payments (
            user_email, reference, amount, currency, status, type, description, metadata, created_at
        ) VALUES (
            v_email_lower, v_tx_ref, v_net_credited, 'NGN', 'success', 'earning', v_description, v_earning_meta, now()
        )
        ON CONFLICT (reference) DO NOTHING;

        -- Balanced double-entry ledger write (DEBIT payer/escrow + CREDIT earner)
        v_ledger_amount_kobo := ROUND(v_net_credited * 100)::BIGINT;
        PERFORM public.write_double_entry_ledger_pair(
            v_tx_ref,
            v_payer_email,
            v_email_lower,
            v_ledger_amount_kobo,
            v_owner_user_id,
            v_user_id,
            NULL,
            ROUND(v_next_bal * 100)::BIGINT,
            v_earning_meta || jsonb_build_object('source_type', 'ad_earning')
        );
        v_ledger_written := TRUE;
    END IF;

    -- Rec #28: Always write affiliate yield to 64-way affiliate_yield_shards
    -- (credit_affiliate_platform_share_atomic performs ZERO UPDATE public.users writes).
    IF v_is_monetized AND v_net_credited > 0 AND v_earn_rate > 0 THEN
        v_effective_cpi := ROUND(v_raw_cpi * (v_net_credited / v_earn_rate), 2);
        IF v_effective_cpi > 0 THEN
            v_aff_res := public.credit_affiliate_platform_share_atomic(v_effective_cpi, p_ad_id::TEXT, v_email_lower);
            v_affiliate_credited := COALESCE((v_aff_res->>'success')::boolean, FALSE);
        END IF;
    END IF;

    -- ========================================================================
    -- PHASE 3: ASYNC MILESTONE NOTIFICATION PAYLOAD
    -- No reads/INSERTs into public.notifications inside this transaction.
    -- Web claimPostProcess & Edge claimProcessor already emit deduplicated
    -- notifications asynchronously after the RPC commits.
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
        'credited', v_net_credited,
        'net_credited', v_net_credited,
        'raw_cpi', v_raw_cpi,
        'raw_earn_rate', v_earn_rate,
        'bonus_seconds', v_bonus_seconds,
        'attention_share', ROUND(v_attention_share, 4),
        'affiliate_credited', v_affiliate_credited,
        'ledger_entries_written', v_ledger_written,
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

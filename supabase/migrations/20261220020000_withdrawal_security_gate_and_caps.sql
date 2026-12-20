-- ============================================================================
-- MIGRATION: 20261220020000_withdrawal_security_gate_and_caps.sql
-- Purpose:
--   1. Extend public.system_controls with configurable withdrawal caps & auto-restore window.
--   2. Create public.withdrawal_security_audits for immutable risk/gate audit history.
--   3. Create public.withdrawal_clearance_nonces for atomic single-use ticket/token replay protection.
--   4. Create RPCs:
--        - public.evaluate_withdrawal_security_gate(...)
--        - public.consume_withdrawal_clearance_nonce(...)
--        - public.update_withdrawal_circuit_breaker_cap(...)
--   5. Lock down RLS and grant access to service_role only.
--
-- Idempotent: Safe to execute repeatedly.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Extend public.system_controls with withdrawal caps & auto-restore hours
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.system_controls (
    id TEXT PRIMARY KEY DEFAULT 'primary',
    transfers_paused BOOLEAN NOT NULL DEFAULT FALSE,
    withdrawals_paused BOOLEAN NOT NULL DEFAULT FALSE,
    updated_by TEXT,
    reason TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.system_controls
    ADD COLUMN IF NOT EXISTS withdrawal_hourly_cap_ngn NUMERIC(14,2) NOT NULL DEFAULT 500000;

ALTER TABLE public.system_controls
    ADD COLUMN IF NOT EXISTS withdrawal_daily_cap_ngn NUMERIC(14,2) NOT NULL DEFAULT 2000000;

ALTER TABLE public.system_controls
    ADD COLUMN IF NOT EXISTS withdrawal_instant_max_ngn NUMERIC(14,2) NOT NULL DEFAULT 100000;

ALTER TABLE public.system_controls
    ADD COLUMN IF NOT EXISTS withdrawal_auto_restore_hours INTEGER NOT NULL DEFAULT 24;

INSERT INTO public.system_controls (
    id,
    transfers_paused,
    withdrawals_paused,
    reason,
    withdrawal_hourly_cap_ngn,
    withdrawal_daily_cap_ngn,
    withdrawal_instant_max_ngn,
    withdrawal_auto_restore_hours
)
VALUES (
    'primary',
    FALSE,
    FALSE,
    'Initial default controls',
    500000,
    2000000,
    100000,
    24
)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.system_controls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.system_controls FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.system_controls TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Withdrawal Security Audits Table
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.withdrawal_security_audits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reference TEXT NOT NULL,
    user_email TEXT NOT NULL,
    source TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('allow', 'hold_review', 'block')),
    risk_score INTEGER NOT NULL DEFAULT 0,
    reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
    gross_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
    net_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
    bank_code TEXT,
    account_last4 TEXT,
    ip_hash TEXT,
    ua_hash TEXT,
    actor_email TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_withdrawal_sec_audits_user_created
    ON public.withdrawal_security_audits (user_email, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_withdrawal_sec_audits_ref_created
    ON public.withdrawal_security_audits (reference, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_withdrawal_sec_audits_decision_created
    ON public.withdrawal_security_audits (decision, created_at DESC);

ALTER TABLE public.withdrawal_security_audits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.withdrawal_security_audits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.withdrawal_security_audits TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Withdrawal Clearance Nonces (single-use ticket & auth-token replay guard)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.withdrawal_clearance_nonces (
    nonce_hash TEXT PRIMARY KEY,
    reference TEXT NOT NULL,
    consumed_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_withdrawal_clearance_nonces_expires
    ON public.withdrawal_clearance_nonces (expires_at);

ALTER TABLE public.withdrawal_clearance_nonces ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.withdrawal_clearance_nonces FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.withdrawal_clearance_nonces TO service_role;

-- ----------------------------------------------------------------------------
-- 4. RPC: public.consume_withdrawal_clearance_nonce
--    Returns TRUE only on the very first insert of nonce_hash; cleans expired rows.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.consume_withdrawal_clearance_nonce(
    p_nonce_hash TEXT,
    p_reference TEXT,
    p_expires_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_hash TEXT := trim(COALESCE(p_nonce_hash, ''));
    v_ref TEXT := trim(COALESCE(p_reference, 'unknown'));
    v_exp TIMESTAMPTZ := COALESCE(p_expires_at, now() + interval '2 minutes');
    v_inserted BOOLEAN := FALSE;
BEGIN
    IF v_hash = '' OR length(v_hash) < 16 THEN
        RETURN FALSE;
    END IF;

    -- Opportunistic bounded cleanup of expired nonces
    DELETE FROM public.withdrawal_clearance_nonces
    WHERE nonce_hash IN (
        SELECT nonce_hash
        FROM public.withdrawal_clearance_nonces
        WHERE expires_at < now()
        LIMIT 250
    );

    INSERT INTO public.withdrawal_clearance_nonces (nonce_hash, reference, expires_at)
    VALUES (v_hash, v_ref, v_exp)
    ON CONFLICT (nonce_hash) DO NOTHING;

    v_inserted := FOUND;
    RETURN v_inserted;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_withdrawal_clearance_nonce(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_withdrawal_clearance_nonce(TEXT, TEXT, TIMESTAMPTZ) TO service_role;

-- ----------------------------------------------------------------------------
-- 5. RPC: public.evaluate_withdrawal_security_gate
--    Durable multi-layer risk, account, ledger, velocity, and global outflow gate.
--    IMPORTANT: When p_mode = 'inspect', NEVER auto-pause system_controls.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.evaluate_withdrawal_security_gate(
    p_user_email TEXT,
    p_reference TEXT,
    p_source TEXT,
    p_mode TEXT,
    p_gross_amount NUMERIC,
    p_net_amount NUMERIC,
    p_bank_code TEXT,
    p_account_last4 TEXT,
    p_is_new_bank BOOLEAN DEFAULT false,
    p_deferred_verify BOOLEAN DEFAULT false,
    p_actor_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_ref TEXT := trim(COALESCE(p_reference, ''));
    v_mode TEXT := lower(trim(COALESCE(p_mode, 'inspect')));
    v_gross NUMERIC(14,2) := ROUND(COALESCE(p_gross_amount, 0)::NUMERIC, 2);
    v_net NUMERIC(14,2) := ROUND(COALESCE(p_net_amount, 0)::NUMERIC, 2);

    v_transfers_paused BOOLEAN := FALSE;
    v_withdrawals_paused BOOLEAN := FALSE;
    v_hourly_cap NUMERIC(14,2) := 500000;
    v_daily_cap NUMERIC(14,2) := 2000000;
    v_instant_max NUMERIC(14,2) := 100000;
    v_auto_restore_hours INTEGER := 24;

    v_decision TEXT := 'allow';
    v_code TEXT := 'ALLOW';
    v_risk_score INTEGER := 0;
    v_reasons JSONB := '[]'::jsonb;
    v_ledger_verified BOOLEAN := TRUE;

    v_user_row JSONB;
    v_account_status TEXT;
    v_suspended_until_raw TEXT;
    v_suspended_until TIMESTAMPTZ;
    v_security_hold_raw TEXT;
    v_security_hold_until TIMESTAMPTZ;

    v_deactivated BOOLEAN := FALSE;
    v_retry_ref TEXT;
    v_has_primary_deduct BOOLEAN := FALSE;
    v_has_primary_refund BOOLEAN := FALSE;
    v_has_retry_deduct BOOLEAN := FALSE;
    v_has_retry_refund BOOLEAN := FALSE;

    v_user_hourly_count INTEGER := 0;
    v_user_daily_count INTEGER := 0;
    v_user_daily_sum NUMERIC(14,2) := 0;
    v_global_hourly_sum NUMERIC(14,2) := 0;
    v_global_daily_sum NUMERIC(14,2) := 0;
    v_now TIMESTAMPTZ := now();
    v_one_hour_ago TIMESTAMPTZ := v_now - interval '1 hour';
    v_one_day_ago TIMESTAMPTZ := v_now - interval '24 hours';
BEGIN
    -- Load durable system controls & caps
    SELECT
        COALESCE(transfers_paused, FALSE),
        COALESCE(withdrawals_paused, FALSE),
        COALESCE(withdrawal_hourly_cap_ngn, 500000),
        COALESCE(withdrawal_daily_cap_ngn, 2000000),
        COALESCE(withdrawal_instant_max_ngn, 100000),
        COALESCE(withdrawal_auto_restore_hours, 24)
    INTO
        v_transfers_paused,
        v_withdrawals_paused,
        v_hourly_cap,
        v_daily_cap,
        v_instant_max,
        v_auto_restore_hours
    FROM public.system_controls
    WHERE id = 'primary'
    LIMIT 1;

    -- Basic payload sanity checks
    IF v_email = '' OR position('@' IN v_email) = 0 THEN
        v_decision := 'block';
        v_code := 'INVALID_EMAIL';
        v_risk_score := 100;
        v_reasons := v_reasons || jsonb_build_array('Invalid user email');
    END IF;

    IF v_gross <= 0 OR v_net <= 0 OR v_net > v_gross THEN
        v_decision := 'block';
        v_code := 'INVALID_AMOUNT';
        v_risk_score := 100;
        v_reasons := v_reasons || jsonb_build_array('Invalid withdrawal gross/net amount');
    END IF;

    -- 1. Circuit breaker check
    IF v_decision <> 'block' AND (v_transfers_paused OR v_withdrawals_paused) THEN
        v_decision := 'block';
        v_code := 'CIRCUIT_BREAKER_PAUSED';
        v_risk_score := 100;
        v_reasons := v_reasons || jsonb_build_array(
            CASE
                WHEN v_transfers_paused THEN 'System emergency circuit breaker is active (transfers paused)'
                ELSE 'Withdrawals are currently paused by circuit breaker'
            END
        );
    END IF;

    -- 2. Deactivated tombstone check
    IF v_decision <> 'block' AND to_regclass('public.deactivated_users') IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 FROM public.deactivated_users WHERE lower(email) = v_email
        ) INTO v_deactivated;

        IF v_deactivated THEN
            v_decision := 'block';
            v_code := 'ACCOUNT_DEACTIVATED';
            v_risk_score := 100;
            v_reasons := v_reasons || jsonb_build_array('Account has been deactivated');
        END IF;
    END IF;

    -- 3. User status, suspension & 24h security hold checks
    IF v_decision <> 'block' AND to_regclass('public.users') IS NOT NULL THEN
        SELECT to_jsonb(u)
        INTO v_user_row
        FROM public.users u
        WHERE lower(u.email) = v_email
        LIMIT 1;

        IF v_user_row IS NULL THEN
            v_decision := 'block';
            v_code := 'USER_NOT_FOUND';
            v_risk_score := 100;
            v_reasons := v_reasons || jsonb_build_array('User account not found');
        ELSE
            v_account_status := lower(trim(COALESCE(v_user_row->>'ad_account_status', 'active')));
            IF v_account_status IN ('banned', 'perm_banned', 'temp_blocked', 'suspended', 'deactivated') THEN
                v_decision := 'block';
                v_code := 'ACCOUNT_RESTRICTED';
                v_risk_score := 100;
                v_reasons := v_reasons || jsonb_build_array('Account status restricted: ' || v_account_status);
            END IF;

            v_suspended_until_raw := NULLIF(trim(COALESCE(v_user_row->>'suspended_until', '')), '');
            IF v_decision <> 'block' AND v_suspended_until_raw IS NOT NULL THEN
                BEGIN
                    v_suspended_until := v_suspended_until_raw::TIMESTAMPTZ;
                    IF v_suspended_until > v_now THEN
                        v_decision := 'block';
                        v_code := 'ACCOUNT_SUSPENDED';
                        v_risk_score := 100;
                        v_reasons := v_reasons || jsonb_build_array('Account is temporarily suspended');
                    END IF;
                EXCEPTION WHEN OTHERS THEN
                    NULL; -- Ignore unparseable timestamp value
                END;
            END IF;

            v_security_hold_raw := NULLIF(trim(COALESCE(v_user_row->>'security_hold_until', '')), '');
            IF v_decision <> 'block' AND v_security_hold_raw IS NOT NULL THEN
                BEGIN
                    v_security_hold_until := v_security_hold_raw::TIMESTAMPTZ;
                    IF v_security_hold_until > v_now THEN
                        v_decision := 'block';
                        v_code := 'SECURITY_HOLD_ACTIVE';
                        v_risk_score := 95;
                        v_reasons := v_reasons || jsonb_build_array('Active 24-hour security hold on account');
                    END IF;
                EXCEPTION WHEN OTHERS THEN
                    NULL; -- Ignore unparseable timestamp value
                END;
            END IF;
        END IF;
    END IF;

    -- 4. Ledger debit integrity verification when pre_debited
    IF v_mode = 'pre_debited' THEN
        IF to_regclass('public.wallet_atomic_ops') IS NULL THEN
            -- Tolerate missing table only if to_regclass is null
            v_ledger_verified := TRUE;
            v_reasons := v_reasons || jsonb_build_array('wallet_atomic_ops table not present; ledger check skipped');
        ELSE
            v_ledger_verified := FALSE;

            SELECT EXISTS (
                SELECT 1
                FROM public.wallet_atomic_ops
                WHERE op_type = 'deduct'
                  AND op_reference = v_ref
                  AND lower(user_email) = v_email
                  AND amount = v_gross
            ) INTO v_has_primary_deduct;

            SELECT EXISTS (
                SELECT 1
                FROM public.wallet_atomic_ops
                WHERE op_type = 'refund'
                  AND op_reference = v_ref
                  AND lower(user_email) = v_email
            ) INTO v_has_primary_refund;

            IF v_has_primary_deduct AND NOT v_has_primary_refund THEN
                v_ledger_verified := TRUE;
            END IF;

            -- Gracefully verify retry_deduct_reference stored in payments.metadata
            IF NOT v_ledger_verified AND to_regclass('public.payments') IS NOT NULL THEN
                SELECT NULLIF(trim(COALESCE(metadata->>'retry_deduct_reference', '')), '')
                INTO v_retry_ref
                FROM public.payments
                WHERE reference = v_ref
                  AND lower(user_email) = v_email
                  AND type = 'withdrawal'
                LIMIT 1;

                IF v_retry_ref IS NOT NULL THEN
                    SELECT EXISTS (
                        SELECT 1
                        FROM public.wallet_atomic_ops
                        WHERE op_type = 'deduct'
                          AND op_reference = v_retry_ref
                          AND lower(user_email) = v_email
                          AND amount = v_gross
                    ) INTO v_has_retry_deduct;

                    SELECT EXISTS (
                        SELECT 1
                        FROM public.wallet_atomic_ops
                        WHERE op_type = 'refund'
                          AND op_reference = v_retry_ref
                          AND lower(user_email) = v_email
                    ) INTO v_has_retry_refund;

                    IF v_has_retry_deduct AND NOT v_has_retry_refund THEN
                        v_ledger_verified := TRUE;
                    END IF;
                END IF;
            END IF;

            IF NOT v_ledger_verified AND v_decision <> 'block' THEN
                v_decision := 'block';
                v_code := 'LEDGER_DEBIT_MISSING';
                v_risk_score := 100;
                v_reasons := v_reasons || jsonb_build_array('Matching wallet_atomic_ops debit entry not found or already refunded');
            END IF;
        END IF;
    END IF;

    -- 5. Durable User & Global Outflow Velocity Metrics
    IF to_regclass('public.payments') IS NOT NULL THEN
        SELECT
            COUNT(*) FILTER (WHERE created_at >= v_one_hour_ago)::INTEGER,
            COUNT(*)::INTEGER,
            COALESCE(SUM(amount), 0)::NUMERIC(14,2)
        INTO
            v_user_hourly_count,
            v_user_daily_count,
            v_user_daily_sum
        FROM public.payments
        WHERE type = 'withdrawal'
          AND lower(user_email) = v_email
          AND created_at >= v_one_day_ago
          AND lower(COALESCE(status, '')) NOT IN ('failed', 'reversed', 'cancelled', 'auto_restored')
          AND COALESCE(reference, '') <> v_ref;

        SELECT
            COALESCE(SUM(amount) FILTER (WHERE created_at >= v_one_hour_ago), 0)::NUMERIC(14,2),
            COALESCE(SUM(amount), 0)::NUMERIC(14,2)
        INTO
            v_global_hourly_sum,
            v_global_daily_sum
        FROM public.payments
        WHERE type = 'withdrawal'
          AND created_at >= v_one_day_ago
          AND lower(COALESCE(status, '')) NOT IN ('failed', 'reversed', 'cancelled', 'auto_restored')
          AND COALESCE(reference, '') <> v_ref;
    END IF;

    -- 6. Risk score & velocity enforcement
    IF p_is_new_bank THEN
        v_risk_score := v_risk_score + 15;
        v_reasons := v_reasons || jsonb_build_array('First withdrawal to this bank account');
    END IF;

    IF p_deferred_verify THEN
        v_risk_score := v_risk_score + 15;
        v_reasons := v_reasons || jsonb_build_array('Bank verification was deferred');
    END IF;

    IF v_user_hourly_count >= 3 THEN
        v_risk_score := v_risk_score + 15;
        v_reasons := v_reasons || jsonb_build_array('Elevated user hourly withdrawal frequency');
    END IF;

    IF v_user_daily_count >= 7 THEN
        v_risk_score := v_risk_score + 15;
        v_reasons := v_reasons || jsonb_build_array('Elevated user daily withdrawal frequency');
    END IF;

    IF v_gross > v_instant_max THEN
        v_risk_score := v_risk_score + 25;
        v_reasons := v_reasons || jsonb_build_array('Amount exceeds instant payout threshold');
    END IF;

    IF v_decision <> 'block' AND v_user_hourly_count >= 5 THEN
        v_decision := 'block';
        v_code := 'USER_HOURLY_VELOCITY';
        v_risk_score := GREATEST(v_risk_score, 90);
        v_reasons := v_reasons || jsonb_build_array('User hourly withdrawal count cap exceeded (max 5/hr)');
    END IF;

    IF v_decision <> 'block' AND v_user_daily_count >= 10 THEN
        v_decision := 'block';
        v_code := 'USER_DAILY_VELOCITY';
        v_risk_score := GREATEST(v_risk_score, 90);
        v_reasons := v_reasons || jsonb_build_array('User daily withdrawal count cap exceeded (max 10/24h)');
    END IF;

    IF v_decision <> 'block' AND (v_user_daily_sum + v_gross) > v_daily_cap THEN
        v_decision := 'block';
        v_code := 'USER_DAILY_CAP';
        v_risk_score := GREATEST(v_risk_score, 90);
        v_reasons := v_reasons || jsonb_build_array('User 24h withdrawal NGN cap exceeded');
    END IF;

    -- 7. Durable Global Outflow Circuit Breaker
    IF v_decision <> 'block' AND (
        (v_global_hourly_sum + v_gross) > v_hourly_cap
        OR (v_global_daily_sum + v_gross) > v_daily_cap
    ) THEN
        v_decision := 'block';
        v_code := 'GLOBAL_OUTFLOW_CAP';
        v_risk_score := 100;
        v_reasons := v_reasons || jsonb_build_array(
            CASE
                WHEN (v_global_hourly_sum + v_gross) > v_hourly_cap
                    THEN 'Global 1h outflow cap tripped'
                ELSE 'Global 24h outflow cap tripped'
            END
        );

        -- NEVER auto-pause in read-only inspect mode
        IF v_mode <> 'inspect' THEN
            UPDATE public.system_controls
            SET
                withdrawals_paused = TRUE,
                updated_by = COALESCE(NULLIF(trim(COALESCE(p_actor_email, '')), ''), 'withdrawal_security_gate'),
                reason = CASE
                    WHEN (v_global_hourly_sum + v_gross) > v_hourly_cap
                        THEN format('Auto-paused: global 1h outflow cap exceeded (sum=%s, incoming=%s, cap=%s)', v_global_hourly_sum, v_gross, v_hourly_cap)
                    ELSE format('Auto-paused: global 24h outflow cap exceeded (sum=%s, incoming=%s, cap=%s)', v_global_daily_sum, v_gross, v_daily_cap)
                END,
                updated_at = v_now
            WHERE id = 'primary';
        END IF;
    END IF;

    -- 8. Review threshold if not blocked
    IF v_decision = 'allow' AND v_gross > v_instant_max THEN
        v_decision := 'hold_review';
        v_code := 'ABOVE_INSTANT_MAX';
    ELSIF v_decision = 'allow' AND v_risk_score >= 60 THEN
        v_decision := 'hold_review';
        v_code := 'HIGH_RISK_SCORE';
    END IF;

    v_risk_score := LEAST(GREATEST(v_risk_score, 0), 100);

    RETURN jsonb_build_object(
        'decision', v_decision,
        'risk_score', v_risk_score,
        'reasons', v_reasons,
        'code', v_code,
        'ledger_verified', v_ledger_verified,
        'hourly_cap_ngn', v_hourly_cap,
        'daily_cap_ngn', v_daily_cap,
        'instant_max_ngn', v_instant_max,
        'auto_restore_hours', v_auto_restore_hours,
        'global_hourly_sum', v_global_hourly_sum,
        'global_daily_sum', v_global_daily_sum,
        'user_hourly_count', v_user_hourly_count,
        'user_daily_count', v_user_daily_count,
        'user_daily_sum', v_user_daily_sum
    );
END;
$$;

REVOKE ALL ON FUNCTION public.evaluate_withdrawal_security_gate(
    TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, TEXT, TEXT, BOOLEAN, BOOLEAN, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.evaluate_withdrawal_security_gate(
    TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, TEXT, TEXT, BOOLEAN, BOOLEAN, TEXT
) TO service_role;

-- ----------------------------------------------------------------------------
-- 6. RPC: public.update_withdrawal_circuit_breaker_cap
--    Validates bounds (10,000 .. 100,000,000), updates system_controls, logs audit.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_withdrawal_circuit_breaker_cap(
    p_hourly_cap_ngn NUMERIC,
    p_daily_cap_ngn NUMERIC,
    p_instant_max_ngn NUMERIC,
    p_admin_email TEXT,
    p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_admin TEXT := lower(trim(COALESCE(p_admin_email, '')));
    v_reason TEXT := COALESCE(NULLIF(trim(COALESCE(p_reason, '')), ''), 'Updated withdrawal circuit breaker caps');
    v_prev_hourly NUMERIC(14,2) := 500000;
    v_prev_daily NUMERIC(14,2) := 2000000;
    v_prev_instant NUMERIC(14,2) := 100000;
    v_prev_auto_restore INTEGER := 24;
    v_hourly NUMERIC(14,2);
    v_daily NUMERIC(14,2);
    v_instant NUMERIC(14,2);
    v_now TIMESTAMPTZ := now();
BEGIN
    IF v_admin = '' THEN
        RAISE EXCEPTION 'Admin email is required to update withdrawal caps';
    END IF;

    IF p_hourly_cap_ngn IS NULL OR p_hourly_cap_ngn < 10000 OR p_hourly_cap_ngn > 100000000 THEN
        RAISE EXCEPTION 'hourly_cap_ngn must be between 10000 and 100000000';
    END IF;

    SELECT
        COALESCE(withdrawal_hourly_cap_ngn, 500000),
        COALESCE(withdrawal_daily_cap_ngn, 2000000),
        COALESCE(withdrawal_instant_max_ngn, 100000),
        COALESCE(withdrawal_auto_restore_hours, 24)
    INTO
        v_prev_hourly,
        v_prev_daily,
        v_prev_instant,
        v_prev_auto_restore
    FROM public.system_controls
    WHERE id = 'primary'
    LIMIT 1;

    v_hourly := ROUND(p_hourly_cap_ngn::NUMERIC, 2);

    IF p_daily_cap_ngn IS NULL THEN
        v_daily := GREATEST(COALESCE(v_prev_daily, 2000000), v_hourly);
    ELSE
        IF p_daily_cap_ngn < 10000 OR p_daily_cap_ngn > 100000000 THEN
            RAISE EXCEPTION 'daily_cap_ngn must be between 10000 and 100000000';
        END IF;
        v_daily := ROUND(p_daily_cap_ngn::NUMERIC, 2);
    END IF;

    IF v_daily < v_hourly THEN
        RAISE EXCEPTION 'daily_cap_ngn must be greater than or equal to hourly_cap_ngn';
    END IF;

    IF p_instant_max_ngn IS NULL THEN
        v_instant := LEAST(COALESCE(v_prev_instant, 100000), v_hourly);
    ELSE
        IF p_instant_max_ngn < 10000 OR p_instant_max_ngn > 100000000 THEN
            RAISE EXCEPTION 'instant_max_ngn must be between 10000 and 100000000';
        END IF;
        v_instant := ROUND(p_instant_max_ngn::NUMERIC, 2);
    END IF;

    INSERT INTO public.system_controls (
        id,
        transfers_paused,
        withdrawals_paused,
        withdrawal_hourly_cap_ngn,
        withdrawal_daily_cap_ngn,
        withdrawal_instant_max_ngn,
        withdrawal_auto_restore_hours,
        updated_by,
        reason,
        updated_at
    )
    VALUES (
        'primary',
        FALSE,
        FALSE,
        v_hourly,
        v_daily,
        v_instant,
        COALESCE(v_prev_auto_restore, 24),
        v_admin,
        v_reason,
        v_now
    )
    ON CONFLICT (id) DO UPDATE SET
        withdrawal_hourly_cap_ngn = EXCLUDED.withdrawal_hourly_cap_ngn,
        withdrawal_daily_cap_ngn = EXCLUDED.withdrawal_daily_cap_ngn,
        withdrawal_instant_max_ngn = EXCLUDED.withdrawal_instant_max_ngn,
        updated_by = EXCLUDED.updated_by,
        reason = EXCLUDED.reason,
        updated_at = EXCLUDED.updated_at;

    IF to_regclass('public.admin_audit_logs') IS NOT NULL THEN
        INSERT INTO public.admin_audit_logs (
            admin_email,
            action,
            target_id,
            target_type,
            previous_state,
            new_state,
            reason
        )
        VALUES (
            v_admin,
            'update_withdrawal_circuit_breaker_cap',
            'primary',
            'system_controls',
            jsonb_build_object(
                'withdrawal_hourly_cap_ngn', v_prev_hourly,
                'withdrawal_daily_cap_ngn', v_prev_daily,
                'withdrawal_instant_max_ngn', v_prev_instant
            ),
            jsonb_build_object(
                'withdrawal_hourly_cap_ngn', v_hourly,
                'withdrawal_daily_cap_ngn', v_daily,
                'withdrawal_instant_max_ngn', v_instant
            ),
            v_reason
        );
    END IF;

    RETURN jsonb_build_object(
        'success', TRUE,
        'previous', jsonb_build_object(
            'hourlyCapNgn', v_prev_hourly,
            'dailyCapNgn', v_prev_daily,
            'instantMaxNgn', v_prev_instant
        ),
        'updated', jsonb_build_object(
            'hourlyCapNgn', v_hourly,
            'dailyCapNgn', v_daily,
            'instantMaxNgn', v_instant,
            'autoRestoreHours', COALESCE(v_prev_auto_restore, 24),
            'updatedBy', v_admin,
            'updatedAt', v_now
        )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.update_withdrawal_circuit_breaker_cap(NUMERIC, NUMERIC, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_withdrawal_circuit_breaker_cap(NUMERIC, NUMERIC, NUMERIC, TEXT, TEXT) TO service_role;

COMMIT;

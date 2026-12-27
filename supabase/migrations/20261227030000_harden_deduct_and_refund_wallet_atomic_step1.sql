-- ==============================================================================
-- Migration: 20261227030000_harden_deduct_and_refund_wallet_atomic_step1.sql
-- Purpose (Step 1 — P0-1, P0-2, P0-3):
--   1. public.deduct_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT):
--      - Enforce user_email AND amount match on op_reference idempotency hits
--        in BOTH the pre-lock read check and the post-INSERT ON CONFLICT race
--        check. Mismatched user/amount returns:
--          { success: false, code: 'IDEMPOTENCY_CONFLICT', error: 'Idempotency key conflict.' }
--        (Closes cross-user balance-mint / amount-tamper already_processed bug.)
--      - Function-header SET search_path = public, pg_temp,
--        SET statement_timeout = '5s', SET lock_timeout = '2s' (no SET LOCAL).
--      - Guard against NaN / Infinity / NUMERIC(12,2) overflow.
--      - Preserve ALL existing circuit breaker, account status, deactivation,
--        minimum withdrawal (NGN 165 / intl 1500), NGN 100 reserve, append-only
--        wallet_atomic_ops, LOCK_TIMEOUT, and service_role-only grants.
--
--   2. public.refund_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT):
--      - Function-header SET search_path = public, pg_temp,
--        SET statement_timeout = '5s', SET lock_timeout = '2s'.
--      - Require non-empty p_reference for all refunds (reject NULL/blank).
--      - Acquire public.users FOR UPDATE row lock BEFORE any write to
--        public.wallet_atomic_ops.
--      - Zero DELETE statements against append-only public.wallet_atomic_ops.
--      - Case-insensitive lower(trim(COALESCE(p_reason, ''))) LIKE 'withdrawal%'
--        (and also inherits withdrawal semantics from original deduct reason so
--        callers cannot bypass the settled-withdrawal guard or withdrawal counter
--        decrement by passing a non-withdrawal p_reason).
--      - Idempotent 'refund' check verifying matching (user_email, amount);
--        mismatch returns IDEMPOTENCY_CONFLICT.
--      - For ALL refunds (both withdrawal AND non-withdrawal), require a matching
--        'deduct' row in public.wallet_atomic_ops with matching
--        lower(trim(user_email)) AND ROUND(amount::numeric, 2).
--      - Preserve service_role-only EXECUTE grant.
--
-- Manual Execution Required:
--   npx supabase db query --remote --yes -f supabase/migrations/20261227030000_harden_deduct_and_refund_wallet_atomic_step1.sql
--
-- Forward-only, idempotent, transaction-safe.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.deduct_wallet_atomic(
    p_user_email TEXT,
    p_amount NUMERIC,
    p_reason TEXT DEFAULT 'wallet_spend',
    p_reference TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_ref TEXT := NULLIF(trim(COALESCE(p_reference, '')), '');
    v_amount NUMERIC(12,2);
    v_existing_email TEXT;
    v_existing_amount NUMERIC(12,2);
    v_current_balance NUMERIC(12,2);
    v_current_withdrawal NUMERIC(12,2);
    v_country_clean TEXT;
    v_acct_status TEXT;
    v_suspended_until TIMESTAMPTZ;
    v_new_balance NUMERIC(12,2);
    v_new_withdrawal NUMERIC(12,2);
    v_is_withdrawal BOOLEAN := (lower(trim(COALESCE(p_reason, ''))) LIKE 'withdrawal%');
    v_unwithdrawable_reserve CONSTANT NUMERIC(12,2) := 100.00;
    v_min_withdrawal NUMERIC(12,2) := 165.00;
BEGIN
    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'User email is required');
    END IF;

    IF p_amount IS NULL OR p_amount = 'NaN'::numeric OR p_amount <= 0 OR p_amount > 9999999999.99 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid deduction amount');
    END IF;

    IF public.is_financial_circuit_breaker_active(COALESCE(p_reason, 'wallet_spend')) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CIRCUIT_BREAKER_ACTIVE',
            'error', 'Wallet debits and withdrawals are temporarily paused for security reconciliation'
        );
    END IF;

    v_amount := ROUND(p_amount::numeric, 2);
    IF v_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid deduction amount');
    END IF;

    -- Fast read-only idempotency check verifying exact user_email AND amount match
    IF v_ref IS NOT NULL THEN
        SELECT lower(trim(user_email)), ROUND(amount::numeric, 2)
        INTO v_existing_email, v_existing_amount
        FROM public.wallet_atomic_ops
        WHERE op_reference = v_ref AND op_type = 'deduct'
        LIMIT 1;

        IF FOUND THEN
            IF v_existing_email IS DISTINCT FROM v_email OR v_existing_amount IS DISTINCT FROM v_amount THEN
                RETURN jsonb_build_object(
                    'success', false,
                    'code', 'IDEMPOTENCY_CONFLICT',
                    'error', 'Idempotency key conflict.',
                    'reference', v_ref
                );
            END IF;

            SELECT COALESCE(balance, 0.00), COALESCE(withdrawal, 0.00)
            INTO v_current_balance, v_current_withdrawal
            FROM public.users
            WHERE lower(email) = v_email;

            RETURN jsonb_build_object(
                'success', true,
                'already_processed', true,
                'previous_balance', COALESCE(v_current_balance, 0.00),
                'new_balance', COALESCE(v_current_balance, 0.00),
                'new_withdrawal', COALESCE(v_current_withdrawal, 0.00),
                'amount_deducted', 0.00,
                'reference', v_ref,
                'reason', p_reason
            );
        END IF;
    END IF;

    -- Lock user row FIRST so concurrent retries with the same reference serialize safely
    SELECT
        COALESCE(balance, 0.00),
        COALESCE(withdrawal, 0.00),
        LOWER(TRIM(COALESCE(country, 'nigeria'))),
        LOWER(COALESCE(ad_account_status, 'active')),
        suspended_until
    INTO v_current_balance, v_current_withdrawal, v_country_clean, v_acct_status, v_suspended_until
    FROM public.users
    WHERE lower(email) = v_email
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'USER_NOT_FOUND', 'error', 'User not found');
    END IF;

    IF v_acct_status IN ('banned', 'perm_banned', 'temp_blocked', 'suspended', 'deactivated')
       OR (v_suspended_until IS NOT NULL AND v_suspended_until > NOW())
       OR EXISTS (SELECT 1 FROM public.deactivated_users du WHERE lower(du.email) = v_email) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ACCOUNT_RESTRICTED',
            'error', 'Account is restricted or deactivated'
        );
    END IF;

    IF v_is_withdrawal THEN
        IF v_country_clean = ''
           OR v_country_clean IN ('nigeria', 'ng', 'nga', 'ngn', 'federal republic of nigeria', 'null', 'undefined', 'placeholder')
           OR v_country_clean ~* '\mnigeria\M' THEN
            v_min_withdrawal := 165.00;
        ELSE
            v_min_withdrawal := 1500.00;
        END IF;

        IF v_amount < v_min_withdrawal THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'BELOW_MIN_WITHDRAWAL',
                'error', 'Minimum withdrawal amount per transaction is ₦' || TO_CHAR(v_min_withdrawal, 'FM999,999,990.00'),
                'current_balance', v_current_balance
            );
        END IF;

        IF v_current_balance < (v_min_withdrawal + v_unwithdrawable_reserve) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'WITHDRAWAL_RESERVE_VIOLATION',
                'error', 'Minimum wallet balance required to withdraw is ₦' || TO_CHAR(v_min_withdrawal + v_unwithdrawable_reserve, 'FM999,999,990.00') || ' (includes ₦100.00 unwithdrawable reserve).',
                'current_balance', v_current_balance
            );
        END IF;
    END IF;

    IF v_current_balance < v_amount THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INSUFFICIENT_BALANCE',
            'error', 'Insufficient wallet balance',
            'current_balance', v_current_balance
        );
    END IF;

    v_new_balance := ROUND(v_current_balance - v_amount, 2);

    IF v_is_withdrawal AND v_new_balance < v_unwithdrawable_reserve THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'WITHDRAWAL_RESERVE_VIOLATION',
            'error', 'Withdrawals must leave at least ₦100.00 unwithdrawable reserve in your wallet.',
            'current_balance', v_current_balance
        );
    END IF;

    -- Insert idempotency marker ONLY after all validations succeed (append-only safe)
    IF v_ref IS NOT NULL THEN
        INSERT INTO public.wallet_atomic_ops (op_reference, op_type, user_email, amount, reason)
        VALUES (v_ref, 'deduct', v_email, v_amount, p_reason)
        ON CONFLICT (op_reference, op_type) DO NOTHING;

        IF NOT FOUND THEN
            SELECT lower(trim(user_email)), ROUND(amount::numeric, 2)
            INTO v_existing_email, v_existing_amount
            FROM public.wallet_atomic_ops
            WHERE op_reference = v_ref AND op_type = 'deduct'
            LIMIT 1;

            IF v_existing_email IS DISTINCT FROM v_email OR v_existing_amount IS DISTINCT FROM v_amount THEN
                RETURN jsonb_build_object(
                    'success', false,
                    'code', 'IDEMPOTENCY_CONFLICT',
                    'error', 'Idempotency key conflict.',
                    'reference', v_ref
                );
            END IF;

            RETURN jsonb_build_object(
                'success', true,
                'already_processed', true,
                'previous_balance', v_current_balance,
                'new_balance', v_current_balance,
                'new_withdrawal', v_current_withdrawal,
                'amount_deducted', 0.00,
                'reference', v_ref,
                'reason', p_reason
            );
        END IF;
    END IF;

    v_new_withdrawal := CASE
        WHEN v_is_withdrawal THEN ROUND(v_current_withdrawal + v_amount, 2)
        ELSE v_current_withdrawal
    END;

    UPDATE public.users
    SET balance = v_new_balance,
        withdrawal = v_new_withdrawal,
        last_active_at = now()
    WHERE lower(email) = v_email;

    RETURN jsonb_build_object(
        'success', true,
        'already_processed', false,
        'previous_balance', v_current_balance,
        'new_balance', v_new_balance,
        'new_withdrawal', v_new_withdrawal,
        'amount_deducted', v_amount,
        'reference', v_ref,
        'reason', p_reason
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.deduct_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deduct_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.refund_wallet_atomic(
    p_user_email TEXT,
    p_amount NUMERIC,
    p_reason TEXT DEFAULT 'wallet_spend_rollback',
    p_reference TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_ref TEXT := NULLIF(trim(COALESCE(p_reference, '')), '');
    v_amount NUMERIC(12,2);
    v_current_balance NUMERIC(12,2);
    v_current_withdrawal NUMERIC(12,2);
    v_new_balance NUMERIC(12,2);
    v_new_withdrawal NUMERIC(12,2);
    v_is_withdrawal_rollback BOOLEAN := (lower(trim(COALESCE(p_reason, ''))) LIKE 'withdrawal%');
    v_existing_email TEXT;
    v_existing_amount NUMERIC(12,2);
    v_deduct_email TEXT;
    v_deduct_amount NUMERIC(12,2);
    v_deduct_reason TEXT;
    v_parent_payment_ref TEXT;
    v_payment_status TEXT;
BEGIN
    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'User email is required');
    END IF;

    IF v_ref IS NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Refund reference is required');
    END IF;

    IF p_amount IS NULL OR p_amount = 'NaN'::numeric OR p_amount <= 0 OR p_amount > 9999999999.99 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid refund amount');
    END IF;

    v_amount := ROUND(p_amount::numeric, 2);
    IF v_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid refund amount');
    END IF;

    -- 1. For ALL refunds (withdrawal and non-withdrawal), read the immutable 'deduct'
    --    record FIRST (zero row locks) to verify exact user_email and amount AND
    --    inherit withdrawal semantics before acquiring any row locks.
    SELECT lower(trim(user_email)), ROUND(amount::numeric, 2), reason
    INTO v_deduct_email, v_deduct_amount, v_deduct_reason
    FROM public.wallet_atomic_ops
    WHERE op_reference = v_ref AND op_type = 'deduct'
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MISSING_DEDUCTION_RECORD',
            'error', 'Cannot refund without a matching deduction record',
            'reference', v_ref
        );
    END IF;

    IF v_deduct_email IS DISTINCT FROM v_email OR v_deduct_amount IS DISTINCT FROM v_amount THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'IDEMPOTENCY_CONFLICT',
            'error', 'Refund does not match original deduction user or amount.',
            'reference', v_ref
        );
    END IF;

    -- Inherit withdrawal semantics from either caller reason or original deduct reason
    -- (case-insensitive) so callers cannot bypass the settled-withdrawal guard.
    v_is_withdrawal_rollback := v_is_withdrawal_rollback
        OR (lower(trim(COALESCE(v_deduct_reason, ''))) LIKE 'withdrawal%');

    -- 2. For withdrawal rollbacks, lock the matching public.payments row FOR UPDATE
    --    BEFORE locking public.users FOR UPDATE. Matches settle_withdrawal_atomic
    --    (payments -> users) so concurrent settlement cannot race into a double-payout.
    IF v_is_withdrawal_rollback THEN
        IF starts_with(v_ref, 'payout_retry_') THEN
            v_parent_payment_ref := NULLIF(regexp_replace(v_ref, '^payout_retry_(.+)_[0-9]+$', '\1'), v_ref);
            IF v_parent_payment_ref IS NOT NULL THEN
                SELECT status INTO v_payment_status
                FROM public.payments
                WHERE reference = v_parent_payment_ref
                  AND type = 'withdrawal'
                  AND metadata->>'retry_deduct_reference' = v_ref
                LIMIT 1
                FOR UPDATE;
            END IF;
        ELSE
            SELECT status INTO v_payment_status
            FROM public.payments
            WHERE reference = v_ref AND type = 'withdrawal'
            LIMIT 1
            FOR UPDATE;
        END IF;

        IF v_payment_status = 'success' THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'WITHDRAWAL_ALREADY_SETTLED',
                'error', 'Cannot refund an already-settled withdrawal',
                'reference', v_ref
            );
        END IF;
    END IF;

    -- 3. Acquire user row lock BEFORE any insert into public.wallet_atomic_ops.
    SELECT COALESCE(balance, 0.00), COALESCE(withdrawal, 0.00)
    INTO v_current_balance, v_current_withdrawal
    FROM public.users
    WHERE lower(email) = v_email
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'USER_NOT_FOUND', 'error', 'User not found');
    END IF;

    -- 4. Check existing refund record for idempotency & conflict detection
    SELECT lower(trim(user_email)), ROUND(amount::numeric, 2)
    INTO v_existing_email, v_existing_amount
    FROM public.wallet_atomic_ops
    WHERE op_reference = v_ref AND op_type = 'refund'
    LIMIT 1;

    IF FOUND THEN
        IF v_existing_email IS DISTINCT FROM v_email OR v_existing_amount IS DISTINCT FROM v_amount THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'IDEMPOTENCY_CONFLICT',
                'error', 'Idempotency key conflict.',
                'reference', v_ref
            );
        END IF;

        RETURN jsonb_build_object(
            'success', true,
            'already_processed', true,
            'previous_balance', v_current_balance,
            'new_balance', v_current_balance,
            'new_withdrawal', v_current_withdrawal,
            'amount_refunded', 0.00,
            'reference', v_ref,
            'reason', p_reason
        );
    END IF;

    -- 5. Append-only idempotency insert (performed only after locks & validations pass)
    INSERT INTO public.wallet_atomic_ops (op_reference, op_type, user_email, amount, reason)
    VALUES (v_ref, 'refund', v_email, v_amount, p_reason)
    ON CONFLICT (op_reference, op_type) DO NOTHING;

    IF NOT FOUND THEN
        SELECT lower(trim(user_email)), ROUND(amount::numeric, 2)
        INTO v_existing_email, v_existing_amount
        FROM public.wallet_atomic_ops
        WHERE op_reference = v_ref AND op_type = 'refund'
        LIMIT 1;

        IF v_existing_email IS DISTINCT FROM v_email OR v_existing_amount IS DISTINCT FROM v_amount THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'IDEMPOTENCY_CONFLICT',
                'error', 'Idempotency key conflict.',
                'reference', v_ref
            );
        END IF;

        RETURN jsonb_build_object(
            'success', true,
            'already_processed', true,
            'previous_balance', v_current_balance,
            'new_balance', v_current_balance,
            'new_withdrawal', v_current_withdrawal,
            'amount_refunded', 0.00,
            'reference', v_ref,
            'reason', p_reason
        );
    END IF;

    v_new_balance := ROUND(v_current_balance + v_amount, 2);
    v_new_withdrawal := CASE
        WHEN v_is_withdrawal_rollback THEN GREATEST(0.00, ROUND(v_current_withdrawal - v_amount, 2))
        ELSE v_current_withdrawal
    END;

    UPDATE public.users
    SET balance = v_new_balance,
        withdrawal = v_new_withdrawal
    WHERE lower(email) = v_email;

    RETURN jsonb_build_object(
        'success', true,
        'already_processed', false,
        'previous_balance', v_current_balance,
        'new_balance', v_new_balance,
        'new_withdrawal', v_new_withdrawal,
        'amount_refunded', v_amount,
        'reference', v_ref,
        'reason', p_reason
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.refund_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refund_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT) TO service_role;

-- Re-affirm delegation wrappers so legacy non-idempotent 007 bodies cannot survive drift
CREATE OR REPLACE FUNCTION public.spend_wallet_balance_atomic(
    p_user_email TEXT,
    p_amount NUMERIC,
    p_reason TEXT DEFAULT 'wallet_spend',
    p_reference TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
BEGIN
    RETURN public.deduct_wallet_atomic(p_user_email, p_amount, p_reason, p_reference);
END;
$$;

REVOKE ALL ON FUNCTION public.spend_wallet_balance_atomic(TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.spend_wallet_balance_atomic(TEXT, NUMERIC, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.refund_wallet_deduction_atomic(
    p_user_email TEXT,
    p_amount NUMERIC,
    p_reason TEXT DEFAULT 'wallet_spend_rollback',
    p_reference TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
BEGIN
    RETURN public.refund_wallet_atomic(p_user_email, p_amount, p_reason, p_reference);
END;
$$;

REVOKE ALL ON FUNCTION public.refund_wallet_deduction_atomic(TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refund_wallet_deduction_atomic(TEXT, NUMERIC, TEXT, TEXT) TO service_role;

COMMIT;

-- ==============================================================================
-- Migration: 20261227040000_security_hold_defense_in_depth_step5.sql
-- Purpose (Step 5 — P1 Defense-in-Depth):
--   1. public.deduct_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT):
--      - Preserves EVERY Step 1 fix from 20261227030000 verbatim (user_email +
--        amount idempotency conflict check in both fast-path and post-INSERT
--        race check, NaN/Infinity/NUMERIC(12,2) overflow guard, circuit breaker,
--        account status, deactivation, min withdrawal NGN 165 / intl 1500,
--        NGN 100 reserve, append-only wallet_atomic_ops, LOCK_TIMEOUT,
--        function-header SET search_path = public, pg_temp, statement_timeout='5s',
--        lock_timeout='2s', service_role-only EXECUTE grant).
--      - Adds defense-in-depth security_hold_until check inside the FOR UPDATE
--        row lock, rejecting active 24h security holds with code 'SECURITY_HOLD'.
--
--   2. public.initiate_atomic_withdrawal(TEXT, NUMERIC, NUMERIC, BOOLEAN):
--      - Preserves ALL existing checks from 20261221030000 (circuit breaker,
--        deactivation, min withdrawal NGN 165 / intl 1500, NGN 100 reserve,
--        balance checks, service_role-only EXECUTE grant).
--      - Upgrades to function-header SET search_path = public, pg_temp,
--        SET statement_timeout = '5s', SET lock_timeout = '2s' (no SET LOCAL).
--      - Adds NaN / overflow guard, ad_account_status / suspended_until check,
--        and defense-in-depth security_hold_until check (code 'SECURITY_HOLD').
--
-- Manual Execution Required:
--   npx supabase db query --remote --yes -f supabase/migrations/20261227040000_security_hold_defense_in_depth_step5.sql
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
    v_security_hold_until TIMESTAMPTZ;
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
        suspended_until,
        security_hold_until
    INTO v_current_balance, v_current_withdrawal, v_country_clean, v_acct_status, v_suspended_until, v_security_hold_until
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

    IF v_security_hold_until IS NOT NULL AND v_security_hold_until > NOW() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'SECURITY_HOLD',
            'error', 'Account is on a temporary 24-hour security hold.'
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

CREATE OR REPLACE FUNCTION public.initiate_atomic_withdrawal(
    p_email TEXT,
    p_amount NUMERIC(12, 2),
    p_min_amount NUMERIC(12, 2) DEFAULT NULL,
    p_is_admin BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_user RECORD;
    v_email_clean TEXT;
    v_current_bal NUMERIC(12, 2);
    v_current_withdrawn NUMERIC(12, 2);
    v_new_bal NUMERIC(12, 2);
    v_new_withdrawn NUMERIC(12, 2);
    v_effective_min NUMERIC(12, 2);
    v_unwithdrawable_reserve CONSTANT NUMERIC(12, 2) := 100.00;
    v_required_bal NUMERIC(12, 2);
    v_country_clean TEXT;
    v_acct_status TEXT;
BEGIN
    v_email_clean := LOWER(TRIM(COALESCE(p_email, '')));

    IF public.is_financial_circuit_breaker_active('withdrawal') THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CIRCUIT_BREAKER_ACTIVE',
            'error', 'Withdrawals are temporarily paused for security reconciliation.'
        );
    END IF;

    IF v_email_clean = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid user email');
    END IF;

    IF p_amount IS NULL OR p_amount = 'NaN'::numeric OR p_amount <= 0 OR p_amount > 9999999999.99 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid withdrawal amount');
    END IF;

    SELECT
        id,
        email,
        country,
        balance,
        withdrawal,
        phone,
        monetized,
        monetization_clicks,
        atw_tier,
        ad_account_status,
        suspended_until,
        security_hold_until
    INTO v_user
    FROM public.users
    WHERE LOWER(email) = v_email_clean
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'USER_NOT_FOUND', 'error', 'User account not found');
    END IF;

    v_acct_status := LOWER(COALESCE(v_user.ad_account_status, 'active'));
    IF v_acct_status IN ('banned', 'perm_banned', 'temp_blocked', 'suspended', 'deactivated')
       OR (v_user.suspended_until IS NOT NULL AND v_user.suspended_until > NOW())
       OR EXISTS (SELECT 1 FROM public.deactivated_users du WHERE lower(du.email) = v_email_clean) THEN
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_RESTRICTED', 'error', 'Account is restricted or deactivated');
    END IF;

    IF v_user.security_hold_until IS NOT NULL AND v_user.security_hold_until > NOW() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'SECURITY_HOLD',
            'error', 'Account is on a temporary 24-hour security hold.'
        );
    END IF;

    v_country_clean := LOWER(TRIM(COALESCE(v_user.country, 'nigeria')));
    IF v_country_clean = ''
       OR v_country_clean IN ('nigeria', 'ng', 'nga', 'ngn', 'federal republic of nigeria', 'null', 'undefined', 'placeholder')
       OR v_country_clean ~* '\mnigeria\M' THEN
        -- Enforce floor of ₦165 even if a caller passes a lower p_min_amount
        v_effective_min := GREATEST(COALESCE(p_min_amount, 165.00), 165.00);
    ELSE
        -- $1 USD = ₦1,500 NGN at NGN_PER_USD = 1500
        v_effective_min := GREATEST(COALESCE(p_min_amount, 1500.00), 1500.00);
    END IF;

    v_current_bal := COALESCE(v_user.balance, 0.00);
    v_current_withdrawn := COALESCE(v_user.withdrawal, 0.00);
    v_required_bal := ROUND(v_effective_min + v_unwithdrawable_reserve, 2);

    IF p_amount < v_effective_min THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'BELOW_MIN_WITHDRAWAL',
            'error', 'Minimum withdrawal amount per transaction is ₦' || TO_CHAR(v_effective_min, 'FM999,999,990.00')
        );
    END IF;

    IF v_current_bal < v_required_bal THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'WITHDRAWAL_RESERVE_VIOLATION',
            'error', 'Minimum wallet balance required to withdraw is ₦' || TO_CHAR(v_required_bal, 'FM999,999,990.00') || ' (includes ₦100.00 unwithdrawable reserve). Current balance is ₦' || TO_CHAR(v_current_bal, 'FM999,999,990.00')
        );
    END IF;

    IF p_amount > v_current_bal THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INSUFFICIENT_BALANCE',
            'error', 'Insufficient available balance. Your balance is ₦' || TO_CHAR(v_current_bal, 'FM999,999,990.00')
        );
    END IF;

    v_new_bal := ROUND(v_current_bal - p_amount, 2);
    IF v_new_bal < v_unwithdrawable_reserve THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'WITHDRAWAL_RESERVE_VIOLATION',
            'error', 'Withdrawals must leave at least ₦100.00 unwithdrawable reserve in your wallet. Maximum withdrawable right now is ₦' || TO_CHAR(GREATEST(0.00, v_current_bal - v_unwithdrawable_reserve), 'FM999,999,990.00')
        );
    END IF;

    v_new_withdrawn := ROUND(v_current_withdrawn + p_amount, 2);

    UPDATE public.users
    SET balance = v_new_bal,
        withdrawal = v_new_withdrawn,
        last_active_at = now()
    WHERE id = v_user.id;

    RETURN jsonb_build_object(
        'success', true,
        'previous_balance', v_current_bal,
        'new_balance', v_new_bal,
        'new_withdrawal', v_new_withdrawn,
        'unwithdrawable_reserve', v_unwithdrawable_reserve,
        'phone', v_user.phone
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.initiate_atomic_withdrawal(TEXT, NUMERIC, NUMERIC, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.initiate_atomic_withdrawal(TEXT, NUMERIC, NUMERIC, BOOLEAN) TO service_role;

COMMIT;
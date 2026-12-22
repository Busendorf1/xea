-- ============================================================================
-- Migration: 20261221030000_financial_rpcs_locks_withdrawals_and_reconciliation.sql
-- Purpose:
--   1. BIZ-09 (₦165 Min Withdrawal + ₦100 Unwithdrawable Reserve -> ₦265 Min Bal):
--      - Enforce `p_amount >= 165.00` (USD: >= ₦1,500) AND `balance - debit >= 100.00`
--        in BOTH `public.initiate_atomic_withdrawal` AND `public.deduct_wallet_atomic`
--        (when `p_reason LIKE 'withdrawal%'`).
--   2. Append-Only Compatibility Fix (Critical!):
--      - Prior `deduct_wallet_atomic` and `execute_p2p_transfer_atomic` ran
--        `DELETE FROM public.wallet_atomic_ops` on validation failure, colliding
--        with `trg_wallet_atomic_ops_immutable` (ERRCODE 55000). Both RPCs now
--        lock rows & validate ALL invariants BEFORE inserting into
--        `wallet_atomic_ops`, preserving full atomic idempotency with zero DELETEs.
--   3. BIZ-07 / H-06 (Neutral Recipient Hold / Restriction Message):
--      - `execute_p2p_transfer_atomic` returns a neutral unavailable message
--        ('Recipient cannot receive transfers right now.') instead of revealing
--        security holds or restriction states on another user's account.
--   4. LCK (Timeouts + 64-bit `hashtextextended` Advisory Locks):
--      - Add `SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '10s';`
--        and replace all 32-bit `hashtext(...)` calls with overflow-safe
--        `hashtextextended(..., 0)` across `initiate_atomic_withdrawal`,
--        `deduct_wallet_atomic`, `execute_p2p_transfer_atomic`,
--        `flush_agent_commission_shards_atomic`, `apply_agent_commission_atomic`,
--        `credit_affiliate_platform_share_atomic`, and `claim_ad_earning_atomic`.
--      - Preserves user mandates: `earnerIsAgent` (1%/2% deducted from earner),
--        affiliate pool (1.8% of ad CPI), 18% minimum platform charge
--        (49.2% mandatory 20s -> 82% total with optional 20s).
--   5. BIZ-14 & C-10 (Reconciliation + Auto Circuit Breaker):
--      - Upgrade `get_admin_reconciliation_metrics()` with `total_user_wallets_naira`
--        and full conservation breakdown (deposits + earnings + refunds -
--        withdrawals - ad_spend - fees - forfeitures vs wallet balances + shards).
--      - Upgrade `run_ledger_reconciliation_cron()` so any transfer variance > 0
--        durably sets `system_controls` pause flags (`transfers_paused = TRUE`,
--        `withdrawals_paused = TRUE`) and logs `admin_audit_logs`.
--
-- Idempotent & transaction-safe.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. BIZ-09 + LCK: `initiate_atomic_withdrawal` (₦165 Min + ₦100 Reserve)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.initiate_atomic_withdrawal(
    p_email TEXT,
    p_amount NUMERIC(12, 2),
    p_min_amount NUMERIC(12, 2) DEFAULT NULL,
    p_is_admin BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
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
BEGIN
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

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

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid withdrawal amount');
    END IF;

    SELECT id, email, country, balance, withdrawal, phone, monetized, monetization_clicks, atw_tier
    INTO v_user
    FROM public.users
    WHERE LOWER(email) = v_email_clean
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'USER_NOT_FOUND', 'error', 'User account not found');
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE lower(du.email) = v_email_clean) THEN
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_RESTRICTED', 'error', 'Account is deactivated');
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

-- ----------------------------------------------------------------------------
-- 2. BIZ-09 + LCK + Append-Only Safe: `deduct_wallet_atomic`
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.deduct_wallet_atomic(
    p_user_email TEXT,
    p_amount NUMERIC,
    p_reason TEXT DEFAULT 'wallet_spend',
    p_reference TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_ref TEXT := NULLIF(trim(COALESCE(p_reference, '')), '');
    v_amount NUMERIC(12,2);
    v_current_balance NUMERIC(12,2);
    v_current_withdrawal NUMERIC(12,2);
    v_country_clean TEXT;
    v_acct_status TEXT;
    v_suspended_until TIMESTAMPTZ;
    v_new_balance NUMERIC(12,2);
    v_new_withdrawal NUMERIC(12,2);
    v_is_withdrawal BOOLEAN := (lower(COALESCE(p_reason, '')) LIKE 'withdrawal%');
    v_unwithdrawable_reserve CONSTANT NUMERIC(12,2) := 100.00;
    v_min_withdrawal NUMERIC(12,2) := 165.00;
BEGIN
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'User email is required');
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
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

    -- Fast read-only idempotency check (never inserts before validations pass)
    IF v_ref IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.wallet_atomic_ops
        WHERE op_reference = v_ref AND op_type = 'deduct'
    ) THEN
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

    -- Insert idempotency marker ONLY after all validations succeed (append-only safe: zero DELETEs)
    IF v_ref IS NOT NULL THEN
        INSERT INTO public.wallet_atomic_ops (op_reference, op_type, user_email, amount, reason)
        VALUES (v_ref, 'deduct', v_email, v_amount, p_reason)
        ON CONFLICT (op_reference, op_type) DO NOTHING;

        IF NOT FOUND THEN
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

-- ----------------------------------------------------------------------------
-- 3. BIZ-07 / H-06 + LCK + Append-Only Safe: `execute_p2p_transfer_atomic`
-- ----------------------------------------------------------------------------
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
SET search_path = pg_catalog, public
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
    v_recent_tx_count INTEGER := 0;
    v_recent_unique_recipients INTEGER := 0;
    v_recipient_seen_today BOOLEAN := FALSE;
    v_sender_acct UUID;
    v_recipient_acct UUID;
    v_sender_ref TEXT;
    v_recipient_ref TEXT;
    v_formatted_naira TEXT;
BEGIN
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

    IF public.is_financial_circuit_breaker_active('transfer') THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CIRCUIT_BREAKER_ACTIVE',
            'error', 'P2P transfers are temporarily paused for security reconciliation'
        );
    END IF;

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

    -- 1. Read-only idempotency check first (never inserts before validations pass)
    SELECT user_email, amount
    INTO v_row
    FROM public.wallet_atomic_ops
    WHERE op_reference = v_sender_ref
      AND op_type = 'transfer'
    LIMIT 1;

    IF FOUND THEN
        IF LOWER(TRIM(COALESCE(v_row.user_email, ''))) <> v_sender_email THEN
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

        v_sender_handle := '@' || ltrim(COALESCE(NULLIF(TRIM(COALESCE(p_sender_username, v_sender_uname, '')), ''), 'user'), '@');
        v_recipient_handle := '@' || ltrim(COALESCE(NULLIF(TRIM(COALESCE(p_recipient_username, v_recipient_uname, '')), ''), 'user'), '@');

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

    -- 2. Canonical ordered row-level locking (ORDER BY id ASC FOR UPDATE) prevents AB-BA deadlocks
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
        RETURN jsonb_build_object('success', false, 'code', 'SENDER_NOT_FOUND', 'error', 'Sender account not found');
    END IF;

    IF v_recipient_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'RECIPIENT_UNAVAILABLE', 'error', 'Recipient cannot receive transfers right now.');
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE LOWER(du.email) = v_sender_email) THEN
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_RESTRICTED', 'error', 'Your account is deactivated.');
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE LOWER(du.email) = v_recipient_email) THEN
        RETURN jsonb_build_object('success', false, 'code', 'RECIPIENT_UNAVAILABLE', 'error', 'Recipient cannot receive transfers right now.');
    END IF;

    IF v_sender_status IN ('banned', 'perm_banned', 'temp_blocked', 'suspended', 'deactivated')
       OR (v_sender_suspended IS NOT NULL AND v_sender_suspended > NOW()) THEN
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_RESTRICTED', 'error', 'Sender account is restricted from transfers');
    END IF;

    -- BIZ-07 / H-06: Neutral message — NEVER disclose another user's ban, suspension, or security hold
    IF v_recipient_status IN ('banned', 'perm_banned', 'temp_blocked', 'suspended', 'deactivated')
       OR (v_recipient_suspended IS NOT NULL AND v_recipient_suspended > NOW())
       OR (v_recipient_hold IS NOT NULL AND v_recipient_hold > NOW()) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'RECIPIENT_UNAVAILABLE',
            'error', 'Recipient cannot receive transfers right now.'
        );
    END IF;

    IF v_sender_hold IS NOT NULL AND v_sender_hold > NOW() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'SECURITY_HOLD',
            'error', 'Your account is on a temporary 24-hour security hold.'
        );
    END IF;

    -- 2b. Durable 24-hour P2P drain & unique recipient limits (6/day total, 6 unique/day)
    SELECT
        COUNT(*)::INTEGER,
        COUNT(DISTINCT LOWER(TRIM(COALESCE(metadata->>'recipient_email', metadata->>'counterparty_email', ''))))::INTEGER,
        COALESCE(BOOL_OR(LOWER(TRIM(COALESCE(metadata->>'recipient_email', metadata->>'counterparty_email', ''))) = v_recipient_email), FALSE)
    INTO v_recent_tx_count, v_recent_unique_recipients, v_recipient_seen_today
    FROM public.payments
    WHERE LOWER(user_email) = v_sender_email
      AND type = 'transfer_sent'
      AND status = 'success'
      AND created_at >= NOW() - INTERVAL '24 hours';

    IF v_recent_tx_count >= 6 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'DAILY_TRANSFER_COUNT_EXCEEDED',
            'error', 'Daily transfer limit reached (maximum 6 outbound transfers per 24 hours).'
        );
    END IF;

    IF NOT v_recipient_seen_today AND v_recent_unique_recipients >= 6 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'DAILY_RECIPIENT_LIMIT_EXCEEDED',
            'error', 'Daily limit reached. You can only send money to up to 6 unique users per day.'
        );
    END IF;

    IF v_sender_balance < v_amount_naira OR (v_sender_balance * 100.0) < p_amount_kobo THEN
        RETURN jsonb_build_object('success', false, 'code', 'INSUFFICIENT_BALANCE', 'error', 'Insufficient balance');
    END IF;

    v_max_allowed_kobo := FLOOR((v_sender_balance * 100.0) * 0.20);
    IF p_amount_kobo > v_max_allowed_kobo THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'TRANSFER_LIMIT_EXCEEDED',
            'error', format('Transfer exceeds 20%% balance limit (Max: ₦%s)', ROUND(v_max_allowed_kobo::NUMERIC / 100.0, 2))
        );
    END IF;

    v_new_sender_balance := ROUND(v_sender_balance - v_amount_naira, 2);
    v_new_recipient_balance := ROUND(v_recipient_balance + v_amount_naira, 2);

    IF v_new_sender_balance < 0 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INSUFFICIENT_BALANCE', 'error', 'Insufficient balance');
    END IF;

    v_sender_handle := '@' || ltrim(COALESCE(NULLIF(TRIM(COALESCE(p_sender_username, v_sender_uname, '')), ''), 'user'), '@');
    v_recipient_handle := '@' || ltrim(COALESCE(NULLIF(TRIM(COALESCE(p_recipient_username, v_recipient_uname, '')), ''), 'user'), '@');

    -- 3. Append-only idempotency insert ONLY after all validations succeed (zero DELETEs)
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
        RETURN jsonb_build_object(
            'success', true,
            'already_processed', true,
            'reference', v_sender_ref,
            'idempotency_key', v_idempotency_key,
            'sender_email', v_sender_email,
            'recipient_email', v_recipient_email,
            'sender_handle', v_sender_handle,
            'recipient_handle', v_recipient_handle,
            'amount_naira', v_amount_naira,
            'amount_kobo', p_amount_kobo,
            'new_sender_balance', v_sender_balance,
            'new_recipient_balance', v_recipient_balance
        );
    END IF;

    -- 4. Atomic debit & credit in one commit
    UPDATE public.users SET balance = v_new_sender_balance, last_active_at = NOW() WHERE id = v_sender_id;
    UPDATE public.users SET balance = v_new_recipient_balance WHERE id = v_recipient_id;

    -- 5. Both statement ledger records (`transfer_sent` and `transfer_received`)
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

    -- 6. Double-entry ledger tables when present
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

    -- 7. In-App Notifications
    IF to_regclass('public.notifications') IS NOT NULL THEN
        v_formatted_naira := '₦' || TO_CHAR(v_amount_naira, 'FM999,999,990.00');

        INSERT INTO public.notifications (user_email, title, message, read, created_at)
        VALUES
            (
                v_sender_email,
                'Money Sent',
                'You successfully sent ' || v_formatted_naira || ' to ' || v_recipient_handle,
                FALSE,
                NOW()
            ),
            (
                v_recipient_email,
                'Money Received',
                'You received ' || v_formatted_naira || ' from ' || v_sender_handle,
                FALSE,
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
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Transfer could not acquire account lock, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.execute_p2p_transfer_atomic(TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.execute_p2p_transfer_atomic(TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. LCK: `flush_agent_commission_shards_atomic` (64-bit `hashtextextended` + Timeouts)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.flush_agent_commission_shards_atomic(
    p_target_email TEXT DEFAULT NULL,
    p_limit INT DEFAULT 200
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_target TEXT := lower(trim(COALESCE(p_target_email, '')));
    v_agent RECORD;
    v_drained NUMERIC(14,2);
    v_flushed_count INT := 0;
    v_total_credited NUMERIC(14,2) := 0.00;
    v_max_rows INT := GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000));
    v_lock_acquired BOOLEAN;
BEGIN
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

    IF v_target <> '' THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('agent_yield_' || v_target, 0));

        WITH drained AS (
            UPDATE public.agent_commission_shards
            SET pending_amount = 0,
                updated_at = timezone('utc'::text, now())
            WHERE agent_email = v_target
              AND pending_amount > 0
            RETURNING pending_amount
        )
        SELECT ROUND(COALESCE(SUM(pending_amount), 0), 2)
        INTO v_drained
        FROM drained;

        IF COALESCE(v_drained, 0) > 0 THEN
            UPDATE public.users
            SET balance = ROUND(COALESCE(balance, 0) + v_drained, 2),
                agent_total_earned = ROUND(COALESCE(agent_total_earned, 0) + v_drained, 2)
            WHERE id = (
                SELECT id FROM public.users WHERE lower(email) = v_target ORDER BY created_at ASC LIMIT 1
            );
            v_flushed_count := 1;
            v_total_credited := v_drained;
        END IF;

        RETURN jsonb_build_object(
            'success', true,
            'flushed', v_flushed_count,
            'credited', v_total_credited
        );
    END IF;

    FOR v_agent IN
        SELECT DISTINCT agent_email
        FROM public.agent_commission_shards
        WHERE pending_amount > 0
        LIMIT v_max_rows
    LOOP
        v_lock_acquired := pg_try_advisory_xact_lock(hashtextextended('agent_yield_' || v_agent.agent_email, 0));
        IF v_lock_acquired THEN
            WITH drained AS (
                UPDATE public.agent_commission_shards
                SET pending_amount = 0,
                    updated_at = timezone('utc'::text, now())
                WHERE agent_email = v_agent.agent_email
                  AND pending_amount > 0
                RETURNING pending_amount
            )
            SELECT ROUND(COALESCE(SUM(pending_amount), 0), 2)
            INTO v_drained
            FROM drained;

            IF COALESCE(v_drained, 0) > 0 THEN
                UPDATE public.users
                SET balance = ROUND(COALESCE(balance, 0) + v_drained, 2),
                    agent_total_earned = ROUND(COALESCE(agent_total_earned, 0) + v_drained, 2)
                WHERE id = (
                    SELECT id FROM public.users WHERE lower(email) = v_agent.agent_email ORDER BY created_at ASC LIMIT 1
                );
                v_flushed_count := v_flushed_count + 1;
                v_total_credited := ROUND(v_total_credited + v_drained, 2);
            END IF;
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'success', true,
        'flushed', v_flushed_count,
        'credited', v_total_credited
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'flushed', v_flushed_count, 'credited', v_total_credited);
END;
$$;

REVOKE ALL ON FUNCTION public.flush_agent_commission_shards_atomic(TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flush_agent_commission_shards_atomic(TEXT, INT) TO service_role;

-- ----------------------------------------------------------------------------
-- 5. LCK: `apply_agent_commission_atomic` (Keeps `earnerIsAgent` 1%/2% Mandate!)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_agent_commission_atomic(
    p_earner_email TEXT,
    p_gross_amount NUMERIC,
    p_ad_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_earner_email TEXT := lower(trim(COALESCE(p_earner_email, '')));
    v_ref_row RECORD;
    v_agent_email TEXT;
    v_earner_id UUID;
    v_earner_bal NUMERIC(12,2);
    v_earner_is_agent BOOLEAN;
    v_earner_monetized BOOLEAN;
    v_agent_id UUID;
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
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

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
                OR COALESCE((to_jsonb(u)->>'is_admin')::boolean, FALSE) = TRUE
                OR lower(COALESCE(to_jsonb(u)->>'role', '')) = 'admin'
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

    SELECT id
    INTO v_agent_id
    FROM public.users
    WHERE email = v_agent_email
    ORDER BY created_at ASC
    LIMIT 1;

    IF v_agent_id IS NULL THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'REFERRER_NOT_FOUND');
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

-- ----------------------------------------------------------------------------
-- 6. LCK: `credit_affiliate_platform_share_atomic` (Keeps 1.8% CPI Mandate!)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.credit_affiliate_platform_share_atomic(
    p_raw_cpi NUMERIC,
    p_ad_id TEXT DEFAULT NULL,
    p_earner_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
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
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

    v_cpi := COALESCE(p_raw_cpi, 0);
    IF v_cpi <= 0 THEN
        RETURN jsonb_build_object('success', true, 'credited', 0, 'per_affiliate_cut', 0);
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
        RETURN jsonb_build_object('success', true, 'credited', 0, 'affiliate_count', 0, 'per_affiliate_cut', 0);
    END IF;

    -- Mandate: Affiliate pool stays status quo (1.8% of ad CPI)
    v_per_aff_cut := ROUND((v_cpi * 0.018) / v_aff_count, 4);
    IF v_per_aff_cut <= 0 THEN
        RETURN jsonb_build_object('success', true, 'credited', 0, 'affiliate_count', v_aff_count, 'per_affiliate_cut', 0);
    END IF;

    FOREACH v_email IN ARRAY v_aff_emails LOOP
        v_lock_key := hashtextextended('aff_bal:' || v_email, 0);
        IF pg_try_advisory_xact_lock(v_lock_key) THEN
            UPDATE public.users
            SET balance = ROUND(COALESCE(balance, 0) + v_per_aff_cut, 4),
                affiliate_earned_total = ROUND(COALESCE(affiliate_earned_total, 0) + v_per_aff_cut, 4),
                monetized = 'true'
            WHERE email = v_email;
            IF FOUND THEN
                v_credited_count := v_credited_count + 1;
            END IF;
        ELSE
            IF to_regclass('public.affiliate_yield_shards') IS NOT NULL THEN
                v_shard_id := ((hashtextextended(COALESCE(p_earner_email, '') || ':' || COALESCE(p_ad_id, '') || ':' || clock_timestamp()::TEXT, 0) & 9223372036854775807) % 64)::INT;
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
        'total_pool_share_pct', 1.8,
        'platform_fee_share_pct', 10,
        'per_affiliate_cut', v_per_aff_cut,
        'credited_direct', v_credited_count,
        'credited_sharded', v_sharded_count
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'credited_direct', v_credited_count, 'credited_sharded', v_sharded_count);
END;
$$;

REVOKE ALL ON FUNCTION public.credit_affiliate_platform_share_atomic(NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.credit_affiliate_platform_share_atomic(NUMERIC, TEXT, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 7. LCK: `claim_ad_earning_atomic` (64-bit `hashtextextended` + Timeouts + 18% Min Fee)
-- ----------------------------------------------------------------------------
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
SET search_path = pg_catalog, public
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

    v_existing_views INT := NULL;
    v_existing_today_views INT := 0;
    v_last_viewed_at TIMESTAMPTZ := NULL;
    v_today_utc DATE := (timezone('utc'::text, now()))::date;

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
    v_is_exhausted BOOLEAN := FALSE;

    v_owner_biz_name TEXT;
    v_owner_first_name TEXT;
    v_owner_username TEXT;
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
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

    IF v_email_lower = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_USER', 'error', 'Invalid user identity.');
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_email_lower) THEN
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_DEACTIVATED', 'error', 'Account is deactivated.');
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
       OR (v_impressions_target > 0 AND v_impressions_count >= v_impressions_target) THEN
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

    SELECT
        COALESCE(view_count, 0),
        CASE
            WHEN last_viewed_at IS NOT NULL AND (last_viewed_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN COALESCE(today_view_count, 0)
            ELSE 0
        END,
        last_viewed_at
    INTO
        v_existing_views,
        v_existing_today_views,
        v_last_viewed_at
    FROM public.ad_impressions
    WHERE ad_id = p_ad_id
      AND user_email = v_email_lower
    FOR UPDATE;

    -- Cohort Lock-In Guard: 64-bit collision-resistant advisory lock
    IF (NOT FOUND OR COALESCE(v_existing_views, 0) = 0) AND v_effective_cap > 1 THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('ad_cohort:' || p_ad_id::TEXT, 0));

        SELECT GREATEST(0, COALESCE(impressions, 0) - COALESCE(impression_count, 0))
        INTO v_remaining_budget
        FROM public.addsactive
        WHERE id = p_ad_id;

        IF v_broadening_stage >= 2 THEN
            v_stale_cutoff := now() - make_interval(secs => GREATEST(21600.0, v_min_spacing_ms / 1000.0));
        ELSIF v_broadening_stage = 1 THEN
            v_stale_cutoff := now() - make_interval(secs => GREATEST(86400.0, (v_min_spacing_ms * 2.0) / 1000.0));
        ELSE
            v_stale_cutoff := NULL;
        END IF;

        SELECT COALESCE(SUM(v_effective_cap - ai.view_count), 0)::INT
        INTO v_reserved_slots
        FROM public.ad_impressions ai
        WHERE ai.ad_id = p_ad_id
          AND ai.view_count > 0
          AND ai.view_count < v_effective_cap
          AND (v_stale_cutoff IS NULL OR ai.last_viewed_at >= v_stale_cutoff)
          AND NOT EXISTS (
              SELECT 1 FROM public.deactivated_users du
              WHERE lower(du.email) = lower(ai.user_email)
          );

        v_reserved_slots := LEAST(v_remaining_budget, GREATEST(0, v_reserved_slots));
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
    END IF;

    IF v_existing_views IS NOT NULL AND v_existing_views >= v_effective_cap THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'FREQUENCY_CAP_REACHED',
            'error', 'Frequency cap reached for this campaign.',
            'views', v_existing_views,
            'views_used', v_existing_views,
            'cap', v_effective_cap,
            'max_views', v_effective_cap,
            'daily_user_cap', v_daily_user_cap,
            'is_rollover', v_is_rollover,
            'broadening_stage', v_broadening_stage
        );
    END IF;

    IF v_existing_views IS NOT NULL AND v_existing_views > 0 AND v_existing_today_views >= v_daily_user_cap THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'RETARGET_COOLDOWN',
            'error', 'Daily retarget earn limit reached for this campaign. Please try again tomorrow.',
            'views', v_existing_views,
            'views_used', v_existing_views,
            'cap', v_effective_cap,
            'daily_user_cap', v_daily_user_cap,
            'retryAfterSeconds', 3600
        );
    END IF;

    IF v_existing_views IS NOT NULL AND v_existing_views > 0 AND v_last_viewed_at IS NOT NULL THEN
        v_elapsed_since_last_ms := GREATEST(0.0, EXTRACT(EPOCH FROM (now() - v_last_viewed_at)) * 1000.0);
        IF (v_elapsed_since_last_ms + 120000.0) < v_min_spacing_ms THEN
            v_retry_after_sec := GREATEST(1, CEIL((v_min_spacing_ms - v_elapsed_since_last_ms) / 1000.0)::INT);
            RETURN jsonb_build_object(
                'success', false,
                'code', 'RETARGET_COOLDOWN',
                'error', 'Retarget earn reward is spaced across 24 hours. Please try again later.',
                'views', v_existing_views,
                'views_used', v_existing_views,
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

    v_next_clicks := v_current_clicks + 1;
    v_next_level := public.compute_atw_level(v_next_clicks, v_attention_score, v_current_tier);
    v_next_tier := CASE WHEN v_is_exempt THEN 'Unlimited' ELSE 'ATW' || v_next_level::TEXT END;
    v_holding_cap := CASE WHEN v_is_exempt THEN 999999999.00 ELSE (v_next_level * 30000.00)::NUMERIC(12,2) END;

    -- Mandate: 18% minimum platform charge (49.2% mandatory 20s -> 82% max total w/ optional 20s)
    v_raw_cpi := GREATEST(0.00, COALESCE(v_raw_cpi, 25.00));
    IF p_expected_rate IS NOT NULL AND p_expected_rate > 0 THEN
        v_earn_rate := LEAST(ROUND((v_raw_cpi * 0.82)::numeric, 2), ROUND(p_expected_rate::numeric, 2));
    ELSE
        v_earn_rate := ROUND((v_raw_cpi * 0.492)::numeric, 2);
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

    INSERT INTO public.ad_impressions (ad_id, user_email, view_count, today_view_count, last_viewed_at)
    VALUES (p_ad_id, v_email_lower, 1, 1, now())
    ON CONFLICT (ad_id, user_email) DO UPDATE SET
        view_count = COALESCE(public.ad_impressions.view_count, 0) + 1,
        today_view_count = CASE
            WHEN public.ad_impressions.last_viewed_at IS NOT NULL
                 AND (public.ad_impressions.last_viewed_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN COALESCE(public.ad_impressions.today_view_count, 0) + 1
            ELSE 1
        END,
        last_viewed_at = now();

    v_next_monetized_bool := (NOT v_has_cancelled AND (v_is_monetized OR v_next_clicks >= 500));
    v_next_monetized := CASE WHEN v_next_monetized_bool THEN 'true' ELSE 'false' END;

    UPDATE public.users
    SET
        balance = v_next_bal,
        monetization_clicks = v_next_clicks,
        atw_tier = v_next_tier,
        monetized = v_next_monetized,
        monetized_at = CASE WHEN v_next_monetized_bool THEN COALESCE(monetized_at, now()) ELSE monetized_at END,
        last_active_at = now()
    WHERE id = v_user_id;

    IF v_net_credited > 0 AND to_regclass('public.payments') IS NOT NULL THEN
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
            SELECT business_name, "firstName", username
            INTO v_owner_biz_name, v_owner_first_name, v_owner_username
            FROM public.users
            WHERE email = lower(trim(v_ad_owner_email))
            LIMIT 1;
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
            'gross_amount', v_net_credited
        );

        BEGIN
            INSERT INTO public.payments (
                user_email, reference, amount, currency, status, type, description, metadata, created_at
            ) VALUES (
                v_email_lower, v_tx_ref, v_net_credited, 'NGN', 'success', 'earning', v_description, v_earning_meta, now()
            )
            ON CONFLICT (reference) DO NOTHING;
        EXCEPTION WHEN OTHERS THEN
            NULL;
        END;
    END IF;

    IF NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_monetized_bool
       AND v_next_clicks >= 500
       AND (NOT v_is_monetized OR v_current_clicks < 500 OR v_next_clicks = 500)
       AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message, read)
        SELECT
            v_email_lower,
            'Monetization Unlocked! Welcome to ATW1',
            'Congratulations! You have reached 500 clicks and unlocked monetization (ATW1, ₦30,000 balance cap). Start earning on ads now, and remember to withdraw promptly.',
            FALSE
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email_lower
              AND n.title = 'Monetization Unlocked! Welcome to ATW1'
              AND n.created_at >= now() - INTERVAL '7 days'
        );
        GET DIAGNOSTICS v_inserted_rows = ROW_COUNT;
        v_monetization_notified := (v_inserted_rows > 0);
    END IF;

    IF NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_level >= 2
       AND v_next_level > v_old_level
       AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message, read)
        SELECT
            v_email_lower,
            'ATW Level Upgraded to ' || v_next_tier,
            'Congratulations! Your ATW level has increased to ' || v_next_tier ||
            ', raising your new balance cap to ₦' || trim(to_char(v_next_level * 30000, '999,999,990')) ||
            '. Please withdraw your earnings promptly so you don''t hit your limit.',
            FALSE
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email_lower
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
        'is_exhausted', v_is_exhausted,
        'views_used', COALESCE(v_existing_views, 0) + 1,
        'today_views_used', COALESCE(v_existing_today_views, 0) + 1,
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

REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN) TO service_role;

-- ----------------------------------------------------------------------------
-- 8. BIZ-14: `get_admin_reconciliation_metrics()` with Wallet & Full Conservation
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_admin_reconciliation_metrics()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_last_ts TIMESTAMPTZ;
    v_cum_sent NUMERIC(18,2) := 0.00;
    v_cum_received NUMERIC(18,2) := 0.00;
    v_pending_sent NUMERIC(18,2) := 0.00;
    v_pending_received NUMERIC(18,2) := 0.00;
    v_total_sent NUMERIC(18,2) := 0.00;
    v_total_received NUMERIC(18,2) := 0.00;
    v_transfer_variance NUMERIC(18,2) := 0.00;

    v_total_wallets NUMERIC(18,2) := 0.00;
    v_pending_aff_shards NUMERIC(18,2) := 0.00;
    v_pending_agent_shards NUMERIC(18,2) := 0.00;
    v_total_pending_shards NUMERIC(18,2) := 0.00;

    v_total_deposits NUMERIC(18,2) := 0.00;
    v_total_earnings NUMERIC(18,2) := 0.00;
    v_total_refunds NUMERIC(18,2) := 0.00;
    v_total_withdrawals NUMERIC(18,2) := 0.00;
    v_total_ad_spend NUMERIC(18,2) := 0.00;
    v_total_fees NUMERIC(18,2) := 0.00;
    v_total_forfeited NUMERIC(18,2) := 0.00;
    v_expected_wallets NUMERIC(18,2) := 0.00;
    v_conservation_variance NUMERIC(18,2) := 0.00;
BEGIN
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

    IF to_regclass('public.ledger_reconciliation_checkpoints') IS NOT NULL THEN
        SELECT last_reconciled_at, cumulative_sent, cumulative_received
        INTO v_last_ts, v_cum_sent, v_cum_received
        FROM public.ledger_reconciliation_checkpoints
        WHERE id = 1;
    END IF;

    v_last_ts := COALESCE(v_last_ts, NOW() - INTERVAL '7 days');

    -- P2P transfer conservation (windowed since last checkpoint)
    SELECT
        COALESCE(SUM(CASE WHEN type = 'transfer_sent' THEN amount ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN type = 'transfer_received' THEN amount ELSE 0 END), 0)
    INTO v_pending_sent, v_pending_received
    FROM public.payments
    WHERE status = 'success'
      AND type IN ('transfer_sent', 'transfer_received')
      AND created_at > v_last_ts;

    v_total_sent := ROUND(COALESCE(v_cum_sent, 0) + COALESCE(v_pending_sent, 0), 2);
    v_total_received := ROUND(COALESCE(v_cum_received, 0) + COALESCE(v_pending_received, 0), 2);
    v_transfer_variance := ABS(v_total_sent - v_total_received);

    -- Live wallet balances + un-flushed shard liabilities
    SELECT ROUND(COALESCE(SUM(GREATEST(balance, 0)), 0), 2)
    INTO v_total_wallets
    FROM public.users;

    IF to_regclass('public.affiliate_yield_shards') IS NOT NULL THEN
        SELECT ROUND(COALESCE(SUM(GREATEST(pending_amount, 0)), 0), 2)
        INTO v_pending_aff_shards
        FROM public.affiliate_yield_shards;
    END IF;

    IF to_regclass('public.agent_commission_shards') IS NOT NULL THEN
        SELECT ROUND(COALESCE(SUM(GREATEST(pending_amount, 0)), 0), 2)
        INTO v_pending_agent_shards
        FROM public.agent_commission_shards;
    END IF;

    v_total_pending_shards := ROUND(v_pending_aff_shards + v_pending_agent_shards, 2);

    -- Full system conservation check:
    -- (deposits + earnings + refunds) - (withdrawals + wallet_ad_spend + fees + forfeitures) vs wallets
    SELECT
        ROUND(COALESCE(SUM(CASE
            WHEN status = 'success' AND type IN ('deposit', 'wallet_funding', 'funding', 'topup')
            THEN amount ELSE 0 END), 0), 2),
        ROUND(COALESCE(SUM(CASE
            WHEN status = 'success' AND type = 'earning'
            THEN amount ELSE 0 END), 0), 2),
        ROUND(COALESCE(SUM(CASE
            WHEN status = 'success' AND type = 'refund'
            THEN amount ELSE 0 END), 0), 2),
        ROUND(COALESCE(SUM(CASE
            WHEN type = 'withdrawal' AND status IN ('success', 'completed', 'processing', 'queued', 'pending', 'hold_review', 'pending_recon')
            THEN amount ELSE 0 END), 0), 2),
        ROUND(COALESCE(SUM(CASE
            WHEN status = 'success'
             AND type IN ('ad', 'publish_ad', 'continue_campaign', 'highlight', 'publish_highlight', 'boost', 'boost_campaign', 'boost_highlight', 'ad_payment')
             AND lower(COALESCE(metadata->>'payment_method', metadata->>'source', '')) = 'wallet'
            THEN amount ELSE 0 END), 0), 2)
    INTO
        v_total_deposits,
        v_total_earnings,
        v_total_refunds,
        v_total_withdrawals,
        v_total_ad_spend
    FROM public.payments;

    IF to_regclass('public.platform_fee_ledger') IS NOT NULL THEN
        SELECT ROUND(COALESCE(SUM(fee_amount_ngn), 0), 2)
        INTO v_total_fees
        FROM public.platform_fee_ledger;
    END IF;

    IF to_regclass('public.forfeited_balances') IS NOT NULL THEN
        SELECT ROUND(COALESCE(SUM(amount), 0), 2)
        INTO v_total_forfeited
        FROM public.forfeited_balances
        WHERE status IN ('PENDING', 'RESOLVED');
    END IF;

    v_expected_wallets := ROUND(
        v_total_deposits + v_total_earnings + v_total_refunds
        - v_total_withdrawals - v_total_ad_spend - v_total_fees - v_total_forfeited,
        2
    );
    v_conservation_variance := ABS((v_total_wallets + v_total_pending_shards) - v_expected_wallets);

    RETURN jsonb_build_object(
        'total_sent_naira', v_total_sent,
        'total_received_naira', v_total_received,
        'variance_naira', v_transfer_variance,
        'transfer_variance_naira', v_transfer_variance,
        'total_user_wallets_naira', v_total_wallets,
        'total_pending_shards_naira', v_total_pending_shards,
        'total_deposits_naira', v_total_deposits,
        'total_earnings_naira', v_total_earnings,
        'total_refunds_naira', v_total_refunds,
        'total_withdrawals_naira', v_total_withdrawals,
        'total_ad_spend_naira', v_total_ad_spend,
        'total_fees_naira', v_total_fees,
        'total_forfeited_naira', v_total_forfeited,
        'expected_wallets_naira', v_expected_wallets,
        'wallet_conservation_variance_naira', v_conservation_variance,
        'conservation_status', CASE WHEN v_conservation_variance = 0 THEN 'HEALTHY' ELSE 'REVIEW_REQUIRED' END,
        'status', CASE WHEN v_transfer_variance = 0 THEN 'HEALTHY' ELSE 'FLAGGED' END,
        'checkpoint_at', v_last_ts
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_reconciliation_metrics() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_reconciliation_metrics() TO service_role;

-- ----------------------------------------------------------------------------
-- 9. C-10: `run_ledger_reconciliation_cron()` Auto-Trips `system_controls` on Variance
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.run_ledger_reconciliation_cron()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_last_ts TIMESTAMPTZ;
    v_cum_sent NUMERIC(18,2) := 0.00;
    v_cum_received NUMERIC(18,2) := 0.00;
    v_cutoff_ts TIMESTAMPTZ := NOW() - INTERVAL '5 seconds';
    v_delta_sent NUMERIC(18,2) := 0.00;
    v_delta_received NUMERIC(18,2) := 0.00;
    v_total_sent NUMERIC(18,2) := 0.00;
    v_total_received NUMERIC(18,2) := 0.00;
    v_delta_variance NUMERIC(18,2) := 0.00;
    v_cum_variance NUMERIC(18,2) := 0.00;
    v_total_wallets NUMERIC(18,2) := 0.00;
    v_status TEXT := 'HEALTHY';
    v_circuit_breaker_tripped BOOLEAN := FALSE;
    v_notes TEXT;
BEGIN
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

    INSERT INTO public.ledger_reconciliation_checkpoints (id, last_reconciled_at, cumulative_sent, cumulative_received)
    VALUES (1, NOW() - INTERVAL '7 days', 0.00, 0.00)
    ON CONFLICT (id) DO NOTHING;

    SELECT last_reconciled_at, cumulative_sent, cumulative_received
    INTO v_last_ts, v_cum_sent, v_cum_received
    FROM public.ledger_reconciliation_checkpoints
    WHERE id = 1
    FOR UPDATE;

    v_last_ts := COALESCE(v_last_ts, NOW() - INTERVAL '7 days');

    IF v_cutoff_ts > v_last_ts THEN
        SELECT
            COALESCE(SUM(CASE WHEN type = 'transfer_sent' THEN amount ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN type = 'transfer_received' THEN amount ELSE 0 END), 0)
        INTO v_delta_sent, v_delta_received
        FROM public.payments
        WHERE status = 'success'
          AND type IN ('transfer_sent', 'transfer_received')
          AND created_at > v_last_ts
          AND created_at <= v_cutoff_ts;
    END IF;

    SELECT ROUND(COALESCE(SUM(GREATEST(balance, 0)), 0), 2)
    INTO v_total_wallets
    FROM public.users;

    v_total_sent := ROUND(COALESCE(v_cum_sent, 0) + COALESCE(v_delta_sent, 0), 2);
    v_total_received := ROUND(COALESCE(v_cum_received, 0) + COALESCE(v_delta_received, 0), 2);
    v_delta_variance := ABS(v_delta_sent - v_delta_received);
    v_cum_variance := ABS(v_total_sent - v_total_received);

    UPDATE public.ledger_reconciliation_checkpoints
    SET
        last_reconciled_at = GREATEST(v_last_ts, v_cutoff_ts),
        cumulative_sent = v_total_sent,
        cumulative_received = v_total_received,
        updated_at = NOW()
    WHERE id = 1;

    IF v_delta_variance > 0 OR v_cum_variance > 0 THEN
        v_status := 'FLAGGED';
        v_notes := 'Windowed audit discrepancy. Window Sent: ' || v_delta_sent || ', Received: ' || v_delta_received ||
                   ', Cumulative Sent: ' || v_total_sent || ', Cumulative Received: ' || v_total_received ||
                   ', Total Wallets: ' || v_total_wallets || '. Circuit breaker tripped.';

        -- Durably trip global circuit breaker in Postgres (effective even during Redis outages)
        IF to_regclass('public.system_controls') IS NOT NULL THEN
            INSERT INTO public.system_controls (
                id,
                transfers_paused,
                withdrawals_paused,
                updated_by,
                reason,
                updated_at
            )
            VALUES (
                'primary',
                TRUE,
                TRUE,
                'cron:run_ledger_reconciliation_cron',
                'Auto-paused: ledger variance ₦' || GREATEST(v_delta_variance, v_cum_variance)::TEXT,
                NOW()
            )
            ON CONFLICT (id) DO UPDATE
            SET
                transfers_paused = TRUE,
                withdrawals_paused = TRUE,
                updated_by = 'cron:run_ledger_reconciliation_cron',
                reason = EXCLUDED.reason,
                updated_at = NOW();
            v_circuit_breaker_tripped := TRUE;
        END IF;

        IF to_regclass('public.admin_audit_logs') IS NOT NULL THEN
            INSERT INTO public.admin_audit_logs (
                admin_email,
                action,
                target_id,
                target_type,
                reason,
                created_at
            ) VALUES (
                'cron:run_ledger_reconciliation_cron',
                'auto_trip_emergency_circuit_breaker',
                'system_controls:primary',
                'system_setting',
                v_notes,
                NOW()
            );
        END IF;
    ELSE
        v_notes := 'Windowed DB audit passed with 0.00 variance (Window: ' || v_last_ts || ' to ' || v_cutoff_ts || ', Total Wallets: ' || v_total_wallets || ').';
    END IF;

    INSERT INTO public.system_reconciliation_logs (
        status,
        total_credits_kobo,
        total_debits_kobo,
        variance_kobo,
        notes,
        created_at
    ) VALUES (
        v_status,
        ROUND(v_delta_received * 100),
        ROUND(v_delta_sent * 100),
        ROUND(GREATEST(v_delta_variance, v_cum_variance) * 100),
        v_notes,
        NOW()
    );

    RETURN jsonb_build_object(
        'success', true,
        'status', v_status,
        'circuit_breaker_tripped', v_circuit_breaker_tripped,
        'window_start', v_last_ts,
        'window_end', v_cutoff_ts,
        'window_sent', v_delta_sent,
        'window_received', v_delta_received,
        'total_sent', v_total_sent,
        'total_received', v_total_received,
        'total_user_wallets_naira', v_total_wallets,
        'variance', GREATEST(v_delta_variance, v_cum_variance)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.run_ledger_reconciliation_cron() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_ledger_reconciliation_cron() TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ============================================================================
-- MIGRATION: Comprehensive Financial Risk & Security Audit Hardening
--   1. Durable PostgreSQL `system_controls` circuit breaker (Web + Cron + Edge)
--   2. `addsactive` CPI-vs-Paid-Budget database invariant trigger
--   3. Hardened `deduct_wallet_atomic` (circuit breaker + account freeze/ban check)
--   4. Hardened `execute_p2p_transfer_atomic` (circuit breaker + 24h P2P drain/recipient caps)
--   5. Hardened `apply_agent_commission_atomic` (prevents unfunded commission minting race)
--   6. Hardened `restore_recovery_trash_item` (blocks double-minting RESOLVED forfeitures)
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Durable Emergency Circuit Breaker Table (`public.system_controls`)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.system_controls (
    id TEXT PRIMARY KEY DEFAULT 'primary',
    transfers_paused BOOLEAN NOT NULL DEFAULT FALSE,
    withdrawals_paused BOOLEAN NOT NULL DEFAULT FALSE,
    updated_by TEXT,
    reason TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.system_controls (id, transfers_paused, withdrawals_paused, reason)
VALUES ('primary', FALSE, FALSE, 'Initial default controls')
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.system_controls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.system_controls FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.system_controls TO service_role;

CREATE OR REPLACE FUNCTION public.is_financial_circuit_breaker_active(
    p_operation TEXT DEFAULT 'transfer'
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_transfers_paused BOOLEAN := FALSE;
    v_withdrawals_paused BOOLEAN := FALSE;
BEGIN
    SELECT COALESCE(transfers_paused, FALSE), COALESCE(withdrawals_paused, FALSE)
    INTO v_transfers_paused, v_withdrawals_paused
    FROM public.system_controls
    WHERE id = 'primary'
    LIMIT 1;

    IF v_transfers_paused THEN
        RETURN TRUE;
    END IF;

    IF lower(COALESCE(p_operation, '')) LIKE 'withdrawal%' AND v_withdrawals_paused THEN
        RETURN TRUE;
    END IF;

    RETURN FALSE;
END;
$$;

REVOKE ALL ON FUNCTION public.is_financial_circuit_breaker_active(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_financial_circuit_breaker_active(TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Database-Layer CPI-vs-Paid-Budget Invariant on `public.addsactive`
--    Makes CPI inflation attacks (e.g., paying ₦15 while setting CPI = ₦100,000)
--    impossible at the database layer regardless of API/Edge caller.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_addsactive_cpi_paid_budget()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_impressions NUMERIC;
    v_total_cost NUMERIC;
    v_cpi NUMERIC;
    v_max_funded_cpi NUMERIC;
BEGIN
    -- Platform / admin free posts have cost_per_impression = 0 and total_cost = 0
    IF COALESCE(NEW.is_admin_post, FALSE) = TRUE THEN
        RETURN NEW;
    END IF;

    v_impressions := COALESCE(NEW.impressions, 0);
    v_total_cost := COALESCE(NEW.total_cost, 0);
    v_cpi := COALESCE(NEW.cost_per_impression, 0);

    IF v_impressions > 0 AND v_total_cost > 0 AND v_cpi > 0 THEN
        -- Allow ₦1.00 rounding slack for currency conversions and remaining-impression upgrades
        v_max_funded_cpi := ROUND((v_total_cost / v_impressions)::NUMERIC, 4) + 1.00;
        IF v_cpi > v_max_funded_cpi THEN
            -- Allow legitimate mid-campaign CPI upgrade where remaining impressions were paid at new CPI:
            -- new_total_cost must at least cover (remaining * new_cpi) when OLD row existed
            IF TG_OP = 'UPDATE' AND OLD.id IS NOT NULL THEN
                DECLARE
                    v_old_cpi NUMERIC := COALESCE(OLD.cost_per_impression, 0);
                    v_old_total NUMERIC := COALESCE(OLD.total_cost, 0);
                    v_old_rem NUMERIC := GREATEST(0, COALESCE(OLD.impressions, 0) - COALESCE(OLD.impression_count, 0));
                    v_add_imps NUMERIC := GREATEST(0, v_impressions - COALESCE(OLD.impressions, 0));
                    v_required_delta NUMERIC :=
                        GREATEST(0, (v_cpi - v_old_cpi) * v_old_rem) + (v_add_imps * v_cpi);
                BEGIN
                    IF (v_total_cost - v_old_total) + 1.00 < v_required_delta THEN
                        RAISE EXCEPTION 'CPI_EXCEEDS_PAID_BUDGET: cost_per_impression (%) exceeds funded boost delta (paid delta %, required %)',
                            v_cpi, (v_total_cost - v_old_total), v_required_delta;
                    END IF;
                END;
            ELSE
                RAISE EXCEPTION 'CPI_EXCEEDS_PAID_BUDGET: cost_per_impression (%) exceeds total_cost/impressions (%)',
                    v_cpi, v_max_funded_cpi;
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_addsactive_cpi_paid_budget() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF to_regclass('public.addsactive') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS trg_guard_addsactive_cpi_paid_budget ON public.addsactive;
        CREATE TRIGGER trg_guard_addsactive_cpi_paid_budget
            BEFORE INSERT OR UPDATE OF cost_per_impression, impressions, total_cost
            ON public.addsactive
            FOR EACH ROW
            EXECUTE FUNCTION public.guard_addsactive_cpi_paid_budget();
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Harden `public.deduct_wallet_atomic` (Circuit Breaker + Account Status + Withdrawal Sync)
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
SET search_path = public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_ref TEXT := NULLIF(trim(COALESCE(p_reference, '')), '');
    v_amount NUMERIC(12,2);
    v_current_balance NUMERIC(12,2);
    v_current_withdrawal NUMERIC(12,2);
    v_acct_status TEXT;
    v_suspended_until TIMESTAMPTZ;
    v_new_balance NUMERIC(12,2);
    v_new_withdrawal NUMERIC(12,2);
    v_is_withdrawal BOOLEAN := (COALESCE(p_reason, '') IN ('withdrawal_debit', 'withdrawal'));
BEGIN
    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'User email is required');
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid deduction amount');
    END IF;

    IF public.is_financial_circuit_breaker_active(COALESCE(p_reason, 'wallet_spend')) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CIRCUIT_BREAKER_ACTIVE',
            'error', 'Wallet debits and withdrawals are temporarily paused for security reconciliation'
        );
    END IF;

    v_amount := ROUND(p_amount::numeric, 2);

    IF v_ref IS NOT NULL THEN
        INSERT INTO public.wallet_atomic_ops (op_reference, op_type, user_email, amount, reason)
        VALUES (v_ref, 'deduct', v_email, v_amount, p_reason)
        ON CONFLICT (op_reference, op_type) DO NOTHING;

        IF NOT FOUND THEN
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

    SELECT
        COALESCE(balance, 0.00),
        COALESCE(withdrawal, 0.00),
        LOWER(COALESCE(ad_account_status, 'active')),
        suspended_until
    INTO v_current_balance, v_current_withdrawal, v_acct_status, v_suspended_until
    FROM public.users
    WHERE lower(email) = v_email
    FOR UPDATE;

    IF NOT FOUND THEN
        IF v_ref IS NOT NULL THEN
            DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_ref AND op_type = 'deduct';
        END IF;
        RETURN jsonb_build_object('success', false, 'error', 'User not found');
    END IF;

    IF v_acct_status IN ('banned', 'perm_banned', 'temp_blocked', 'suspended', 'deactivated')
       OR (v_suspended_until IS NOT NULL AND v_suspended_until > NOW())
       OR EXISTS (SELECT 1 FROM public.deactivated_users du WHERE lower(du.email) = v_email) THEN
        IF v_ref IS NOT NULL THEN
            DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_ref AND op_type = 'deduct';
        END IF;
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ACCOUNT_RESTRICTED',
            'error', 'Account is restricted or deactivated'
        );
    END IF;

    IF v_current_balance < v_amount THEN
        IF v_ref IS NOT NULL THEN
            DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_ref AND op_type = 'deduct';
        END IF;
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Insufficient wallet balance',
            'current_balance', v_current_balance
        );
    END IF;

    v_new_balance := ROUND(v_current_balance - v_amount, 2);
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
END;
$$;

REVOKE ALL ON FUNCTION public.deduct_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deduct_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. Harden `public.execute_p2p_transfer_atomic`
--    - Enforces `is_financial_circuit_breaker_active('transfer')`
--    - Enforces durable 24-hour P2P transfer count cap (max 6 outbound/24h)
--      and 24-hour unique recipient cap (max 6 unique recipients/24h) across
--      BOTH Web and Mobile Edge so attackers cannot drain 98.85% in 60s.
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
    v_recent_tx_count INTEGER := 0;
    v_recent_unique_recipients INTEGER := 0;
    v_recipient_seen_today BOOLEAN := FALSE;
    v_sender_acct UUID;
    v_recipient_acct UUID;
    v_sender_ref TEXT;
    v_recipient_ref TEXT;
    v_formatted_naira TEXT;
BEGIN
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

    IF v_sender_status IN ('banned', 'perm_banned', 'temp_blocked', 'suspended', 'deactivated')
       OR (v_sender_suspended IS NOT NULL AND v_sender_suspended > NOW()) THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_RESTRICTED', 'error', 'Sender account is restricted from transfers');
    END IF;

    IF v_recipient_status IN ('banned', 'perm_banned', 'temp_blocked', 'suspended', 'deactivated')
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

    -- 2b. Durable 24-hour P2P drain & unique recipient limits (prevents 20x rapid 20% compounding drain on Mobile/Web)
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
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object(
            'success', false,
            'code', 'DAILY_TRANSFER_COUNT_EXCEEDED',
            'error', 'Daily transfer limit reached (maximum 6 outbound transfers per 24 hours).'
        );
    END IF;

    IF NOT v_recipient_seen_today AND v_recent_unique_recipients >= 6 THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object(
            'success', false,
            'code', 'DAILY_RECIPIENT_LIMIT_EXCEEDED',
            'error', 'Daily limit reached. You can only send money to up to 6 unique users per day.'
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

    -- 4. Both statement ledger records (`transfer_sent` and `transfer_received`)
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

    -- 6. In-App Notifications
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

-- ----------------------------------------------------------------------------
-- 5. Harden `public.apply_agent_commission_atomic`
--    Fixes unfunded minting race: credits ONLY `LEAST(earner_balance, v_deducted)`
--    so if the earner spent/transferred their balance between claim & commission,
--    the platform NEVER mints unbacked money into the agent's wallet.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_agent_commission_atomic(
    p_earner_email TEXT,
    p_gross_amount NUMERIC,
    p_ad_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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
        id,
        GREATEST(0, COALESCE(balance, 0.00)),
        COALESCE(is_agent, FALSE),
        (
            COALESCE(has_cancelled_monetization, FALSE) = FALSE
            AND (
                COALESCE(monetized::text, 'false') IN ('true', 'yes', '1', 't')
                OR COALESCE(monetization_clicks, 0) >= 500
                OR COALESCE(is_affiliate, FALSE) = TRUE
                OR COALESCE(is_career, FALSE) = TRUE
                OR email IN ('admin@paayh.com', 'support@paayh.com')
            )
        )
    INTO v_earner_id, v_earner_bal, v_earner_is_agent, v_earner_monetized
    FROM public.users
    WHERE email = v_earner_email
    ORDER BY created_at ASC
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

    v_rate := CASE WHEN v_earner_is_agent THEN 0.0200 ELSE 0.0100 END;
    v_requested_deduct := ROUND(p_gross_amount * v_rate, 2);
    -- Strict conservation of funds: never credit the agent more than was actually debited from earner
    v_deducted := LEAST(v_earner_bal, v_requested_deduct);

    IF v_deducted <= 0 THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'INSUFFICIENT_EARNER_BALANCE');
    END IF;

    v_net_earner := ROUND(p_gross_amount - v_deducted, 2);

    UPDATE public.users
    SET balance = ROUND(COALESCE(balance, 0) - v_deducted, 2)
    WHERE id = v_earner_id
    RETURNING balance INTO v_earner_new_bal;

    IF pg_try_advisory_xact_lock(hashtext('agent_yield_' || v_agent_email)) THEN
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
        v_shard := (abs(hashtext(v_earner_email)) % 64)::SMALLINT;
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
END;
$$;

REVOKE ALL ON FUNCTION public.apply_agent_commission_atomic(TEXT, NUMERIC, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_agent_commission_atomic(TEXT, NUMERIC, UUID) TO service_role;

-- ----------------------------------------------------------------------------
-- 6. Harden `public.restore_recovery_trash_item`
--    Blocks unbacked double-minting when a user's forfeited balance was already
--    RESOLVED and absorbed into `platform_treasury`.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.restore_recovery_trash_item(
  p_trash_id UUID,
  p_admin_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item public.recovery_trash%ROWTYPE;
  v_clean_row JSONB;
  v_pseudonym TEXT;
  v_email TEXT;
  v_has_resolved_forfeiture BOOLEAN := FALSE;
  v_rel JSONB;
  v_rel_table TEXT;
  v_rel_elem JSONB;
  v_allowed_tables CONSTANT TEXT[] := ARRAY[
    'adds', 'addsactive', 'completed_ads', 'addscompleted',
    'news', 'newsactive', 'users', 'help_tickets',
    'notifications', 'global_announcements', 'read_announcements',
    'bidded_ads', 'bidded_highlights', 'ad_reports',
    'ad_bookmarks', 'ad_bookmark_messages', 'ad_bookmark_latest',
    'successful_ads', 'unsuccessful_ads', 'archived_ads',
    'referrals', 'blocked_ads', 'blocked_advertisers',
    'completed_ads_ratings', 'forfeited_balances',
    'newsletter_subscribers', 'affiliate_yield_shards', 'ad_impressions'
  ];
BEGIN
  SET LOCAL statement_timeout = '8000ms';
  SET LOCAL lock_timeout = '2000ms';

  SELECT *
  INTO v_item
  FROM public.recovery_trash
  WHERE id = p_trash_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Recovery item not found');
  END IF;

  IF v_item.restored_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'This item was already restored',
      'restoredAt', v_item.restored_at
    );
  END IF;

  IF NOT (v_item.source_table = ANY(v_allowed_tables)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported source_table: ' || v_item.source_table);
  END IF;

  IF to_regclass('public.' || v_item.source_table) IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Target table does not exist: ' || v_item.source_table);
  END IF;

  v_email := NULLIF(lower(trim(COALESCE(v_item.user_email, v_item.row_data->>'email', v_item.row_data->>'user_email', ''))), '');
  v_pseudonym := NULLIF(trim(COALESCE(v_item.row_data->>'_recovery_ledger_pseudonym', '')), '');

  -- Check if forfeited balance for this user was already RESOLVED into platform_treasury
  IF v_item.source_table = 'users' AND to_regclass('public.forfeited_balances') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.forfeited_balances
      WHERE status = 'RESOLVED'
        AND (
          (v_email IS NOT NULL AND lower(trim(user_email)) = v_email)
          OR (v_pseudonym IS NOT NULL AND lower(trim(user_email)) = lower(v_pseudonym))
        )
    ) INTO v_has_resolved_forfeiture;
  END IF;

  IF v_item.restore_mode = 'update_fields' AND v_item.source_table = 'users' THEN
    v_clean_row := v_item.row_data;
    UPDATE public.users
    SET
      monetized = COALESCE(v_clean_row->>'monetized', monetized),
      monetized_at = COALESCE(NULLIF(v_clean_row->>'monetized_at', '')::timestamptz, monetized_at),
      monetization_clicks = COALESCE(NULLIF(v_clean_row->>'monetization_clicks', '')::integer, monetization_clicks),
      atw_tier = COALESCE(NULLIF(v_clean_row->>'atw_tier', ''), atw_tier),
      attention_worth_score = COALESCE(NULLIF(v_clean_row->>'attention_worth_score', '')::numeric, attention_worth_score),
      balance = CASE
        WHEN v_has_resolved_forfeiture THEN balance
        ELSE COALESCE(NULLIF(v_clean_row->>'balance', '')::numeric, balance)
      END,
      ad_account_status = COALESCE(NULLIF(v_clean_row->>'ad_account_status', ''), ad_account_status),
      ad_ban_until = CASE
        WHEN v_clean_row ? 'ad_ban_until' THEN NULLIF(v_clean_row->>'ad_ban_until', '')::timestamptz
        ELSE ad_ban_until
      END,
      ad_ban_reason = CASE
        WHEN v_clean_row ? 'ad_ban_reason' THEN NULLIF(v_clean_row->>'ad_ban_reason', '')
        ELSE ad_ban_reason
      END,
      last_active_at = GREATEST(COALESCE(last_active_at, now()), now())
    WHERE id::text = v_item.source_id
       OR (v_email IS NOT NULL AND lower(trim(email)) = v_email);

    IF v_email IS NOT NULL AND to_regclass('public.deactivated_users') IS NOT NULL
       AND COALESCE(v_clean_row->>'ad_account_status', 'active') NOT IN ('deactivated', 'perm_banned') THEN
      DELETE FROM public.deactivated_users WHERE lower(trim(email)) = v_email;
    END IF;
  ELSE
    v_clean_row := v_item.row_data - '_recovery_ledger_pseudonym';

    IF v_item.source_table = 'users' THEN
      v_clean_row := v_clean_row || jsonb_build_object(
        'ad_account_status', CASE
          WHEN COALESCE(v_clean_row->>'ad_account_status', 'active') = 'deactivated' THEN 'active'
          ELSE COALESCE(v_clean_row->>'ad_account_status', 'active')
        END,
        'last_active_at', to_jsonb(now())
      );
      -- Never double-mint balance that was already resolved into platform_treasury
      IF v_has_resolved_forfeiture THEN
        v_clean_row := v_clean_row || jsonb_build_object('balance', 0);
      END IF;
    END IF;

    EXECUTE format(
      'INSERT INTO public.%I SELECT (jsonb_populate_record(NULL::public.%I, $1)).* ON CONFLICT DO NOTHING',
      v_item.source_table,
      v_item.source_table
    ) USING v_clean_row;

    IF v_item.source_table = 'users' AND v_email IS NOT NULL THEN
      IF to_regclass('public.deactivated_users') IS NOT NULL THEN
        DELETE FROM public.deactivated_users WHERE lower(trim(email)) = v_email;
      END IF;

      IF v_pseudonym IS NOT NULL THEN
        FOREACH v_rel_table IN ARRAY ARRAY['payments', 'forfeited_balances', 'agent_commission_logs'] LOOP
          IF to_regclass('public.' || v_rel_table) IS NOT NULL THEN
            EXECUTE format('UPDATE public.%I SET user_email = $1 WHERE user_email = $2', v_rel_table)
              USING v_email, v_pseudonym;
          END IF;
        END LOOP;
      END IF;

      IF v_item.action_type = 'cron_dormancy_forfeiture' AND to_regclass('public.forfeited_balances') IS NOT NULL THEN
        DELETE FROM public.forfeited_balances
        WHERE lower(trim(user_email)) = v_email
          AND reason = '60-day dormant inactivity forfeiture'
          AND status = 'PENDING';
      END IF;
    END IF;
  END IF;

  IF jsonb_typeof(v_item.related_rows) = 'array' AND jsonb_array_length(v_item.related_rows) > 0 THEN
    FOR v_rel IN SELECT * FROM jsonb_array_elements(v_item.related_rows) LOOP
      v_rel_table := COALESCE(v_rel->>'table', '');
      IF v_rel_table = ANY(v_allowed_tables) AND to_regclass('public.' || v_rel_table) IS NOT NULL THEN
        IF jsonb_typeof(v_rel->'rows') = 'array' THEN
          FOR v_rel_elem IN SELECT * FROM jsonb_array_elements(v_rel->'rows') LOOP
            EXECUTE format(
              'INSERT INTO public.%I SELECT (jsonb_populate_record(NULL::public.%I, $1)).* ON CONFLICT DO NOTHING',
              v_rel_table,
              v_rel_table
            ) USING v_rel_elem;
          END LOOP;
        END IF;
      END IF;
    END LOOP;
  END IF;

  UPDATE public.recovery_trash
  SET restored_at = now(),
      restored_by = COALESCE(NULLIF(lower(trim(p_admin_email)), ''), 'admin')
  WHERE id = v_item.id;

  RETURN jsonb_build_object(
    'success', true,
    'id', v_item.id,
    'batchId', v_item.batch_id,
    'sourceTable', v_item.source_table,
    'sourceId', v_item.source_id,
    'userEmail', v_email,
    'balanceZeroedDueToResolvedForfeiture', v_has_resolved_forfeiture,
    'storageObjects', COALESCE(v_item.storage_objects, '[]'::jsonb)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.restore_recovery_trash_item(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_recovery_trash_item(UUID, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 7. Seal Live `anon` RLS Exposure on Private Financial / Moderation Tables
--    Live probe (`node scripts/check_rpc.js`) detected public `anon` read
--    exposure on `notifications`, `ad_impressions`, and `ad_reports`.
--    All legitimate access goes through `service_role` in Next.js API routes
--    and Supabase Edge Functions.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_tbl TEXT;
    v_pol RECORD;
BEGIN
    FOREACH v_tbl IN ARRAY ARRAY['notifications', 'ad_impressions', 'ad_reports'] LOOP
        IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
            FOR v_pol IN
                SELECT policyname
                FROM pg_policies
                WHERE schemaname = 'public'
                  AND tablename = v_tbl
            LOOP
                EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_pol.policyname, v_tbl);
            END LOOP;

            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_tbl);
            EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_tbl);
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', v_tbl);
            EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', v_tbl);
        END IF;
    END LOOP;
END;
$$;

-- ----------------------------------------------------------------------------
-- 8. Harden `public.submit_ad_campaign` & Enforce `adds.user_email` Immutability
--    Prevents cross-user `ON CONFLICT (id) DO UPDATE` hijacking on `public.adds`
--    even inside SECURITY DEFINER RPCs, and revokes direct client EXECUTE rights
--    on every overload of `public.submit_ad_campaign`.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_adds_owner_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_old_owner TEXT := lower(trim(COALESCE(OLD.user_email, '')));
    v_new_owner TEXT := lower(trim(COALESCE(NEW.user_email, '')));
BEGIN
    IF v_old_owner <> '' AND v_new_owner <> v_old_owner THEN
        RAISE EXCEPTION 'AD_OWNER_IMMUTABLE: Cannot reassign campaign % from % to %',
            OLD.id, v_old_owner, v_new_owner;
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_adds_owner_immutability() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
    v_sig TEXT;
BEGIN
    IF to_regclass('public.adds') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS trg_guard_adds_owner_immutability ON public.adds;
        CREATE TRIGGER trg_guard_adds_owner_immutability
            BEFORE UPDATE OF user_email
            ON public.adds
            FOR EACH ROW
            EXECUTE FUNCTION public.guard_adds_owner_immutability();
    END IF;

    FOR v_sig IN
        SELECT oid::regprocedure::text
        FROM pg_proc
        WHERE pronamespace = 'public'::regnamespace
          AND proname = 'submit_ad_campaign'
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', v_sig);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_sig);
    END LOOP;
END;
$$;

COMMIT;

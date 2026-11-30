-- ==============================================================================
-- MIGRATION: 20261129030000_enterprise_500m_kora_security_and_scale.sql
-- Purpose:
--   1. Add users.security_hold_until for 24h PIN-reset withdrawal/transfer holds.
--   2. Create durable public.webhook_events table with strict RLS & service_role-only access.
--   3. Harden process_ledger_transfer (mandatory idempotency via wallet_atomic_ops,
--      deterministic ORDER BY id ASC FOR UPDATE locking, security_hold_until check,
--      removal of EXCEPTION WHEN OTHERS THEN NULL swallowing).
--   4. Harden claim_ad_earning_atomic (atomic budget-guarded addsactive update
--      before crediting user or incrementing ad_impressions).
--   5. Add O(1) single-user dormancy helper forfeit_single_dormant_user_60_days(p_email).
--   6. Add public.platform_stats_rollup table + refresh_platform_stats_rollup() helper
--      and 500M-scale exact/partial/conditional trigram indexes.
--   7. Drop legacy unsalted hash:v1: SHA-256 wallet_pin_hash trigger fallback in
--      fn_enforce_user_pii_hashing().
-- ==============================================================================

BEGIN;

-- ==============================================================================
-- SECTION 1: SCHEMA & DURABLE WEBHOOK IDEMPOTENCY
-- ==============================================================================

ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS security_hold_until TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS wallet_pin_failed_attempts INT DEFAULT 0,
    ADD COLUMN IF NOT EXISTS wallet_pin_locked_until TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS agent_banned_until TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS agent_ban_reason TEXT;

CREATE TABLE IF NOT EXISTS public.webhook_events (
    provider TEXT NOT NULL,
    event_key TEXT NOT NULL,
    reference TEXT,
    payload_hash TEXT,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (provider, event_key)
);

ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.webhook_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.webhook_events TO service_role;

-- Create wallet_atomic_ops if earlier enterprise migration was not yet applied,
-- then extend cleanly to support P2P transfers alongside deduct/refund
CREATE TABLE IF NOT EXISTS public.wallet_atomic_ops (
    id BIGSERIAL PRIMARY KEY,
    op_reference TEXT NOT NULL,
    idempotency_key TEXT,
    op_type TEXT NOT NULL CHECK (op_type IN ('deduct', 'refund', 'transfer')),
    user_email TEXT NOT NULL,
    amount NUMERIC(12,2) NOT NULL,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT uq_wallet_atomic_ops_ref_type UNIQUE (op_reference, op_type)
);

ALTER TABLE public.wallet_atomic_ops ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.wallet_atomic_ops FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.wallet_atomic_ops TO service_role;

ALTER TABLE public.wallet_atomic_ops
    ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

DO $$
DECLARE
    v_con RECORD;
BEGIN
    FOR v_con IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'wallet_atomic_ops'
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) ILIKE '%op_type%'
    LOOP
        EXECUTE format('ALTER TABLE public.wallet_atomic_ops DROP CONSTRAINT IF EXISTS %I', v_con.conname);
    END LOOP;
END $$;

ALTER TABLE public.wallet_atomic_ops
    ADD CONSTRAINT chk_wallet_atomic_ops_op_type
    CHECK (op_type IN ('deduct', 'refund', 'transfer'));

-- Ensure DB-backed Wallet PIN & PIN-reset lockout RPCs exist (self-contained)
CREATE OR REPLACE FUNCTION public.check_wallet_pin_lockout(
    p_user_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_attempts INT := 0;
    v_locked_until TIMESTAMPTZ;
    v_pin_hash TEXT;
    v_is_locked BOOLEAN := FALSE;
    v_rem_secs INT := 0;
BEGIN
    SELECT
        COALESCE(wallet_pin_failed_attempts, 0),
        wallet_pin_locked_until,
        wallet_pin_hash
    INTO v_attempts, v_locked_until, v_pin_hash
    FROM public.users
    WHERE lower(email) = v_email
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'found', false,
            'is_locked', false,
            'failed_attempts', 0,
            'locked_until', NULL,
            'remaining_seconds', 0,
            'has_pin', false
        );
    END IF;

    IF v_locked_until IS NOT NULL AND v_locked_until > now() THEN
        v_is_locked := TRUE;
        v_rem_secs := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_locked_until - now())))::INT);
    END IF;

    RETURN jsonb_build_object(
        'found', true,
        'is_locked', v_is_locked,
        'failed_attempts', v_attempts,
        'locked_until', v_locked_until,
        'remaining_seconds', v_rem_secs,
        'has_pin', (v_pin_hash IS NOT NULL AND trim(v_pin_hash) <> '')
    );
END;
$$;

REVOKE ALL ON FUNCTION public.check_wallet_pin_lockout(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_wallet_pin_lockout(TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.record_wallet_pin_attempt(
    p_user_email TEXT,
    p_success BOOLEAN,
    p_max_attempts INT DEFAULT 5,
    p_lock_minutes INT DEFAULT 45
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_attempts INT := 0;
    v_locked_until TIMESTAMPTZ;
    v_is_locked BOOLEAN := FALSE;
    v_rem_secs INT := 0;
    v_max INT := GREATEST(1, COALESCE(p_max_attempts, 5));
    v_lock_mins INT := GREATEST(1, COALESCE(p_lock_minutes, 45));
BEGIN
    SELECT
        COALESCE(wallet_pin_failed_attempts, 0),
        wallet_pin_locked_until
    INTO v_attempts, v_locked_until
    FROM public.users
    WHERE lower(email) = v_email
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'User not found');
    END IF;

    IF v_locked_until IS NOT NULL AND v_locked_until > now() THEN
        v_rem_secs := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_locked_until - now())))::INT);
        RETURN jsonb_build_object(
            'success', false,
            'is_locked', true,
            'failed_attempts', v_attempts,
            'locked_until', v_locked_until,
            'remaining_seconds', v_rem_secs
        );
    END IF;

    IF COALESCE(p_success, FALSE) THEN
        UPDATE public.users
        SET wallet_pin_failed_attempts = 0,
            wallet_pin_locked_until = NULL
        WHERE lower(email) = v_email;

        RETURN jsonb_build_object(
            'success', true,
            'is_locked', false,
            'failed_attempts', 0,
            'locked_until', NULL,
            'remaining_seconds', 0
        );
    END IF;

    IF v_locked_until IS NOT NULL AND v_locked_until <= now() THEN
        v_attempts := 0;
    END IF;

    v_attempts := v_attempts + 1;
    IF v_attempts >= v_max THEN
        v_locked_until := now() + make_interval(mins => v_lock_mins);
        v_is_locked := TRUE;
        v_rem_secs := v_lock_mins * 60;
    ELSE
        v_locked_until := NULL;
        v_is_locked := FALSE;
        v_rem_secs := 0;
    END IF;

    UPDATE public.users
    SET wallet_pin_failed_attempts = v_attempts,
        wallet_pin_locked_until = v_locked_until
    WHERE lower(email) = v_email;

    RETURN jsonb_build_object(
        'success', false,
        'is_locked', v_is_locked,
        'failed_attempts', v_attempts,
        'locked_until', v_locked_until,
        'remaining_seconds', v_rem_secs
    );
END;
$$;

REVOKE ALL ON FUNCTION public.record_wallet_pin_attempt(TEXT, BOOLEAN, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_wallet_pin_attempt(TEXT, BOOLEAN, INT, INT) TO service_role;

-- ==============================================================================
-- SECTION 2: HARDENED ATOMIC P2P LEDGER TRANSFER
-- ==============================================================================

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
DECLARE
    v_sender_email TEXT := LOWER(TRIM(COALESCE(p_sender_email, '')));
    v_recipient_email TEXT := LOWER(TRIM(COALESCE(p_recipient_email, '')));
    v_idempotency_key TEXT := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');
    v_row RECORD;
    v_sender_id UUID := NULL;
    v_sender_balance NUMERIC(12,2) := 0.00;
    v_sender_hold TIMESTAMPTZ := NULL;
    v_recipient_id UUID := NULL;
    v_recipient_balance NUMERIC(12,2) := 0.00;
    v_recipient_hold TIMESTAMPTZ := NULL;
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
    IF v_idempotency_key IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Idempotency key is required');
    END IF;

    IF v_sender_email = '' OR v_recipient_email = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Sender and recipient emails are required');
    END IF;

    IF v_sender_email = v_recipient_email THEN
        RETURN jsonb_build_object('success', false, 'error', 'Sender and recipient cannot be identical');
    END IF;

    IF p_amount_kobo IS NULL OR p_amount_kobo <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Amount must be greater than zero');
    END IF;

    v_amount_naira := ROUND((p_amount_kobo::NUMERIC / 100.0), 2);
    v_sender_ref := v_idempotency_key;
    v_recipient_ref := v_sender_ref || '_rcv';

    -- Atomic idempotency claim BEFORE mutating balances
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
            'reference', v_sender_ref
        );
    END IF;

    -- Lock sender and recipient rows in deterministic primary-key order to prevent deadlocks
    FOR v_row IN
        SELECT
            id,
            LOWER(TRIM(email)) AS email_norm,
            COALESCE(balance, 0.00) AS balance,
            security_hold_until
        FROM public.users
        WHERE LOWER(email) IN (v_sender_email, v_recipient_email)
        ORDER BY id ASC
        FOR UPDATE
    LOOP
        IF v_row.email_norm = v_sender_email THEN
            v_sender_id := v_row.id;
            v_sender_balance := v_row.balance;
            v_sender_hold := v_row.security_hold_until;
        ELSIF v_row.email_norm = v_recipient_email THEN
            v_recipient_id := v_row.id;
            v_recipient_balance := v_row.balance;
            v_recipient_hold := v_row.security_hold_until;
        END IF;
    END LOOP;

    IF v_sender_id IS NULL THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object('success', false, 'error', 'Sender account not found');
    END IF;

    IF v_recipient_id IS NULL THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object('success', false, 'error', 'Recipient account not found');
    END IF;

    IF v_sender_hold IS NOT NULL AND v_sender_hold > NOW() THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Account is on a temporary 24-hour security hold following a PIN reset'
        );
    END IF;

    IF v_recipient_hold IS NOT NULL AND v_recipient_hold > NOW() THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Recipient account is currently on a temporary security hold'
        );
    END IF;

    v_max_allowed_kobo := FLOOR((v_sender_balance * 100.0) * 0.20);

    IF (v_sender_balance * 100.0) < p_amount_kobo THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object('success', false, 'error', 'Insufficient balance');
    END IF;

    IF p_amount_kobo > v_max_allowed_kobo THEN
        DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_sender_ref AND op_type = 'transfer';
        RETURN jsonb_build_object(
            'success', false,
            'error', format('Transfer exceeds 20%% balance limit (Max: ₦%s)', ROUND(v_max_allowed_kobo::NUMERIC / 100.0, 2))
        );
    END IF;

    v_new_sender_balance := ROUND(v_sender_balance - v_amount_naira, 2);
    v_new_recipient_balance := ROUND(v_recipient_balance + v_amount_naira, 2);

    -- 1. Update authoritative users.balance atomically
    UPDATE public.users SET balance = v_new_sender_balance, last_active_at = NOW() WHERE id = v_sender_id;
    UPDATE public.users SET balance = v_new_recipient_balance WHERE id = v_recipient_id;

    -- 2. Synchronize with public.payments ledger table (no silent exception swallowing)
    INSERT INTO public.payments (
        user_email, reference, amount, status, type, description, metadata, created_at
    ) VALUES (
        v_sender_email,
        v_sender_ref,
        v_amount_naira,
        'success',
        'transfer_sent',
        'Sent money to ' || v_recipient_email,
        jsonb_build_object(
            'recipient_email', v_recipient_email,
            'recipientEmail', v_recipient_email,
            'counterparty_email', v_recipient_email,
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
        'Received money from ' || v_sender_email,
        jsonb_build_object(
            'sender_email', v_sender_email,
            'senderEmail', v_sender_email,
            'counterparty_email', v_sender_email,
            'amount', v_amount_naira,
            'amount_kobo', p_amount_kobo,
            'transfer_type', 'inbound',
            'idempotency_key', v_idempotency_key
        ),
        NOW()
    )
    ON CONFLICT (reference) DO UPDATE
    SET status = 'success';

    -- 3. In-App Notifications
    IF to_regclass('public.notifications') IS NOT NULL THEN
        v_formatted_naira := '₦' || TO_CHAR(v_amount_naira, 'FM999,999,990.00');

        INSERT INTO public.notifications (user_email, title, message, created_at)
        VALUES
            (
                v_sender_email,
                'Money Sent',
                'You successfully sent ' || v_formatted_naira || ' to ' || v_recipient_email,
                NOW()
            ),
            (
                v_recipient_email,
                'Money Received',
                'You received ' || v_formatted_naira || ' from ' || v_sender_email,
                NOW()
            );
    END IF;

    -- 4. Synchronize double-entry ledger tables when present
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

    RETURN jsonb_build_object(
        'success', true,
        'already_processed', false,
        'new_sender_balance', v_new_sender_balance,
        'new_recipient_balance', v_new_recipient_balance,
        'amount_naira', v_amount_naira,
        'reference', v_sender_ref
    );
END;
$$;

REVOKE ALL ON FUNCTION public.process_ledger_transfer(TEXT, TEXT, BIGINT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_ledger_transfer(TEXT, TEXT, BIGINT, TEXT) TO service_role;

-- Atomic withdrawal counter update inside deduct_wallet_atomic & refund_wallet_atomic
-- (eliminates stale read-modify-write overwrite on users.withdrawal in withdrawals/initiate)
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
    v_new_balance NUMERIC(12,2);
    v_new_withdrawal NUMERIC(12,2);
    v_is_withdrawal BOOLEAN := (COALESCE(p_reason, '') = 'withdrawal_debit');
BEGIN
    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'User email is required');
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid deduction amount');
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

    SELECT COALESCE(balance, 0.00), COALESCE(withdrawal, 0.00)
    INTO v_current_balance, v_current_withdrawal
    FROM public.users
    WHERE lower(email) = v_email
    FOR UPDATE;

    IF NOT FOUND THEN
        IF v_ref IS NOT NULL THEN
            DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_ref AND op_type = 'deduct';
        END IF;
        RETURN jsonb_build_object('success', false, 'error', 'User not found');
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

CREATE OR REPLACE FUNCTION public.refund_wallet_atomic(
    p_user_email TEXT,
    p_amount NUMERIC,
    p_reason TEXT DEFAULT 'wallet_spend_rollback',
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
    v_new_balance NUMERIC(12,2);
    v_new_withdrawal NUMERIC(12,2);
    v_is_withdrawal_rollback BOOLEAN := (COALESCE(p_reason, '') LIKE 'withdrawal%');
BEGIN
    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'User email is required');
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid refund amount');
    END IF;

    v_amount := ROUND(p_amount::numeric, 2);

    IF v_ref IS NOT NULL THEN
        INSERT INTO public.wallet_atomic_ops (op_reference, op_type, user_email, amount, reason)
        VALUES (v_ref, 'refund', v_email, v_amount, p_reason)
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
                'amount_refunded', 0.00,
                'reference', v_ref,
                'reason', p_reason
            );
        END IF;
    END IF;

    SELECT COALESCE(balance, 0.00), COALESCE(withdrawal, 0.00)
    INTO v_current_balance, v_current_withdrawal
    FROM public.users
    WHERE lower(email) = v_email
    FOR UPDATE;

    IF NOT FOUND THEN
        IF v_ref IS NOT NULL THEN
            DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_ref AND op_type = 'refund';
        END IF;
        RETURN jsonb_build_object('success', false, 'error', 'User not found');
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
END;
$$;

REVOKE ALL ON FUNCTION public.refund_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refund_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT) TO service_role;

-- ==============================================================================
-- SECTION 3: ATOMIC BUDGET-GUARDED claim_ad_earning_atomic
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

    v_raw_cpi := GREATEST(0.00, COALESCE(v_raw_cpi, 25.00));
    IF NOT v_is_monetized THEN
        v_earn_rate := 0.00;
        v_net_credited := 0.00;
        v_next_bal := v_current_bal;
    ELSE
        IF p_expected_rate IS NOT NULL AND p_expected_rate > 0 THEN
            v_earn_rate := LEAST(
                ROUND((v_raw_cpi * 0.50)::numeric, 2),
                ROUND(p_expected_rate::numeric, 2)
            );
        ELSE
            v_earn_rate := ROUND((v_raw_cpi * 0.30)::numeric, 2);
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

    -- Insert deduplicated monetization unlock notification at 500 clicks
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

    -- Insert deduplicated ATW upgrade notification for ATW2..ATW14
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
-- SECTION 4: O(1) SINGLE-USER 60-DAY DORMANCY FORFEITURE
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.forfeit_single_dormant_user_60_days(p_email TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email TEXT := LOWER(TRIM(COALESCE(p_email, '')));
    v_user RECORD;
    v_forfeited NUMERIC(15,2) := 0.00;
BEGIN
    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'forfeited', false, 'error', 'Email is required');
    END IF;

    SELECT
        id,
        LOWER(TRIM(email)) AS email_norm,
        username,
        COALESCE(balance, 0.00) AS balance,
        COALESCE(ad_account_status, 'active') AS ad_account_status,
        COALESCE(is_affiliate, FALSE) AS is_affiliate,
        COALESCE(is_career, FALSE) AS is_career,
        last_active_at
    INTO v_user
    FROM public.users
    WHERE LOWER(email) = v_email
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', true, 'forfeited', false, 'reason', 'user_not_found');
    END IF;

    IF v_user.ad_account_status = 'deactivated'
       OR v_user.is_affiliate
       OR v_user.is_career
       OR v_user.email_norm IN ('nonsom019@gmail.com', 'nonsom2023@gmail.com', 'admin@paayh.com', 'support@paayh.com')
       OR v_user.last_active_at IS NULL
       OR v_user.last_active_at >= NOW() - INTERVAL '60 days' THEN
        RETURN jsonb_build_object('success', true, 'forfeited', false, 'amount_forfeited', 0.00);
    END IF;

    IF v_user.balance > 0 THEN
        INSERT INTO public.forfeited_balances (
            user_email,
            username,
            amount,
            currency,
            reason,
            status,
            created_at
        ) VALUES (
            v_user.email_norm,
            v_user.username,
            v_user.balance,
            'NGN',
            '60-day dormant inactivity forfeiture',
            'PENDING',
            NOW()
        );
        v_forfeited := v_user.balance;
    END IF;

    UPDATE public.users
    SET balance = 0.00,
        monetized = 'false',
        monetization_clicks = 0,
        ad_account_status = 'deactivated'
    WHERE id = v_user.id;

    PERFORM public.deactivate_user_atomic(v_user.email_norm);

    RETURN jsonb_build_object(
        'success', true,
        'forfeited', true,
        'amount_forfeited', v_forfeited,
        'executed_at', NOW()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.forfeit_single_dormant_user_60_days(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.forfeit_single_dormant_user_60_days(TEXT) TO service_role;

-- ==============================================================================
-- SECTION 5: PLATFORM STATS ROLLUP & 500M-SCALE INDEXES
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.platform_stats_rollup (
    id INT PRIMARY KEY DEFAULT 1,
    total_users BIGINT NOT NULL DEFAULT 0,
    total_balance NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_withdrawal NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    total_mutuals BIGINT NOT NULL DEFAULT 0,
    monetized_users BIGINT NOT NULL DEFAULT 0,
    suspended_users BIGINT NOT NULL DEFAULT 0,
    pending_ads_count BIGINT NOT NULL DEFAULT 0,
    active_ads_count BIGINT NOT NULL DEFAULT 0,
    pending_highlights_count BIGINT NOT NULL DEFAULT 0,
    active_highlights_count BIGINT NOT NULL DEFAULT 0,
    paused_ads_count BIGINT NOT NULL DEFAULT 0,
    reported_count BIGINT NOT NULL DEFAULT 0,
    help_tickets_count BIGINT NOT NULL DEFAULT 0,
    total_clicks BIGINT NOT NULL DEFAULT 0,
    click_rate NUMERIC(6,2) NOT NULL DEFAULT 0.00,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.platform_stats_rollup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_stats_rollup FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.platform_stats_rollup TO service_role;

CREATE OR REPLACE FUNCTION public.refresh_platform_stats_rollup()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_stats JSONB;
BEGIN
    v_stats := public.get_admin_overview_stats();

    INSERT INTO public.platform_stats_rollup (
        id,
        total_users,
        total_balance,
        total_withdrawal,
        total_mutuals,
        monetized_users,
        suspended_users,
        pending_ads_count,
        active_ads_count,
        pending_highlights_count,
        active_highlights_count,
        paused_ads_count,
        reported_count,
        help_tickets_count,
        total_clicks,
        click_rate,
        updated_at
    ) VALUES (
        1,
        COALESCE((v_stats->>'totalUsers')::BIGINT, 0),
        COALESCE((v_stats->>'totalBalance')::NUMERIC, 0),
        COALESCE((v_stats->>'totalWithdrawal')::NUMERIC, 0),
        COALESCE((v_stats->>'totalMutuals')::BIGINT, 0),
        COALESCE((v_stats->>'monetizedUsers')::BIGINT, 0),
        COALESCE((v_stats->>'suspendedUsers')::BIGINT, 0),
        COALESCE((v_stats->>'pendingAdsCount')::BIGINT, 0),
        COALESCE((v_stats->>'activeAdsCount')::BIGINT, 0),
        COALESCE((v_stats->>'pendingHighlightsCount')::BIGINT, 0),
        COALESCE((v_stats->>'activeHighlightsCount')::BIGINT, 0),
        COALESCE((v_stats->>'pausedAdsCount')::BIGINT, 0),
        COALESCE((v_stats->>'reportedCount')::BIGINT, 0),
        COALESCE((v_stats->>'helpTicketsCount')::BIGINT, 0),
        COALESCE((v_stats->>'totalClicks')::BIGINT, 0),
        COALESCE((v_stats->>'clickRate')::NUMERIC, 0),
        NOW()
    )
    ON CONFLICT (id) DO UPDATE SET
        total_users = EXCLUDED.total_users,
        total_balance = EXCLUDED.total_balance,
        total_withdrawal = EXCLUDED.total_withdrawal,
        total_mutuals = EXCLUDED.total_mutuals,
        monetized_users = EXCLUDED.monetized_users,
        suspended_users = EXCLUDED.suspended_users,
        pending_ads_count = EXCLUDED.pending_ads_count,
        active_ads_count = EXCLUDED.active_ads_count,
        pending_highlights_count = EXCLUDED.pending_highlights_count,
        active_highlights_count = EXCLUDED.active_highlights_count,
        paused_ads_count = EXCLUDED.paused_ads_count,
        reported_count = EXCLUDED.reported_count,
        help_tickets_count = EXCLUDED.help_tickets_count,
        total_clicks = EXCLUDED.total_clicks,
        click_rate = EXCLUDED.click_rate,
        updated_at = NOW();

    RETURN v_stats;
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_platform_stats_rollup() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_platform_stats_rollup() TO service_role;

-- Exact & partial indexes for 500M-scale queries
CREATE INDEX IF NOT EXISTS idx_users_email_exact
    ON public.users (email);

CREATE INDEX IF NOT EXISTS idx_payments_withdrawal_queue
    ON public.payments (status, created_at)
    WHERE type = 'withdrawal';

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
        CREATE INDEX IF NOT EXISTS idx_users_username_trgm
            ON public.users USING GIN (username gin_trgm_ops);
    END IF;
END $$;

-- ==============================================================================
-- SECTION 6: DROP LEGACY UNSALTED hash:v1: SHA-256 PIN TRIGGER FALLBACK
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.fn_enforce_user_pii_hashing()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
BEGIN
    -- Compute peppered SHA-256 email_hash only on INSERT or when email changes
    IF NEW.email IS NOT NULL AND trim(NEW.email) <> '' THEN
        IF NEW.email_hash IS NULL OR TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.email IS DISTINCT FROM OLD.email) THEN
            NEW.email_hash := encode(digest('xea-pii-v1:' || lower(trim(NEW.email)), 'sha256'), 'hex');
        END IF;
    END IF;

    -- Compute phone_hash only when raw phone is provided or changed
    IF NEW.phone IS NOT NULL AND trim(NEW.phone) <> '' AND left(NEW.phone, 11) <> 'PLACEHOLDER' THEN
        IF (TG_OP = 'INSERT' OR NEW.phone IS DISTINCT FROM OLD.phone OR NEW.phone_hash IS NULL)
           AND left(NEW.phone, 7) <> 'enc:v1:' THEN
            NEW.phone_hash := encode(digest('xea-phone-v1:' || regexp_replace(NEW.phone, '\D', '', 'g'), 'sha256'), 'hex');
        END IF;
    END IF;

    -- Irreversibly one-way hash passphrase if not already hashed/encrypted
    IF NEW.passphrase IS NOT NULL AND trim(NEW.passphrase) <> '' THEN
        IF left(NEW.passphrase, 8) <> 'hash:v1:'
           AND left(NEW.passphrase, 7) <> 'enc:v1:'
           AND left(NEW.passphrase, 7) <> 'pin:v1:' THEN
            NEW.passphrase := 'hash:v1:' || encode(digest('xea-pass-v1:' || trim(NEW.passphrase), 'sha256'), 'hex');
        END IF;
    END IF;

    -- Require PBKDF2-HMAC-SHA256 (pin:v1:...) on any newly written wallet_pin_hash; drop legacy hash:v1: fallback
    IF (TG_OP = 'INSERT' OR NEW.wallet_pin_hash IS DISTINCT FROM OLD.wallet_pin_hash)
       AND NEW.wallet_pin_hash IS NOT NULL
       AND trim(NEW.wallet_pin_hash) <> '' THEN
        IF left(NEW.wallet_pin_hash, 7) <> 'pin:v1:' THEN
            RAISE EXCEPTION 'wallet_pin_hash must use PBKDF2 format (pin:v1:...)';
        END IF;
    END IF;

    -- Coarsen Date of Birth (dob is a DATE column) to Birth Year only (YYYY-01-01)
    IF NEW.dob IS NOT NULL THEN
        IF TG_OP = 'INSERT' OR NEW.dob IS DISTINCT FROM OLD.dob THEN
            NEW.dob := date_trunc('year', NEW.dob)::DATE;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_enforce_user_pii_hashing() FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;

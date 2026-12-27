-- ==============================================================================
-- Migration: 20261227050000_reverse_transfer_and_p2p_fixes_step6.sql
-- Purpose (Step 6 — P1 Transfer Reversal Deadlock Fix & P2P Race Fix):
--   1. public.reverse_user_transfer(TEXT, TEXT, TEXT):
--      - Locks public.users ordered by id ASC (matching execute_p2p_transfer_atomic
--        to eliminate AB-BA deadlocks).
--      - Fixes idempotency check to match actual inserted references
--        ('rev_' || ref || '_clawback' and 'rev_' || ref || '_refund'),
--        legacy 'rev_' || ref, and metadata->>'original_reference'.
--      - Hardens function header with SET search_path = public, pg_temp,
--        SET statement_timeout = '5s', SET lock_timeout = '2s'.
--      - Writes balanced double-entry ledger_entries rows via
--        public.write_double_entry_ledger_pair(...).
--      - Validates positive transfer amount and guards against duplicate reversal
--        races under unique_violation (23505).
--      - Keeps service_role-only EXECUTE grant.
--
--   2. public.execute_p2p_transfer_atomic(TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT):
--      - Moves search_path, statement_timeout, and lock_timeout to the function
--        header (SET search_path = public, pg_temp, statement_timeout = '10s',
--        lock_timeout = '3s').
--      - Fixes fast-path and concurrent-loser race after INSERT ON CONFLICT DO
--        NOTHING: verifies matching (sender_email, recipient_email, amount)
--        before returning already_processed: true; otherwise returns
--        code: 'IDEMPOTENCY_CONFLICT'.
--      - Keeps service_role-only EXECUTE grant.
--
-- Manual Execution Required (DO NOT run automatically):
--   npx supabase db query --remote --yes -f supabase/migrations/20261227050000_reverse_transfer_and_p2p_fixes_step6.sql
--
-- Forward-only, idempotent, transaction-safe.
-- ==============================================================================

BEGIN;

-- 1. public.reverse_user_transfer — ordered id ASC locks, fixed idempotency, double-entry ledger
CREATE OR REPLACE FUNCTION public.reverse_user_transfer(
    p_admin_email TEXT,
    p_reference TEXT,
    p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_clean_ref TEXT := TRIM(COALESCE(p_reference, ''));
    v_admin_clean TEXT := LOWER(TRIM(COALESCE(p_admin_email, '')));
    v_sent_payment RECORD;
    v_rcv_payment RECORD;
    v_recipient_email TEXT;
    v_sender_email TEXT;
    v_row RECORD;
    v_sender_id UUID := NULL;
    v_sender_email_db TEXT := NULL;
    v_sender_balance NUMERIC(15,2) := 0.00;
    v_recipient_id UUID := NULL;
    v_recipient_email_db TEXT := NULL;
    v_recipient_balance NUMERIC(15,2) := 0.00;
    v_amount NUMERIC(15,2);
    v_amount_kobo BIGINT;
    v_reversal_ref TEXT;
    v_new_recipient_bal NUMERIC(15,2);
    v_new_sender_bal NUMERIC(15,2);
BEGIN
    IF v_clean_ref = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Transaction reference is required');
    END IF;

    v_reversal_ref := 'rev_' || v_clean_ref;

    IF EXISTS (
        SELECT 1 FROM public.payments
        WHERE reference IN (v_reversal_ref, v_reversal_ref || '_clawback', v_reversal_ref || '_refund')
           OR metadata->>'original_reference' = v_clean_ref
    ) THEN
        RETURN jsonb_build_object('success', false, 'error', 'This transfer has already been reversed');
    END IF;

    SELECT * INTO v_sent_payment
    FROM public.payments
    WHERE reference = v_clean_ref
      AND type = 'transfer_sent'
      AND status = 'success'
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Original successful transfer record not found for reference: ' || v_clean_ref);
    END IF;

    v_amount := ROUND(COALESCE(v_sent_payment.amount, 0.00)::NUMERIC, 2);
    IF v_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid transfer amount for reversal');
    END IF;
    v_amount_kobo := ROUND(v_amount * 100)::BIGINT;
    v_sender_email := LOWER(TRIM(v_sent_payment.user_email));

    -- Strictly match deterministic linked receive record ONLY (NO arbitrary latest sender_email fallback)
    SELECT * INTO v_rcv_payment
    FROM public.payments
    WHERE type = 'transfer_received'
      AND status = 'success'
      AND (
          reference = v_clean_ref || '_rcv'
          OR (
              metadata ? 'idempotency_key'
              AND metadata->>'idempotency_key' = v_clean_ref
          )
      )
    LIMIT 1;

    IF FOUND THEN
        v_recipient_email := LOWER(TRIM(v_rcv_payment.user_email));
    ELSIF v_sent_payment.metadata ? 'recipient_email'
          AND NULLIF(TRIM(v_sent_payment.metadata->>'recipient_email'), '') IS NOT NULL THEN
        v_recipient_email := LOWER(TRIM(v_sent_payment.metadata->>'recipient_email'));
    ELSE
        RETURN jsonb_build_object('success', false, 'error', 'Could not deterministically locate recipient for transfer reference: ' || v_clean_ref);
    END IF;

    IF v_recipient_email = v_sender_email THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid transfer: sender and recipient are identical');
    END IF;

    -- Lock public.users strictly in ORDER BY id ASC (matches execute_p2p_transfer_atomic; prevents AB-BA deadlocks)
    FOR v_row IN
        SELECT
            id,
            email,
            LOWER(TRIM(email)) AS email_norm,
            COALESCE(balance, 0.00) AS balance
        FROM public.users
        WHERE LOWER(email) IN (v_sender_email, v_recipient_email)
        ORDER BY id ASC
        FOR UPDATE
    LOOP
        IF v_row.email_norm = v_sender_email THEN
            v_sender_id := v_row.id;
            v_sender_email_db := v_row.email;
            v_sender_balance := v_row.balance;
        ELSIF v_row.email_norm = v_recipient_email THEN
            v_recipient_id := v_row.id;
            v_recipient_email_db := v_row.email;
            v_recipient_balance := v_row.balance;
        END IF;
    END LOOP;

    IF v_recipient_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Recipient account not found for clawback');
    END IF;

    IF v_sender_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Original sender account not found');
    END IF;

    -- Re-check idempotency after acquiring row locks so concurrent reversals cannot double-refund
    IF EXISTS (
        SELECT 1 FROM public.payments
        WHERE reference IN (v_reversal_ref, v_reversal_ref || '_clawback', v_reversal_ref || '_refund')
           OR metadata->>'original_reference' = v_clean_ref
    ) THEN
        RETURN jsonb_build_object('success', false, 'error', 'This transfer has already been reversed');
    END IF;

    IF v_recipient_balance < v_amount THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Recipient account has insufficient available balance (₦' || v_recipient_balance || ') to claw back ₦' || v_amount || '. Freeze account or manual intervention required.'
        );
    END IF;

    v_new_recipient_bal := ROUND(v_recipient_balance - v_amount, 2);
    v_new_sender_bal := ROUND(v_sender_balance + v_amount, 2);

    UPDATE public.users SET balance = v_new_recipient_bal WHERE id = v_recipient_id;
    UPDATE public.users SET balance = v_new_sender_bal WHERE id = v_sender_id;

    INSERT INTO public.payments (user_email, reference, amount, status, type, description, metadata)
    VALUES (
        v_recipient_email_db,
        v_reversal_ref || '_clawback',
        v_amount,
        'success',
        'transfer_reversal_debit',
        'Transfer reversal clawback: ₦' || v_amount || ' for ref ' || v_clean_ref,
        jsonb_build_object(
            'original_reference', v_clean_ref,
            'reversed_by', v_admin_clean,
            'reason', p_reason,
            'target_user', v_sender_email_db
        )
    );

    INSERT INTO public.payments (user_email, reference, amount, status, type, description, metadata)
    VALUES (
        v_sender_email_db,
        v_reversal_ref || '_refund',
        v_amount,
        'success',
        'transfer_reversal_credit',
        'Transfer reversal refund: ₦' || v_amount || ' for ref ' || v_clean_ref,
        jsonb_build_object(
            'original_reference', v_clean_ref,
            'reversed_by', v_admin_clean,
            'reason', p_reason,
            'source_user', v_recipient_email_db
        )
    );

    -- Write balanced double-entry ledger rows (debit recipient, credit original sender)
    PERFORM public.write_double_entry_ledger_pair(
        v_reversal_ref,
        v_recipient_email_db,
        v_sender_email_db,
        v_amount_kobo,
        v_recipient_id,
        v_sender_id,
        ROUND(v_new_recipient_bal * 100)::BIGINT,
        ROUND(v_new_sender_bal * 100)::BIGINT,
        jsonb_build_object(
            'source_type', 'transfer_reversal',
            'original_reference', v_clean_ref,
            'reversed_by', v_admin_clean,
            'reason', p_reason
        )
    );

    IF to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message)
        VALUES
            (
                v_sender_email_db,
                'Transfer Reversed & Refunded',
                'Your transfer of ₦' || TO_CHAR(v_amount, 'FM999,999,990.00') || ' [Ref: ' || v_clean_ref || '] was reversed and credited back to your wallet. Reason: ' || COALESCE(p_reason, '')
            ),
            (
                v_recipient_email_db,
                'Transfer Reversal Notice',
                'A transfer of ₦' || TO_CHAR(v_amount, 'FM999,999,990.00') || ' [Ref: ' || v_clean_ref || '] received was reversed by administrative dispute resolution. Reason: ' || COALESCE(p_reason, '')
            );
    END IF;

    INSERT INTO public.admin_audit_logs (
        admin_email,
        action,
        target_id,
        target_type,
        reason,
        previous_state,
        new_state
    ) VALUES (
        v_admin_clean,
        'reverse_transfer',
        v_clean_ref,
        'payment',
        p_reason,
        jsonb_build_object(
            'sender', v_sender_email_db,
            'sender_balance', v_sender_balance,
            'recipient', v_recipient_email_db,
            'recipient_balance', v_recipient_balance
        ),
        jsonb_build_object(
            'sender', v_sender_email_db,
            'sender_balance', v_new_sender_bal,
            'recipient', v_recipient_email_db,
            'recipient_balance', v_new_recipient_bal,
            'amount', v_amount,
            'reversal_reference', v_reversal_ref
        )
    );

    RETURN jsonb_build_object(
        'success', true,
        'reversal_reference', v_reversal_ref,
        'original_reference', v_clean_ref,
        'amount', v_amount,
        'sender_email', v_sender_email_db,
        'recipient_email', v_recipient_email_db,
        'new_sender_balance', v_new_sender_bal,
        'new_recipient_balance', v_new_recipient_bal
    );
EXCEPTION
    WHEN unique_violation THEN
        RETURN jsonb_build_object('success', false, 'error', 'This transfer has already been reversed');
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Transfer reversal could not acquire account lock, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.reverse_user_transfer(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reverse_user_transfer(TEXT, TEXT, TEXT) TO service_role;

-- 2. public.execute_p2p_transfer_atomic — fix concurrent-loser & fast-path parameter match check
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
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
DECLARE
    v_sender_email TEXT := LOWER(TRIM(COALESCE(p_sender_email, '')));
    v_recipient_email TEXT := LOWER(TRIM(COALESCE(p_recipient_email, '')));
    v_idempotency_key TEXT := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');
    v_row RECORD;
    v_existing_op_email TEXT;
    v_existing_op_amount NUMERIC(12,2);
    v_existing_recipient TEXT;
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

    -- 1. Read-only idempotency check first (verify sender, recipient, and amount match)
    SELECT user_email, amount
    INTO v_existing_op_email, v_existing_op_amount
    FROM public.wallet_atomic_ops
    WHERE op_reference = v_sender_ref
      AND op_type = 'transfer'
    LIMIT 1;

    IF FOUND THEN
        SELECT LOWER(TRIM(COALESCE(metadata->>'recipient_email', metadata->>'counterparty_email', '')))
        INTO v_existing_recipient
        FROM public.payments
        WHERE reference = v_sender_ref
          AND type = 'transfer_sent'
        LIMIT 1;

        IF v_existing_recipient IS NULL OR v_existing_recipient = '' THEN
            SELECT LOWER(TRIM(COALESCE(user_email, '')))
            INTO v_existing_recipient
            FROM public.payments
            WHERE reference = v_recipient_ref
              AND type = 'transfer_received'
            LIMIT 1;
        END IF;

        IF LOWER(TRIM(COALESCE(v_existing_op_email, ''))) <> v_sender_email
           OR COALESCE(v_existing_op_amount, -1) <> v_amount_naira
           OR v_existing_recipient IS NULL
           OR v_existing_recipient = ''
           OR v_existing_recipient <> v_recipient_email THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'IDEMPOTENCY_CONFLICT',
                'error', 'Idempotency key has already been used with different transfer parameters'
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
            'amount_naira', COALESCE(v_existing_op_amount, v_amount_naira),
            'amount_kobo', ROUND(COALESCE(v_existing_op_amount, v_amount_naira) * 100)::BIGINT,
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
        -- Concurrent loser race: verify matching (sender_email, recipient_email, amount)
        SELECT user_email, amount
        INTO v_existing_op_email, v_existing_op_amount
        FROM public.wallet_atomic_ops
        WHERE op_reference = v_sender_ref
          AND op_type = 'transfer'
        LIMIT 1;

        SELECT LOWER(TRIM(COALESCE(metadata->>'recipient_email', metadata->>'counterparty_email', '')))
        INTO v_existing_recipient
        FROM public.payments
        WHERE reference = v_sender_ref
          AND type = 'transfer_sent'
        LIMIT 1;

        IF v_existing_recipient IS NULL OR v_existing_recipient = '' THEN
            SELECT LOWER(TRIM(COALESCE(user_email, '')))
            INTO v_existing_recipient
            FROM public.payments
            WHERE reference = v_recipient_ref
              AND type = 'transfer_received'
            LIMIT 1;
        END IF;

        IF v_existing_op_email IS NULL
           OR LOWER(TRIM(v_existing_op_email)) <> v_sender_email
           OR COALESCE(v_existing_op_amount, -1) <> v_amount_naira
           OR v_existing_recipient IS NULL
           OR v_existing_recipient = ''
           OR v_existing_recipient <> v_recipient_email THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'IDEMPOTENCY_CONFLICT',
                'error', 'Idempotency key has already been used with different transfer parameters'
            );
        END IF;

        RETURN jsonb_build_object(
            'success', true,
            'already_processed', true,
            'reference', v_sender_ref,
            'idempotency_key', v_idempotency_key,
            'sender_email', v_sender_email,
            'recipient_email', v_recipient_email,
            'sender_handle', v_sender_handle,
            'recipient_handle', v_recipient_handle,
            'amount_naira', COALESCE(v_existing_op_amount, v_amount_naira),
            'amount_kobo', ROUND(COALESCE(v_existing_op_amount, v_amount_naira) * 100)::BIGINT,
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

    -- 6. Balanced double-entry ledger write (works on BOTH email & account_id schemas)
    PERFORM public.write_double_entry_ledger_pair(
        v_sender_ref,
        v_sender_email,
        v_recipient_email,
        p_amount_kobo,
        v_sender_id,
        v_recipient_id,
        ROUND(v_new_sender_balance * 100)::BIGINT,
        ROUND(v_new_recipient_balance * 100)::BIGINT,
        jsonb_build_object(
            'source_type', 'p2p_transfer',
            'idempotency_key', v_idempotency_key,
            'sender_handle', v_sender_handle,
            'recipient_handle', v_recipient_handle
        )
    );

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

COMMIT;

NOTIFY pgrst, 'reload schema';

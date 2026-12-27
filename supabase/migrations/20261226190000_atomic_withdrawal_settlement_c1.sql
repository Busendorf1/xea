-- ==============================================================================
-- Migration: 20261226190000_atomic_withdrawal_settlement_c1.sql
-- Purpose:   Step 2 (C-1 + N-3) — Eliminate withdrawal double-refund risk in
--            public.settle_withdrawal_atomic(...):
--              1. Drop legacy 3-arg overload to prevent ambiguous function calls.
--              2. Add optional p_extra_metadata JSONB DEFAULT '{}'::jsonb so
--                 critical markers (refunded_at, retry_refunded_at,
--                 auto_restored_24h, auto_restored_at, admin_deleted, etc.)
--                 are merged atomically in the same transaction as status and
--                 balance updates.
--              3. On refund ('failed' | 'reversed'):
--                 - Compute canonical debit ref:
--                     v_retry_deduct_ref := NULLIF(TRIM(COALESCE(v_payment.metadata->>'retry_deduct_reference', '')), '');
--                     v_debit_ref := COALESCE(v_retry_deduct_ref, v_ref);
--                 - Lock user row FOR UPDATE BEFORE inserting into append-only
--                   public.wallet_atomic_ops (never DELETE/UPDATE).
--                 - Guard against duplicate refunds via atomic INSERT into
--                   public.wallet_atomic_ops (op_reference = v_debit_ref,
--                   op_type = 'refund') ON CONFLICT DO NOTHING, plus legacy
--                   metadata marker guard for non-retry rows.
--                 - Stamp refunded_at (preserving prior timestamp on retry) and
--                   retry_refunded_at when retry_deduct_reference is present.
--                 - Strip retry_deduct_reference from caller p_extra_metadata so
--                   callers cannot spoof or clobber the authoritative debit ref.
--              4. Preserve SECURITY DEFINER, hardened search_path, timeouts, and
--                 service_role-only EXECUTE grant.
--
-- Forward-only, idempotent. Safe to re-run.
-- ==============================================================================

BEGIN;

-- Drop old 3-arg signature so 3-arg calls resolve unambiguously to the new 4-arg default signature
DROP FUNCTION IF EXISTS public.settle_withdrawal_atomic(TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.settle_withdrawal_atomic(
    p_reference TEXT,
    p_outcome TEXT, -- 'success' | 'failed' | 'reversed'
    p_gateway_response TEXT DEFAULT NULL,
    p_extra_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_ref TEXT := NULLIF(TRIM(COALESCE(p_reference, '')), '');
    v_payment RECORD;
    v_user RECORD;
    v_gross_amount NUMERIC(12,2);
    v_email TEXT;
    v_retry_deduct_ref TEXT;
    v_debit_ref TEXT;
    v_extra_meta JSONB;
    v_merged_meta JSONB;
    v_now TIMESTAMPTZ := NOW();
    v_new_balance NUMERIC(12,2);
    v_new_withdrawal NUMERIC(12,2);
    v_inserted_op_id BIGINT;
    v_already_refunded_legacy BOOLEAN := FALSE;
    v_existing_refunded_at TEXT;
BEGIN
    IF v_ref IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Missing payment reference');
    END IF;

    IF p_outcome IS NULL OR p_outcome NOT IN ('success', 'failed', 'reversed') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid settlement outcome');
    END IF;

    v_extra_meta := CASE
        WHEN p_extra_metadata IS NOT NULL AND jsonb_typeof(p_extra_metadata) = 'object'
            THEN p_extra_metadata - 'retry_deduct_reference'
        ELSE '{}'::jsonb
    END;

    -- 1. Lock payment row FOR UPDATE
    SELECT *
    INTO v_payment
    FROM public.payments
    WHERE reference = v_ref
      AND type = 'withdrawal'
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Withdrawal record not found');
    END IF;

    v_gross_amount := ROUND(COALESCE(v_payment.amount, 0)::numeric, 2);
    v_email := LOWER(TRIM(COALESCE(v_payment.user_email, '')));

    -- 2. Idempotency check: if already in terminal state, return without double-crediting or double-refunding
    IF v_payment.status IN ('success', 'failed', 'reversed') THEN
        RETURN jsonb_build_object(
            'success', true,
            'already_settled', true,
            'status', v_payment.status,
            'user_email', v_email,
            'gross_amount', v_gross_amount
        );
    END IF;

    -- 3. Lock user row FOR UPDATE (consistent lock order: payments -> users)
    --    Must execute BEFORE any insert into append-only wallet_atomic_ops.
    SELECT id, balance, withdrawal
    INTO v_user
    FROM public.users
    WHERE LOWER(email) = v_email
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'User not found');
    END IF;

    IF p_outcome = 'success' THEN
        v_merged_meta := COALESCE(v_payment.metadata, '{}'::jsonb)
            || v_extra_meta
            || jsonb_build_object(
                'settled_at', v_now,
                'gateway_response', COALESCE(p_gateway_response, 'Completed')
            );

        UPDATE public.payments
        SET status = 'success',
            metadata = v_merged_meta
        WHERE id = v_payment.id;

        UPDATE public.users
        SET withdrawal = GREATEST(0.00, ROUND(COALESCE(withdrawal, 0.00) - GREATEST(0.00, v_gross_amount), 2))
        WHERE id = v_user.id
        RETURNING balance, withdrawal INTO v_new_balance, v_new_withdrawal;

        RETURN jsonb_build_object(
            'success', true,
            'already_settled', false,
            'status', 'success',
            'user_email', v_email,
            'gross_amount', v_gross_amount,
            'new_balance', COALESCE(v_new_balance, 0.00),
            'new_withdrawal', COALESCE(v_new_withdrawal, 0.00)
        );
    END IF;

    -- 4. Refund outcome ('failed' | 'reversed')
    v_retry_deduct_ref := NULLIF(TRIM(COALESCE(v_payment.metadata->>'retry_deduct_reference', '')), '');
    v_debit_ref := COALESCE(v_retry_deduct_ref, v_ref);
    v_existing_refunded_at := NULLIF(TRIM(COALESCE(v_payment.metadata->>'refunded_at', '')), '');

    -- Legacy safety guard for non-retry rows that already carry a refund marker in metadata
    -- even if no wallet_atomic_ops row existed (pre-wallet_atomic_ops migrations).
    v_already_refunded_legacy := (v_retry_deduct_ref IS NULL) AND (
        v_existing_refunded_at IS NOT NULL
        OR LOWER(TRIM(COALESCE(v_payment.metadata->>'auto_restored_24h', ''))) = 'true'
        OR NULLIF(TRIM(COALESCE(v_payment.metadata->>'auto_restored_at', '')), '') IS NOT NULL
    );

    v_merged_meta := COALESCE(v_payment.metadata, '{}'::jsonb)
        || v_extra_meta
        || jsonb_build_object(
            'settled_at', v_now,
            'failure_reason', COALESCE(
                p_gateway_response,
                NULLIF(TRIM(COALESCE(v_extra_meta->>'failure_reason', '')), ''),
                'Transfer failed or reversed'
            ),
            'refunded_at', COALESCE(to_jsonb(v_existing_refunded_at), to_jsonb(v_now))
        )
        || CASE
            WHEN v_retry_deduct_ref IS NOT NULL THEN jsonb_build_object('retry_refunded_at', v_now)
            ELSE '{}'::jsonb
        END;

    IF v_gross_amount <= 0 THEN
        UPDATE public.payments
        SET status = p_outcome,
            metadata = v_merged_meta
        WHERE id = v_payment.id;

        RETURN jsonb_build_object(
            'success', true,
            'already_settled', false,
            'already_refunded', false,
            'status', p_outcome,
            'user_email', v_email,
            'gross_amount', v_gross_amount,
            'debit_reference', v_debit_ref,
            'new_balance', COALESCE(v_user.balance, 0.00),
            'new_withdrawal', COALESCE(v_user.withdrawal, 0.00)
        );
    END IF;

    IF v_already_refunded_legacy THEN
        -- Finalize terminal payment state & metadata without double-refunding balance
        UPDATE public.payments
        SET status = p_outcome,
            metadata = v_merged_meta
        WHERE id = v_payment.id;

        RETURN jsonb_build_object(
            'success', true,
            'already_settled', true,
            'already_refunded', true,
            'status', p_outcome,
            'user_email', v_email,
            'gross_amount', v_gross_amount,
            'debit_reference', v_debit_ref,
            'new_balance', COALESCE(v_user.balance, 0.00),
            'new_withdrawal', COALESCE(v_user.withdrawal, 0.00)
        );
    END IF;

    -- 5. Atomically claim the refund slot in append-only wallet_atomic_ops
    --    keyed to v_debit_ref (retry_deduct_reference if retried, else v_ref).
    --    If a concurrent/prior refund already claimed (v_debit_ref, 'refund'),
    --    finalize the payment status/metadata WITHOUT crediting the user again.
    INSERT INTO public.wallet_atomic_ops (op_reference, op_type, user_email, amount, reason)
    VALUES (
        v_debit_ref,
        'refund',
        v_email,
        v_gross_amount,
        'withdrawal_settlement_' || p_outcome
    )
    ON CONFLICT (op_reference, op_type) DO NOTHING
    RETURNING id INTO v_inserted_op_id;

    IF v_inserted_op_id IS NULL THEN
        UPDATE public.payments
        SET status = p_outcome,
            metadata = v_merged_meta
        WHERE id = v_payment.id;

        RETURN jsonb_build_object(
            'success', true,
            'already_settled', true,
            'already_refunded', true,
            'status', p_outcome,
            'user_email', v_email,
            'gross_amount', v_gross_amount,
            'debit_reference', v_debit_ref,
            'new_balance', COALESCE(v_user.balance, 0.00),
            'new_withdrawal', COALESCE(v_user.withdrawal, 0.00)
        );
    END IF;

    -- 6. Refund committed: atomically update payment status+metadata and restore user balance
    UPDATE public.payments
    SET status = p_outcome,
        metadata = v_merged_meta
    WHERE id = v_payment.id;

    UPDATE public.users
    SET balance = ROUND(COALESCE(balance, 0.00) + v_gross_amount, 2),
        withdrawal = GREATEST(0.00, ROUND(COALESCE(withdrawal, 0.00) - v_gross_amount, 2))
    WHERE id = v_user.id
    RETURNING balance, withdrawal INTO v_new_balance, v_new_withdrawal;

    RETURN jsonb_build_object(
        'success', true,
        'already_settled', false,
        'already_refunded', false,
        'status', p_outcome,
        'user_email', v_email,
        'gross_amount', v_gross_amount,
        'debit_reference', v_debit_ref,
        'new_balance', COALESCE(v_new_balance, 0.00),
        'new_withdrawal', COALESCE(v_new_withdrawal, 0.00)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.settle_withdrawal_atomic(TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_withdrawal_atomic(TEXT, TEXT, TEXT, JSONB) TO service_role;

COMMIT;

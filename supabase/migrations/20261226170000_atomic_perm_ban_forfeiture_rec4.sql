-- ============================================================================
-- Migration: 20261226170000_atomic_perm_ban_forfeiture_rec4.sql
-- Purpose (Web Admin Audit — Recommendation #4):
--   1. Add nullable `ledger_reference TEXT` column on `public.forfeited_balances`
--      so `resolve_forfeited_balance` can distinguish new atomically escrowed
--      forfeitures (user already debited once at permanent ban) from legacy
--      forfeiture rows (never double-debits user in `ledger_entries`).
--   2. Add hardened, 100% atomic `public.perm_ban_user_atomic(...)` RPC:
--      - `SECURITY DEFINER`, pinned `search_path`, `statement_timeout`,
--        `lock_timeout`, and `service_role`-only EXECUTE privileges.
--      - Locks `public.users` row `FOR UPDATE`.
--      - Refuses to ban/forfeit active `public.admin_roles` accounts.
--      - Idempotent: if `ad_account_status = 'perm_banned'`, returns immediately
--        with zero double-forfeiture.
--      - Atomically zeroes `public.users.balance` ONLY inside the same
--        transaction that inserts:
--          * idempotent `public.wallet_atomic_ops` row (`op_type = 'deduct'`),
--          * `public.forfeited_balances` row (`status = 'PENDING'`),
--          * `public.payments` audit/statement row (`type = 'perm_ban_forfeiture'`),
--          * balanced double-entry `public.ledger_entries` pair via
--            `public.write_double_entry_ledger_pair(...)` (debit user wallet,
--            credit canonical system escrow `platform@paayh.com`).
--      - NEVER writes fake `FLAGGED` rows to `public.system_reconciliation_logs`.
--      - Upserts `public.deactivated_users` tombstone (`reason = 'admin_perm_banned'`).
--   3. Upgrade `public.resolve_forfeited_balance(...)` RPC:
--      - Pin `search_path = pg_catalog, public, pg_temp`, `statement_timeout`,
--        `lock_timeout`, and revoke PUBLIC/anon/authenticated EXECUTE.
--      - Replace the legacy single-sided `INSERT INTO public.ledger_entries`
--        with balanced `public.write_double_entry_ledger_pair(...)` and an
--        idempotent `public.wallet_atomic_ops` row (`op_type = 'transfer'`).
--      - Never double-debits a user whose forfeiture already posted its
--        ban-time double-entry pair (`ledger_reference IS NOT NULL`).
--
-- Idempotent & transaction-safe.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. Metadata-only column addition on `public.forfeited_balances`
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF to_regclass('public.forfeited_balances') IS NOT NULL THEN
        ALTER TABLE public.forfeited_balances
            ADD COLUMN IF NOT EXISTS ledger_reference TEXT;
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. Atomic Permanent-Ban & Double-Entry Forfeiture RPC
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.perm_ban_user_atomic(
    p_admin_email TEXT,
    p_user_id UUID,
    p_reason TEXT DEFAULT NULL,
    p_suspended_until TIMESTAMPTZ DEFAULT '2099-12-31T23:59:59Z'::timestamptz,
    p_ad_ban_until TIMESTAMPTZ DEFAULT '2099-12-31T23:59:59Z'::timestamptz,
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '15s'
SET lock_timeout = '3s'
AS $$
DECLARE
    v_admin_email      TEXT := NULLIF(LOWER(TRIM(COALESCE(p_admin_email, ''))), '');
    v_clean_reason     TEXT := NULLIF(LEFT(BTRIM(COALESCE(p_reason, '')), 500), '');
    v_suspended_until  TIMESTAMPTZ := COALESCE(p_suspended_until, '2099-12-31T23:59:59Z'::timestamptz);
    v_ad_ban_until     TIMESTAMPTZ := COALESCE(p_ad_ban_until, '2099-12-31T23:59:59Z'::timestamptz);
    v_user             public.users%ROWTYPE;
    v_email            TEXT;
    v_username         TEXT;
    v_prev_status      TEXT;
    v_bal              NUMERIC(15,2) := 0.00;
    v_amount_kobo      BIGINT := 0;
    v_op_token         TEXT;
    v_idem_key         TEXT;
    v_ref              TEXT;
    v_forfeiture_id    UUID;
    v_safe_handle      TEXT;
BEGIN
    IF p_user_id IS NULL THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_USER_ID',
            'error', 'Valid user_id is required.'
        );
    END IF;

    IF v_admin_email IS NULL THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_ADMIN_EMAIL',
            'error', 'Valid admin_email is required.'
        );
    END IF;

    -- Lock target user row to serialize concurrent bans, withdrawals, and transfers.
    SELECT *
    INTO v_user
    FROM public.users
    WHERE id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_NOT_FOUND',
            'error', 'Target user not found'
        );
    END IF;

    v_email := LOWER(TRIM(COALESCE(v_user.email, '')));
    v_username := COALESCE(NULLIF(BTRIM(COALESCE(v_user.username, '')), ''), SPLIT_PART(v_email, '@', 1));
    v_prev_status := COALESCE(v_user.ad_account_status, 'active');

    IF v_email = '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_EMAIL',
            'error', 'Target user has no valid email address.'
        );
    END IF;

    -- Protect active RBAC administrators at the database boundary as well.
    IF to_regclass('public.admin_roles') IS NOT NULL THEN
        IF EXISTS (
            SELECT 1
            FROM public.admin_roles
            WHERE LOWER(TRIM(email)) = v_email
              AND is_active = TRUE
        ) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'ADMIN_PROTECTED',
                'error', 'Cannot permanently ban or forfeit an active administrator account.'
            );
        END IF;
    END IF;

    -- Strict idempotency: never double-forfeit an account that is already perm_banned.
    IF v_prev_status = 'perm_banned' THEN
        RETURN jsonb_build_object(
            'success', true,
            'already_perm_banned', true,
            'forfeited', false,
            'forfeited_amount', 0,
            'forfeiture_id', NULL,
            'reference', NULL,
            'user_id', v_user.id,
            'email', v_email,
            'username', v_username,
            'previous_status', v_prev_status,
            'status', 'perm_banned',
            'previous_balance', COALESCE(ROUND(COALESCE(v_user.balance, 0)::NUMERIC, 2), 0)
        );
    END IF;

    v_bal := ROUND(COALESCE(v_user.balance, 0)::NUMERIC, 2);
    v_amount_kobo := ROUND(v_bal * 100)::BIGINT;

    IF v_amount_kobo > 0 THEN
        IF NULLIF(BTRIM(COALESCE(p_idempotency_key, '')), '') IS NULL THEN
            v_op_token := REPLACE(gen_random_uuid()::TEXT, '-', '');
        ELSE
            -- Hash raw key so punctuation differences (e.g. 'ban-1' vs 'ban:1') never collide.
            v_op_token := LEFT(
                ENCODE(
                    pg_catalog.sha256(pg_catalog.convert_to(BTRIM(p_idempotency_key), 'UTF8')),
                    'hex'
                ),
                32
            );
        END IF;

        v_idem_key := 'perm_ban:' || p_user_id::TEXT || ':' || v_op_token;
        v_ref := 'PERM-BAN-FORFEIT-' || SUBSTRING(p_user_id::TEXT, 1, 8) || '-' || v_op_token;
        v_safe_handle := '@' || REGEXP_REPLACE(COALESCE(NULLIF(v_username, ''), 'user'), '@.*$', '');

        -- Append-only idempotency gate BEFORE mutating user balance.
        INSERT INTO public.wallet_atomic_ops (
            op_reference,
            idempotency_key,
            op_type,
            user_email,
            amount,
            reason
        ) VALUES (
            v_ref,
            v_idem_key,
            'deduct',
            v_email,
            v_bal,
            'perm_ban_forfeiture'
        )
        ON CONFLICT (op_reference, op_type) DO NOTHING;

        IF NOT FOUND THEN
            -- We already verified v_prev_status <> 'perm_banned' under FOR UPDATE above,
            -- so a conflict here means this idempotency key was reused for a prior forfeiture.
            -- Fail closed with IDEMPOTENCY_CONFLICT instead of falsely reporting perm_banned.
            RETURN jsonb_build_object(
                'success', false,
                'code', 'IDEMPOTENCY_CONFLICT',
                'error', 'Idempotency key was already used for a prior permanent-ban forfeiture. Provide a new idempotency key.',
                'reference', v_ref,
                'user_id', v_user.id,
                'email', v_email,
                'status', v_prev_status
            );
        END IF;
    END IF;

    -- Atomically ban, revoke sessions, and zero positive wallet balance in one UPDATE.
    UPDATE public.users
    SET ad_account_status = 'perm_banned',
        ad_ban_reason = v_clean_reason,
        ad_ban_until = v_ad_ban_until,
        suspended_until = v_suspended_until,
        sessions_revoked_at = NOW(),
        balance = CASE WHEN v_amount_kobo > 0 THEN 0 ELSE balance END
    WHERE id = p_user_id;

    IF v_amount_kobo > 0 THEN
        -- Record pending forfeiture in dedicated table (NEVER in system_reconciliation_logs).
        INSERT INTO public.forfeited_balances (
            user_email,
            username,
            amount,
            currency,
            reason,
            status,
            ledger_reference
        ) VALUES (
            v_email,
            v_username,
            v_bal,
            'NGN',
            'Permanent ban forfeiture — Paayh Platform Payment Rail & Maintenance Fee (Balance: ₦' || TO_CHAR(v_bal, 'FM9999999999990.00') || ')',
            'PENDING',
            v_ref
        )
        RETURNING id INTO v_forfeiture_id;

        -- Statement/audit row in public.payments.
        INSERT INTO public.payments (
            user_email,
            reference,
            amount,
            status,
            type,
            description,
            metadata,
            created_at
        ) VALUES (
            v_email,
            v_ref,
            v_bal,
            'success',
            'perm_ban_forfeiture',
            'Permanent ban balance forfeiture (' || v_safe_handle || ')',
            jsonb_build_object(
                'forfeiture_id', v_forfeiture_id,
                'admin_email', v_admin_email,
                'previous_status', v_prev_status,
                'previous_balance', v_bal,
                'reason', v_clean_reason
            ),
            NOW()
        )
        ON CONFLICT (reference) DO NOTHING;

        -- Balanced double-entry pair: DEBIT user (balance_kobo -> 0), CREDIT canonical escrow
        -- `platform@paayh.com` (recipient_balance_kobo = NULL to avoid hot-row lock contention).
        PERFORM public.write_double_entry_ledger_pair(
            v_ref,
            v_email,
            'platform@paayh.com',
            v_amount_kobo,
            v_user.id,
            NULL,
            0,
            NULL,
            jsonb_build_object(
                'source_type', 'perm_ban_forfeiture',
                'forfeiture_id', v_forfeiture_id,
                'admin_email', v_admin_email,
                'previous_status', v_prev_status,
                'reason', v_clean_reason,
                'stage', 'escrow_pending'
            )
        );
    END IF;

    -- Durable tombstone for auth/rejoin blocking.
    IF to_regclass('public.deactivated_users') IS NOT NULL THEN
        INSERT INTO public.deactivated_users (email, deactivated_at, reason)
        VALUES (v_email, NOW(), 'admin_perm_banned')
        ON CONFLICT (email) DO UPDATE
            SET deactivated_at = NOW(),
                reason = 'admin_perm_banned';
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'already_perm_banned', false,
        'user_id', v_user.id,
        'email', v_email,
        'username', v_username,
        'previous_status', v_prev_status,
        'status', 'perm_banned',
        'previous_balance', v_bal,
        'forfeited', (v_amount_kobo > 0),
        'forfeited_amount', CASE WHEN v_amount_kobo > 0 THEN v_bal ELSE 0 END,
        'forfeiture_id', v_forfeiture_id,
        'reference', v_ref
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'LOCK_TIMEOUT',
            'error', 'Target account is busy processing another operation. Please retry.'
        );
END;
$$;

REVOKE ALL ON FUNCTION public.perm_ban_user_atomic(TEXT, UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.perm_ban_user_atomic(TEXT, UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Hardened Double-Entry `public.resolve_forfeited_balance(...)` RPC
--    Eliminates single-sided `ledger_entries` inserts and hardens privileges.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resolve_forfeited_balance(
    p_admin_email TEXT,
    p_forfeiture_id UUID,
    p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '15s'
SET lock_timeout = '3s'
AS $$
DECLARE
    v_forfeiture        RECORD;
    v_admin_clean       TEXT := NULLIF(LOWER(TRIM(COALESCE(p_admin_email, ''))), '');
    v_clean_notes       TEXT := COALESCE(NULLIF(LEFT(BTRIM(COALESCE(p_notes, '')), 500), ''), 'Resolved to platform treasury by admin');
    v_amount            NUMERIC(15,2);
    v_amount_kobo       BIGINT;
    v_ref               TEXT;
    v_prev_treasury     NUMERIC(15,2);
    v_new_treasury      NUMERIC(15,2);
    v_source_ledger_ref TEXT;
    v_ledger_sender     TEXT;
    v_ledger_stage      TEXT;
BEGIN
    IF p_forfeiture_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_ID', 'error', 'Valid forfeitureId is required.');
    END IF;

    IF v_admin_clean IS NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_ADMIN_EMAIL', 'error', 'Valid admin email is required.');
    END IF;

    -- Lock forfeiture row exclusively.
    SELECT *
    INTO v_forfeiture
    FROM public.forfeited_balances
    WHERE id = p_forfeiture_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Forfeited balance record not found');
    END IF;

    IF v_forfeiture.status != 'PENDING' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ALREADY_RESOLVED',
            'error', 'This forfeiture has already been resolved (Status: ' || v_forfeiture.status || ')'
        );
    END IF;

    v_amount := ROUND(COALESCE(v_forfeiture.amount, 0)::NUMERIC, 2);
    v_amount_kobo := ROUND(v_amount * 100)::BIGINT;

    IF v_amount_kobo <= 0 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_AMOUNT', 'error', 'Forfeited balance amount must be strictly positive.');
    END IF;

    -- Deterministic reference ensures idempotency across retries.
    v_ref := 'FORFEIT-RES-' || p_forfeiture_id::TEXT;

    -- Append-only idempotency gate BEFORE mutating treasury or forfeiture status.
    INSERT INTO public.wallet_atomic_ops (
        op_reference,
        idempotency_key,
        op_type,
        user_email,
        amount,
        reason
    ) VALUES (
        v_ref,
        'forfeit_res:' || p_forfeiture_id::TEXT,
        'transfer',
        'platform@paayh.com',
        v_amount,
        'forfeited_balance_resolution'
    )
    ON CONFLICT (op_reference, op_type) DO NOTHING;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ALREADY_RESOLVED',
            'error', 'Forfeited balance resolution has already been processed.'
        );
    END IF;

    -- Safely initialize and lock singleton platform_treasury row without race.
    INSERT INTO public.platform_treasury (id, balance, total_forfeited_absorbed, updated_at)
    VALUES ('primary', 0.00, 0.00, NOW())
    ON CONFLICT (id) DO NOTHING;

    SELECT balance
    INTO v_prev_treasury
    FROM public.platform_treasury
    WHERE id = 'primary'
    FOR UPDATE;

    UPDATE public.platform_treasury
    SET balance = balance + v_amount,
        total_forfeited_absorbed = total_forfeited_absorbed + v_amount,
        updated_at = NOW()
    WHERE id = 'primary'
    RETURNING balance INTO v_new_treasury;

    -- Mark forfeiture record RESOLVED.
    UPDATE public.forfeited_balances
    SET status = 'RESOLVED',
        resolved_at = NOW(),
        resolved_by = v_admin_clean,
        resolution_notes = v_clean_notes
    WHERE id = p_forfeiture_id;

    -- Record in public.payments for treasury transparency.
    INSERT INTO public.payments (
        user_email,
        amount,
        type,
        status,
        reference,
        description,
        created_at,
        metadata
    ) VALUES (
        'platform@paayh.com',
        v_amount,
        'forfeited_balance_resolution',
        'success',
        v_ref,
        'Forfeited balance resolved to platform treasury',
        NOW(),
        jsonb_build_object(
            'forfeiture_id', p_forfeiture_id,
            'source_user_email', v_forfeiture.user_email,
            'resolved_by', v_admin_clean,
            'notes', v_clean_notes
        )
    )
    ON CONFLICT (reference) DO NOTHING;

    -- Balanced double-entry pair (NO single-sided INSERT).
    -- If the forfeiture already posted its ban-time escrow pair (`ledger_reference IS NOT NULL`),
    -- reclassify within `platform@paayh.com` so the user is NEVER double-debited.
    v_source_ledger_ref := NULLIF(BTRIM(COALESCE(v_forfeiture.ledger_reference, '')), '');
    IF v_source_ledger_ref IS NOT NULL THEN
        v_ledger_sender := 'platform@paayh.com';
        v_ledger_stage := 'treasury_absorbed';
    ELSE
        v_ledger_sender := COALESCE(NULLIF(LOWER(TRIM(COALESCE(v_forfeiture.user_email, ''))), ''), 'platform@paayh.com');
        v_ledger_stage := 'legacy_resolution_and_absorption';
    END IF;

    PERFORM public.write_double_entry_ledger_pair(
        v_ref,
        v_ledger_sender,
        'platform@paayh.com',
        v_amount_kobo,
        NULL,
        NULL,
        NULL,
        NULL,
        jsonb_build_object(
            'source_type', 'forfeited_balance_resolution',
            'forfeiture_id', p_forfeiture_id,
            'source_user_email', v_forfeiture.user_email,
            'source_ledger_reference', v_source_ledger_ref,
            'resolved_by', v_admin_clean,
            'notes', v_clean_notes,
            'stage', v_ledger_stage
        )
    );

    -- Record immutable admin audit row inside the same transaction.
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
        'resolve_forfeited_balance',
        p_forfeiture_id::TEXT,
        'forfeited_balance',
        v_clean_notes,
        jsonb_build_object(
            'status', 'PENDING',
            'amount', v_amount,
            'user_email', v_forfeiture.user_email,
            'platform_treasury_before', v_prev_treasury
        ),
        jsonb_build_object(
            'status', 'RESOLVED',
            'amount', v_amount,
            'resolved_by', v_admin_clean,
            'resolved_at', NOW(),
            'platform_treasury_after', v_new_treasury,
            'reference', v_ref,
            'ledger_stage', v_ledger_stage
        )
    );

    RETURN jsonb_build_object(
        'success', true,
        'message', 'Forfeited balance of ₦' || TO_CHAR(v_amount, 'FM9999999999990.00') || ' successfully resolved to platform balance',
        'forfeiture_id', p_forfeiture_id,
        'amount', v_amount,
        'platform_balance', v_new_treasury,
        'reference', v_ref,
        'ledger_stage', v_ledger_stage
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'LOCK_TIMEOUT',
            'error', 'Forfeiture or treasury record is busy. Please retry.'
        );
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_forfeited_balance(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_forfeited_balance(TEXT, UUID, TEXT) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';

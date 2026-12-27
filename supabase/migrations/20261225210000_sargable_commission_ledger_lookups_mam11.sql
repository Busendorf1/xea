-- ============================================================================
-- Migration: 20261225210000_sargable_commission_ledger_lookups_mam11.sql
-- Purpose (MAM #11 / P2 #2):
--   Replace non-sargable `WHERE lower(email) = ...` lookups on `public.users`
--   with exact lowercase B-tree index scans (`idx_users_email_btree`, backed by
--   `trg_normalize_email_lower`) in:
--     1. `public.flush_agent_commission_shards_atomic(TEXT, INT)`
--        - Exact match on `v_target` (already `lower(trim(...))`)
--        - Exact match on `lower(trim(v_agent.agent_email))` (function stays
--          on the RHS parameter so Postgres uses `idx_users_email_btree`)
--        - Preserves `SECURITY DEFINER`, `search_path = pg_catalog, public, pg_temp`,
--          Rec #27 timeouts (`statement_timeout = '10s'`, `lock_timeout = '2s'`),
--          and `REVOKE`/`GRANT` to `service_role`.
--     2. `public.write_double_entry_ledger_pair(...)`
--        - Exact match on `v_curr_email` (already `LOWER(TRIM(...))`)
--        - Preserves ALL Rec #16 invariants: pure static SQL (zero
--          `information_schema` / `pg_index` / `pg_class` / `pg_namespace` /
--          `pg_attribute` / `to_regclass` / `EXECUTE`), `jsonb_typeof` guard,
--          safe NULL balance handling, canonical sorted account ordering,
--          `ON CONFLICT (reference) DO NOTHING`, `pg_temp`, timeouts, and
--          `REVOKE`/`GRANT` to `service_role`.
--
-- Idempotent & transaction-safe.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. `public.flush_agent_commission_shards_atomic(TEXT, INT)`
--    (Based on 20261221030000 + Rec #27 20261223160000 timeouts)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.flush_agent_commission_shards_atomic(
    p_target_email TEXT DEFAULT NULL,
    p_limit INT DEFAULT 200
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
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
                SELECT id FROM public.users WHERE email = v_target ORDER BY created_at ASC LIMIT 1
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
                    SELECT id FROM public.users WHERE email = lower(trim(v_agent.agent_email)) ORDER BY created_at ASC LIMIT 1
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
-- 2. Pure Static SQL `public.write_double_entry_ledger_pair(...)`
--    (Based on Rec #16 20261225100000)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.write_double_entry_ledger_pair(
    p_base_reference TEXT,
    p_sender_email TEXT,
    p_recipient_email TEXT,
    p_amount_kobo BIGINT,
    p_sender_user_id UUID DEFAULT NULL,
    p_recipient_user_id UUID DEFAULT NULL,
    p_sender_balance_kobo BIGINT DEFAULT NULL,
    p_recipient_balance_kobo BIGINT DEFAULT NULL,
    p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_base_ref TEXT := NULLIF(TRIM(COALESCE(p_base_reference, '')), '');
    v_sender_email TEXT := COALESCE(NULLIF(LOWER(TRIM(COALESCE(p_sender_email, ''))), ''), 'platform@paayh.com');
    v_recipient_email TEXT := LOWER(TRIM(COALESCE(p_recipient_email, '')));
    v_debit_ref TEXT;
    v_credit_ref TEXT;
    v_sender_acct UUID := NULL;
    v_recipient_acct UUID := NULL;
    v_meta JSONB := CASE WHEN jsonb_typeof(p_metadata) = 'object' THEN p_metadata ELSE '{}'::jsonb END;
    v_acct_email_arr TEXT[];
    v_acct_uid_arr UUID[];
    v_acct_bal_arr BIGINT[];
    v_acct_id_arr UUID[] := ARRAY[]::UUID[];
    v_acct_idx INT;
    v_curr_email TEXT;
    v_curr_uid UUID;
    v_curr_bal BIGINT;
    v_curr_acct UUID;
    v_debit_meta JSONB;
    v_credit_meta JSONB;
    v_debit_rows INT := 0;
    v_credit_rows INT := 0;
BEGIN
    IF v_base_ref IS NULL THEN
        RAISE EXCEPTION 'Ledger base reference is required.' USING ERRCODE = '22023';
    END IF;

    IF v_recipient_email = '' THEN
        RAISE EXCEPTION 'Ledger recipient email is required.' USING ERRCODE = '22023';
    END IF;

    IF p_amount_kobo IS NULL OR p_amount_kobo <= 0 THEN
        RAISE EXCEPTION 'Ledger amount_kobo must be strictly positive (got %).', p_amount_kobo
            USING ERRCODE = '22023';
    END IF;

    v_debit_ref := v_base_ref || '_debit';
    v_credit_ref := v_base_ref || '_credit';

    -- Resolve/upsert accounts in canonical sorted email order to avoid AB-BA deadlocks.
    IF v_sender_email = v_recipient_email THEN
        v_acct_email_arr := ARRAY[v_sender_email];
        v_acct_uid_arr := ARRAY[COALESCE(p_recipient_user_id, p_sender_user_id)];
        v_acct_bal_arr := ARRAY[COALESCE(p_recipient_balance_kobo, p_sender_balance_kobo)];
    ELSIF v_sender_email < v_recipient_email THEN
        v_acct_email_arr := ARRAY[v_sender_email, v_recipient_email];
        v_acct_uid_arr := ARRAY[p_sender_user_id, p_recipient_user_id];
        v_acct_bal_arr := ARRAY[p_sender_balance_kobo, p_recipient_balance_kobo];
    ELSE
        v_acct_email_arr := ARRAY[v_recipient_email, v_sender_email];
        v_acct_uid_arr := ARRAY[p_recipient_user_id, p_sender_user_id];
        v_acct_bal_arr := ARRAY[p_recipient_balance_kobo, p_sender_balance_kobo];
    END IF;

    FOR v_acct_idx IN 1..array_length(v_acct_email_arr, 1) LOOP
        v_curr_email := v_acct_email_arr[v_acct_idx];
        v_curr_uid := v_acct_uid_arr[v_acct_idx];
        v_curr_bal := v_acct_bal_arr[v_acct_idx];
        v_curr_acct := NULL;

        -- O(log N) lookup against UNIQUE (user_email) btree index.
        SELECT id INTO v_curr_acct
        FROM public.ledger_accounts
        WHERE user_email = v_curr_email;

        IF v_curr_acct IS NULL THEN
            -- Only query public.users on first-ever account creation when user_id was not supplied.
            -- Exact lowercase match uses idx_users_email_btree (maintained by trg_normalize_email_lower).
            IF v_curr_uid IS NULL THEN
                SELECT id INTO v_curr_uid
                FROM public.users
                WHERE email = v_curr_email
                ORDER BY created_at ASC
                LIMIT 1;
            END IF;

            INSERT INTO public.ledger_accounts (user_id, user_email, balance_kobo)
            VALUES (v_curr_uid, v_curr_email, COALESCE(v_curr_bal, 0))
            ON CONFLICT (user_email) DO NOTHING
            RETURNING id INTO v_curr_acct;

            IF v_curr_acct IS NULL THEN
                SELECT id INTO v_curr_acct
                FROM public.ledger_accounts
                WHERE user_email = v_curr_email;
            END IF;
        END IF;

        -- Safe NULL balance handling: when p_sender_balance_kobo / p_recipient_balance_kobo
        -- is NULL (e.g. advertiser escrow debits on claim_ad_earning_atomic), NEVER overwrite
        -- or decrement balance_kobo — avoids hot-row lock contention (Rec #28) and drift vs
        -- public.users.balance snapshots.
        IF v_curr_acct IS NOT NULL AND v_curr_bal IS NOT NULL THEN
            UPDATE public.ledger_accounts
            SET balance_kobo = v_curr_bal,
                updated_at = NOW()
            WHERE id = v_curr_acct
              AND balance_kobo IS DISTINCT FROM v_curr_bal;
        END IF;

        v_acct_id_arr := array_append(v_acct_id_arr, v_curr_acct);
    END LOOP;

    IF v_sender_email = v_recipient_email THEN
        v_sender_acct := v_acct_id_arr[1];
        v_recipient_acct := v_acct_id_arr[1];
    ELSIF v_sender_email < v_recipient_email THEN
        v_sender_acct := v_acct_id_arr[1];
        v_recipient_acct := v_acct_id_arr[2];
    ELSE
        v_recipient_acct := v_acct_id_arr[1];
        v_sender_acct := v_acct_id_arr[2];
    END IF;

    IF v_sender_acct IS NULL OR v_recipient_acct IS NULL THEN
        RAISE EXCEPTION 'Cannot write ledger_entries: account_id/counterparty_account_id could not be resolved for sender=% recipient=%',
            v_sender_email, v_recipient_email
            USING ERRCODE = '23502';
    END IF;

    v_debit_meta := v_meta || jsonb_build_object('leg', 'debit', 'base_reference', v_base_ref);
    v_credit_meta := v_meta || jsonb_build_object('leg', 'credit', 'base_reference', v_base_ref);

    INSERT INTO public.ledger_entries (
        reference,
        sender_email,
        recipient_email,
        account_id,
        counterparty_account_id,
        amount_kobo,
        entry_type,
        status,
        metadata,
        created_at
    )
    VALUES (
        v_debit_ref,
        v_sender_email,
        v_recipient_email,
        v_sender_acct,
        v_recipient_acct,
        p_amount_kobo,
        'DEBIT',
        'POSTED',
        v_debit_meta,
        NOW()
    )
    ON CONFLICT (reference) DO NOTHING;
    GET DIAGNOSTICS v_debit_rows = ROW_COUNT;

    INSERT INTO public.ledger_entries (
        reference,
        sender_email,
        recipient_email,
        account_id,
        counterparty_account_id,
        amount_kobo,
        entry_type,
        status,
        metadata,
        created_at
    )
    VALUES (
        v_credit_ref,
        v_sender_email,
        v_recipient_email,
        v_recipient_acct,
        v_sender_acct,
        p_amount_kobo,
        'CREDIT',
        'POSTED',
        v_credit_meta,
        NOW()
    )
    ON CONFLICT (reference) DO NOTHING;
    GET DIAGNOSTICS v_credit_rows = ROW_COUNT;

    RETURN jsonb_build_object(
        'success', true,
        'debit_reference', v_debit_ref,
        'credit_reference', v_credit_ref,
        'amount_kobo', p_amount_kobo,
        'debit_inserted', (v_debit_rows > 0),
        'credit_inserted', (v_credit_rows > 0),
        'already_exists', (v_debit_rows = 0 AND v_credit_rows = 0)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.write_double_entry_ledger_pair(TEXT, TEXT, TEXT, BIGINT, UUID, UUID, BIGINT, BIGINT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.write_double_entry_ledger_pair(TEXT, TEXT, TEXT, BIGINT, UUID, UUID, BIGINT, BIGINT, JSONB) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';

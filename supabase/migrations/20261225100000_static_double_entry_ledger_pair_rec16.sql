-- ============================================================================
-- Migration: 20261225100000_static_double_entry_ledger_pair_rec16.sql
-- Purpose (Recommendation #16 / P2 #1):
--   1. Ensure the canonical static columns, RLS/grants, immutability trigger,
--      and single-column UNIQUE idempotency constraints exist on
--      `public.ledger_accounts` and `public.ledger_entries` (one-time DDL,
--      zero locks when already reconciled).
--   2. Rewrite `public.write_double_entry_ledger_pair(...)` using PURE STATIC
--      SQL:
--        - ZERO `information_schema` introspection per call
--        - ZERO `pg_index` / `pg_class` / `pg_namespace` / `pg_attribute` lookups
--        - ZERO `to_regclass(...)` checks per call
--        - ZERO dynamic SQL (`EXECUTE v_sql`)
--      Eliminates catalog lookup & dynamic-SQL plan-cache overhead on every
--      micro-earning while preserving:
--        - Exact 9-parameter signature & JSONB return shape across all callers
--        - Exact `ON CONFLICT (reference) DO NOTHING` idempotency on both legs
--        - Exact deadlock-free canonical sorted `ledger_accounts` ordering
--        - Exact O(log N) lookup via `UNIQUE (user_email)` (all writers normalize
--          `user_email` to `LOWER(TRIM(...))`)
--        - Exact Rec #15 hardening (`SECURITY DEFINER`,
--          `SET search_path = pg_catalog, public, pg_temp`,
--          `SET statement_timeout = '10s'`, `SET lock_timeout = '2s'`,
--          `REVOKE ALL ... FROM PUBLIC, anon, authenticated`,
--          `GRANT EXECUTE ... TO service_role`)
--        - Safe `p_sender_balance_kobo = NULL` handling (never overwrites or
--          decrements `ledger_accounts.balance_kobo` when NULL)
--
-- Advertiser Escrow Balance Semantics (audited, `claim_ad_earning_atomic`
-- intentionally untouched):
--   - Campaign creation & boost funding (`deduct_wallet_atomic`,
--     `submit_ad_campaign`, Rec #1 boost writers) debit `public.users.balance`
--     and write `wallet_atomic_ops`/`payments` — they do NOT credit
--     `public.ledger_accounts.balance_kobo`.
--   - `claim_ad_earning_atomic` (Web `lib/earn/claimFallback.ts`, Edge
--     `supabase/functions/earn-payout/claimProcessor.ts`) intentionally passes
--     `p_sender_balance_kobo = NULL` so concurrent micro-earnings on a viral
--     ad or `platform@paayh.com` NEVER serialize on an
--     `UPDATE public.ledger_accounts` hot-row lock (Rec #28), AND because
--     decrementing an unfunded `ledger_accounts.balance_kobo` would drift
--     negative and collide with P2P wallet snapshots.
--   - Balanced double-entry conservation in `public.ledger_entries`
--     (`SUM(CREDIT) = SUM(DEBIT)`) is preserved on every earning; advertiser
--     escrow outflows remain reconstructable via `SUM(ledger_entries.amount_kobo)`
--     filtered by account/email and `metadata->>'source_type' = 'ad_earning'`.
--   - `reconcile-ledger` (`app/api/cron/reconcile-ledger/route.ts`) and
--     `run_ledger_reconciliation_cron()` reconcile `public.payments`
--     (`transfer_sent` / `transfer_received`) and `platform_stats_rollup`,
--     NOT `ledger_accounts.balance_kobo`, so they are completely unaffected.
--   - NOTE (future partitioning): When `supabase/maintenance/monthly_partition_cutover.sql`
--     is eventually executed against `public.ledger_entries`, update this
--     function to match the partitioned table's `(reference, created_at)`
--     unique key or a dedicated non-partitioned idempotency table.
--
-- Idempotent & transaction-safe.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. One-time canonical reconciliation for `public.ledger_accounts`
--    Every ALTER TABLE is guarded by metadata checks so an already-reconciled
--    table takes ZERO ACCESS EXCLUSIVE / SHARE UPDATE EXCLUSIVE locks.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ledger_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NULL,
    user_email TEXT NOT NULL UNIQUE,
    balance_kobo BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
    v_acct_relkind CHAR;
    v_acct_rls BOOLEAN := FALSE;
    v_col RECORD;
BEGIN
    SELECT c.relkind, c.relrowsecurity
    INTO v_acct_relkind, v_acct_rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'ledger_accounts';

    -- Guard every ADD COLUMN so already-reconciled DBs acquire zero ACCESS EXCLUSIVE locks.
    FOR v_col IN
        SELECT * FROM (VALUES
            ('user_id', 'UUID'),
            ('user_email', 'TEXT'),
            ('balance_kobo', 'BIGINT DEFAULT 0'),
            ('updated_at', 'TIMESTAMPTZ'),
            ('created_at', 'TIMESTAMPTZ')
        ) AS t(col_name, col_def)
    LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'ledger_accounts'
              AND column_name = v_col.col_name
        ) THEN
            EXECUTE format(
                'ALTER TABLE public.ledger_accounts ADD COLUMN IF NOT EXISTS %I %s',
                v_col.col_name,
                v_col.col_def
            );
        END IF;
    END LOOP;

    -- Set STABLE NOW() defaults separately to avoid table rewrites, and only when missing.
    FOR v_col IN
        SELECT unnest(ARRAY['updated_at', 'created_at']) AS col_name
    LOOP
        IF EXISTS (
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'ledger_accounts'
              AND column_name = v_col.col_name
              AND column_default IS NULL
        ) THEN
            EXECUTE format(
                'ALTER TABLE public.ledger_accounts ALTER COLUMN %I SET DEFAULT NOW()',
                v_col.col_name
            );
        END IF;
    END LOOP;

    IF v_acct_relkind IS NOT NULL AND NOT COALESCE(v_acct_rls, FALSE) THEN
        ALTER TABLE public.ledger_accounts ENABLE ROW LEVEL SECURITY;
    END IF;

    REVOKE ALL ON TABLE public.ledger_accounts FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.ledger_accounts TO service_role;

    -- Keep user_id nullable for system escrow (`platform@paayh.com`) without
    -- taking an unnecessary ALTER lock when already nullable.
    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'ledger_accounts'
          AND column_name = 'user_id'
          AND is_nullable = 'NO'
    ) THEN
        ALTER TABLE public.ledger_accounts ALTER COLUMN user_id DROP NOT NULL;
    END IF;

    IF v_acct_relkind = 'r' AND NOT EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class t ON t.oid = i.indrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = i.indkey[0]
        WHERE n.nspname = 'public'
          AND t.relname = 'ledger_accounts'
          AND i.indisunique = TRUE
          AND i.indimmediate = TRUE
          AND i.indisvalid = TRUE
          AND i.indisready = TRUE
          AND i.indpred IS NULL
          AND i.indexprs IS NULL
          AND i.indnkeyatts = 1
          AND a.attnum > 0
          AND a.attname = 'user_email'
    ) THEN
        IF to_regclass('public.uq_ledger_accounts_user_email') IS NOT NULL THEN
            RAISE EXCEPTION 'Relation public.uq_ledger_accounts_user_email already exists but is not a valid immediate single-column UNIQUE index on ledger_accounts(user_email); inspect/drop it before applying Rec #16.'
                USING ERRCODE = '55000';
        END IF;
        ALTER TABLE public.ledger_accounts
            ADD CONSTRAINT uq_ledger_accounts_user_email UNIQUE (user_email);
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. One-time canonical reconciliation for `public.ledger_entries`
--    Every ALTER TABLE is guarded by metadata checks so an already-reconciled
--    table takes ZERO ACCESS EXCLUSIVE / SHARE UPDATE EXCLUSIVE locks.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ledger_entries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reference TEXT UNIQUE NOT NULL,
    sender_email TEXT NOT NULL,
    recipient_email TEXT NOT NULL,
    account_id UUID NULL,
    counterparty_account_id UUID NULL,
    amount_kobo BIGINT NOT NULL CHECK (amount_kobo > 0),
    entry_type TEXT NOT NULL CHECK (entry_type IN ('CREDIT', 'DEBIT', 'TRANSFER')),
    status TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('PENDING', 'POSTED', 'REJECTED')),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
    v_entries_relkind CHAR;
    v_entries_rls BOOLEAN := FALSE;
    v_col RECORD;
BEGIN
    SELECT c.relkind, c.relrowsecurity
    INTO v_entries_relkind, v_entries_rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'ledger_entries';

    IF v_entries_relkind = 'p' THEN
        RAISE EXCEPTION 'public.ledger_entries is partitioned; update write_double_entry_ledger_pair for the partitioned unique key before applying Rec #16.'
            USING ERRCODE = '0A000';
    END IF;

    -- Guard every ADD COLUMN so already-reconciled DBs acquire zero ACCESS EXCLUSIVE locks.
    FOR v_col IN
        SELECT * FROM (VALUES
            ('reference', 'TEXT'),
            ('sender_email', 'TEXT'),
            ('recipient_email', 'TEXT'),
            ('account_id', 'UUID'),
            ('counterparty_account_id', 'UUID'),
            ('amount_kobo', 'BIGINT'),
            ('entry_type', 'TEXT'),
            ('status', 'TEXT DEFAULT ''POSTED'''),
            ('metadata', 'JSONB DEFAULT ''{}''::jsonb'),
            ('created_at', 'TIMESTAMPTZ')
        ) AS t(col_name, col_def)
    LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'ledger_entries'
              AND column_name = v_col.col_name
        ) THEN
            EXECUTE format(
                'ALTER TABLE public.ledger_entries ADD COLUMN IF NOT EXISTS %I %s',
                v_col.col_name,
                v_col.col_def
            );
        END IF;
    END LOOP;

    IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'ledger_entries'
          AND column_name = 'created_at'
          AND column_default IS NULL
    ) THEN
        ALTER TABLE public.ledger_entries ALTER COLUMN created_at SET DEFAULT NOW();
    END IF;

    IF v_entries_relkind IS NOT NULL AND NOT COALESCE(v_entries_rls, FALSE) THEN
        ALTER TABLE public.ledger_entries ENABLE ROW LEVEL SECURITY;
    END IF;

    REVOKE ALL ON TABLE public.ledger_entries FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.ledger_entries TO service_role;

    IF v_entries_relkind = 'r' AND NOT EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class t ON t.oid = i.indrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = i.indkey[0]
        WHERE n.nspname = 'public'
          AND t.relname = 'ledger_entries'
          AND i.indisunique = TRUE
          AND i.indimmediate = TRUE
          AND i.indisvalid = TRUE
          AND i.indisready = TRUE
          AND i.indpred IS NULL
          AND i.indexprs IS NULL
          AND i.indnkeyatts = 1
          AND a.attnum > 0
          AND a.attname = 'reference'
    ) THEN
        IF to_regclass('public.uq_ledger_entries_reference') IS NOT NULL THEN
            RAISE EXCEPTION 'Relation public.uq_ledger_entries_reference already exists but is not a valid immediate single-column UNIQUE index on ledger_entries(reference); inspect/drop it before applying Rec #16.'
                USING ERRCODE = '55000';
        END IF;
        ALTER TABLE public.ledger_entries
            ADD CONSTRAINT uq_ledger_entries_reference UNIQUE (reference);
    END IF;

    IF to_regprocedure('public.prevent_ledger_mutation()') IS NOT NULL AND NOT EXISTS (
        SELECT 1
        FROM pg_trigger tg
        JOIN pg_class t ON t.oid = tg.tgrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'ledger_entries'
          AND tg.tgname = 'trg_ledger_entries_immutable'
          AND NOT tg.tgisinternal
    ) THEN
        CREATE TRIGGER trg_ledger_entries_immutable
            BEFORE UPDATE OR DELETE ON public.ledger_entries
            FOR EACH ROW EXECUTE FUNCTION public.prevent_ledger_mutation();
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Pure Static SQL `public.write_double_entry_ledger_pair(...)`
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
            IF v_curr_uid IS NULL THEN
                SELECT id INTO v_curr_uid
                FROM public.users
                WHERE lower(email) = v_curr_email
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

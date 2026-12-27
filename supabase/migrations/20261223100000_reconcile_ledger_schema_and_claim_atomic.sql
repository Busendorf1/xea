-- ============================================================================
-- Migration: 20261223100000_reconcile_ledger_schema_and_claim_atomic.sql
-- Purpose:
--   Recommendation #5:
--     1. Reconcile `public.ledger_entries` schema non-destructively across BOTH
--        deployed variants (`006_forfeited_balance_resolution.sql` email schema
--        vs `007`/`008`/`20261221030000` account_id UUID schema) with ZERO
--        column drops and ZERO data loss.
--     2. Ensure `public.ledger_accounts` exists with RLS (service_role only) and
--        nullable `user_id` so system escrow (`platform@paayh.com`) works cleanly
--        without foreign-key deadlocks.
--     3. Re-attach `trg_ledger_entries_immutable` (`prevent_ledger_mutation()`).
--     4. Widen `public.ledger_hmac_seals` `op_type` CHECK constraint (NOT VALID
--        then VALIDATE CONSTRAINT for minimal lock duration) to allow `'earning'`
--        alongside `'withdrawal'`, `'p2p_transfer'`, `'refund'`.
--     5. Add `public.write_double_entry_ledger_pair(...)` (SECURITY DEFINER,
--        service_role only) to write balanced DEBIT + CREDIT pairs adapting
--        safely to whichever column constraints exist on the live DB.
--     6. Fix `public.claim_ad_earning_atomic`:
--          - Remove `EXCEPTION WHEN OTHERS THEN NULL;` around `public.payments`
--            INSERT and fail closed if `public.payments` is missing so a user is
--            NEVER credited without a statement row.
--          - Record balanced double-entry DEBIT + CREDIT rows in
--            `public.ledger_entries` inside the same ACID transaction (no silent
--            swallow).
--          - Preserve exact signature, 18% minimum platform charge, cohort
--            lock-in, 64-bit `hashtextextended` locks, timeouts, and all
--            existing response keys (`ledger_entries_written` is additive).
--     7. Align `public.execute_p2p_transfer_atomic` to write balanced
--        double-entry rows via `public.write_double_entry_ledger_pair(...)` so
--        P2P transfers populate `ledger_entries` on BOTH schemas (not only when
--        `public.ledger_accounts` pre-exists).
--
-- Note: `ledger_hmac_seals` HMAC-SHA-256 chained seals are computed and
--       persisted in the Web (`lib/earn/*`) and Edge (`earn-payout/*`) layers
--       so `LEDGER_HMAC_SECRET` remains strictly outside PostgreSQL.
-- Note: Supporting indexes live in `20261223110000_ledger_entries_reconcile_indexes.sql`
--       using `CREATE INDEX CONCURRENTLY` (outside any transaction block).
--
-- Idempotent & transaction-safe.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. Reconcile `public.ledger_accounts` (nullable user_id for platform escrow)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ledger_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NULL,
    user_email TEXT NOT NULL UNIQUE,
    balance_kobo BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.ledger_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ledger_accounts FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ledger_accounts TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Reconcile `public.ledger_entries` Non-Destructively (Superset Columns)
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

-- Non-destructive metadata-only additions for whichever legacy schema is live:
--   - Variant A (`006`): has sender_email/recipient_email, lacks account_id/counterparty_account_id
--   - Variant B (`007`/`20261221030000`): has account_id/counterparty_account_id, lacks sender_email/recipient_email/status/metadata
DO $$
BEGIN
    IF to_regclass('public.ledger_entries') IS NOT NULL THEN
        ALTER TABLE public.ledger_entries ADD COLUMN IF NOT EXISTS reference TEXT;
        ALTER TABLE public.ledger_entries ADD COLUMN IF NOT EXISTS sender_email TEXT;
        ALTER TABLE public.ledger_entries ADD COLUMN IF NOT EXISTS recipient_email TEXT;
        ALTER TABLE public.ledger_entries ADD COLUMN IF NOT EXISTS account_id UUID;
        ALTER TABLE public.ledger_entries ADD COLUMN IF NOT EXISTS counterparty_account_id UUID;
        ALTER TABLE public.ledger_entries ADD COLUMN IF NOT EXISTS amount_kobo BIGINT;
        ALTER TABLE public.ledger_entries ADD COLUMN IF NOT EXISTS entry_type TEXT;
        ALTER TABLE public.ledger_entries ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'POSTED';
        ALTER TABLE public.ledger_entries ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
        ALTER TABLE public.ledger_entries ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ;
        ALTER TABLE public.ledger_entries ALTER COLUMN created_at SET DEFAULT NOW();

        ALTER TABLE public.ledger_entries ENABLE ROW LEVEL SECURITY;
        REVOKE ALL ON TABLE public.ledger_entries FROM PUBLIC, anon, authenticated;
        GRANT ALL ON TABLE public.ledger_entries TO service_role;

        DROP TRIGGER IF EXISTS trg_ledger_entries_immutable ON public.ledger_entries;
        CREATE TRIGGER trg_ledger_entries_immutable
            BEFORE UPDATE OR DELETE ON public.ledger_entries
            FOR EACH ROW EXECUTE FUNCTION public.prevent_ledger_mutation();
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Widen `public.ledger_hmac_seals.op_type` CHECK to allow `'earning'`
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_con RECORD;
BEGIN
    IF to_regclass('public.ledger_hmac_seals') IS NOT NULL THEN
        FOR v_con IN
            SELECT c.conname
            FROM pg_constraint c
            JOIN pg_class t ON t.oid = c.conrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            WHERE n.nspname = 'public'
              AND t.relname = 'ledger_hmac_seals'
              AND c.contype = 'c'
              AND pg_get_constraintdef(c.oid) LIKE '%op_type%'
        LOOP
            EXECUTE format('ALTER TABLE public.ledger_hmac_seals DROP CONSTRAINT IF EXISTS %I', v_con.conname);
        END LOOP;

        ALTER TABLE public.ledger_hmac_seals
            ADD CONSTRAINT ledger_hmac_seals_op_type_check
            CHECK (op_type IN ('withdrawal', 'p2p_transfer', 'refund', 'earning'))
            NOT VALID;

        ALTER TABLE public.ledger_hmac_seals
            VALIDATE CONSTRAINT ledger_hmac_seals_op_type_check;
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Dual-Schema Balanced Double-Entry Helper RPC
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
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_base_ref TEXT := NULLIF(TRIM(COALESCE(p_base_reference, '')), '');
    v_sender_email TEXT := COALESCE(NULLIF(LOWER(TRIM(COALESCE(p_sender_email, ''))), ''), 'platform@paayh.com');
    v_recipient_email TEXT := LOWER(TRIM(COALESCE(p_recipient_email, '')));
    v_debit_ref TEXT;
    v_credit_ref TEXT;
    v_sender_uid UUID := p_sender_user_id;
    v_recipient_uid UUID := p_recipient_user_id;
    v_sender_acct UUID := NULL;
    v_recipient_acct UUID := NULL;
    v_acct_uid_nullable BOOLEAN := TRUE;
    v_entry_acct_nullable BOOLEAN := TRUE;
    v_entry_cp_nullable BOOLEAN := TRUE;
    v_has_ref_unique BOOLEAN := FALSE;
    v_has_acct_col BOOLEAN := FALSE;
    v_has_cp_col BOOLEAN := FALSE;
    v_has_sender_email_col BOOLEAN := FALSE;
    v_has_recipient_email_col BOOLEAN := FALSE;
    v_has_status_col BOOLEAN := FALSE;
    v_has_metadata_col BOOLEAN := FALSE;
    v_has_created_at_col BOOLEAN := FALSE;
    v_meta JSONB := COALESCE(p_metadata, '{}'::jsonb);
    v_acct_email_arr TEXT[];
    v_acct_uid_arr UUID[];
    v_acct_bal_arr BIGINT[];
    v_acct_id_arr UUID[];
    v_acct_idx INT;
    v_curr_email TEXT;
    v_curr_uid UUID;
    v_curr_bal BIGINT;
    v_curr_acct UUID;
    v_debit_meta JSONB;
    v_credit_meta JSONB;
    v_debit_rows INT := 0;
    v_credit_rows INT := 0;
    v_cols_debit TEXT[] := ARRAY['reference', 'entry_type', 'amount_kobo'];
    v_vals_debit TEXT[] := ARRAY[]::TEXT[];
    v_vals_credit TEXT[] := ARRAY[]::TEXT[];
    v_sql TEXT;
BEGIN
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

    IF to_regclass('public.ledger_entries') IS NULL THEN
        RAISE EXCEPTION 'Cannot write double-entry ledger pair: public.ledger_entries table is missing.'
            USING ERRCODE = '42P01';
    END IF;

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

    -- Inspect live columns on public.ledger_entries safely
    SELECT
        COALESCE(BOOL_OR(column_name = 'account_id'), FALSE),
        COALESCE(BOOL_OR(column_name = 'counterparty_account_id'), FALSE),
        COALESCE(BOOL_OR(column_name = 'sender_email'), FALSE),
        COALESCE(BOOL_OR(column_name = 'recipient_email'), FALSE),
        COALESCE(BOOL_OR(column_name = 'status'), FALSE),
        COALESCE(BOOL_OR(column_name = 'metadata'), FALSE),
        COALESCE(BOOL_OR(column_name = 'created_at'), FALSE),
        COALESCE(BOOL_OR(column_name = 'account_id' AND is_nullable = 'YES'), TRUE),
        COALESCE(BOOL_OR(column_name = 'counterparty_account_id' AND is_nullable = 'YES'), TRUE)
    INTO
        v_has_acct_col,
        v_has_cp_col,
        v_has_sender_email_col,
        v_has_recipient_email_col,
        v_has_status_col,
        v_has_metadata_col,
        v_has_created_at_col,
        v_entry_acct_nullable,
        v_entry_cp_nullable
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'ledger_entries';

    -- Resolve ledger_accounts UUIDs when ledger_accounts exists and account columns exist
    IF to_regclass('public.ledger_accounts') IS NOT NULL AND (v_has_acct_col OR v_has_cp_col) THEN
        SELECT COALESCE(is_nullable = 'YES', TRUE)
        INTO v_acct_uid_nullable
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'ledger_accounts'
          AND column_name = 'user_id';

        IF v_sender_uid IS NULL AND to_regclass('public.users') IS NOT NULL THEN
            SELECT id INTO v_sender_uid
            FROM public.users
            WHERE lower(email) = v_sender_email
            ORDER BY created_at ASC
            LIMIT 1;
        END IF;

        IF v_recipient_uid IS NULL AND to_regclass('public.users') IS NOT NULL THEN
            SELECT id INTO v_recipient_uid
            FROM public.users
            WHERE lower(email) = v_recipient_email
            ORDER BY created_at ASC
            LIMIT 1;
        END IF;

        -- Resolve/upsert accounts in canonical sorted email order to avoid AB-BA deadlocks,
        -- using LOWER(user_email) lookup + ON CONFLICT DO NOTHING to prevent hot-row lock churn
        -- when balance_kobo is not being overwritten (e.g. concurrent earns on the same ad).
        IF v_sender_email = v_recipient_email THEN
            v_acct_email_arr := ARRAY[v_sender_email];
            v_acct_uid_arr := ARRAY[v_sender_uid];
            v_acct_bal_arr := ARRAY[COALESCE(p_recipient_balance_kobo, p_sender_balance_kobo)];
        ELSIF v_sender_email < v_recipient_email THEN
            v_acct_email_arr := ARRAY[v_sender_email, v_recipient_email];
            v_acct_uid_arr := ARRAY[v_sender_uid, v_recipient_uid];
            v_acct_bal_arr := ARRAY[p_sender_balance_kobo, p_recipient_balance_kobo];
        ELSE
            v_acct_email_arr := ARRAY[v_recipient_email, v_sender_email];
            v_acct_uid_arr := ARRAY[v_recipient_uid, v_sender_uid];
            v_acct_bal_arr := ARRAY[p_recipient_balance_kobo, p_sender_balance_kobo];
        END IF;
        v_acct_id_arr := ARRAY[]::UUID[];

        FOR v_acct_idx IN 1..array_length(v_acct_email_arr, 1) LOOP
            v_curr_email := v_acct_email_arr[v_acct_idx];
            v_curr_uid := v_acct_uid_arr[v_acct_idx];
            v_curr_bal := v_acct_bal_arr[v_acct_idx];
            v_curr_acct := NULL;

            SELECT id INTO v_curr_acct
            FROM public.ledger_accounts
            WHERE LOWER(user_email) = v_curr_email
            ORDER BY created_at ASC
            LIMIT 1;

            IF v_curr_acct IS NULL AND (v_acct_uid_nullable OR v_curr_uid IS NOT NULL) THEN
                INSERT INTO public.ledger_accounts (user_id, user_email, balance_kobo)
                VALUES (v_curr_uid, v_curr_email, COALESCE(v_curr_bal, 0))
                ON CONFLICT (user_email) DO NOTHING
                RETURNING id INTO v_curr_acct;

                IF v_curr_acct IS NULL THEN
                    SELECT id INTO v_curr_acct
                    FROM public.ledger_accounts
                    WHERE LOWER(user_email) = v_curr_email
                    ORDER BY created_at ASC
                    LIMIT 1;
                END IF;
            END IF;

            IF v_curr_acct IS NOT NULL AND v_curr_bal IS NOT NULL THEN
                UPDATE public.ledger_accounts
                SET balance_kobo = v_curr_bal,
                    updated_at = NOW()
                WHERE id = v_curr_acct;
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

        IF (v_has_acct_col AND NOT v_entry_acct_nullable AND (v_sender_acct IS NULL OR v_recipient_acct IS NULL))
           OR (v_has_cp_col AND NOT v_entry_cp_nullable AND (v_sender_acct IS NULL OR v_recipient_acct IS NULL)) THEN
            RAISE EXCEPTION 'Cannot write ledger_entries: NOT NULL account_id/counterparty_account_id could not be resolved for sender=% recipient=%',
                v_sender_email, v_recipient_email
                USING ERRCODE = '23502';
        END IF;
    END IF;

    -- Detect whether reference has a valid, non-partial, non-expression single-column UNIQUE index/constraint
    SELECT EXISTS (
        SELECT 1
        FROM pg_index i
        JOIN pg_class t ON t.oid = i.indrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = i.indkey[0]
        WHERE n.nspname = 'public'
          AND t.relname = 'ledger_entries'
          AND i.indisunique = TRUE
          AND i.indisvalid = TRUE
          AND i.indisready = TRUE
          AND i.indpred IS NULL
          AND i.indexprs IS NULL
          AND i.indnkeyatts = 1
          AND a.attnum > 0
          AND a.attname = 'reference'
    ) INTO v_has_ref_unique;

    -- Serialize idempotency check if live DB lacks a unique index on reference
    IF NOT v_has_ref_unique THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('ledger_ref:' || v_base_ref, 0));
    END IF;

    v_debit_meta := v_meta || jsonb_build_object('leg', 'debit', 'base_reference', v_base_ref);
    v_credit_meta := v_meta || jsonb_build_object('leg', 'credit', 'base_reference', v_base_ref);

    v_vals_debit := ARRAY[format('%L', v_debit_ref), quote_literal('DEBIT'), p_amount_kobo::TEXT];
    v_vals_credit := ARRAY[format('%L', v_credit_ref), quote_literal('CREDIT'), p_amount_kobo::TEXT];

    IF v_has_sender_email_col THEN
        v_cols_debit := array_append(v_cols_debit, 'sender_email');
        v_vals_debit := array_append(v_vals_debit, format('%L', v_sender_email));
        v_vals_credit := array_append(v_vals_credit, format('%L', v_sender_email));
    END IF;

    IF v_has_recipient_email_col THEN
        v_cols_debit := array_append(v_cols_debit, 'recipient_email');
        v_vals_debit := array_append(v_vals_debit, format('%L', v_recipient_email));
        v_vals_credit := array_append(v_vals_credit, format('%L', v_recipient_email));
    END IF;

    IF v_has_acct_col THEN
        v_cols_debit := array_append(v_cols_debit, 'account_id');
        v_vals_debit := array_append(v_vals_debit, CASE WHEN v_sender_acct IS NULL THEN 'NULL::uuid' ELSE format('%L::uuid', v_sender_acct) END);
        v_vals_credit := array_append(v_vals_credit, CASE WHEN v_recipient_acct IS NULL THEN 'NULL::uuid' ELSE format('%L::uuid', v_recipient_acct) END);
    END IF;

    IF v_has_cp_col THEN
        v_cols_debit := array_append(v_cols_debit, 'counterparty_account_id');
        v_vals_debit := array_append(v_vals_debit, CASE WHEN v_recipient_acct IS NULL THEN 'NULL::uuid' ELSE format('%L::uuid', v_recipient_acct) END);
        v_vals_credit := array_append(v_vals_credit, CASE WHEN v_sender_acct IS NULL THEN 'NULL::uuid' ELSE format('%L::uuid', v_sender_acct) END);
    END IF;

    IF v_has_status_col THEN
        v_cols_debit := array_append(v_cols_debit, 'status');
        v_vals_debit := array_append(v_vals_debit, quote_literal('POSTED'));
        v_vals_credit := array_append(v_vals_credit, quote_literal('POSTED'));
    END IF;

    IF v_has_metadata_col THEN
        v_cols_debit := array_append(v_cols_debit, 'metadata');
        v_vals_debit := array_append(v_vals_debit, format('%L::jsonb', v_debit_meta::TEXT));
        v_vals_credit := array_append(v_vals_credit, format('%L::jsonb', v_credit_meta::TEXT));
    END IF;

    IF v_has_created_at_col THEN
        v_cols_debit := array_append(v_cols_debit, 'created_at');
        v_vals_debit := array_append(v_vals_debit, 'NOW()');
        v_vals_credit := array_append(v_vals_credit, 'NOW()');
    END IF;

    IF v_has_ref_unique THEN
        v_sql := format(
            'INSERT INTO public.ledger_entries (%s) VALUES (%s) ON CONFLICT (reference) DO NOTHING',
            array_to_string(v_cols_debit, ', '),
            array_to_string(v_vals_debit, ', ')
        );
        EXECUTE v_sql;
        GET DIAGNOSTICS v_debit_rows = ROW_COUNT;

        v_sql := format(
            'INSERT INTO public.ledger_entries (%s) VALUES (%s) ON CONFLICT (reference) DO NOTHING',
            array_to_string(v_cols_debit, ', '),
            array_to_string(v_vals_credit, ', ')
        );
        EXECUTE v_sql;
        GET DIAGNOSTICS v_credit_rows = ROW_COUNT;
    ELSE
        v_sql := format(
            'INSERT INTO public.ledger_entries (%s) SELECT %s WHERE NOT EXISTS (SELECT 1 FROM public.ledger_entries WHERE reference = %L)',
            array_to_string(v_cols_debit, ', '),
            array_to_string(v_vals_debit, ', '),
            v_debit_ref
        );
        EXECUTE v_sql;
        GET DIAGNOSTICS v_debit_rows = ROW_COUNT;

        v_sql := format(
            'INSERT INTO public.ledger_entries (%s) SELECT %s WHERE NOT EXISTS (SELECT 1 FROM public.ledger_entries WHERE reference = %L)',
            array_to_string(v_cols_debit, ', '),
            array_to_string(v_vals_credit, ', '),
            v_credit_ref
        );
        EXECUTE v_sql;
        GET DIAGNOSTICS v_credit_rows = ROW_COUNT;
    END IF;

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

-- ----------------------------------------------------------------------------
-- 5. Fix `claim_ad_earning_atomic`: No Silent Swallow + Balanced Double-Entry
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

    v_owner_user_id UUID := NULL;
    v_owner_biz_name TEXT;
    v_owner_first_name TEXT;
    v_owner_username TEXT;
    v_payer_email TEXT := 'platform@paayh.com';
    v_ledger_amount_kobo BIGINT := 0;
    v_ledger_written BOOLEAN := FALSE;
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

    -- MANDATORY statement + balanced double-entry ledger writes (ZERO silent swallows)
    IF v_net_credited > 0 THEN
        IF to_regclass('public.payments') IS NULL THEN
            RAISE EXCEPTION 'Cannot credit user earning: public.payments statement table is missing.'
                USING ERRCODE = '42P01';
        END IF;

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
            v_payer_email := lower(trim(v_ad_owner_email));
            SELECT id, business_name, "firstName", username
            INTO v_owner_user_id, v_owner_biz_name, v_owner_first_name, v_owner_username
            FROM public.users
            WHERE email = v_payer_email
            LIMIT 1;
        ELSE
            v_payer_email := 'platform@paayh.com';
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

        -- Any failure aborts and rolls back the entire transaction atomically
        INSERT INTO public.payments (
            user_email, reference, amount, currency, status, type, description, metadata, created_at
        ) VALUES (
            v_email_lower, v_tx_ref, v_net_credited, 'NGN', 'success', 'earning', v_description, v_earning_meta, now()
        )
        ON CONFLICT (reference) DO NOTHING;

        -- Balanced double-entry ledger write (DEBIT payer/escrow + CREDIT earner)
        v_ledger_amount_kobo := ROUND(v_net_credited * 100)::BIGINT;
        PERFORM public.write_double_entry_ledger_pair(
            v_tx_ref,
            v_payer_email,
            v_email_lower,
            v_ledger_amount_kobo,
            v_owner_user_id,
            v_user_id,
            NULL,
            ROUND(v_next_bal * 100)::BIGINT,
            v_earning_meta || jsonb_build_object('source_type', 'ad_earning')
        );
        v_ledger_written := TRUE;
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
        'ledger_entries_written', v_ledger_written,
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
-- 6. Align `execute_p2p_transfer_atomic` to write balanced double-entry rows
--    across BOTH `ledger_entries` schemas via `write_double_entry_ledger_pair`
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

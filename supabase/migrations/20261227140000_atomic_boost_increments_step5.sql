-- ==============================================================================
-- Migration: 20261227140000_atomic_boost_increments_step5.sql
-- Purpose (Step 5 — Atomic Boost Increments, Reactivation & Idempotency):
--
--   Previously, Web (`boostHelpers.ts`, `processPayment.ts`,
--   `processPaymentHighlights.ts`) and Edge (`paymentResourceActivator.ts`,
--   `manageBoostAndList.ts`) computed boost updates via stale JS
--   read-modify-write (`impressions`, `campaign_days`, `boosted_amount`,
--   `expires_at`), risking lost updates under concurrent boosts.
--
--   This forward-only migration adds:
--     1. `public.boost_applied_ops` (append-only reference guard for replay-safe
--        boost increments; RLS enabled, service_role only).
--     2. `public.apply_ad_boost_atomic(...)` — transaction-scoped advisory
--        lock (`boost_ad:<id>`), FOR UPDATE row lock, atomic increments for
--        `impressions`, `campaign_days`, `boosted_amount` (never mutating
--        `total_cost` on non-admin boosts), `GREATEST(...)` CPI/bid updates,
--        `completed_ads` -> `addsactive` reactivation (dynamic column
--        intersection + `completed_ads` & `addscompleted` cleanup), peer-table
--        mirroring (`addsactive` <-> `adds`), and allowlisted targeting patch.
--     3. `public.apply_highlight_boost_atomic(...)` — transaction-scoped
--        advisory lock (`boost_hl:<id>`), FOR UPDATE row lock, atomic
--        increments for `campaign_days`, `boosted_amount`, `expires_at` /
--        `scheduled_end_at`, `GREATEST(...)` bid updates, `newsactive` <->
--        `news` peer mirroring, and allowlisted targeting patch.
--
--   Security & CI hygiene:
--     - SECURITY DEFINER + SET search_path = public, pg_temp
--     - Function-header SET statement_timeout = '10s' / SET lock_timeout = '2s'
--       (no inner SET LOCAL inside function bodies)
--     - REVOKE ALL FROM PUBLIC, anon, authenticated; GRANT EXECUTE TO service_role
--     - Forward-only, idempotent, zero remote execution performed here.
--
--   Manual Execution Required:
--     npx supabase db query --remote --yes -f supabase/migrations/20261227140000_atomic_boost_increments_step5.sql
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ------------------------------------------------------------------------------
-- 1. Idempotency table for atomic boost application
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.boost_applied_ops (
    reference TEXT PRIMARY KEY,
    target_id UUID NOT NULL,
    target_type TEXT NOT NULL CHECK (target_type IN ('ad', 'highlight')),
    user_email TEXT NOT NULL,
    boost_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.boost_applied_ops ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.boost_applied_ops FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.boost_applied_ops TO service_role;

-- ------------------------------------------------------------------------------
-- 2. public.apply_ad_boost_atomic(...)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_ad_boost_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_source_table TEXT DEFAULT 'addsactive',
    p_add_impressions INT DEFAULT 0,
    p_add_days INT DEFAULT 0,
    p_boost_amount NUMERIC DEFAULT 0,
    p_new_cpi NUMERIC DEFAULT 0,
    p_is_bidded BOOLEAN DEFAULT FALSE,
    p_is_admin_post BOOLEAN DEFAULT FALSE,
    p_patch JSONB DEFAULT '{}'::jsonb,
    p_reference TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_ref TEXT := NULLIF(trim(COALESCE(p_reference, '')), '');
    v_source_req TEXT := lower(trim(COALESCE(p_source_table, 'addsactive')));
    v_add_imps INT := COALESCE(p_add_impressions, 0);
    v_add_days INT := COALESCE(p_add_days, 0);
    v_boost_amt NUMERIC(12,2);
    v_new_cpi NUMERIC(12,4);
    v_patch JSONB := CASE WHEN jsonb_typeof(p_patch) = 'object' THEN p_patch ELSE '{}'::jsonb END;
    v_effective_table TEXT := NULL;
    v_peer_table TEXT := NULL;
    v_reactivated BOOLEAN := FALSE;
    v_row JSONB := NULL;
    v_owner_email TEXT := '';
    v_existing_is_admin BOOLEAN := FALSE;
    v_effective_is_admin BOOLEAN := FALSE;
    v_existing_is_bidded BOOLEAN := FALSE;
    v_final_impressions INT;
    v_final_days INT;
    v_final_boosted NUMERIC(12,2);
    v_final_cpi NUMERIC(12,4);
    v_final_bid NUMERIC(12,4);
    v_final_is_bidded BOOLEAN;
    v_final_is_boosted BOOLEAN;
    v_final_boosted_at TIMESTAMPTZ;
    v_final_total_cost NUMERIC(12,2);
    v_final_ad_type TEXT;
    v_final_industry JSONB;
    v_final_country TEXT;
    v_insert_cols TEXT := NULL;
    v_select_exprs TEXT := NULL;
    v_col RECORD;
    v_sel_expr TEXT;
    v_patch_col TEXT;
    v_patch_val JSONB;
    v_col_type TEXT;
    v_peer_col_type TEXT;
    v_text_arr TEXT[];
    v_freq_cap INT;
    v_already_applied_ref TEXT;
    v_already_applied_target UUID;
    v_already_applied_type TEXT;
    v_already_applied_email TEXT;
BEGIN
    IF p_ad_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'p_ad_id is required');
    END IF;

    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'p_user_email is required');
    END IF;

    IF v_source_req NOT IN ('addsactive', 'completed_ads', 'adds') THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid p_source_table');
    END IF;

    IF v_add_imps < 0 OR v_add_imps > 50000000 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'p_add_impressions out of bounds');
    END IF;

    IF v_add_days < 0 OR v_add_days > 90 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'p_add_days out of bounds');
    END IF;

    IF p_boost_amount IS NULL
       OR p_boost_amount::text IN ('NaN', 'Infinity', '-Infinity')
       OR p_boost_amount < 0
       OR p_boost_amount > 9999999999.99 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid p_boost_amount');
    END IF;

    IF p_new_cpi IS NULL
       OR p_new_cpi::text IN ('NaN', 'Infinity', '-Infinity')
       OR p_new_cpi < 0
       OR p_new_cpi > 99999999.9999 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid p_new_cpi');
    END IF;

    v_boost_amt := ROUND(p_boost_amount::numeric, 2);
    v_new_cpi := ROUND(p_new_cpi::numeric, 4);

    -- Serialize concurrent boosts (and completed_ads reactivations) for this exact campaign.
    PERFORM pg_advisory_xact_lock(hashtextextended('boost_ad:' || p_ad_id::text, 0));

    -- Fast replay check: if reference was already applied, verify owner/target match
    -- before returning current authoritative snapshot (never leak another campaign's row).
    IF v_ref IS NOT NULL THEN
        SELECT reference, target_id, target_type, user_email
          INTO v_already_applied_ref, v_already_applied_target, v_already_applied_type, v_already_applied_email
        FROM public.boost_applied_ops
        WHERE reference = v_ref
        LIMIT 1;

        IF v_already_applied_ref IS NOT NULL THEN
            IF v_already_applied_target <> p_ad_id
               OR v_already_applied_type <> 'ad'
               OR lower(trim(COALESCE(v_already_applied_email, ''))) <> v_email THEN
                RETURN jsonb_build_object(
                    'success', false,
                    'code', 'IDEMPOTENCY_CONFLICT',
                    'error', 'Boost reference conflict'
                );
            END IF;

            SELECT to_jsonb(a) INTO v_row
            FROM public.addsactive a
            WHERE a.id = p_ad_id
            LIMIT 1;
            IF v_row IS NOT NULL THEN
                v_effective_table := 'addsactive';
            ELSE
                SELECT to_jsonb(c) INTO v_row
                FROM public.completed_ads c
                WHERE c.id = p_ad_id
                LIMIT 1;
                IF v_row IS NOT NULL THEN
                    v_effective_table := 'completed_ads';
                ELSE
                    SELECT to_jsonb(q) INTO v_row
                    FROM public.adds q
                    WHERE q.id = p_ad_id
                    LIMIT 1;
                    v_effective_table := 'adds';
                END IF;
            END IF;

            RETURN jsonb_build_object(
                'success', true,
                'already_applied', true,
                'source_table', COALESCE(v_effective_table, v_source_req),
                'id', p_ad_id,
                'impressions', COALESCE((v_row->>'impressions')::int, 0),
                'campaign_days', COALESCE((v_row->>'campaign_days')::int, 1),
                'boosted_amount', COALESCE((v_row->>'boosted_amount')::numeric, 0),
                'cost_per_impression', COALESCE((v_row->>'cost_per_impression')::numeric, 0),
                'bid_price', COALESCE((v_row->>'bid_price')::numeric, 0),
                'is_bidded', COALESCE((v_row->>'is_bidded')::boolean, FALSE),
                'is_admin_post', COALESCE((v_row->>'is_admin_post')::boolean, FALSE),
                'ad_type', v_row->>'ad_type',
                'industry', v_row->'industry',
                'country', v_row->>'country',
                'user_email', v_row->>'user_email'
            );
        END IF;
    END IF;

    -- Locate and lock the authoritative campaign row (always prefer addsactive first
    -- to handle concurrent completed_ads -> addsactive reactivations safely).
    SELECT to_jsonb(a) INTO v_row
    FROM public.addsactive a
    WHERE a.id = p_ad_id
    FOR UPDATE;

    IF v_row IS NOT NULL THEN
        v_effective_table := 'addsactive';
        v_peer_table := 'adds';
    ELSE
        SELECT to_jsonb(c) INTO v_row
        FROM public.completed_ads c
        WHERE c.id = p_ad_id
        FOR UPDATE;

        IF v_row IS NOT NULL THEN
            v_owner_email := lower(trim(COALESCE(v_row->>'user_email', '')));
            IF v_owner_email <> v_email AND NOT COALESCE(p_is_admin_post, FALSE) THEN
                RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'Unauthorized campaign boost');
            END IF;

            -- Reactivate completed_ads -> addsactive via column-order-independent intersection.
            FOR v_col IN
                SELECT tgt.column_name
                FROM information_schema.columns tgt
                JOIN information_schema.columns src
                  ON src.table_schema = 'public'
                 AND src.table_name = 'completed_ads'
                 AND src.column_name = tgt.column_name
                WHERE tgt.table_schema = 'public'
                  AND tgt.table_name = 'addsactive'
                  AND tgt.is_generated = 'NEVER'
                ORDER BY tgt.ordinal_position
            LOOP
                IF v_col.column_name = 'completed_at' THEN
                    v_sel_expr := 'NULL';
                ELSIF v_col.column_name = 'is_paused' THEN
                    v_sel_expr := 'FALSE';
                ELSIF v_col.column_name = 'is_rollover' THEN
                    v_sel_expr := 'FALSE';
                ELSIF v_col.column_name = 'broadening_stage' THEN
                    v_sel_expr := '0';
                ELSIF v_col.column_name IN ('rollover_started_at', 'rollover_notified_at') THEN
                    v_sel_expr := 'NULL';
                ELSIF v_col.column_name IN ('approved_at', 'created_at') THEN
                    v_sel_expr := 'NOW()';
                ELSE
                    v_sel_expr := format('src.%I', v_col.column_name);
                END IF;

                v_insert_cols := CASE
                    WHEN v_insert_cols IS NULL THEN quote_ident(v_col.column_name)
                    ELSE v_insert_cols || ', ' || quote_ident(v_col.column_name)
                END;
                v_select_exprs := CASE
                    WHEN v_select_exprs IS NULL THEN v_sel_expr
                    ELSE v_select_exprs || ', ' || v_sel_expr
                END;
            END LOOP;

            IF v_insert_cols IS NULL THEN
                RETURN jsonb_build_object('success', false, 'code', 'SCHEMA_ERROR', 'error', 'No overlapping columns between completed_ads and addsactive');
            END IF;

            EXECUTE format(
                'INSERT INTO public.addsactive (%s) SELECT %s FROM public.completed_ads src WHERE src.id = $1 ON CONFLICT (id) DO NOTHING',
                v_insert_cols,
                v_select_exprs
            ) USING p_ad_id;

            DELETE FROM public.completed_ads WHERE id = p_ad_id;
            IF to_regclass('public.addscompleted') IS NOT NULL THEN
                DELETE FROM public.addscompleted WHERE id = p_ad_id;
            END IF;

            SELECT to_jsonb(a) INTO v_row
            FROM public.addsactive a
            WHERE a.id = p_ad_id
            FOR UPDATE;

            v_effective_table := 'addsactive';
            v_peer_table := 'adds';
            v_reactivated := TRUE;
        ELSE
            SELECT to_jsonb(q) INTO v_row
            FROM public.adds q
            WHERE q.id = p_ad_id
            FOR UPDATE;

            IF v_row IS NOT NULL THEN
                v_effective_table := 'adds';
                v_peer_table := 'addsactive';
            END IF;
        END IF;
    END IF;

    IF v_row IS NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Campaign not found');
    END IF;

    v_owner_email := lower(trim(COALESCE(v_row->>'user_email', '')));
    v_existing_is_admin := COALESCE((v_row->>'is_admin_post')::boolean, FALSE);
    v_existing_is_bidded := COALESCE((v_row->>'is_bidded')::boolean, FALSE);
    v_effective_is_admin := COALESCE(p_is_admin_post, FALSE) OR v_existing_is_admin;

    IF v_owner_email <> v_email AND NOT COALESCE(p_is_admin_post, FALSE) THEN
        RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'Unauthorized campaign boost');
    END IF;

    IF v_ref IS NOT NULL THEN
        INSERT INTO public.boost_applied_ops (reference, target_id, target_type, user_email, boost_amount)
        VALUES (v_ref, p_ad_id, 'ad', v_email, CASE WHEN v_effective_is_admin THEN 0 ELSE v_boost_amt END);
    END IF;

    -- Atomic in-DB increment (never mutates total_cost for non-admin boosts — Rec #1).
    v_final_impressions := LEAST(
        2147483647,
        COALESCE((v_row->>'impressions')::bigint, 100) + v_add_imps::bigint
    )::int;
    v_final_days := LEAST(90, GREATEST(1, COALESCE((v_row->>'campaign_days')::int, 1)) + v_add_days);
    v_final_boosted := CASE
        WHEN v_effective_is_admin THEN 0.00
        ELSE ROUND((COALESCE((v_row->>'boosted_amount')::numeric, 0) + v_boost_amt)::numeric, 2)
    END;
    v_final_total_cost := CASE
        WHEN v_effective_is_admin THEN 0.00
        ELSE COALESCE((v_row->>'total_cost')::numeric, 0)
    END;
    v_final_cpi := CASE
        WHEN v_effective_is_admin THEN 0.0000
        ELSE GREATEST(COALESCE((v_row->>'cost_per_impression')::numeric, 0), v_new_cpi)
    END;
    v_final_is_bidded := CASE
        WHEN v_effective_is_admin THEN FALSE
        ELSE (v_existing_is_bidded OR COALESCE(p_is_bidded, FALSE))
    END;
    v_final_bid := CASE
        WHEN v_effective_is_admin THEN 0.0000
        WHEN v_final_is_bidded THEN GREATEST(COALESCE((v_row->>'bid_price')::numeric, 0), v_final_cpi)
        ELSE COALESCE((v_row->>'bid_price')::numeric, 0)
    END;
    v_final_is_boosted := CASE
        WHEN v_effective_is_admin THEN COALESCE((v_row->>'is_boosted')::boolean, FALSE)
        WHEN v_boost_amt > 0 THEN TRUE
        ELSE COALESCE((v_row->>'is_boosted')::boolean, FALSE)
    END;
    v_final_boosted_at := CASE
        WHEN v_effective_is_admin THEN NULLIF(v_row->>'boosted_at', '')::timestamptz
        WHEN v_boost_amt > 0 THEN NOW()
        ELSE NULLIF(v_row->>'boosted_at', '')::timestamptz
    END;

    EXECUTE format(
        $sql$
        UPDATE public.%I
        SET impressions = $1,
            campaign_days = $2,
            boosted_amount = $3,
            total_cost = $4,
            cost_per_impression = $5,
            bid_price = $6,
            is_bidded = $7,
            is_boosted = $8,
            boosted_at = $9,
            is_admin_post = $10,
            completed_at = NULL,
            is_paused = FALSE
        WHERE id = $11
        $sql$,
        v_effective_table
    ) USING
        v_final_impressions,
        v_final_days,
        v_final_boosted,
        v_final_total_cost,
        v_final_cpi,
        v_final_bid,
        v_final_is_bidded,
        v_final_is_boosted,
        v_final_boosted_at,
        v_effective_is_admin,
        p_ad_id;

    -- Mirror authoritative post-update boost state to peer table (adds <-> addsactive).
    IF v_peer_table IS NOT NULL THEN
        EXECUTE format(
            $sql$
            UPDATE public.%I
            SET impressions = $1,
                campaign_days = $2,
                boosted_amount = $3,
                total_cost = $4,
                cost_per_impression = $5,
                bid_price = $6,
                is_bidded = $7,
                is_boosted = $8,
                boosted_at = $9,
                is_admin_post = $10,
                completed_at = NULL,
                is_paused = FALSE
            WHERE id = $11
            $sql$,
            v_peer_table
        ) USING
            v_final_impressions,
            v_final_days,
            v_final_boosted,
            v_final_total_cost,
            v_final_cpi,
            v_final_bid,
            v_final_is_bidded,
            v_final_is_boosted,
            v_final_boosted_at,
            v_effective_is_admin,
            p_ad_id;
    END IF;

    -- Allowlisted targeting updates (type-safe for TEXT, TEXT[], and JSONB schemas).
    IF v_patch ? 'user_frequency_cap'
       AND (
           jsonb_typeof(v_patch->'user_frequency_cap') = 'number'
           OR (
               jsonb_typeof(v_patch->'user_frequency_cap') = 'string'
               AND (v_patch->>'user_frequency_cap') ~ '^[0-9]+(\.[0-9]+)?$'
           )
       ) THEN
        v_freq_cap := LEAST(5000000, GREATEST(1, FLOOR((v_patch->>'user_frequency_cap')::numeric)::int));
        EXECUTE format('UPDATE public.%I SET user_frequency_cap = $1 WHERE id = $2', v_effective_table)
            USING v_freq_cap, p_ad_id;
        IF v_peer_table IS NOT NULL THEN
            EXECUTE format('UPDATE public.%I SET user_frequency_cap = $1 WHERE id = $2', v_peer_table)
                USING v_freq_cap, p_ad_id;
        END IF;
    END IF;

    FOREACH v_patch_col IN ARRAY ARRAY['gender', 'country', 'state', 'province', 'industry', 'interest'] LOOP
        IF NOT (v_patch ? v_patch_col) THEN
            CONTINUE;
        END IF;
        v_patch_val := v_patch->v_patch_col;
        SELECT data_type INTO v_col_type
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = v_effective_table
          AND column_name = v_patch_col
        LIMIT 1;

        IF v_col_type IS NOT NULL THEN
            IF jsonb_typeof(v_patch_val) = 'null' THEN
                EXECUTE format('UPDATE public.%I SET %I = NULL WHERE id = $1', v_effective_table, v_patch_col) USING p_ad_id;
            ELSIF v_col_type = 'jsonb' THEN
                EXECUTE format('UPDATE public.%I SET %I = $1::jsonb WHERE id = $2', v_effective_table, v_patch_col)
                    USING (CASE WHEN v_patch_col IN ('industry', 'interest') AND jsonb_typeof(v_patch_val) <> 'array' THEN jsonb_build_array(v_patch_val) ELSE v_patch_val END), p_ad_id;
            ELSIF v_col_type = 'ARRAY' THEN
                IF jsonb_typeof(v_patch_val) = 'array' THEN
                    SELECT COALESCE(array_agg(x), ARRAY[]::text[]) INTO v_text_arr
                    FROM jsonb_array_elements_text(v_patch_val) AS t(x);
                ELSE
                    v_text_arr := ARRAY[v_patch_val #>> '{}'];
                END IF;
                EXECUTE format('UPDATE public.%I SET %I = $1::text[] WHERE id = $2', v_effective_table, v_patch_col) USING v_text_arr, p_ad_id;
            ELSE
                EXECUTE format('UPDATE public.%I SET %I = $1::text WHERE id = $2', v_effective_table, v_patch_col) USING (v_patch_val #>> '{}'), p_ad_id;
            END IF;
        END IF;

        IF v_peer_table IS NOT NULL THEN
            SELECT data_type INTO v_peer_col_type
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = v_peer_table
              AND column_name = v_patch_col
            LIMIT 1;

            IF v_peer_col_type IS NOT NULL THEN
                IF jsonb_typeof(v_patch_val) = 'null' THEN
                    EXECUTE format('UPDATE public.%I SET %I = NULL WHERE id = $1', v_peer_table, v_patch_col) USING p_ad_id;
                ELSIF v_peer_col_type = 'jsonb' THEN
                    EXECUTE format('UPDATE public.%I SET %I = $1::jsonb WHERE id = $2', v_peer_table, v_patch_col)
                        USING (CASE WHEN v_patch_col IN ('industry', 'interest') AND jsonb_typeof(v_patch_val) <> 'array' THEN jsonb_build_array(v_patch_val) ELSE v_patch_val END), p_ad_id;
                ELSIF v_peer_col_type = 'ARRAY' THEN
                    IF jsonb_typeof(v_patch_val) = 'array' THEN
                        SELECT COALESCE(array_agg(x), ARRAY[]::text[]) INTO v_text_arr
                        FROM jsonb_array_elements_text(v_patch_val) AS t(x);
                    ELSE
                        v_text_arr := ARRAY[v_patch_val #>> '{}'];
                    END IF;
                    EXECUTE format('UPDATE public.%I SET %I = $1::text[] WHERE id = $2', v_peer_table, v_patch_col) USING v_text_arr, p_ad_id;
                ELSE
                    EXECUTE format('UPDATE public.%I SET %I = $1::text WHERE id = $2', v_peer_table, v_patch_col) USING (v_patch_val #>> '{}'), p_ad_id;
                END IF;
            END IF;
        END IF;
    END LOOP;

    -- Read back authoritative industry/country/ad_type after patch.
    EXECUTE format('SELECT to_jsonb(t) FROM public.%I t WHERE t.id = $1 LIMIT 1', v_effective_table)
        INTO v_row
        USING p_ad_id;
    v_final_ad_type := v_row->>'ad_type';
    v_final_industry := v_row->'industry';
    v_final_country := v_row->>'country';

    RETURN jsonb_build_object(
        'success', true,
        'already_applied', false,
        'reactivated', v_reactivated,
        'source_table', v_effective_table,
        'id', p_ad_id,
        'user_email', v_owner_email,
        'impressions', v_final_impressions,
        'campaign_days', v_final_days,
        'boosted_amount', v_final_boosted,
        'total_cost', v_final_total_cost,
        'cost_per_impression', v_final_cpi,
        'bid_price', v_final_bid,
        'is_bidded', v_final_is_bidded,
        'is_admin_post', v_effective_is_admin,
        'ad_type', v_final_ad_type,
        'industry', v_final_industry,
        'country', v_final_country
    );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_ad_boost_atomic(UUID, TEXT, TEXT, INT, INT, NUMERIC, NUMERIC, BOOLEAN, BOOLEAN, JSONB, TEXT)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_ad_boost_atomic(UUID, TEXT, TEXT, INT, INT, NUMERIC, NUMERIC, BOOLEAN, BOOLEAN, JSONB, TEXT)
    TO service_role;

-- ------------------------------------------------------------------------------
-- 3. public.apply_highlight_boost_atomic(...)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_highlight_boost_atomic(
    p_highlight_id UUID,
    p_user_email TEXT,
    p_source_table TEXT DEFAULT 'newsactive',
    p_add_days INT DEFAULT 0,
    p_boost_amount NUMERIC DEFAULT 0,
    p_new_bid_price NUMERIC DEFAULT 0,
    p_floor_ngn NUMERIC DEFAULT 0,
    p_is_bidded BOOLEAN DEFAULT FALSE,
    p_daily_retarget_cap INT DEFAULT 1,
    p_is_admin_post BOOLEAN DEFAULT FALSE,
    p_patch JSONB DEFAULT '{}'::jsonb,
    p_reference TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_ref TEXT := NULLIF(trim(COALESCE(p_reference, '')), '');
    v_source_req TEXT := lower(trim(COALESCE(p_source_table, 'newsactive')));
    v_add_days INT := COALESCE(p_add_days, 0);
    v_boost_amt NUMERIC(12,2);
    v_new_bid NUMERIC(12,2);
    v_floor NUMERIC(12,2);
    v_retarget_cap INT := LEAST(3, GREATEST(1, COALESCE(p_daily_retarget_cap, 1)));
    v_patch JSONB := CASE WHEN jsonb_typeof(p_patch) = 'object' THEN p_patch ELSE '{}'::jsonb END;
    v_effective_table TEXT := NULL;
    v_peer_table TEXT := NULL;
    v_row JSONB := NULL;
    v_owner_email TEXT := '';
    v_existing_is_admin BOOLEAN := FALSE;
    v_effective_is_admin BOOLEAN := FALSE;
    v_existing_is_bidded BOOLEAN := FALSE;
    v_current_days INT;
    v_final_days INT;
    v_applied_days INT;
    v_final_boosted NUMERIC(12,2);
    v_final_total_cost NUMERIC(12,2);
    v_final_bid NUMERIC(12,2);
    v_final_is_bidded BOOLEAN;
    v_final_is_boosted BOOLEAN;
    v_final_boosted_at TIMESTAMPTZ;
    v_created_at TIMESTAMPTZ;
    v_sched_start TIMESTAMPTZ;
    v_start_ts TIMESTAMPTZ;
    v_existing_end TIMESTAMPTZ;
    v_base_end TIMESTAMPTZ;
    v_next_end TIMESTAMPTZ;
    v_hl_type TEXT;
    v_final_retarget_cap INT;
    v_patch_col TEXT;
    v_patch_val JSONB;
    v_already_applied_ref TEXT;
    v_already_applied_target UUID;
    v_already_applied_type TEXT;
    v_already_applied_email TEXT;
BEGIN
    IF p_highlight_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'p_highlight_id is required');
    END IF;

    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'p_user_email is required');
    END IF;

    IF v_source_req NOT IN ('newsactive', 'news') THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid p_source_table');
    END IF;

    IF v_add_days < 0 OR v_add_days > 90 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'p_add_days out of bounds');
    END IF;

    IF p_boost_amount IS NULL
       OR p_boost_amount::text IN ('NaN', 'Infinity', '-Infinity')
       OR p_boost_amount < 0
       OR p_boost_amount > 9999999999.99 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid p_boost_amount');
    END IF;

    IF p_new_bid_price IS NULL
       OR p_new_bid_price::text IN ('NaN', 'Infinity', '-Infinity')
       OR p_new_bid_price < 0
       OR p_new_bid_price > 9999999999.99 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid p_new_bid_price');
    END IF;

    v_boost_amt := ROUND(p_boost_amount::numeric, 2);
    v_new_bid := ROUND(p_new_bid_price::numeric, 2);
    v_floor := GREATEST(0, ROUND(COALESCE(p_floor_ngn, 0)::numeric, 2));

    PERFORM pg_advisory_xact_lock(hashtextextended('boost_hl:' || p_highlight_id::text, 0));

    IF v_ref IS NOT NULL THEN
        SELECT reference, target_id, target_type, user_email
          INTO v_already_applied_ref, v_already_applied_target, v_already_applied_type, v_already_applied_email
        FROM public.boost_applied_ops
        WHERE reference = v_ref
        LIMIT 1;

        IF v_already_applied_ref IS NOT NULL THEN
            IF v_already_applied_target <> p_highlight_id
               OR v_already_applied_type <> 'highlight'
               OR lower(trim(COALESCE(v_already_applied_email, ''))) <> v_email THEN
                RETURN jsonb_build_object(
                    'success', false,
                    'code', 'IDEMPOTENCY_CONFLICT',
                    'error', 'Boost reference conflict'
                );
            END IF;

            SELECT to_jsonb(h) INTO v_row FROM public.newsactive h WHERE h.id = p_highlight_id LIMIT 1;
            IF v_row IS NOT NULL THEN
                v_effective_table := 'newsactive';
            ELSE
                SELECT to_jsonb(q) INTO v_row FROM public.news q WHERE q.id = p_highlight_id LIMIT 1;
                v_effective_table := 'news';
            END IF;

            RETURN jsonb_build_object(
                'success', true,
                'already_applied', true,
                'source_table', COALESCE(v_effective_table, v_source_req),
                'id', p_highlight_id,
                'campaign_days', COALESCE((v_row->>'campaign_days')::int, 1),
                'boosted_amount', COALESCE((v_row->>'boosted_amount')::numeric, 0),
                'bid_price', COALESCE((v_row->>'bid_price')::numeric, 0),
                'is_bidded', COALESCE((v_row->>'is_bidded')::boolean, FALSE),
                'expires_at', v_row->>'expires_at',
                'is_admin_post', COALESCE((v_row->>'is_admin_post')::boolean, FALSE),
                'user_email', v_row->>'user_email'
            );
        END IF;
    END IF;

    SELECT to_jsonb(h) INTO v_row
    FROM public.newsactive h
    WHERE h.id = p_highlight_id
    FOR UPDATE;

    IF v_row IS NOT NULL THEN
        v_effective_table := 'newsactive';
        v_peer_table := 'news';
    ELSE
        SELECT to_jsonb(q) INTO v_row
        FROM public.news q
        WHERE q.id = p_highlight_id
        FOR UPDATE;

        IF v_row IS NOT NULL THEN
            v_effective_table := 'news';
            v_peer_table := 'newsactive';
        END IF;
    END IF;

    IF v_row IS NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Highlight not found');
    END IF;

    v_owner_email := lower(trim(COALESCE(v_row->>'user_email', '')));
    v_existing_is_admin := COALESCE((v_row->>'is_admin_post')::boolean, FALSE);
    v_existing_is_bidded := COALESCE((v_row->>'is_bidded')::boolean, FALSE);
    v_effective_is_admin := COALESCE(p_is_admin_post, FALSE) OR v_existing_is_admin;

    IF v_owner_email <> v_email AND NOT COALESCE(p_is_admin_post, FALSE) THEN
        RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'Unauthorized highlight boost');
    END IF;

    IF v_ref IS NOT NULL THEN
        INSERT INTO public.boost_applied_ops (reference, target_id, target_type, user_email, boost_amount)
        VALUES (v_ref, p_highlight_id, 'highlight', v_email, CASE WHEN v_effective_is_admin THEN 0 ELSE v_boost_amt END);
    END IF;

    v_hl_type := CASE WHEN lower(trim(COALESCE(v_row->>'highlight_type', ''))) = 'feed' THEN 'feed' ELSE 'status' END;
    v_final_retarget_cap := CASE WHEN v_hl_type = 'feed' THEN v_retarget_cap ELSE 1 END;
    v_current_days := LEAST(90, GREATEST(1, COALESCE((v_row->>'campaign_days')::int, 1)));
    v_final_days := LEAST(90, v_current_days + v_add_days);
    v_applied_days := GREATEST(0, v_final_days - v_current_days);
    v_created_at := COALESCE(NULLIF(v_row->>'created_at', '')::timestamptz, NOW());
    v_sched_start := NULLIF(v_row->>'scheduled_start_at', '')::timestamptz;
    v_start_ts := GREATEST(v_created_at, COALESCE(v_sched_start, v_created_at));
    v_existing_end := COALESCE(
        NULLIF(v_row->>'expires_at', '')::timestamptz,
        NULLIF(v_row->>'scheduled_end_at', '')::timestamptz
    );
    v_base_end := GREATEST(
        NOW(),
        COALESCE(v_existing_end, NOW()),
        v_start_ts + make_interval(days => v_current_days)
    );
    v_next_end := CASE
        WHEN v_applied_days > 0 THEN v_base_end + make_interval(days => v_applied_days)
        ELSE COALESCE(NULLIF(v_row->>'expires_at', '')::timestamptz, v_base_end)
    END;

    v_final_boosted := CASE
        WHEN v_effective_is_admin THEN 0.00
        ELSE ROUND((COALESCE((v_row->>'boosted_amount')::numeric, 0) + v_boost_amt)::numeric, 2)
    END;
    v_final_total_cost := CASE
        WHEN v_effective_is_admin THEN 0.00
        ELSE COALESCE((v_row->>'total_cost')::numeric, 0)
    END;
    v_final_is_bidded := CASE
        WHEN v_effective_is_admin THEN FALSE
        ELSE (v_existing_is_bidded OR COALESCE(p_is_bidded, FALSE) OR v_new_bid > v_floor)
    END;
    v_final_bid := CASE
        WHEN v_effective_is_admin THEN 0.00
        WHEN v_final_is_bidded THEN GREATEST(COALESCE((v_row->>'bid_price')::numeric, 0), v_new_bid)
        ELSE COALESCE((v_row->>'bid_price')::numeric, 0)
    END;
    v_final_is_boosted := CASE
        WHEN v_effective_is_admin THEN COALESCE((v_row->>'is_boosted')::boolean, FALSE)
        WHEN v_boost_amt > 0 OR v_add_days > 0 OR v_final_bid > COALESCE((v_row->>'bid_price')::numeric, 0) THEN TRUE
        ELSE COALESCE((v_row->>'is_boosted')::boolean, FALSE)
    END;
    v_final_boosted_at := CASE
        WHEN v_effective_is_admin THEN NULLIF(v_row->>'boosted_at', '')::timestamptz
        WHEN v_boost_amt > 0 OR v_add_days > 0 THEN NOW()
        ELSE NULLIF(v_row->>'boosted_at', '')::timestamptz
    END;

    EXECUTE format(
        $sql$
        UPDATE public.%I
        SET campaign_days = $1,
            expires_at = $2,
            scheduled_end_at = CASE WHEN $3 > 0 OR scheduled_end_at IS NOT NULL THEN $2 ELSE scheduled_end_at END,
            daily_retarget_cap = $4,
            boosted_amount = $5,
            total_cost = $6,
            bid_price = $7,
            is_bidded = $8,
            is_boosted = $9,
            boosted_at = $10,
            is_admin_post = $11,
            is_paused = FALSE
        WHERE id = $12
        $sql$,
        v_effective_table
    ) USING
        v_final_days,
        v_next_end,
        v_applied_days,
        v_final_retarget_cap,
        v_final_boosted,
        v_final_total_cost,
        v_final_bid,
        v_final_is_bidded,
        v_final_is_boosted,
        v_final_boosted_at,
        v_effective_is_admin,
        p_highlight_id;

    IF v_peer_table IS NOT NULL THEN
        EXECUTE format(
            $sql$
            UPDATE public.%I
            SET campaign_days = $1,
                expires_at = $2,
                scheduled_end_at = CASE WHEN $3 > 0 OR scheduled_end_at IS NOT NULL THEN $2 ELSE scheduled_end_at END,
                daily_retarget_cap = $4,
                boosted_amount = $5,
                total_cost = $6,
                bid_price = $7,
                is_bidded = $8,
                is_boosted = $9,
                boosted_at = $10,
                is_admin_post = $11,
                is_paused = FALSE
            WHERE id = $12
            $sql$,
            v_peer_table
        ) USING
            v_final_days,
            v_next_end,
            v_applied_days,
            v_final_retarget_cap,
            v_final_boosted,
            v_final_total_cost,
            v_final_bid,
            v_final_is_bidded,
            v_final_is_boosted,
            v_final_boosted_at,
            v_effective_is_admin,
            p_highlight_id;
    END IF;

    FOREACH v_patch_col IN ARRAY ARRAY['country', 'state', 'province', 'interest'] LOOP
        IF NOT (v_patch ? v_patch_col) THEN
            CONTINUE;
        END IF;
        v_patch_val := v_patch->v_patch_col;
        IF jsonb_typeof(v_patch_val) = 'null' THEN
            EXECUTE format('UPDATE public.%I SET %I = NULL WHERE id = $1', v_effective_table, v_patch_col) USING p_highlight_id;
            IF v_peer_table IS NOT NULL THEN
                EXECUTE format('UPDATE public.%I SET %I = NULL WHERE id = $1', v_peer_table, v_patch_col) USING p_highlight_id;
            END IF;
        ELSIF v_patch_col = 'interest' AND jsonb_typeof(v_patch_val) = 'array' THEN
            EXECUTE format('UPDATE public.%I SET interest = $1::text WHERE id = $2', v_effective_table)
                USING (v_patch_val->>0), p_highlight_id;
            IF v_peer_table IS NOT NULL THEN
                EXECUTE format('UPDATE public.%I SET interest = $1::text WHERE id = $2', v_peer_table)
                    USING (v_patch_val->>0), p_highlight_id;
            END IF;
        ELSE
            EXECUTE format('UPDATE public.%I SET %I = $1::text WHERE id = $2', v_effective_table, v_patch_col)
                USING (v_patch_val #>> '{}'), p_highlight_id;
            IF v_peer_table IS NOT NULL THEN
                EXECUTE format('UPDATE public.%I SET %I = $1::text WHERE id = $2', v_peer_table, v_patch_col)
                    USING (v_patch_val #>> '{}'), p_highlight_id;
            END IF;
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'success', true,
        'already_applied', false,
        'source_table', v_effective_table,
        'id', p_highlight_id,
        'user_email', v_owner_email,
        'campaign_days', v_final_days,
        'expires_at', v_next_end,
        'daily_retarget_cap', v_final_retarget_cap,
        'boosted_amount', v_final_boosted,
        'total_cost', v_final_total_cost,
        'bid_price', v_final_bid,
        'is_bidded', v_final_is_bidded,
        'is_admin_post', v_effective_is_admin
    );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_highlight_boost_atomic(UUID, TEXT, TEXT, INT, NUMERIC, NUMERIC, NUMERIC, BOOLEAN, INT, BOOLEAN, JSONB, TEXT)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_highlight_boost_atomic(UUID, TEXT, TEXT, INT, NUMERIC, NUMERIC, NUMERIC, BOOLEAN, INT, BOOLEAN, JSONB, TEXT)
    TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

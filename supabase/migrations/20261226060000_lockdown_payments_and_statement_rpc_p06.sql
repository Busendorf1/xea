-- ==============================================================================
-- Migration: 20261226060000_lockdown_payments_and_statement_rpc_p06.sql
-- Purpose (P0-6 — Legacy `get_user_statement` IDOR RPC & `public.payments` Lockdown):
--
--   Historical archived migrations created two severe exposures if ever replayed
--   on a fresh install or non-hardened environment:
--     1. `archive/migration_payments_and_notifications.sql` and
--        `archive/migration_safe_rollover_and_rls.sql` granted ALL privileges on
--        `public.payments` to `anon` and `authenticated` and created permissive
--        policy `"Users can view their own payments"` (`TO authenticated, anon`).
--        Later migrations also accumulated overlapping `service_role` policies
--        (`"Service role only for payment mutations"`, `"service_role_full_access"`,
--        `"xea_service_role_all_payments"`).
--     2. `archive/migration_get_user_statement_rpc.sql` created a `SECURITY DEFINER`
--        RPC `public.get_user_statement(p_email text)` with NO `search_path` and NO
--        caller authorization check, granting `EXECUTE` to `anon` and `authenticated`
--        (arbitrary email statement IDOR).
--
--   This idempotent migration explicitly enforces the P0-6 lockdown:
--     1. On `public.payments`:
--        - `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`.
--        - `REVOKE ALL ON TABLE public.payments FROM PUBLIC, anon, authenticated`.
--        - `GRANT ALL ON TABLE public.payments TO service_role`.
--        - Drops legacy permissive policy `"Users can view their own payments"`,
--          any other non-`service_role` policies, and redundant `service_role`
--          policies (`"Service role only for payment mutations"`,
--          `"service_role_full_access"`).
--        - Recreates a single canonical `xea_service_role_all_payments` policy
--          (`FOR ALL TO service_role USING (true) WITH CHECK (true)`).
--     2. On ALL overloads of `public.get_user_statement` found in `pg_proc`:
--        - Pins `SET search_path = pg_catalog, public, pg_temp` unless already
--          pinned to `pg_catalog, public, pg_temp` or `""`.
--        - `REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon, authenticated`.
--        - `GRANT EXECUTE ON FUNCTION ... TO service_role`.
--        (Does NOT drop the function blindly in case any external/ops tooling
--        references it under `service_role`.)
--
--   Security & CI hygiene:
--     - Idempotent, wrapped in `BEGIN; ... COMMIT;` with header timeouts.
--     - Zero `ILIKE`, zero `CREATE INDEX`, zero hardcoded emails.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- ------------------------------------------------------------------------------
-- 1. Lock down `public.payments` table privileges and consolidate RLS policies
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_pol RECORD;
BEGIN
    IF to_regclass('public.payments') IS NOT NULL THEN
        EXECUTE 'ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;';
        EXECUTE 'ALTER TABLE public.payments FORCE ROW LEVEL SECURITY;';

        EXECUTE 'REVOKE ALL ON TABLE public.payments FROM PUBLIC, anon, authenticated;';
        EXECUTE 'GRANT ALL ON TABLE public.payments TO service_role;';

        -- Drop known legacy permissive and redundant service_role policies
        EXECUTE 'DROP POLICY IF EXISTS "Users can view their own payments" ON public.payments;';
        EXECUTE 'DROP POLICY IF EXISTS "Service role only for payment mutations" ON public.payments;';
        EXECUTE 'DROP POLICY IF EXISTS service_role_full_access ON public.payments;';
        EXECUTE 'DROP POLICY IF EXISTS xea_zero_downtime_select_payments ON public.payments;';
        EXECUTE 'DROP POLICY IF EXISTS xea_zero_downtime_insert_payments ON public.payments;';
        EXECUTE 'DROP POLICY IF EXISTS xea_zero_downtime_update_payments ON public.payments;';
        EXECUTE 'DROP POLICY IF EXISTS xea_zero_downtime_delete_payments ON public.payments;';

        -- Safety net: drop any other non-service_role policy on public.payments
        FOR v_pol IN
            SELECT policyname
            FROM pg_policies
            WHERE schemaname = 'public'
              AND tablename = 'payments'
              AND NOT COALESCE(
                  array_length(roles, 1) = 1
                  AND roles[1] = 'service_role',
                  FALSE
              )
        LOOP
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.payments;', v_pol.policyname);
        END LOOP;

        -- Ensure a single canonical service_role policy exists
        EXECUTE 'DROP POLICY IF EXISTS xea_service_role_all_payments ON public.payments;';
        EXECUTE 'CREATE POLICY xea_service_role_all_payments ON public.payments FOR ALL TO service_role USING (true) WITH CHECK (true);';
    END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- 2. Lock down ALL overloads of `public.get_user_statement` in `pg_proc`
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_fn RECORD;
BEGIN
    FOR v_fn IN
        SELECT
            p.oid,
            p.proname,
            pg_get_function_identity_arguments(p.oid) AS args,
            p.proconfig
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = 'get_user_statement'
          AND p.prokind = 'f'
    LOOP
        IF v_fn.proconfig IS NULL
           OR NOT EXISTS (
               SELECT 1
               FROM unnest(v_fn.proconfig) AS cfg
               WHERE cfg IN (
                   'search_path=pg_catalog, public, pg_temp',
                   'search_path=""'
               )
           ) THEN
            EXECUTE format(
                'ALTER FUNCTION public.%I(%s) SET search_path = pg_catalog, public, pg_temp;',
                v_fn.proname,
                v_fn.args
            );
        END IF;

        EXECUTE format(
            'REVOKE ALL ON FUNCTION public.%I(%s) FROM PUBLIC, anon, authenticated;',
            v_fn.proname,
            v_fn.args
        );
        EXECUTE format(
            'GRANT EXECUTE ON FUNCTION public.%I(%s) TO service_role;',
            v_fn.proname,
            v_fn.args
        );
    END LOOP;
END;
$$;

NOTIFY pgrst, 'reload schema';

COMMIT;

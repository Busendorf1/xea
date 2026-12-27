-- ==============================================================================
-- Migration: 20261225030000_phase4_user_id_constraints_safe.sql
-- Purpose (Recommendation #30 — Phase 4: Safe Orphan-Aware Constraint Hardening):
--   Harden `user_id UUID` on the 7 hot tables with:
--     1. Metadata-only `NOT NULL` via the zero-downtime 3-step pattern:
--        `CHECK (user_id IS NOT NULL) NOT VALID` -> `VALIDATE CONSTRAINT` ->
--        metadata-only `ALTER COLUMN user_id SET NOT NULL` + `DROP CONSTRAINT`.
--     2. `FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE NO ACTION`
--        via `NOT VALID` -> `VALIDATE CONSTRAINT`.
--
-- CRITICAL SAFETY WARNINGS:
--   - Deploy ALL Phase 3 Web + Edge code BEFORE running/enforcing `NOT NULL`
--     on live production traffic so every active writer passes `user_id`.
--   - Do NOT drop any `TEXT user_email` column! Retiring `user_email` waits
--     30-90 days after Phase 3 deploys cleanly with zero `user_email` query
--     usage (preserves old mobile builds, ClickHouse archive, AML snapshots,
--     and instant rollback safety).
--   - Prefix note: numbered `20261225030000` (not `20261225020000`) because
--     `20261225020000_fix_archive_completed_ad_dynamic_cols_rec3.sql` already
--     occupies prefix `20261225020000` (CI enforces unique prefixes >= 20261221).
--
-- Why `ON DELETE NO ACTION` (NOT `ON DELETE SET NULL`):
--   - `ON DELETE SET NULL` conflicts directly with `NOT NULL` on `user_id`
--     (PostgreSQL would reject deleting a referenced user with a NOT NULL error
--     or silently null out financial/audit ownership).
--   - Paayh uses soft-deactivation tombstones in `public.deactivated_users` and
--     never hard-deletes active `public.users` rows that own relational records.
--
-- Orphan-safe & 100% idempotent behavior:
--   - Live `audit_user_id_backfill_status()` baseline:
--       payments (50 rows, 0 null), addsactive (5 rows, 0 null),
--       notifications (72 rows, 0 null), ad_cta_clicks (0 rows, 0 null),
--       ad_8h_engagement_windows (0 rows, 0 null),
--       ad_bookmarks (2 rows, 1 null/orphan),
--       ad_impressions (39 rows, 1 null/orphan).
--   - Adding `CHECK (user_id IS NOT NULL) NOT VALID` immediately rejects ALL
--     future NULL INSERT/UPDATEs on that table. Therefore, any table that still
--     has a NULL `user_id` row (e.g. `ad_bookmarks`, `ad_impressions`) is
--     CLEANLY SKIPPED with a `RAISE NOTICE` explaining how to inspect and
--     reconcile those orphan rows before re-running this migration.
--   - Same for `FOREIGN KEY`: skipped cleanly with `RAISE NOTICE` if any
--     non-null `user_id` value is missing from `public.users(id)`. (Single-
--     column FKs allow `NULL` under MATCH SIMPLE, so a table with only `NULL`
--     orphans can still protect all non-null `user_id` references safely.)
--   - All constraints are checked in `pg_constraint` (including `contype` and
--     CHECK definition) / `pg_attribute`, so this file is 100% safe to re-run
--     after resolving the remaining orphan rows or retrying a lock_timeout.
--   - Note: narrow race window exists inside Phase A1/B1 if a writer inserts a
--     NULL/orphan between the `ACCESS SHARE` pre-check and `ADD CONSTRAINT ...
--     NOT VALID` (mitigated by deploying Phase 3 code first); Phase A2/B2 also
--     re-check before `VALIDATE CONSTRAINT` so pre-existing unvalidated
--     constraints with orphan rows skip cleanly with `RAISE NOTICE`.
--
-- True PostgreSQL lock-safety ordering (5 separate short transactions!):
--   - Phase A1 (`ADD CHECK ... NOT VALID`): runs ALL `EXISTS` null checks
--     first under `ACCESS SHARE` (leveraging Phase 1 partial backfill indexes
--     if still present), then adds `NOT VALID` constraints in microseconds
--     under brief `ACCESS EXCLUSIVE` and COMMITs immediately.
--   - Phase A2 (`VALIDATE CHECK`): separate tx under `SHARE UPDATE EXCLUSIVE`
--     only (allows concurrent reads AND writes!).
--   - Phase B1 (`ADD FK ... NOT VALID`): runs ALL orphan anti-join checks
--     first under `ACCESS SHARE`, then adds `NOT VALID` FKs in microseconds
--     under brief `SHARE ROW EXCLUSIVE` on child & `public.users` and COMMITs
--     immediately so writes to `public.users` are never held across scans.
--   - Phase B2 (`VALIDATE FK`): separate tx under `SHARE UPDATE EXCLUSIVE` on
--     child and `ROW SHARE` on `public.users` (allows concurrent reads & writes!).
--   - Phase C (`SET NOT NULL` + `DROP CONSTRAINT`): separate final tx running
--     metadata-only `SET NOT NULL` (PG 12+ skips table scan when a validated
--     `CHECK (user_id IS NOT NULL)` exists) + `DROP CONSTRAINT IF EXISTS`.
--   - Every transaction sets `SET LOCAL lock_timeout = '2s'` and
--     `SET LOCAL statement_timeout = '30s'`.
--   - Deployment note: prefer `psql -f` or Supabase SQL Editor so each
--     `BEGIN; ... COMMIT;` commits independently. (Every step is idempotent,
--     so re-running after a partial failure is always safe. Note `supabase db
--     push` may warn on explicit `BEGIN`/`COMMIT` if it wraps files in an outer
--     transaction, while PostgreSQL still executes each block sequentially.)
--   - Zero `DROP COLUMN`, zero `CREATE INDEX CONCURRENTLY` inside `DO $$`.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- Phase A1: Orphan-safe `CHECK (user_id IS NOT NULL) NOT VALID` (metadata-only)
--           Pre-checks ALL tables under ACCESS SHARE before taking any brief
--           ACCESS EXCLUSIVE lock, then COMMITs immediately.
-- ------------------------------------------------------------------------------
BEGIN;

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DO $$
DECLARE
    v_tbl TEXT;
    v_reg REGCLASS;
    v_is_not_null BOOLEAN;
    v_chk_name TEXT;
    v_con_type "char";
    v_con_def TEXT;
    v_has_nulls BOOLEAN;
    v_clean_tables TEXT[] := ARRAY[]::TEXT[];
BEGIN
    FOREACH v_tbl IN ARRAY ARRAY[
        'payments',
        'addsactive',
        'notifications',
        'ad_cta_clicks',
        'ad_8h_engagement_windows',
        'ad_bookmarks',
        'ad_impressions'
    ] LOOP
        v_reg := to_regclass('public.' || v_tbl);
        IF v_reg IS NULL THEN
            RAISE NOTICE 'Phase 4 [CHECK ADD]: skipping public.% (table does not exist)', v_tbl;
            CONTINUE;
        END IF;

        SELECT a.attnotnull
          INTO v_is_not_null
          FROM pg_attribute a
         WHERE a.attrelid = v_reg
           AND a.attname = 'user_id'
           AND a.attnum > 0
           AND NOT a.attisdropped;

        IF v_is_not_null IS NULL THEN
            RAISE NOTICE 'Phase 4 [CHECK ADD]: skipping public.% (user_id column does not exist)', v_tbl;
            CONTINUE;
        END IF;

        IF v_is_not_null THEN
            RAISE NOTICE 'Phase 4 [CHECK ADD]: public.%.user_id is already NOT NULL (no-op)', v_tbl;
            CONTINUE;
        END IF;

        v_chk_name := format('chk_%s_user_id_not_null', v_tbl);

        SELECT c.contype, pg_get_constraintdef(c.oid)
          INTO v_con_type, v_con_def
          FROM pg_constraint c
         WHERE c.conrelid = v_reg
           AND c.conname = v_chk_name;

        IF FOUND THEN
            IF v_con_type <> 'c' OR v_con_def !~* '^CHECK\s*\(\s*\(*\s*user_id\s+IS\s+NOT\s+NULL\s*\)*\s*\)$' THEN
                RAISE NOTICE
                    'Phase 4 [CHECK ADD]: SKIPPING public.% because % already exists with unexpected definition: %',
                    v_tbl, v_chk_name, v_con_def;
            END IF;
            CONTINUE;
        END IF;

        EXECUTE format(
            'SELECT EXISTS (SELECT 1 FROM public.%I WHERE user_id IS NULL)',
            v_tbl
        ) INTO v_has_nulls;

        IF v_has_nulls THEN
            RAISE NOTICE
                'Phase 4 [CHECK]: SKIPPING NOT NULL on public.% because NULL/orphan user_id rows exist. Inspect with: SELECT * FROM public.% WHERE user_id IS NULL LIMIT 20; — reconcile against public.users / public.deactivated_users, then re-run this migration.',
                v_tbl, v_tbl;
            CONTINUE;
        END IF;

        v_clean_tables := array_append(v_clean_tables, v_tbl);
    END LOOP;

    -- All ACCESS SHARE null checks finished; add NOT VALID metadata constraints quickly.
    FOREACH v_tbl IN ARRAY v_clean_tables LOOP
        v_chk_name := format('chk_%s_user_id_not_null', v_tbl);
        EXECUTE format(
            'ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (user_id IS NOT NULL) NOT VALID',
            v_tbl, v_chk_name
        );
        RAISE NOTICE 'Phase 4 [CHECK ADD]: added % (NOT VALID) on public.%', v_chk_name, v_tbl;
    END LOOP;
END $$;

COMMIT;

-- ------------------------------------------------------------------------------
-- Phase A2: `VALIDATE CONSTRAINT` for `CHECK (user_id IS NOT NULL)`
--           Runs under `SHARE UPDATE EXCLUSIVE` only (reads & writes allowed).
-- ------------------------------------------------------------------------------
BEGIN;

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DO $$
DECLARE
    v_tbl TEXT;
    v_reg REGCLASS;
    v_chk_name TEXT;
    v_con_type "char";
    v_chk_validated BOOLEAN;
    v_con_def TEXT;
    v_has_nulls BOOLEAN;
BEGIN
    FOREACH v_tbl IN ARRAY ARRAY[
        'payments',
        'addsactive',
        'notifications',
        'ad_cta_clicks',
        'ad_8h_engagement_windows',
        'ad_bookmarks',
        'ad_impressions'
    ] LOOP
        v_reg := to_regclass('public.' || v_tbl);
        IF v_reg IS NULL THEN
            CONTINUE;
        END IF;

        v_chk_name := format('chk_%s_user_id_not_null', v_tbl);

        SELECT c.contype, c.convalidated, pg_get_constraintdef(c.oid)
          INTO v_con_type, v_chk_validated, v_con_def
          FROM pg_constraint c
         WHERE c.conrelid = v_reg
           AND c.conname = v_chk_name;

        IF NOT FOUND THEN
            CONTINUE;
        END IF;

        IF v_con_type <> 'c' OR v_con_def !~* '^CHECK\s*\(\s*\(*\s*user_id\s+IS\s+NOT\s+NULL\s*\)*\s*\)$' THEN
            RAISE NOTICE
                'Phase 4 [CHECK VALIDATE]: SKIPPING public.% because % has unexpected definition: %',
                v_tbl, v_chk_name, v_con_def;
            CONTINUE;
        END IF;

        IF COALESCE(v_chk_validated, FALSE) THEN
            RAISE NOTICE 'Phase 4 [CHECK VALIDATE]: % on public.% already validated (no-op)', v_chk_name, v_tbl;
            CONTINUE;
        END IF;

        EXECUTE format(
            'SELECT EXISTS (SELECT 1 FROM public.%I WHERE user_id IS NULL)',
            v_tbl
        ) INTO v_has_nulls;

        IF v_has_nulls THEN
            RAISE NOTICE
                'Phase 4 [CHECK VALIDATE]: SKIPPING % on public.% because NULL/orphan user_id rows exist. Inspect with: SELECT * FROM public.% WHERE user_id IS NULL LIMIT 20; — reconcile rows, then re-run this migration.',
                v_chk_name, v_tbl, v_tbl;
            CONTINUE;
        END IF;

        EXECUTE format(
            'ALTER TABLE public.%I VALIDATE CONSTRAINT %I',
            v_tbl, v_chk_name
        );
        RAISE NOTICE 'Phase 4 [CHECK VALIDATE]: validated % on public.%', v_chk_name, v_tbl;
    END LOOP;
END $$;

COMMIT;

-- ------------------------------------------------------------------------------
-- Phase B1: Orphan-safe `FOREIGN KEY (user_id) REFERENCES public.users(id)
--           ON DELETE NO ACTION NOT VALID` (metadata-only)
--           Pre-checks ALL tables under ACCESS SHARE before taking any brief
--           SHARE ROW EXCLUSIVE lock on child tables & public.users, then
--           COMMITs immediately.
-- ------------------------------------------------------------------------------
BEGIN;

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DO $$
DECLARE
    v_tbl TEXT;
    v_reg REGCLASS;
    v_has_user_id_col BOOLEAN;
    v_fk_name TEXT;
    v_con_type "char";
    v_con_def TEXT;
    v_has_orphans BOOLEAN;
    v_fk_tables TEXT[] := ARRAY[]::TEXT[];
BEGIN
    IF to_regclass('public.users') IS NULL THEN
        RAISE NOTICE 'Phase 4 [FK ADD]: skipping all foreign keys (public.users does not exist)';
        RETURN;
    END IF;

    FOREACH v_tbl IN ARRAY ARRAY[
        'payments',
        'addsactive',
        'notifications',
        'ad_cta_clicks',
        'ad_8h_engagement_windows',
        'ad_bookmarks',
        'ad_impressions'
    ] LOOP
        v_reg := to_regclass('public.' || v_tbl);
        IF v_reg IS NULL THEN
            RAISE NOTICE 'Phase 4 [FK ADD]: skipping public.% (table does not exist)', v_tbl;
            CONTINUE;
        END IF;

        SELECT EXISTS (
            SELECT 1
              FROM pg_attribute a
             WHERE a.attrelid = v_reg
               AND a.attname = 'user_id'
               AND a.attnum > 0
               AND NOT a.attisdropped
        ) INTO v_has_user_id_col;

        IF NOT v_has_user_id_col THEN
            RAISE NOTICE 'Phase 4 [FK ADD]: skipping public.% (user_id column does not exist)', v_tbl;
            CONTINUE;
        END IF;

        v_fk_name := format('fk_%s_user_id', v_tbl);

        SELECT c.contype, pg_get_constraintdef(c.oid)
          INTO v_con_type, v_con_def
          FROM pg_constraint c
         WHERE c.conrelid = v_reg
           AND c.conname = v_fk_name;

        IF FOUND THEN
            IF v_con_type <> 'f' THEN
                RAISE NOTICE
                    'Phase 4 [FK ADD]: SKIPPING public.% because % already exists with unexpected type/definition: %',
                    v_tbl, v_fk_name, v_con_def;
            END IF;
            CONTINUE;
        END IF;

        EXECUTE format(
            'SELECT EXISTS (
                SELECT 1
                FROM public.%I t
                WHERE t.user_id IS NOT NULL
                  AND NOT EXISTS (
                      SELECT 1 FROM public.users u WHERE u.id = t.user_id
                  )
            )',
            v_tbl
        ) INTO v_has_orphans;

        IF v_has_orphans THEN
            RAISE NOTICE
                'Phase 4 [FK]: SKIPPING % on public.% because orphan non-null user_id rows exist. Inspect with: SELECT * FROM public.% t WHERE t.user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = t.user_id) LIMIT 20; — reconcile rows, then re-run this migration.',
                v_fk_name, v_tbl, v_tbl;
            CONTINUE;
        END IF;

        v_fk_tables := array_append(v_fk_tables, v_tbl);
    END LOOP;

    -- All ACCESS SHARE orphan anti-join checks finished; add NOT VALID FKs quickly.
    FOREACH v_tbl IN ARRAY v_fk_tables LOOP
        v_fk_name := format('fk_%s_user_id', v_tbl);
        EXECUTE format(
            'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE NO ACTION NOT VALID',
            v_tbl, v_fk_name
        );
        RAISE NOTICE 'Phase 4 [FK ADD]: added % (NOT VALID) on public.%', v_fk_name, v_tbl;
    END LOOP;
END $$;

COMMIT;

-- ------------------------------------------------------------------------------
-- Phase B2: `VALIDATE CONSTRAINT` for `fk_<table>_user_id`
--           Runs under `SHARE UPDATE EXCLUSIVE` on child and `ROW SHARE` on
--           `public.users` (allows concurrent reads & writes on both!).
-- ------------------------------------------------------------------------------
BEGIN;

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DO $$
DECLARE
    v_tbl TEXT;
    v_reg REGCLASS;
    v_fk_name TEXT;
    v_con_type "char";
    v_fk_validated BOOLEAN;
    v_fk_exists BOOLEAN;
    v_has_orphans BOOLEAN;
BEGIN
    IF to_regclass('public.users') IS NULL THEN
        RAISE NOTICE 'Phase 4 [FK VALIDATE]: skipping all foreign keys (public.users does not exist)';
        RETURN;
    END IF;

    FOREACH v_tbl IN ARRAY ARRAY[
        'payments',
        'addsactive',
        'notifications',
        'ad_cta_clicks',
        'ad_8h_engagement_windows',
        'ad_bookmarks',
        'ad_impressions'
    ] LOOP
        v_reg := to_regclass('public.' || v_tbl);
        IF v_reg IS NULL THEN
            CONTINUE;
        END IF;

        v_fk_name := format('fk_%s_user_id', v_tbl);

        SELECT c.contype, c.convalidated
          INTO v_con_type, v_fk_validated
          FROM pg_constraint c
         WHERE c.conrelid = v_reg
           AND c.conname = v_fk_name;
        v_fk_exists := FOUND;

        IF NOT v_fk_exists THEN
            CONTINUE;
        END IF;

        IF v_con_type <> 'f' THEN
            RAISE NOTICE 'Phase 4 [FK VALIDATE]: SKIPPING public.% because % is not a foreign key constraint', v_tbl, v_fk_name;
            CONTINUE;
        END IF;

        IF COALESCE(v_fk_validated, FALSE) THEN
            RAISE NOTICE 'Phase 4 [FK VALIDATE]: % on public.% already validated (no-op)', v_fk_name, v_tbl;
            CONTINUE;
        END IF;

        EXECUTE format(
            'SELECT EXISTS (
                SELECT 1
                FROM public.%I t
                WHERE t.user_id IS NOT NULL
                  AND NOT EXISTS (
                      SELECT 1 FROM public.users u WHERE u.id = t.user_id
                  )
            )',
            v_tbl
        ) INTO v_has_orphans;

        IF v_has_orphans THEN
            RAISE NOTICE
                'Phase 4 [FK VALIDATE]: SKIPPING % on public.% because orphan non-null user_id rows exist. Inspect with: SELECT * FROM public.% t WHERE t.user_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = t.user_id) LIMIT 20; — reconcile rows, then re-run this migration.',
                v_fk_name, v_tbl, v_tbl;
            CONTINUE;
        END IF;

        EXECUTE format(
            'ALTER TABLE public.%I VALIDATE CONSTRAINT %I',
            v_tbl, v_fk_name
        );
        RAISE NOTICE 'Phase 4 [FK VALIDATE]: validated % on public.%', v_fk_name, v_tbl;
    END LOOP;
END $$;

COMMIT;

-- ------------------------------------------------------------------------------
-- Phase C: Metadata-only `SET NOT NULL` + drop temporary CHECK constraint
--          Separate final transaction so ACCESS EXCLUSIVE is held only for
--          microseconds and NEVER across any VALIDATE CONSTRAINT or anti-join
--          table scan, nor alongside any lock on `public.users`.
-- ------------------------------------------------------------------------------
BEGIN;

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

DO $$
DECLARE
    v_tbl TEXT;
    v_reg REGCLASS;
    v_is_not_null BOOLEAN;
    v_chk_name TEXT;
    v_con_type "char";
    v_chk_is_valid BOOLEAN;
    v_con_def TEXT;
BEGIN
    FOREACH v_tbl IN ARRAY ARRAY[
        'payments',
        'addsactive',
        'notifications',
        'ad_cta_clicks',
        'ad_8h_engagement_windows',
        'ad_bookmarks',
        'ad_impressions'
    ] LOOP
        v_reg := to_regclass('public.' || v_tbl);
        IF v_reg IS NULL THEN
            CONTINUE;
        END IF;

        SELECT a.attnotnull
          INTO v_is_not_null
          FROM pg_attribute a
         WHERE a.attrelid = v_reg
           AND a.attname = 'user_id'
           AND a.attnum > 0
           AND NOT a.attisdropped;

        IF v_is_not_null IS NULL OR v_is_not_null THEN
            CONTINUE;
        END IF;

        v_chk_name := format('chk_%s_user_id_not_null', v_tbl);

        SELECT c.contype, c.convalidated, pg_get_constraintdef(c.oid)
          INTO v_con_type, v_chk_is_valid, v_con_def
          FROM pg_constraint c
         WHERE c.conrelid = v_reg
           AND c.conname = v_chk_name;

        IF FOUND
           AND v_con_type = 'c'
           AND COALESCE(v_chk_is_valid, FALSE)
           AND v_con_def ~* '^CHECK\s*\(\s*\(*\s*user_id\s+IS\s+NOT\s+NULL\s*\)*\s*\)$'
        THEN
            -- PG 12+: skips full table scan when a validated CHECK (user_id IS NOT NULL) exists.
            EXECUTE format(
                'ALTER TABLE public.%I ALTER COLUMN user_id SET NOT NULL',
                v_tbl
            );
            EXECUTE format(
                'ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I',
                v_tbl, v_chk_name
            );
            RAISE NOTICE 'Phase 4 [NOT NULL]: promoted public.%.user_id to NOT NULL and dropped %', v_tbl, v_chk_name;
        END IF;
    END LOOP;
END $$;

COMMIT;

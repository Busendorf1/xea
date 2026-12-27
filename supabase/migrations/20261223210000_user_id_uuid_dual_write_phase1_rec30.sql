-- ==============================================================================
-- Migration: 20261223210000_user_id_uuid_dual_write_phase1_rec30.sql
-- Purpose (Recommendation #30 — Phase 1: Additive Dual-Write & Backfill Prep):
--   Establish a strictly non-destructive, zero-downtime migration path from
--   TEXT `user_email` keys/joins to UUID `user_id` matching `public.users(id)`.
--
-- Verified base schema findings (archive/clean-backup.sql + active migrations):
--   - public.users.id is UUID (PRIMARY KEY, DEFAULT extensions.uuid_generate_v4())
--   - public.users.email is TEXT NOT NULL UNIQUE, with canonical lowercase index
--     `idx_users_lower_email` (UNIQUE (lower(email)) WHERE email IS NOT NULL AND email != ''
--     in archive/migration_users_unique_email_index.sql) & trg_normalize_email_lower.
--     Note: idx_users_email_lower_btree & idx_users_email_exact were dropped by
--     20261213140000, and idx_users_lower_email_raw was dropped by 20261223170000.
--     Every lookup below explicitly includes `u.email IS NOT NULL AND u.email <> ''`
--     so PostgreSQL can prove and use the partial `idx_users_lower_email` index.
--   - public.addsactive ALREADY defines nullable `user_id UUID` in clean-backup.sql
--     (still guarded with ADD COLUMN IF NOT EXISTS for schema parity).
--   - public.ad_impressions, payments, ad_bookmarks, ad_cta_clicks,
--     ad_8h_engagement_windows, and notifications have NO `user_id` column yet.
--   - public.ledger_entries is intentionally NOT modified here (already reconciled
--     with account_id/counterparty_account_id UUID in Rec #5 / 20261223100000 and
--     protected by trg_ledger_entries_immutable).
--
-- Zero-risk deployment guarantees:
--   - Strictly additive nullable `UUID` columns ONLY (metadata-only instant DDL
--     on Postgres 11+; NO table rewrite, NO NOT NULL, NO DEFAULT, NO FK lock,
--     NO DROP COLUMN, NO column rename).
--   - Dual-write trigger attaches `BEFORE INSERT OR UPDATE OF user_email` ONLY
--     so hot counter/status updates (e.g., impression_count, view_count,
--     last_viewed_at, hit_count, click_count, read) NEVER fire the trigger,
--     preserving 100% of Rec #26 PostgreSQL HOT update eligibility.
--   - Trigger NEVER raises or blocks writes on orphan/deleted/system emails;
--     unresolvable rows remain `user_id IS NULL` for Phase 2 audit.
--   - Does NOT touch claim_ad_earning_atomic, get_user_feed, or any hot read path.
--   - Backfill and audit RPCs are strictly locked down to `service_role`.
--
-- Note: Partial concurrent backfill indexes live in the separate non-transactional
--       migration `20261223220000_user_id_uuid_backfill_indexes_rec30.sql`.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Additive nullable UUID `user_id` columns (metadata-only instant DDL)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_tbl TEXT;
BEGIN
    FOREACH v_tbl IN ARRAY ARRAY[
        'ad_impressions',
        'payments',
        'addsactive',
        'ad_bookmarks',
        'ad_cta_clicks',
        'ad_8h_engagement_windows',
        'notifications'
    ] LOOP
        IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
            EXECUTE format(
                'ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS user_id UUID;',
                v_tbl
            );
        END IF;
    END LOOP;
END $$;

-- ------------------------------------------------------------------------------
-- 2. Non-blocking dual-write trigger helper: resolve user_id from user_email
--    Named `trg_sync_user_id_from_email` so it runs alphabetically AFTER
--    `trg_normalize_email_lower` on tables that carry both triggers.
--    Still applies LOWER(BTRIM(...)) explicitly so it is order-independent.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_row_user_id_from_email()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email TEXT;
    v_resolved_id UUID;
BEGIN
    -- On INSERT, never clobber a caller-supplied non-null user_id.
    -- On UPDATE, skip immediately if user_email did not actually change, and
    -- preserve a caller-supplied new user_id that differs from OLD.user_id.
    IF TG_OP = 'INSERT' THEN
        IF NEW.user_id IS NOT NULL THEN
            RETURN NEW;
        END IF;
    ELSE
        IF NEW.user_email IS NOT DISTINCT FROM OLD.user_email THEN
            RETURN NEW;
        END IF;
        IF NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
            RETURN NEW;
        END IF;
    END IF;

    v_email := NULLIF(LOWER(BTRIM(COALESCE(NEW.user_email, ''))), '');
    IF v_email IS NULL THEN
        NEW.user_id := NULL;
        RETURN NEW;
    END IF;

    -- Explicitly include partial-index predicate (email IS NOT NULL AND email <> '')
    -- so PostgreSQL can prove and use partial `idx_users_lower_email` (O(1) index scan).
    -- ORDER BY u.id ASC ensures deterministic selection if a legacy DB lacks uniqueness.
    SELECT u.id
      INTO v_resolved_id
      FROM public.users u
     WHERE u.email IS NOT NULL
       AND u.email <> ''
       AND LOWER(u.email) = v_email
     ORDER BY u.id ASC
     LIMIT 1;

    -- Leave user_id NULL for orphan/deleted/system emails; never block writes.
    NEW.user_id := v_resolved_id;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_row_user_id_from_email() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_row_user_id_from_email() TO service_role;

-- Attach triggers strictly on `BEFORE INSERT OR UPDATE OF user_email`
-- so updates to counters/flags/timestamps bypass the trigger and stay HOT-eligible.
DO $$
DECLARE
    v_tbl TEXT;
BEGIN
    FOREACH v_tbl IN ARRAY ARRAY[
        'ad_impressions',
        'payments',
        'addsactive',
        'ad_bookmarks',
        'ad_cta_clicks',
        'ad_8h_engagement_windows',
        'notifications'
    ] LOOP
        IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
            EXECUTE format(
                'DROP TRIGGER IF EXISTS trg_sync_user_id_from_email ON public.%I;',
                v_tbl
            );
            EXECUTE format(
                'CREATE TRIGGER trg_sync_user_id_from_email BEFORE INSERT OR UPDATE OF user_email ON public.%I FOR EACH ROW EXECUTE FUNCTION public.sync_row_user_id_from_email();',
                v_tbl
            );
        END IF;
    END LOOP;
END $$;

-- ------------------------------------------------------------------------------
-- 3. Bounded resumable online backfill RPC (strict allowlist, zero dynamic SQL)
--    Cursor encoding per table:
--      - payments, addsactive, ad_bookmarks, notifications: raw UUID string
--      - ad_cta_clicks: raw BIGINT decimal string
--      - ad_impressions: JSON text {"e":"<user_email>","a":"<ad_id>"}
--      - ad_8h_engagement_windows: JSON text {"e":"<user_email>","a":"<ad_id>","c":"<channel>"}
--    Advancing cursor from `batch` (not `upd`) guarantees zero infinite loops
--    on orphan/deleted emails whose lookup in public.users returns no row.
--    Because UPDATE sets only `user_id` (not `user_email`), the dual-write
--    trigger does NOT fire during backfill.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.backfill_hot_table_user_ids_batch(
    p_table_name TEXT,
    p_batch_size INT DEFAULT 2000,
    p_max_batches INT DEFAULT 10,
    p_last_cursor TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '25s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_table TEXT := LOWER(BTRIM(COALESCE(p_table_name, '')));
    v_batch_size INT := LEAST(GREATEST(COALESCE(p_batch_size, 2000), 1), 10000);
    v_max_batches INT := LEAST(GREATEST(COALESCE(p_max_batches, 10), 1), 50);
    v_deadline TIMESTAMPTZ := clock_timestamp() + INTERVAL '20 seconds';
    v_cursor TEXT := NULLIF(BTRIM(COALESCE(p_last_cursor, '')), '');
    v_cursor_uuid UUID;
    v_cursor_bigint BIGINT;
    v_cursor_json JSONB;
    v_cursor_email TEXT;
    v_cursor_channel TEXT;
    v_batch_num INT;
    v_scanned INT := 0;
    v_batch_updated INT := 0;
    v_batch_last_cursor TEXT;
    v_total_scanned INT := 0;
    v_total_updated INT := 0;
    v_batches_run INT := 0;
    v_stopped_early BOOLEAN := FALSE;
    v_has_more BOOLEAN := FALSE;
    v_remaining_hint INT := 0;
BEGIN
    IF v_table NOT IN (
        'ad_impressions',
        'payments',
        'addsactive',
        'ad_bookmarks',
        'ad_cta_clicks',
        'ad_8h_engagement_windows',
        'notifications'
    ) THEN
        RAISE EXCEPTION 'Table % is not in the Rec #30 backfill allowlist', v_table
            USING ERRCODE = '22023';
    END IF;

    IF to_regclass('public.' || v_table) IS NULL THEN
        RETURN jsonb_build_object(
            'table', v_table,
            'skipped', true,
            'reason', 'table_not_found',
            'updated', 0,
            'scanned', 0,
            'batches_run', 0,
            'remaining_resolvable_hint', 0,
            'next_cursor', NULL,
            'stopped_early', false,
            'has_more', false
        );
    END IF;

    FOR v_batch_num IN 1..v_max_batches LOOP
        IF clock_timestamp() >= v_deadline THEN
            v_stopped_early := TRUE;
            v_has_more := TRUE;
            EXIT;
        END IF;

        v_scanned := 0;
        v_batch_updated := 0;
        v_batch_last_cursor := NULL;

        IF v_table = 'ad_impressions' THEN
            IF v_cursor IS NOT NULL THEN
                v_cursor_json := v_cursor::JSONB;
                IF jsonb_typeof(v_cursor_json) IS DISTINCT FROM 'object'
                   OR jsonb_typeof(v_cursor_json->'e') IS DISTINCT FROM 'string'
                   OR jsonb_typeof(v_cursor_json->'a') IS DISTINCT FROM 'string' THEN
                    RAISE EXCEPTION 'Invalid ad_impressions cursor JSON: expected object with string keys e and a'
                        USING ERRCODE = '22P02';
                END IF;
                v_cursor_email := v_cursor_json->>'e';
                v_cursor_uuid := (v_cursor_json->>'a')::UUID;
                IF v_cursor_email IS NULL OR v_cursor_uuid IS NULL THEN
                    RAISE EXCEPTION 'Invalid ad_impressions cursor JSON: expected keys e and a'
                        USING ERRCODE = '22P02';
                END IF;
            ELSE
                v_cursor_email := NULL;
                v_cursor_uuid := NULL;
            END IF;

            WITH batch AS MATERIALIZED (
                SELECT t.user_email, t.ad_id
                FROM public.ad_impressions t
                WHERE t.user_id IS NULL
                  AND t.user_email IS NOT NULL
                  AND t.ad_id IS NOT NULL
                  AND (
                      v_cursor_email IS NULL
                      OR (t.user_email, t.ad_id) > (v_cursor_email, v_cursor_uuid)
                  )
                ORDER BY t.user_email ASC, t.ad_id ASC
                LIMIT v_batch_size
                FOR UPDATE OF t SKIP LOCKED
            ),
            resolved AS (
                SELECT b.user_email, b.ad_id, u.id AS resolved_user_id
                FROM batch b
                INNER JOIN LATERAL (
                    SELECT u.id
                    FROM public.users u
                    WHERE u.email IS NOT NULL
                      AND u.email <> ''
                      AND LOWER(u.email) = LOWER(BTRIM(b.user_email))
                    ORDER BY u.id ASC
                    LIMIT 1
                ) u ON TRUE
                WHERE NULLIF(BTRIM(b.user_email), '') IS NOT NULL
            ),
            upd AS (
                UPDATE public.ad_impressions target
                SET user_id = r.resolved_user_id
                FROM resolved r
                WHERE target.user_email = r.user_email
                  AND target.ad_id = r.ad_id
                  AND target.user_id IS NULL
                RETURNING target.ad_id
            )
            SELECT
                (SELECT COUNT(*)::INT FROM batch),
                (
                    SELECT jsonb_build_object('e', b.user_email, 'a', b.ad_id)::TEXT
                    FROM batch b
                    ORDER BY b.user_email DESC, b.ad_id DESC
                    LIMIT 1
                ),
                (SELECT COUNT(*)::INT FROM upd)
            INTO v_scanned, v_batch_last_cursor, v_batch_updated;

        ELSIF v_table = 'ad_8h_engagement_windows' THEN
            IF v_cursor IS NOT NULL THEN
                v_cursor_json := v_cursor::JSONB;
                IF jsonb_typeof(v_cursor_json) IS DISTINCT FROM 'object'
                   OR jsonb_typeof(v_cursor_json->'e') IS DISTINCT FROM 'string'
                   OR jsonb_typeof(v_cursor_json->'a') IS DISTINCT FROM 'string'
                   OR jsonb_typeof(v_cursor_json->'c') IS DISTINCT FROM 'string' THEN
                    RAISE EXCEPTION 'Invalid ad_8h_engagement_windows cursor JSON: expected object with string keys e, a, and c'
                        USING ERRCODE = '22P02';
                END IF;
                v_cursor_email := v_cursor_json->>'e';
                v_cursor_uuid := (v_cursor_json->>'a')::UUID;
                v_cursor_channel := v_cursor_json->>'c';
                IF v_cursor_email IS NULL OR v_cursor_uuid IS NULL OR v_cursor_channel IS NULL THEN
                    RAISE EXCEPTION 'Invalid ad_8h_engagement_windows cursor JSON: expected keys e, a, and c'
                        USING ERRCODE = '22P02';
                END IF;
            ELSE
                v_cursor_email := NULL;
                v_cursor_uuid := NULL;
                v_cursor_channel := NULL;
            END IF;

            WITH batch AS MATERIALIZED (
                SELECT t.user_email, t.ad_id, t.channel
                FROM public.ad_8h_engagement_windows t
                WHERE t.user_id IS NULL
                  AND t.user_email IS NOT NULL
                  AND (
                      v_cursor_email IS NULL
                      OR (t.user_email, t.ad_id, t.channel) > (v_cursor_email, v_cursor_uuid, v_cursor_channel)
                  )
                ORDER BY t.user_email ASC, t.ad_id ASC, t.channel ASC
                LIMIT v_batch_size
                FOR UPDATE OF t SKIP LOCKED
            ),
            resolved AS (
                SELECT b.user_email, b.ad_id, b.channel, u.id AS resolved_user_id
                FROM batch b
                INNER JOIN LATERAL (
                    SELECT u.id
                    FROM public.users u
                    WHERE u.email IS NOT NULL
                      AND u.email <> ''
                      AND LOWER(u.email) = LOWER(BTRIM(b.user_email))
                    ORDER BY u.id ASC
                    LIMIT 1
                ) u ON TRUE
                WHERE NULLIF(BTRIM(b.user_email), '') IS NOT NULL
            ),
            upd AS (
                UPDATE public.ad_8h_engagement_windows target
                SET user_id = r.resolved_user_id
                FROM resolved r
                WHERE target.user_email = r.user_email
                  AND target.ad_id = r.ad_id
                  AND target.channel = r.channel
                  AND target.user_id IS NULL
                RETURNING target.ad_id
            )
            SELECT
                (SELECT COUNT(*)::INT FROM batch),
                (
                    SELECT jsonb_build_object('e', b.user_email, 'a', b.ad_id, 'c', b.channel)::TEXT
                    FROM batch b
                    ORDER BY b.user_email DESC, b.ad_id DESC, b.channel DESC
                    LIMIT 1
                ),
                (SELECT COUNT(*)::INT FROM upd)
            INTO v_scanned, v_batch_last_cursor, v_batch_updated;

        ELSIF v_table = 'ad_cta_clicks' THEN
            v_cursor_bigint := CASE WHEN v_cursor IS NOT NULL THEN v_cursor::BIGINT ELSE NULL END;

            WITH batch AS MATERIALIZED (
                SELECT t.id, t.user_email
                FROM public.ad_cta_clicks t
                WHERE t.user_id IS NULL
                  AND t.user_email IS NOT NULL
                  AND (v_cursor_bigint IS NULL OR t.id > v_cursor_bigint)
                ORDER BY t.id ASC
                LIMIT v_batch_size
                FOR UPDATE OF t SKIP LOCKED
            ),
            resolved AS (
                SELECT b.id, u.id AS resolved_user_id
                FROM batch b
                INNER JOIN LATERAL (
                    SELECT u.id
                    FROM public.users u
                    WHERE u.email IS NOT NULL
                      AND u.email <> ''
                      AND LOWER(u.email) = LOWER(BTRIM(b.user_email))
                    ORDER BY u.id ASC
                    LIMIT 1
                ) u ON TRUE
                WHERE NULLIF(BTRIM(b.user_email), '') IS NOT NULL
            ),
            upd AS (
                UPDATE public.ad_cta_clicks target
                SET user_id = r.resolved_user_id
                FROM resolved r
                WHERE target.id = r.id
                  AND target.user_id IS NULL
                RETURNING target.id
            )
            SELECT
                (SELECT COUNT(*)::INT FROM batch),
                (SELECT b.id::TEXT FROM batch b ORDER BY b.id DESC LIMIT 1),
                (SELECT COUNT(*)::INT FROM upd)
            INTO v_scanned, v_batch_last_cursor, v_batch_updated;

        ELSIF v_table = 'payments' THEN
            v_cursor_uuid := CASE WHEN v_cursor IS NOT NULL THEN v_cursor::UUID ELSE NULL END;

            WITH batch AS MATERIALIZED (
                SELECT t.id, t.user_email
                FROM public.payments t
                WHERE t.user_id IS NULL
                  AND t.user_email IS NOT NULL
                  AND (v_cursor_uuid IS NULL OR t.id > v_cursor_uuid)
                ORDER BY t.id ASC
                LIMIT v_batch_size
                FOR UPDATE OF t SKIP LOCKED
            ),
            resolved AS (
                SELECT b.id, u.id AS resolved_user_id
                FROM batch b
                INNER JOIN LATERAL (
                    SELECT u.id
                    FROM public.users u
                    WHERE u.email IS NOT NULL
                      AND u.email <> ''
                      AND LOWER(u.email) = LOWER(BTRIM(b.user_email))
                    ORDER BY u.id ASC
                    LIMIT 1
                ) u ON TRUE
                WHERE NULLIF(BTRIM(b.user_email), '') IS NOT NULL
            ),
            upd AS (
                UPDATE public.payments target
                SET user_id = r.resolved_user_id
                FROM resolved r
                WHERE target.id = r.id
                  AND target.user_id IS NULL
                RETURNING target.id
            )
            SELECT
                (SELECT COUNT(*)::INT FROM batch),
                (SELECT b.id::TEXT FROM batch b ORDER BY b.id DESC LIMIT 1),
                (SELECT COUNT(*)::INT FROM upd)
            INTO v_scanned, v_batch_last_cursor, v_batch_updated;

        ELSIF v_table = 'addsactive' THEN
            v_cursor_uuid := CASE WHEN v_cursor IS NOT NULL THEN v_cursor::UUID ELSE NULL END;

            WITH batch AS MATERIALIZED (
                SELECT t.id, t.user_email
                FROM public.addsactive t
                WHERE t.user_id IS NULL
                  AND t.user_email IS NOT NULL
                  AND (v_cursor_uuid IS NULL OR t.id > v_cursor_uuid)
                ORDER BY t.id ASC
                LIMIT v_batch_size
                FOR UPDATE OF t SKIP LOCKED
            ),
            resolved AS (
                SELECT b.id, u.id AS resolved_user_id
                FROM batch b
                INNER JOIN LATERAL (
                    SELECT u.id
                    FROM public.users u
                    WHERE u.email IS NOT NULL
                      AND u.email <> ''
                      AND LOWER(u.email) = LOWER(BTRIM(b.user_email))
                    ORDER BY u.id ASC
                    LIMIT 1
                ) u ON TRUE
                WHERE NULLIF(BTRIM(b.user_email), '') IS NOT NULL
            ),
            upd AS (
                UPDATE public.addsactive target
                SET user_id = r.resolved_user_id
                FROM resolved r
                WHERE target.id = r.id
                  AND target.user_id IS NULL
                RETURNING target.id
            )
            SELECT
                (SELECT COUNT(*)::INT FROM batch),
                (SELECT b.id::TEXT FROM batch b ORDER BY b.id DESC LIMIT 1),
                (SELECT COUNT(*)::INT FROM upd)
            INTO v_scanned, v_batch_last_cursor, v_batch_updated;

        ELSIF v_table = 'ad_bookmarks' THEN
            v_cursor_uuid := CASE WHEN v_cursor IS NOT NULL THEN v_cursor::UUID ELSE NULL END;

            WITH batch AS MATERIALIZED (
                SELECT t.id, t.user_email
                FROM public.ad_bookmarks t
                WHERE t.user_id IS NULL
                  AND t.user_email IS NOT NULL
                  AND (v_cursor_uuid IS NULL OR t.id > v_cursor_uuid)
                ORDER BY t.id ASC
                LIMIT v_batch_size
                FOR UPDATE OF t SKIP LOCKED
            ),
            resolved AS (
                SELECT b.id, u.id AS resolved_user_id
                FROM batch b
                INNER JOIN LATERAL (
                    SELECT u.id
                    FROM public.users u
                    WHERE u.email IS NOT NULL
                      AND u.email <> ''
                      AND LOWER(u.email) = LOWER(BTRIM(b.user_email))
                    ORDER BY u.id ASC
                    LIMIT 1
                ) u ON TRUE
                WHERE NULLIF(BTRIM(b.user_email), '') IS NOT NULL
            ),
            upd AS (
                UPDATE public.ad_bookmarks target
                SET user_id = r.resolved_user_id
                FROM resolved r
                WHERE target.id = r.id
                  AND target.user_id IS NULL
                RETURNING target.id
            )
            SELECT
                (SELECT COUNT(*)::INT FROM batch),
                (SELECT b.id::TEXT FROM batch b ORDER BY b.id DESC LIMIT 1),
                (SELECT COUNT(*)::INT FROM upd)
            INTO v_scanned, v_batch_last_cursor, v_batch_updated;

        ELSIF v_table = 'notifications' THEN
            v_cursor_uuid := CASE WHEN v_cursor IS NOT NULL THEN v_cursor::UUID ELSE NULL END;

            WITH batch AS MATERIALIZED (
                SELECT t.id, t.user_email
                FROM public.notifications t
                WHERE t.user_id IS NULL
                  AND t.user_email IS NOT NULL
                  AND (v_cursor_uuid IS NULL OR t.id > v_cursor_uuid)
                ORDER BY t.id ASC
                LIMIT v_batch_size
                FOR UPDATE OF t SKIP LOCKED
            ),
            resolved AS (
                SELECT b.id, u.id AS resolved_user_id
                FROM batch b
                INNER JOIN LATERAL (
                    SELECT u.id
                    FROM public.users u
                    WHERE u.email IS NOT NULL
                      AND u.email <> ''
                      AND LOWER(u.email) = LOWER(BTRIM(b.user_email))
                    ORDER BY u.id ASC
                    LIMIT 1
                ) u ON TRUE
                WHERE NULLIF(BTRIM(b.user_email), '') IS NOT NULL
            ),
            upd AS (
                UPDATE public.notifications target
                SET user_id = r.resolved_user_id
                FROM resolved r
                WHERE target.id = r.id
                  AND target.user_id IS NULL
                RETURNING target.id
            )
            SELECT
                (SELECT COUNT(*)::INT FROM batch),
                (SELECT b.id::TEXT FROM batch b ORDER BY b.id DESC LIMIT 1),
                (SELECT COUNT(*)::INT FROM upd)
            INTO v_scanned, v_batch_last_cursor, v_batch_updated;
        END IF;

        v_batches_run := v_batches_run + 1;
        v_total_scanned := v_total_scanned + v_scanned;
        v_total_updated := v_total_updated + v_batch_updated;

        IF v_scanned = 0 THEN
            v_has_more := FALSE;
            EXIT;
        END IF;

        v_cursor := v_batch_last_cursor;

        IF v_scanned < v_batch_size THEN
            v_has_more := FALSE;
            EXIT;
        END IF;

        IF v_batch_num = v_max_batches THEN
            v_has_more := TRUE;
        END IF;
    END LOOP;

    -- Bounded partial-index hint (capped at 10001; never scans whole table).
    -- Measures remaining unlocked/pending NULL user_id rows with non-null user_email
    -- (includes any orphans still ahead of/behind cursor — check audit RPC for exact orphan count).
    IF v_table = 'ad_impressions' THEN
        SELECT COUNT(*)::INT INTO v_remaining_hint
        FROM (
            SELECT 1 FROM public.ad_impressions t
            WHERE t.user_id IS NULL AND t.user_email IS NOT NULL AND t.ad_id IS NOT NULL
            LIMIT 10001
        ) s;
        IF NOT v_stopped_early AND v_has_more THEN
            v_cursor_json := v_cursor::JSONB;
            SELECT EXISTS (
                SELECT 1 FROM public.ad_impressions t
                WHERE t.user_id IS NULL AND t.user_email IS NOT NULL AND t.ad_id IS NOT NULL
                  AND (t.user_email, t.ad_id) > (v_cursor_json->>'e', (v_cursor_json->>'a')::UUID)
            ) INTO v_has_more;
        END IF;
    ELSIF v_table = 'ad_8h_engagement_windows' THEN
        SELECT COUNT(*)::INT INTO v_remaining_hint
        FROM (
            SELECT 1 FROM public.ad_8h_engagement_windows t
            WHERE t.user_id IS NULL AND t.user_email IS NOT NULL
            LIMIT 10001
        ) s;
        IF NOT v_stopped_early AND v_has_more THEN
            v_cursor_json := v_cursor::JSONB;
            SELECT EXISTS (
                SELECT 1 FROM public.ad_8h_engagement_windows t
                WHERE t.user_id IS NULL AND t.user_email IS NOT NULL
                  AND (t.user_email, t.ad_id, t.channel) > (
                      v_cursor_json->>'e',
                      (v_cursor_json->>'a')::UUID,
                      v_cursor_json->>'c'
                  )
            ) INTO v_has_more;
        END IF;
    ELSIF v_table = 'ad_cta_clicks' THEN
        SELECT COUNT(*)::INT INTO v_remaining_hint
        FROM (
            SELECT 1 FROM public.ad_cta_clicks t
            WHERE t.user_id IS NULL AND t.user_email IS NOT NULL
            LIMIT 10001
        ) s;
        IF NOT v_stopped_early AND v_has_more THEN
            SELECT EXISTS (
                SELECT 1 FROM public.ad_cta_clicks t
                WHERE t.user_id IS NULL AND t.user_email IS NOT NULL
                  AND t.id > v_cursor::BIGINT
            ) INTO v_has_more;
        END IF;
    ELSIF v_table = 'payments' THEN
        SELECT COUNT(*)::INT INTO v_remaining_hint
        FROM (
            SELECT 1 FROM public.payments t
            WHERE t.user_id IS NULL AND t.user_email IS NOT NULL
            LIMIT 10001
        ) s;
        IF NOT v_stopped_early AND v_has_more THEN
            SELECT EXISTS (
                SELECT 1 FROM public.payments t
                WHERE t.user_id IS NULL AND t.user_email IS NOT NULL
                  AND t.id > v_cursor::UUID
            ) INTO v_has_more;
        END IF;
    ELSIF v_table = 'addsactive' THEN
        SELECT COUNT(*)::INT INTO v_remaining_hint
        FROM (
            SELECT 1 FROM public.addsactive t
            WHERE t.user_id IS NULL AND t.user_email IS NOT NULL
            LIMIT 10001
        ) s;
        IF NOT v_stopped_early AND v_has_more THEN
            SELECT EXISTS (
                SELECT 1 FROM public.addsactive t
                WHERE t.user_id IS NULL AND t.user_email IS NOT NULL
                  AND t.id > v_cursor::UUID
            ) INTO v_has_more;
        END IF;
    ELSIF v_table = 'ad_bookmarks' THEN
        SELECT COUNT(*)::INT INTO v_remaining_hint
        FROM (
            SELECT 1 FROM public.ad_bookmarks t
            WHERE t.user_id IS NULL AND t.user_email IS NOT NULL
            LIMIT 10001
        ) s;
        IF NOT v_stopped_early AND v_has_more THEN
            SELECT EXISTS (
                SELECT 1 FROM public.ad_bookmarks t
                WHERE t.user_id IS NULL AND t.user_email IS NOT NULL
                  AND t.id > v_cursor::UUID
            ) INTO v_has_more;
        END IF;
    ELSIF v_table = 'notifications' THEN
        SELECT COUNT(*)::INT INTO v_remaining_hint
        FROM (
            SELECT 1 FROM public.notifications t
            WHERE t.user_id IS NULL AND t.user_email IS NOT NULL
            LIMIT 10001
        ) s;
        IF NOT v_stopped_early AND v_has_more THEN
            SELECT EXISTS (
                SELECT 1 FROM public.notifications t
                WHERE t.user_id IS NULL AND t.user_email IS NOT NULL
                  AND t.id > v_cursor::UUID
            ) INTO v_has_more;
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'table', v_table,
        'updated', v_total_updated,
        'scanned', v_total_scanned,
        'batches_run', v_batches_run,
        'remaining_resolvable_hint', v_remaining_hint,
        'next_cursor', v_cursor,
        'stopped_early', v_stopped_early,
        'has_more', v_has_more
    );
END;
$$;

REVOKE ALL ON FUNCTION public.backfill_hot_table_user_ids_batch(TEXT, INT, INT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.backfill_hot_table_user_ids_batch(TEXT, INT, INT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Operator-only read-only audit / parity check RPC
--    NOTE: Computes exact counts per table inside statement_timeout = '30s'.
--          For very large (50M+ row) tables, run against a read replica or use
--          the sampled/keyset queries documented in
--          supabase/maintenance/user_id_uuid_migration_runbook.md.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.audit_user_id_backfill_status()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '30s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_tbl TEXT;
    v_tables JSONB := '{}'::JSONB;
    v_total BIGINT;
    v_null_uid BIGINT;
    v_orphan BIGINT;
    v_mismatch BIGINT;
    v_est_rows BIGINT;
BEGIN
    FOREACH v_tbl IN ARRAY ARRAY[
        'ad_impressions',
        'payments',
        'addsactive',
        'ad_bookmarks',
        'ad_cta_clicks',
        'ad_8h_engagement_windows',
        'notifications'
    ] LOOP
        IF to_regclass('public.' || v_tbl) IS NULL THEN
            v_tables := v_tables || jsonb_build_object(
                v_tbl,
                jsonb_build_object(
                    'exists', false,
                    'total_rows', 0,
                    'null_user_id_rows', 0,
                    'orphan_email_rows', 0,
                    'mismatch_rows', 0
                )
            );
            CONTINUE;
        END IF;

        SELECT GREATEST(c.reltuples::BIGINT, 0)
          INTO v_est_rows
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = v_tbl;

        -- Uses DISTINCT ON (LOWER(u.email)) + explicit partial-index predicate so:
        --   1. Row cardinality is strictly 1:1 even if a legacy DB has duplicate LOWER(email).
        --   2. Partial `idx_users_lower_email` predicate (email IS NOT NULL AND email <> '') matches.
        --   3. Blank/whitespace user_email values are excluded from orphan_email_rows/mismatch_rows
        --      to stay consistent with sync_row_user_id_from_email().
        EXECUTE format(
            'SELECT
                COUNT(*)::BIGINT,
                COUNT(*) FILTER (WHERE t.user_id IS NULL)::BIGINT,
                COUNT(*) FILTER (
                    WHERE t.user_id IS NULL
                      AND NULLIF(BTRIM(t.user_email), '''') IS NOT NULL
                      AND u.id IS NULL
                )::BIGINT,
                COUNT(*) FILTER (
                    WHERE t.user_id IS NOT NULL
                      AND NULLIF(BTRIM(t.user_email), '''') IS NOT NULL
                      AND u.id IS DISTINCT FROM t.user_id
                )::BIGINT
             FROM public.%I t
             LEFT JOIN (
                 SELECT DISTINCT ON (LOWER(u.email))
                     LOWER(u.email) AS norm_email,
                     u.id
                 FROM public.users u
                 WHERE u.email IS NOT NULL
                   AND u.email <> ''''
                 ORDER BY LOWER(u.email), u.id ASC
             ) u
               ON u.norm_email = NULLIF(LOWER(BTRIM(t.user_email)), '''')',
            v_tbl
        )
        INTO v_total, v_null_uid, v_orphan, v_mismatch;

        v_tables := v_tables || jsonb_build_object(
            v_tbl,
            jsonb_build_object(
                'exists', true,
                'estimated_rows', v_est_rows,
                'total_rows', v_total,
                'null_user_id_rows', v_null_uid,
                'orphan_email_rows', v_orphan,
                'mismatch_rows', v_mismatch
            )
        );
    END LOOP;

    RETURN jsonb_build_object(
        'checked_at', NOW(),
        'tables', v_tables
    );
END;
$$;

REVOKE ALL ON FUNCTION public.audit_user_id_backfill_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.audit_user_id_backfill_status() TO service_role;

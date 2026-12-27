-- ==============================================================================
-- Migration: 20261225020000_fix_archive_completed_ad_dynamic_cols_rec3.sql
-- Purpose (Recommendation #3 / P0 #3):
--   1. Ensure `public.completed_ads` and `public.addscompleted` contain full
--      schema parity with `public.addsactive` (all ~22 previously-dropped
--      columns plus full targeting, schedule, rollover, bookmark, pitch, poll,
--      click, sponsor, and AI-disclosure metadata).
--      Note: `action_read_more` does not exist on `public.addsactive` (it is
--      only a UI key / column on `successful_ads`, `unsuccessful_ads`, and
--      `archived_ads`), so it is NOT fabricated onto `addsactive` or
--      `completed_ads`; dynamic intersection copies it automatically if an
--      environment adds it to both tables.
--   2. Rewrite `public.archive_completed_ad(UUID)` using dynamic
--      `information_schema.columns` intersection (matching `is_generated =
--      'NEVER'`) across BOTH `public.completed_ads` and `public.addscompleted`:
--        - Maps `addsactive.ad_media` -> `ad_media_url` (preferring non-empty
--          `ad_media`, falling back to `ad_media_url`), guarded by schema
--          introspection so it never references a missing column.
--        - Guarantees `completed_at` is populated on first INSERT (not only
--          on ON CONFLICT), preventing NULL `completed_at` when cancelling a
--          running campaign.
--        - Preserves Rec #1 boost & bid invariants (`total_cost` stays base
--          funded budget; `is_boosted`, `boosted_amount`, `boosted_at`,
--          `is_bidded`, `bid_price` preserved with OR/GREATEST/COALESCE).
--        - Preserves all ON CONFLICT (id) DO UPDATE monotonicity/coalescing
--          guards (`GREATEST` on counters/boost/bid, `OR` on booleans,
--          `mutual_targets`, `poll_options`, `poll_vote_counts` guarded by
--          `poll_total_votes` presence, `post_style`, `is_admin_post`, etc.).
--        - RESTORES `DELETE FROM public.bidded_ads` and
--          `DELETE FROM public.addsactive` (which Rec #1's migration
--          20261224000000 accidentally omitted!).
--        - Restores strict `SECURITY DEFINER`, `SET search_path = public, pg_temp`,
--          `statement_timeout = '10s'`, `lock_timeout = '2s'`, and
--          `REVOKE ALL ... FROM PUBLIC, anon, authenticated` /
--          `GRANT EXECUTE ... TO service_role`.
--   3. Fix legacy `public.archive_exhausted_ad_fn()` (from 008) so it no
--      longer executes `INSERT ... SELECT NEW.*` inside a swallowed
--      `EXCEPTION WHEN OTHERS THEN NULL` before deleting from `addsactive`.
--      It now checks `is_admin_post` and delegates cleanly to
--      `public.archive_completed_ad(NEW.id)`.
--
--   DEPLOY ORDER: Safe forward migration; idempotent and metadata-only DDL on
--   PostgreSQL 11+.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ------------------------------------------------------------------------------
-- 1. Schema parity: ensure completed_ads & addscompleted have all addsactive
--    archival columns (constant defaults -> instant metadata-only DDL on PG 11+)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_tbl TEXT;
BEGIN
    FOREACH v_tbl IN ARRAY ARRAY['completed_ads', 'addscompleted'] LOOP
        IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
            EXECUTE format($ddl$
                ALTER TABLE public.%I
                    ADD COLUMN IF NOT EXISTS ad_type TEXT,
                    ADD COLUMN IF NOT EXISTS email TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS user_id UUID DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS user_email TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS user_email_hash TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS ad_media_url TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS ad_media_type TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS hls_url TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS admin_statement TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS is_paused BOOLEAN DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS is_admin_post BOOLEAN NOT NULL DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS is_ai_content BOOLEAN DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS targeting_all BOOLEAN DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS province TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS employment_status TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS target_behavior_segments TEXT[] DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS target_user_emails TEXT[] DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS is_boosted BOOLEAN DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS boosted_amount NUMERIC DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS boosted_at TIMESTAMPTZ DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS is_bidded BOOLEAN DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS bid_price NUMERIC DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS campaign_days INTEGER DEFAULT 1,
                    ADD COLUMN IF NOT EXISTS user_frequency_cap INTEGER DEFAULT 1,
                    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS scheduled_start_at TIMESTAMPTZ DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS scheduled_end_at TIMESTAMPTZ DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS daily_impression_cap INTEGER DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS daily_impression_count INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS last_reset_date DATE DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS rollover_balance NUMERIC DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS is_rollover BOOLEAN NOT NULL DEFAULT FALSE,
                    ADD COLUMN IF NOT EXISTS rollover_started_at TIMESTAMPTZ DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS rollover_notified_at TIMESTAMPTZ DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS broadening_stage SMALLINT NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS rollover_tier TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS allow_bookmark BOOLEAN NOT NULL DEFAULT TRUE,
                    ADD COLUMN IF NOT EXISTS bookmark_count INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS last_bookmark_message TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS last_bookmark_message_at TIMESTAMPTZ DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS bookmark_moderation_notice JSONB DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS pitch_request_count INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS pending_pitch_count INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS display_mutual_button BOOLEAN DEFAULT TRUE,
                    ADD COLUMN IF NOT EXISTS mutual_targets TEXT[] DEFAULT '{}'::TEXT[],
                    ADD COLUMN IF NOT EXISTS mutual_impression_count INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS mutual_adds_count INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS fraud_intercepted_count BIGINT NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS action_ios TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS action_android TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS action_watch_now TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS product_name TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS product_price NUMERIC(12, 2) DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS product_cta_type TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS product_cta_link TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS clicks_phone INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS clicks_whatsapp INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS clicks_website INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS clicks_email INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS clicks_product_cta INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS clicks_ios INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS clicks_android INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS clicks_watch_now INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS clicks_read_more INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS clicks_poll INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS poll_question TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS poll_options JSONB DEFAULT '[]'::JSONB,
                    ADD COLUMN IF NOT EXISTS poll_vote_counts JSONB DEFAULT '[]'::JSONB,
                    ADD COLUMN IF NOT EXISTS poll_total_votes INTEGER NOT NULL DEFAULT 0,
                    ADD COLUMN IF NOT EXISTS post_style TEXT NOT NULL DEFAULT 'standard',
                    ADD COLUMN IF NOT EXISTS custom_brand_name TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS custom_logo_url TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS custom_sponsor_name TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS custom_sponsor_handle TEXT DEFAULT NULL,
                    ADD COLUMN IF NOT EXISTS custom_sponsor_logo TEXT DEFAULT NULL
            $ddl$, v_tbl);
        END IF;
    END LOOP;
END;
$$;

-- ------------------------------------------------------------------------------
-- 2. Dynamic, schema-introspected public.archive_completed_ad(UUID)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.archive_completed_ad(p_ad_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_target_table TEXT;
    v_src_has_ad_media BOOLEAN := FALSE;
    v_src_has_ad_media_url BOOLEAN := FALSE;
    v_src_has_boosted_amount BOOLEAN := FALSE;
    v_tgt_has_poll_total_votes BOOLEAN := FALSE;
    v_src_has_poll_total_votes BOOLEAN := FALSE;
    v_tgt_has_id BOOLEAN := FALSE;
    v_col RECORD;
    v_insert_cols TEXT;
    v_select_exprs TEXT;
    v_update_sets TEXT;
    v_select_expr TEXT;
    v_update_expr TEXT;
    v_sql TEXT;
BEGIN
    IF p_ad_id IS NULL OR to_regclass('public.addsactive') IS NULL THEN
        RETURN;
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'ad_media'
    ) INTO v_src_has_ad_media;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'ad_media_url'
    ) INTO v_src_has_ad_media_url;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'boosted_amount'
    ) INTO v_src_has_boosted_amount;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'poll_total_votes'
    ) INTO v_src_has_poll_total_votes;

    FOREACH v_target_table IN ARRAY ARRAY['completed_ads', 'addscompleted'] LOOP
        IF to_regclass('public.' || v_target_table) IS NULL THEN
            CONTINUE;
        END IF;

        v_insert_cols := NULL;
        v_select_exprs := NULL;
        v_update_sets := NULL;
        v_tgt_has_id := FALSE;
        v_tgt_has_poll_total_votes := FALSE;

        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = v_target_table AND column_name = 'id'
        ) INTO v_tgt_has_id;

        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = v_target_table AND column_name = 'poll_total_votes'
        ) INTO v_tgt_has_poll_total_votes;

        FOR v_col IN
            SELECT
                c_tgt.column_name,
                c_src.column_name AS src_column_name
            FROM information_schema.columns c_tgt
            LEFT JOIN information_schema.columns c_src
              ON c_src.table_schema = c_tgt.table_schema
             AND c_src.table_name = 'addsactive'
             AND c_src.column_name = c_tgt.column_name
            WHERE c_tgt.table_schema = 'public'
              AND c_tgt.table_name = v_target_table
              AND COALESCE(c_tgt.is_generated, 'NEVER') = 'NEVER'
              AND (
                    c_src.column_name IS NOT NULL
                    OR (c_tgt.column_name = 'ad_media_url' AND (v_src_has_ad_media OR v_src_has_ad_media_url))
                    OR c_tgt.column_name = 'completed_at'
              )
            ORDER BY c_tgt.ordinal_position
        LOOP
            -- 1. Build SELECT expression for this column
            v_select_expr := NULL;
            IF v_col.column_name = 'ad_media_url' THEN
                IF v_src_has_ad_media AND v_src_has_ad_media_url THEN
                    v_select_expr := 'COALESCE(NULLIF(BTRIM(src.ad_media), ''''), NULLIF(BTRIM(src.ad_media_url), ''''))';
                ELSIF v_src_has_ad_media THEN
                    v_select_expr := 'src.ad_media';
                ELSE
                    v_select_expr := 'src.ad_media_url';
                END IF;
            ELSIF v_col.column_name = 'completed_at' THEN
                IF v_col.src_column_name IS NOT NULL THEN
                    v_select_expr := 'COALESCE(src.completed_at, timezone(''utc''::text, now()))';
                ELSE
                    v_select_expr := 'timezone(''utc''::text, now())';
                END IF;
            ELSIF v_col.column_name = 'is_boosted' THEN
                IF v_src_has_boosted_amount THEN
                    v_select_expr := '(COALESCE(src.is_boosted, FALSE) OR COALESCE(src.boosted_amount, 0) > 0)';
                ELSE
                    v_select_expr := 'COALESCE(src.is_boosted, FALSE)';
                END IF;
            ELSIF v_col.column_name IN (
                'is_bidded', 'is_admin_post', 'is_ai_content', 'is_rollover'
            ) THEN
                v_select_expr := format('COALESCE(src.%I, FALSE)', v_col.src_column_name);
            ELSIF v_col.column_name IN ('allow_bookmark', 'display_mutual_button') THEN
                v_select_expr := format('COALESCE(src.%I, TRUE)', v_col.src_column_name);
            ELSIF v_col.column_name IN (
                'boosted_amount', 'impression_count', 'mutual_impression_count',
                'mutual_adds_count', 'fraud_intercepted_count', 'bookmark_count',
                'pitch_request_count', 'pending_pitch_count',
                'clicks_phone', 'clicks_whatsapp', 'clicks_website', 'clicks_email',
                'clicks_product_cta', 'clicks_ios', 'clicks_android',
                'clicks_watch_now', 'clicks_read_more', 'clicks_poll',
                'poll_total_votes', 'daily_impression_count', 'rollover_balance',
                'broadening_stage'
            ) THEN
                v_select_expr := format('COALESCE(src.%I, 0)', v_col.src_column_name);
            ELSIF v_col.column_name = 'mutual_targets' THEN
                v_select_expr := 'COALESCE(src.mutual_targets, ''{}''::TEXT[])';
            ELSIF v_col.column_name IN ('poll_options', 'poll_vote_counts') THEN
                v_select_expr := format('COALESCE(src.%I, ''[]''::JSONB)', v_col.src_column_name);
            ELSIF v_col.column_name = 'post_style' THEN
                v_select_expr := 'COALESCE(src.post_style, ''standard'')';
            ELSIF v_col.column_name = 'ad_type' THEN
                v_select_expr := 'COALESCE(src.ad_type, ''Standard'')';
            ELSE
                v_select_expr := format('src.%I', v_col.src_column_name);
            END IF;

            v_insert_cols := CASE
                WHEN v_insert_cols IS NULL THEN quote_ident(v_col.column_name)
                ELSE v_insert_cols || ', ' || quote_ident(v_col.column_name)
            END;
            v_select_exprs := CASE
                WHEN v_select_exprs IS NULL THEN v_select_expr
                ELSE v_select_exprs || ', ' || v_select_expr
            END;

            -- 2. Build ON CONFLICT (id) DO UPDATE expression (skip PK `id`)
            IF v_col.column_name = 'id' THEN
                CONTINUE;
            END IF;

            IF v_col.column_name = 'completed_at' THEN
                v_update_expr := 'completed_at = COALESCE(EXCLUDED.completed_at, timezone(''utc''::text, now()))';
            ELSIF v_col.column_name = 'created_at' THEN
                v_update_expr := format(
                    'created_at = COALESCE(public.%I.created_at, EXCLUDED.created_at)',
                    v_target_table
                );
            ELSIF v_col.column_name IN ('is_boosted', 'is_bidded', 'is_rollover', 'is_ai_content') THEN
                v_update_expr := format(
                    '%I = COALESCE(public.%I.%I, FALSE) OR COALESCE(EXCLUDED.%I, FALSE)',
                    v_col.column_name, v_target_table, v_col.column_name, v_col.column_name
                );
            ELSIF v_col.column_name IN (
                'boosted_amount', 'bid_price',
                'impression_count', 'mutual_impression_count', 'mutual_adds_count',
                'fraud_intercepted_count', 'bookmark_count',
                'pitch_request_count', 'pending_pitch_count',
                'clicks_phone', 'clicks_whatsapp', 'clicks_website', 'clicks_email',
                'clicks_product_cta', 'clicks_ios', 'clicks_android',
                'clicks_watch_now', 'clicks_read_more', 'clicks_poll',
                'poll_total_votes', 'daily_impression_count', 'rollover_balance',
                'broadening_stage'
            ) THEN
                v_update_expr := format(
                    '%I = GREATEST(COALESCE(public.%I.%I, 0), COALESCE(EXCLUDED.%I, 0))',
                    v_col.column_name, v_target_table, v_col.column_name, v_col.column_name
                );
            ELSIF v_col.column_name = 'mutual_targets' THEN
                v_update_expr := format(
                    'mutual_targets = CASE WHEN COALESCE(array_length(EXCLUDED.mutual_targets, 1), 0) > 0 THEN EXCLUDED.mutual_targets ELSE COALESCE(public.%I.mutual_targets, ''{}''::TEXT[]) END',
                    v_target_table
                );
            ELSIF v_col.column_name = 'poll_options' THEN
                v_update_expr := format(
                    'poll_options = CASE WHEN jsonb_typeof(EXCLUDED.poll_options) = ''array'' AND jsonb_array_length(EXCLUDED.poll_options) > 0 THEN EXCLUDED.poll_options ELSE public.%I.poll_options END',
                    v_target_table
                );
            ELSIF v_col.column_name = 'poll_vote_counts' THEN
                IF v_tgt_has_poll_total_votes AND v_src_has_poll_total_votes THEN
                    v_update_expr := format(
                        'poll_vote_counts = CASE WHEN COALESCE(EXCLUDED.poll_total_votes, 0) >= COALESCE(public.%I.poll_total_votes, 0) THEN EXCLUDED.poll_vote_counts ELSE public.%I.poll_vote_counts END',
                        v_target_table, v_target_table
                    );
                ELSE
                    v_update_expr := format(
                        'poll_vote_counts = COALESCE(EXCLUDED.poll_vote_counts, public.%I.poll_vote_counts)',
                        v_target_table
                    );
                END IF;
            ELSIF v_col.column_name = 'post_style' THEN
                v_update_expr := format(
                    'post_style = COALESCE(EXCLUDED.post_style, public.%I.post_style, ''standard'')',
                    v_target_table
                );
            ELSIF v_col.column_name = 'is_admin_post' THEN
                v_update_expr := format(
                    'is_admin_post = COALESCE(EXCLUDED.is_admin_post, public.%I.is_admin_post, FALSE)',
                    v_target_table
                );
            ELSIF v_col.column_name IN ('allow_bookmark', 'display_mutual_button') THEN
                v_update_expr := format(
                    '%I = COALESCE(EXCLUDED.%I, public.%I.%I, TRUE)',
                    v_col.column_name, v_col.column_name, v_target_table, v_col.column_name
                );
            ELSIF v_col.column_name IN ('ad_media_url', 'ad_media') THEN
                v_update_expr := format(
                    '%I = COALESCE(NULLIF(BTRIM(EXCLUDED.%I), ''''), public.%I.%I)',
                    v_col.column_name, v_col.column_name, v_target_table, v_col.column_name
                );
            ELSIF v_col.column_name = 'last_reset_date' THEN
                v_update_expr := format(
                    'last_reset_date = GREATEST(public.%I.last_reset_date, EXCLUDED.last_reset_date)',
                    v_target_table
                );
            ELSE
                v_update_expr := format(
                    '%I = COALESCE(EXCLUDED.%I, public.%I.%I)',
                    v_col.column_name, v_col.column_name, v_target_table, v_col.column_name
                );
            END IF;

            v_update_sets := CASE
                WHEN v_update_sets IS NULL THEN v_update_expr
                ELSE v_update_sets || ', ' || v_update_expr
            END;
        END LOOP;

        IF v_insert_cols IS NOT NULL AND v_insert_cols <> '' AND v_tgt_has_id THEN
            IF v_update_sets IS NOT NULL AND v_update_sets <> '' THEN
                v_sql := format(
                    'INSERT INTO public.%I (%s) SELECT %s FROM public.addsactive src WHERE src.id = $1 ON CONFLICT (id) DO UPDATE SET %s',
                    v_target_table, v_insert_cols, v_select_exprs, v_update_sets
                );
            ELSE
                v_sql := format(
                    'INSERT INTO public.%I (%s) SELECT %s FROM public.addsactive src WHERE src.id = $1 ON CONFLICT (id) DO NOTHING',
                    v_target_table, v_insert_cols, v_select_exprs
                );
            END IF;

            EXECUTE v_sql USING p_ad_id;
        END IF;
    END LOOP;

    -- Restore cleanup regressed by 20261224000000 (Rec #1)
    IF to_regclass('public.bidded_ads') IS NOT NULL THEN
        DELETE FROM public.bidded_ads WHERE ad_id = p_ad_id;
    END IF;

    DELETE FROM public.addsactive WHERE id = p_ad_id;
END;
$$;

REVOKE ALL ON FUNCTION public.archive_completed_ad(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.archive_completed_ad(UUID) TO service_role;

-- ------------------------------------------------------------------------------
-- 3. Replace legacy trigger function from 008 (silent data-loss hazard):
--    Previously ran `INSERT INTO completed_ads SELECT NEW.*` inside a swallowed
--    `EXCEPTION WHEN OTHERS THEN NULL` and then deleted from `addsactive` without
--    checking `is_admin_post`. Delegate cleanly to `public.archive_completed_ad`.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.archive_exhausted_ad_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
BEGIN
    IF NEW.completed_at IS NOT NULL
       OR (
            NOT COALESCE(NEW.is_admin_post, FALSE)
            AND COALESCE(NEW.impressions, 0) > 0
            AND COALESCE(NEW.impression_count, 0) >= NEW.impressions
       ) THEN
        PERFORM public.archive_completed_ad(NEW.id);
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.archive_exhausted_ad_fn() FROM PUBLIC, anon, authenticated;

COMMIT;

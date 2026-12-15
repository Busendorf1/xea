-- =============================================================================
-- DISCONTINUE ALL EXISTING ADS & HIGHLIGHTS (fresh start for Kora LIVE)
-- -----------------------------------------------------------------------------
-- Run in the Supabase SQL editor AFTER reset_money_for_kora_live.sql.
--
-- Removes every pending + running ad and highlight (and, by default, the
-- completed/archived ad history), plus all their engagement rows
-- (impressions, clicks, bookmarks, poll votes, bids, reports...).
-- Everything removed is copied into schema `kora_test_backup` first.
--
-- NO refunds are made: these were funded with test money.
-- One single DO block = atomic (all or nothing). Missing tables are skipped.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS kora_test_backup;
REVOKE ALL ON SCHEMA kora_test_backup FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  -- ---------------- SETTINGS: change these if needed ----------------
  keep_admin_posts        BOOLEAN := true;  -- true = keep platform/admin posts running
  clear_completed_history BOOLEAN := true;  -- true = also remove completed/archived test ads
  -- ------------------------------------------------------------------
  r        RECORD;
  v_where  TEXT;
  n        BIGINT;
  v_total  BIGINT;
BEGIN
  DROP TABLE IF EXISTS pg_temp._ids;
  CREATE TEMP TABLE _ids (id TEXT PRIMARY KEY);

  -- 1. Collect campaign ids ---------------------------------------------------
  FOR r IN
    SELECT * FROM (VALUES
      ('adds', 'id', false), ('addsactive', 'id', false),
      ('news', 'id', false), ('newsactive', 'id', false),
      ('completed_ads', 'id', true), ('addscompleted', 'id', true),
      ('successful_ads', 'source_ad_id', true), ('unsuccessful_ads', 'source_ad_id', true),
      ('archived_ads', 'source_ad_id', true)
    ) AS t(tbl, col, is_history)
  LOOP
    CONTINUE WHEN r.is_history AND NOT clear_completed_history;
    CONTINUE WHEN to_regclass('public.' || r.tbl) IS NULL;
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM information_schema.columns
                              WHERE table_schema = 'public' AND table_name = r.tbl AND column_name = r.col);
    v_where := 'true';
    IF keep_admin_posts AND EXISTS (SELECT 1 FROM information_schema.columns
                                    WHERE table_schema = 'public' AND table_name = r.tbl AND column_name = 'is_admin_post') THEN
      v_where := 'COALESCE(is_admin_post, false) = false';
    END IF;
    EXECUTE format('INSERT INTO _ids SELECT DISTINCT %I::text FROM public.%I WHERE %I IS NOT NULL AND %s ON CONFLICT DO NOTHING',
                   r.col, r.tbl, r.col, v_where);
  END LOOP;

  SELECT COUNT(*) INTO v_total FROM _ids;
  RAISE NOTICE 'campaigns to discontinue: %', v_total;

  -- 2 + 3. Back up and delete child rows, then the campaigns themselves --------
  FOR r IN
    SELECT * FROM (VALUES
      ('bidded_ads', 'ad_id', false), ('bidded_highlights', 'highlight_id', false),
      ('ad_impressions', 'ad_id', false), ('ad_impression_shards', 'ad_id', false),
      ('ad_cta_clicks', 'ad_id', false), ('ad_poll_votes', 'ad_id', false),
      ('ad_8h_engagement_windows', 'ad_id', false), ('ad_bookmarks', 'ad_id', false),
      ('ad_bookmark_latest', 'ad_id', false), ('ad_bookmark_messages', 'ad_id', false),
      ('ad_reports', 'ad_id', false), ('blocked_ads', 'ad_id', false),
      ('completed_ads_ratings', 'ad_id', false),
      ('adds', 'id', false), ('addsactive', 'id', false),
      ('news', 'id', false), ('newsactive', 'id', false),
      ('completed_ads', 'id', true), ('addscompleted', 'id', true),
      ('successful_ads', 'source_ad_id', true), ('unsuccessful_ads', 'source_ad_id', true),
      ('archived_ads', 'source_ad_id', true)
    ) AS t(tbl, col, is_history)
  LOOP
    CONTINUE WHEN r.is_history AND NOT clear_completed_history;
    IF to_regclass('public.' || r.tbl) IS NULL
       OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                      WHERE table_schema = 'public' AND table_name = r.tbl AND column_name = r.col) THEN
      RAISE NOTICE 'skip %.% (not found)', r.tbl, r.col;
      CONTINUE;
    END IF;

    EXECUTE format('DROP TABLE IF EXISTS kora_test_backup.%I', 'ads_' || r.tbl);
    EXECUTE format('CREATE TABLE kora_test_backup.%I AS SELECT * FROM public.%I WHERE %I::text IN (SELECT id FROM _ids)',
                   'ads_' || r.tbl, r.tbl, r.col);
    EXECUTE format('DELETE FROM public.%I WHERE %I::text IN (SELECT id FROM _ids)', r.tbl, r.col);
    GET DIAGNOSTICS n = ROW_COUNT;
    RAISE NOTICE '%: % row(s) deleted', r.tbl, n;
  END LOOP;

  -- Stop the admin Recovery screen from restoring test ads ---------------------
  IF to_regclass('public.recovery_trash') IS NOT NULL THEN
    DELETE FROM public.recovery_trash
     WHERE restored_at IS NULL
       AND source_table IN ('adds', 'addsactive', 'news', 'newsactive', 'completed_ads', 'addscompleted');
    GET DIAGNOSTICS n = ROW_COUNT;
    RAISE NOTICE 'recovery_trash: % row(s) removed', n;
  END IF;

  -- 4. Rebuild admin rollups (non-fatal; that function is broken in this DB) ---
  IF to_regprocedure('public.refresh_admin_market_rollups()') IS NOT NULL THEN
    BEGIN
      PERFORM public.refresh_admin_market_rollups();
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'rollup refresh skipped: %', SQLERRM;
    END;
  END IF;

  DROP TABLE IF EXISTS pg_temp._ids;
END $$;

-- 5. Verify (non-admin counts should be 0) -------------------------------------
SELECT
  (SELECT COUNT(*) FROM public.adds       WHERE COALESCE(is_admin_post, false) = false) AS pending_ads,
  (SELECT COUNT(*) FROM public.addsactive WHERE COALESCE(is_admin_post, false) = false) AS running_ads,
  (SELECT COUNT(*) FROM public.news       WHERE COALESCE(is_admin_post, false) = false) AS pending_highlights,
  (SELECT COUNT(*) FROM public.newsactive WHERE COALESCE(is_admin_post, false) = false) AS running_highlights;

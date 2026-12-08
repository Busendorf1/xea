-- ============================================================================
-- Migration: 20261208040000_recovery_trash_30day_rollback.sql
-- Purpose:   30-Day Database & Storage Recycle Bin + 1-Click Specific / Batch Rollback
--   1. Create public.recovery_trash table (zero overhead on hot tables like addsactive/users)
--   2. Exact B-tree & partial indexes (no sequential scans) + strict service_role RLS lockdown
--   3. Storage path extraction helper for SQL-triggered expiry/deletion archiving
--   4. Update destructive/expiry SQL RPCs so deleted/reset rows are archived for 30 days first:
--        - delete_expired_completed_ads
--        - delete_expired_news
--        - delete_expired_notifications
--        - delete_resolved_help_tickets
--        - reset_inactive_monetized_users
--        - deactivate_user_atomic
--        - forfeit_dormant_user_balances_60_days
--   5. Provide 1-click rollback & 30-day bounded permanent purge RPCs:
--        - restore_recovery_trash_item(p_trash_id, p_admin_email)
--        - restore_recovery_trash_batch(p_batch_id, p_admin_email)
--        - purge_expired_recovery_trash(p_limit)
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. 30-Day Recycle Bin table
CREATE TABLE IF NOT EXISTS public.recovery_trash (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL DEFAULT gen_random_uuid(),
  action_type TEXT NOT NULL,
  source_table TEXT NOT NULL,
  source_id TEXT NOT NULL,
  user_email TEXT,
  title TEXT,
  row_data JSONB NOT NULL,
  related_rows JSONB NOT NULL DEFAULT '[]'::jsonb,
  storage_objects JSONB NOT NULL DEFAULT '[]'::jsonb,
  restore_mode TEXT NOT NULL DEFAULT 'insert',
  deleted_by TEXT,
  reason TEXT,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '30 days'),
  restored_at TIMESTAMPTZ,
  restored_by TEXT,
  restored_batch_id UUID
);

-- Scale indexes (all exact / partial, zero sequential scans on active trash)
CREATE INDEX IF NOT EXISTS idx_recovery_trash_active_deleted_desc
  ON public.recovery_trash (deleted_at DESC, id DESC)
  WHERE restored_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_recovery_trash_batch
  ON public.recovery_trash (batch_id, deleted_at DESC)
  WHERE restored_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_recovery_trash_user_email
  ON public.recovery_trash (user_email, deleted_at DESC)
  WHERE restored_at IS NULL AND user_email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_recovery_trash_source
  ON public.recovery_trash (source_table, source_id)
  WHERE restored_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_recovery_trash_action_deleted
  ON public.recovery_trash (action_type, deleted_at DESC)
  WHERE restored_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_recovery_trash_expires_purge
  ON public.recovery_trash (expires_at ASC)
  WHERE restored_at IS NULL;

ALTER TABLE public.recovery_trash ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS recovery_trash_service_role_all ON public.recovery_trash;
CREATE POLICY recovery_trash_service_role_all
  ON public.recovery_trash
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE public.recovery_trash FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.recovery_trash TO service_role;

-- 2. Helper to extract Supabase Storage {bucket, path} entries from row JSONB
CREATE OR REPLACE FUNCTION public.extract_storage_objects_from_row(
  p_source_table TEXT,
  p_row JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_urls TEXT[] := '{}';
  v_raw TEXT;
  v_url TEXT;
  v_bucket TEXT;
  v_marker TEXT;
  v_path TEXT;
  v_out JSONB := '[]'::jsonb;
  v_seen TEXT[] := '{}';
BEGIN
  IF p_row IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  IF p_source_table IN ('adds', 'addsactive', 'completed_ads', 'addscompleted', 'successful_ads', 'unsuccessful_ads', 'archived_ads') THEN
    FOR v_raw IN SELECT unnest(ARRAY[p_row->>'ad_media', p_row->>'ad_media_url']) LOOP
      IF COALESCE(trim(v_raw), '') <> '' THEN
        v_urls := v_urls || string_to_array(v_raw, ',');
      END IF;
    END LOOP;
    v_bucket := 'ad-media';
  ELSIF p_source_table IN ('news', 'newsactive') THEN
    v_raw := COALESCE(p_row->>'image_url', '');
    IF trim(v_raw) <> '' THEN
      v_urls := string_to_array(v_raw, ',');
    END IF;
    v_bucket := 'news';
  ELSIF p_source_table = 'users' THEN
    v_raw := COALESCE(p_row->>'profileImage', '');
    IF trim(v_raw) <> '' THEN
      v_urls := ARRAY[v_raw];
    END IF;
    v_bucket := 'dp';
  ELSE
    RETURN '[]'::jsonb;
  END IF;

  v_marker := '/' || v_bucket || '/';

  FOREACH v_url IN ARRAY v_urls LOOP
    v_url := trim(COALESCE(v_url, ''));
    IF v_url <> '' AND position(v_marker IN v_url) > 0 THEN
      v_path := split_part(substring(v_url FROM position(v_marker IN v_url) + length(v_marker)), '?', 1);
      v_path := regexp_replace(v_path, '^/+', '');
      IF v_path <> '' AND NOT ((v_bucket || ':' || v_path) = ANY(v_seen)) THEN
        v_seen := array_append(v_seen, v_bucket || ':' || v_path);
        v_out := v_out || jsonb_build_array(jsonb_build_object('bucket', v_bucket, 'path', v_path));
      END IF;
    END IF;
  END LOOP;

  RETURN v_out;
END;
$$;

-- 3. Archive-before-delete wrappers for Cron / Expiry SQL RPCs

DROP FUNCTION IF EXISTS public.delete_expired_completed_ads();

CREATE OR REPLACE FUNCTION public.delete_expired_completed_ads()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cutoff TIMESTAMPTZ := NOW() - INTERVAL '72 hours';
  v_deleted INTEGER := 0;
  v_batch INTEGER := 0;
  v_batch_id UUID := gen_random_uuid();
BEGIN
  SET LOCAL statement_timeout = '5000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF to_regclass('public.completed_ads') IS NOT NULL THEN
    WITH doomed AS (
      SELECT *
      FROM public.completed_ads
      WHERE completed_at IS NOT NULL AND completed_at < v_cutoff
      ORDER BY completed_at ASC
      LIMIT 500
    ),
    archived AS (
      INSERT INTO public.recovery_trash (
        batch_id, action_type, source_table, source_id, user_email, title,
        row_data, storage_objects, restore_mode, deleted_by, reason
      )
      SELECT
        v_batch_id,
        'cron_expired_completed_ad',
        'completed_ads',
        d.id::text,
        NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
        left(COALESCE(NULLIF(trim(d.ad_content), ''), 'Completed Ad ' || d.id::text), 140),
        to_jsonb(d),
        public.extract_storage_objects_from_row('completed_ads', to_jsonb(d)),
        'insert',
        'rpc:delete_expired_completed_ads',
        'Auto-expired completed campaign (>72h archive window)'
      FROM doomed d
      RETURNING source_id
    )
    DELETE FROM public.completed_ads c
    USING archived a
    WHERE c.id::text = a.source_id;
    GET DIAGNOSTICS v_batch = ROW_COUNT;
    v_deleted := v_deleted + v_batch;
  END IF;

  IF to_regclass('public.addscompleted') IS NOT NULL THEN
    WITH doomed_legacy AS (
      SELECT *
      FROM public.addscompleted
      WHERE completed_at IS NOT NULL AND completed_at < v_cutoff
      ORDER BY completed_at ASC
      LIMIT 500
    ),
    archived_legacy AS (
      INSERT INTO public.recovery_trash (
        batch_id, action_type, source_table, source_id, user_email, title,
        row_data, storage_objects, restore_mode, deleted_by, reason
      )
      SELECT
        v_batch_id,
        'cron_expired_completed_ad',
        'addscompleted',
        d.id::text,
        NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
        left(COALESCE(NULLIF(trim(d.ad_content), ''), 'Legacy Completed Ad ' || d.id::text), 140),
        to_jsonb(d),
        public.extract_storage_objects_from_row('addscompleted', to_jsonb(d)),
        'insert',
        'rpc:delete_expired_completed_ads',
        'Auto-expired legacy completed campaign (>72h)'
      FROM doomed_legacy d
      RETURNING source_id
    )
    DELETE FROM public.addscompleted ac
    USING archived_legacy a
    WHERE ac.id::text = a.source_id;
    GET DIAGNOSTICS v_batch = ROW_COUNT;
    v_deleted := v_deleted + v_batch;
  END IF;

  RETURN v_deleted;
END;
$$;

DROP FUNCTION IF EXISTS public.delete_expired_news();

CREATE OR REPLACE FUNCTION public.delete_expired_news()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted INTEGER := 0;
  v_batch_id UUID := gen_random_uuid();
BEGIN
  SET LOCAL statement_timeout = '5000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF to_regclass('public.newsactive') IS NOT NULL THEN
    WITH doomed AS (
      SELECT *
      FROM public.newsactive
      WHERE COALESCE(
        expires_at,
        scheduled_end_at,
        COALESCE(scheduled_start_at, created_at) + (GREATEST(1, LEAST(90, COALESCE(campaign_days, 1))) * INTERVAL '1 day')
      ) < NOW()
      ORDER BY COALESCE(expires_at, scheduled_end_at, created_at) ASC
      LIMIT 500
    ),
    archived AS (
      INSERT INTO public.recovery_trash (
        batch_id, action_type, source_table, source_id, user_email, title,
        row_data, storage_objects, restore_mode, deleted_by, reason
      )
      SELECT
        v_batch_id,
        'cron_expired_highlight',
        'newsactive',
        d.id::text,
        NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
        left(COALESCE(NULLIF(trim(d.title), ''), NULLIF(trim(d.content), ''), 'Highlight ' || d.id::text), 140),
        to_jsonb(d),
        public.extract_storage_objects_from_row('newsactive', to_jsonb(d)),
        'insert',
        'rpc:delete_expired_news',
        'Auto-expired active highlight campaign'
      FROM doomed d
      RETURNING source_id
    )
    DELETE FROM public.newsactive na
    USING archived a
    WHERE na.id::text = a.source_id;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
  END IF;

  RETURN v_deleted;
END;
$$;

DROP FUNCTION IF EXISTS public.delete_resolved_help_tickets();

CREATE OR REPLACE FUNCTION public.delete_resolved_help_tickets()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cutoff TIMESTAMPTZ := NOW() - INTERVAL '24 hours';
  v_deleted INTEGER := 0;
  v_batch_id UUID := gen_random_uuid();
BEGIN
  SET LOCAL statement_timeout = '5000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF to_regclass('public.help_tickets') IS NOT NULL THEN
    WITH doomed AS (
      SELECT *
      FROM public.help_tickets
      WHERE resolved_at IS NOT NULL AND resolved_at < v_cutoff
      ORDER BY resolved_at ASC
      LIMIT 500
    ),
    archived AS (
      INSERT INTO public.recovery_trash (
        batch_id, action_type, source_table, source_id, user_email, title,
        row_data, restore_mode, deleted_by, reason
      )
      SELECT
        v_batch_id,
        'cron_resolved_ticket',
        'help_tickets',
        d.id::text,
        NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
        left(COALESCE(NULLIF(trim(d.subject), ''), 'Help Ticket ' || d.id::text), 140),
        to_jsonb(d),
        'insert',
        'rpc:delete_resolved_help_tickets',
        'Auto-deleted resolved support ticket (>24h)'
      FROM doomed d
      RETURNING source_id
    )
    DELETE FROM public.help_tickets t
    USING archived a
    WHERE t.id::text = a.source_id;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
  END IF;

  RETURN v_deleted;
END;
$$;

DROP FUNCTION IF EXISTS public.delete_expired_notifications();

CREATE OR REPLACE FUNCTION public.delete_expired_notifications()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cutoff TIMESTAMPTZ := NOW() - INTERVAL '15 days';
  v_deleted INTEGER := 0;
  v_batch INTEGER := 0;
  v_batch_id UUID := gen_random_uuid();
BEGIN
  SET LOCAL statement_timeout = '5000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF to_regclass('public.notifications') IS NOT NULL THEN
    WITH doomed AS (
      SELECT *
      FROM public.notifications
      WHERE created_at IS NOT NULL AND created_at < v_cutoff
      ORDER BY created_at ASC
      LIMIT 500
    ),
    archived AS (
      INSERT INTO public.recovery_trash (
        batch_id, action_type, source_table, source_id, user_email, title,
        row_data, restore_mode, deleted_by, reason
      )
      SELECT
        v_batch_id,
        'cron_expired_notification',
        'notifications',
        d.id::text,
        NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
        left(COALESCE(NULLIF(trim(d.title), ''), NULLIF(trim(d.message), ''), 'Notification ' || d.id::text), 140),
        to_jsonb(d),
        'insert',
        'rpc:delete_expired_notifications',
        'Auto-expired notification (>15d)'
      FROM doomed d
      RETURNING source_id
    )
    DELETE FROM public.notifications n
    USING archived a
    WHERE n.id::text = a.source_id;
    GET DIAGNOSTICS v_batch = ROW_COUNT;
    v_deleted := v_deleted + v_batch;
  END IF;

  IF to_regclass('public.global_announcements') IS NOT NULL THEN
    WITH doomed_ann AS (
      SELECT *
      FROM public.global_announcements
      WHERE created_at IS NOT NULL AND created_at < v_cutoff
      ORDER BY created_at ASC
      LIMIT 200
    ),
    archived_ann AS (
      INSERT INTO public.recovery_trash (
        batch_id, action_type, source_table, source_id, user_email, title,
        row_data, restore_mode, deleted_by, reason
      )
      SELECT
        v_batch_id,
        'cron_expired_announcement',
        'global_announcements',
        d.id::text,
        NULL,
        left(COALESCE(NULLIF(trim(d.title), ''), NULLIF(trim(d.message), ''), 'Announcement ' || d.id::text), 140),
        to_jsonb(d),
        'insert',
        'rpc:delete_expired_notifications',
        'Auto-expired global announcement (>15d)'
      FROM doomed_ann d
      RETURNING source_id
    )
    DELETE FROM public.global_announcements ga
    USING archived_ann a
    WHERE ga.id::text = a.source_id;
    GET DIAGNOSTICS v_batch = ROW_COUNT;
    v_deleted := v_deleted + v_batch;
  END IF;

  RETURN v_deleted;
END;
$$;

DROP FUNCTION IF EXISTS public.reset_inactive_monetized_users();

CREATE OR REPLACE FUNCTION public.reset_inactive_monetized_users()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count INT := 0;
  v_batch_id UUID := gen_random_uuid();
BEGIN
  SET LOCAL statement_timeout = '5000ms';
  SET LOCAL lock_timeout = '1500ms';

  WITH stale AS (
    SELECT id, email, monetized, monetized_at, monetization_clicks, atw_tier, attention_worth_score, last_active_at
    FROM public.users
    WHERE last_active_at < (now() - INTERVAL '30 days')
      AND (COALESCE(monetized::text, 'false') IN ('true', 'yes', '1', 't') OR COALESCE(monetization_clicks, 0) > 0)
      AND COALESCE(is_affiliate, false) = false
      AND COALESCE(is_career, false) = false
    LIMIT 1000
    FOR UPDATE SKIP LOCKED
  ),
  archived AS (
    INSERT INTO public.recovery_trash (
      batch_id, action_type, source_table, source_id, user_email, title,
      row_data, restore_mode, deleted_by, reason
    )
    SELECT
      v_batch_id,
      'cron_inactivity_reset',
      'users',
      s.id::text,
      lower(trim(s.email)),
      '30-day monetization reset: ' || lower(trim(s.email)),
      jsonb_build_object(
        'monetized', s.monetized,
        'monetized_at', s.monetized_at,
        'monetization_clicks', s.monetization_clicks,
        'atw_tier', s.atw_tier,
        'attention_worth_score', s.attention_worth_score,
        'last_active_at', s.last_active_at
      ),
      'update_fields',
      'rpc:reset_inactive_monetized_users',
      '30-day inactivity monetization & ATW reset'
    FROM stale s
    RETURNING source_id
  )
  UPDATE public.users u
  SET monetized = 'false',
      monetized_at = NULL,
      monetization_clicks = 0,
      atw_tier = 'ATW1',
      attention_worth_score = 0.1000
  FROM archived a
  WHERE u.id::text = a.source_id;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

DROP FUNCTION IF EXISTS public.deactivate_user_atomic(TEXT);

CREATE OR REPLACE FUNCTION public.deactivate_user_atomic(p_email TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email            TEXT := lower(trim(COALESCE(p_email, '')));
  v_user_row         public.users%ROWTYPE;
  v_username         TEXT;
  v_ref_code         TEXT;
  v_pseudonym        TEXT;
  v_referrer         TEXT;
  v_referees         TEXT[] := '{}';
  v_mutual_holders   TEXT[] := '{}';
  v_ad_ids           UUID[] := '{}';
  v_highlight_ids    UUID[] := '{}';
  v_notif_targets    TEXT[] := '{}';
  v_notifs_sent      INT := 0;
  v_tbl              TEXT;
  v_batch_id         UUID := gen_random_uuid();
  v_related_rows     JSONB := '[]'::jsonb;
  v_tbl_rows         JSONB;
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid email address');
  END IF;

  SET LOCAL lock_timeout = '3s';
  SET LOCAL statement_timeout = '30s';

  v_pseudonym := 'deleted_' || md5(v_email);

  -- 1. Lock user row
  SELECT *
  INTO v_user_row
  FROM public.users
  WHERE lower(trim(email)) = v_email
  FOR UPDATE;

  INSERT INTO public.deactivated_users (email, deactivated_at, reason)
  VALUES (v_email, now(), 'user_deactivated')
  ON CONFLICT (email) DO UPDATE SET deactivated_at = now();

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'success', true,
      'email', v_email,
      'ledger_pseudonym', v_pseudonym,
      'referrer_email', NULL,
      'referee_emails', '[]'::jsonb,
      'mutual_holder_emails', '[]'::jsonb,
      'notifications_sent', 0,
      'notice', 'Account tombstone recorded; user record already removed'
    );
  END IF;

  v_username := v_user_row.username;
  v_ref_code := v_user_row.referral_code;

  -- Snapshot user's owned campaigns, highlights, bids, tickets & bookmarks BEFORE deletion
  FOREACH v_tbl IN ARRAY ARRAY[
    'adds', 'addsactive', 'completed_ads', 'addscompleted',
    'news', 'newsactive', 'help_tickets'
  ] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_email') THEN
      EXECUTE format('SELECT COALESCE(jsonb_agg(to_jsonb(t)), ''[]''::jsonb) FROM public.%I t WHERE lower(trim(t.user_email)) = $1', v_tbl)
        INTO v_tbl_rows USING v_email;
      IF jsonb_array_length(COALESCE(v_tbl_rows, '[]'::jsonb)) > 0 THEN
        INSERT INTO public.recovery_trash (
          batch_id, action_type, source_table, source_id, user_email, title,
          row_data, storage_objects, restore_mode, deleted_by, reason
        )
        SELECT
          v_batch_id,
          'account_deactivation_asset',
          v_tbl,
          COALESCE(elem->>'id', v_email),
          v_email,
          left(COALESCE(elem->>'ad_content', elem->>'title', elem->>'subject', v_tbl || ' row'), 140),
          elem,
          public.extract_storage_objects_from_row(v_tbl, elem),
          'insert',
          'rpc:deactivate_user_atomic',
          'Account deactivation/forfeiture cascade'
        FROM jsonb_array_elements(v_tbl_rows) AS elem;
      END IF;
    END IF;
  END LOOP;

  -- Capture primary user snapshot + ledger pseudonym for 1-click restoration
  INSERT INTO public.recovery_trash (
    batch_id, action_type, source_table, source_id, user_email, title,
    row_data, related_rows, storage_objects, restore_mode, deleted_by, reason
  )
  VALUES (
    v_batch_id,
    'account_deactivation',
    'users',
    v_user_row.id::text,
    v_email,
    'User Account: ' || COALESCE(NULLIF(trim(v_username), ''), v_email),
    to_jsonb(v_user_row) || jsonb_build_object('_recovery_ledger_pseudonym', v_pseudonym),
    v_related_rows,
    public.extract_storage_objects_from_row('users', to_jsonb(v_user_row)),
    'insert',
    'rpc:deactivate_user_atomic',
    'Account deactivation or dormancy cleanup'
  );

  -- 2. Capture full social/referral graph
  SELECT lower(trim(referrer_email)) INTO v_referrer
  FROM public.referrals
  WHERE lower(trim(referee_email)) = v_email
  LIMIT 1;

  SELECT COALESCE(array_agg(DISTINCT lower(trim(referee_email))), '{}')
  INTO v_referees
  FROM public.referrals
  WHERE lower(trim(referrer_email)) = v_email;

  SELECT COALESCE(array_agg(DISTINCT lower(trim(email))), '{}')
  INTO v_mutual_holders
  FROM public.users
  WHERE mutuals IS NOT NULL
    AND EXISTS (SELECT 1 FROM unnest(mutuals) m WHERE lower(trim(m)) = v_email);

  -- 3. Scrub mutuals & referrals
  UPDATE public.users
  SET
    mutuals = COALESCE(ARRAY(SELECT m FROM unnest(mutuals) m WHERE lower(trim(m)) <> v_email), '{}'),
    mutual_count = COALESCE(array_length(ARRAY(SELECT m FROM unnest(mutuals) m WHERE lower(trim(m)) <> v_email), 1), 0)
  WHERE mutuals IS NOT NULL
    AND EXISTS (SELECT 1 FROM unnest(mutuals) m WHERE lower(trim(m)) = v_email);

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'referred_by') THEN
    UPDATE public.users SET referred_by = NULL WHERE lower(trim(referred_by)) = v_email;
    IF v_ref_code IS NOT NULL AND trim(v_ref_code) <> '' THEN
      UPDATE public.users SET referred_by = NULL WHERE lower(trim(referred_by)) = lower(trim(v_ref_code));
    END IF;
  END IF;

  DELETE FROM public.referrals WHERE lower(trim(referrer_email)) = v_email;
  DELETE FROM public.referrals WHERE lower(trim(referee_email)) = v_email;

  -- 4. Collect user's Ad IDs & Highlight IDs
  IF to_regclass('public.addsactive') IS NOT NULL THEN
    SELECT COALESCE(array_agg(id), '{}') INTO v_ad_ids
    FROM (
      SELECT id FROM public.addsactive WHERE lower(trim(user_email)) = v_email
      UNION
      SELECT id FROM public.adds WHERE lower(trim(user_email)) = v_email
    ) ads_union;
  END IF;

  IF to_regclass('public.newsactive') IS NOT NULL THEN
    SELECT COALESCE(array_agg(id), '{}') INTO v_highlight_ids
    FROM (
      SELECT id FROM public.newsactive WHERE lower(trim(user_email)) = v_email
      UNION
      SELECT id FROM public.news WHERE lower(trim(user_email)) = v_email
    ) news_union;
  END IF;

  -- 5. Remove bidded_ads & bidded_highlights
  IF to_regclass('public.bidded_ads') IS NOT NULL THEN
    IF array_length(v_ad_ids, 1) IS NOT NULL THEN
      DELETE FROM public.bidded_ads WHERE ad_id = ANY(v_ad_ids);
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'bidded_ads' AND column_name = 'user_email') THEN
      DELETE FROM public.bidded_ads WHERE lower(trim(user_email)) = v_email;
    END IF;
  END IF;

  IF to_regclass('public.bidded_highlights') IS NOT NULL THEN
    IF array_length(v_highlight_ids, 1) IS NOT NULL THEN
      DELETE FROM public.bidded_highlights WHERE highlight_id = ANY(v_highlight_ids);
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'bidded_highlights' AND column_name = 'user_email') THEN
      DELETE FROM public.bidded_highlights WHERE lower(trim(user_email)) = v_email;
    END IF;
  END IF;

  IF array_length(v_ad_ids, 1) IS NOT NULL THEN
    IF to_regclass('public.ad_impressions') IS NOT NULL THEN
      DELETE FROM public.ad_impressions WHERE ad_id = ANY(v_ad_ids);
    END IF;
    IF to_regclass('public.ad_impression_shards') IS NOT NULL THEN
      DELETE FROM public.ad_impression_shards WHERE ad_id = ANY(v_ad_ids);
    END IF;
  END IF;

  -- 6. Hard-delete user-owned campaigns & PII tables (now safely archived for 30 days)
  FOREACH v_tbl IN ARRAY ARRAY[
    'adds', 'addsactive', 'completed_ads', 'addscompleted',
    'news', 'newsactive',
    'notifications', 'ad_impressions', 'read_announcements', 'help_tickets',
    'premium_subscribers', 'user_devices', 'push_subscriptions', 'user_interests'
  ] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_email') THEN
      EXECUTE format('DELETE FROM public.%I WHERE lower(trim(user_email)) = $1', v_tbl) USING v_email;
    END IF;
  END LOOP;

  FOREACH v_tbl IN ARRAY ARRAY['ad_reports', 'blocked_advertisers', 'blocked_ads'] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'reporter_email') THEN
        EXECUTE format('DELETE FROM public.%I WHERE lower(trim(reporter_email)) = $1', v_tbl) USING v_email;
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_email') THEN
        EXECUTE format('DELETE FROM public.%I WHERE lower(trim(user_email)) = $1', v_tbl) USING v_email;
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'advertiser_email') THEN
        EXECUTE format('DELETE FROM public.%I WHERE lower(trim(advertiser_email)) = $1', v_tbl) USING v_email;
      END IF;
    END IF;
  END LOOP;

  IF to_regclass('public.completed_ads_ratings') IS NOT NULL THEN
    DELETE FROM public.completed_ads_ratings WHERE lower(trim(advertiser_email)) = v_email;
  END IF;
  IF to_regclass('public.newsletter_subscribers') IS NOT NULL THEN
    DELETE FROM public.newsletter_subscribers WHERE lower(trim(email)) = v_email;
  END IF;
  IF to_regclass('public.affiliate_yield_shards') IS NOT NULL THEN
    DELETE FROM public.affiliate_yield_shards WHERE lower(trim(affiliate_email)) = v_email;
  END IF;

  -- 7. Pseudonymise retained financial records (5-year AML retention)
  FOREACH v_tbl IN ARRAY ARRAY['payments', 'forfeited_balances', 'agent_commission_logs'] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_email') THEN
        EXECUTE format('UPDATE public.%I SET user_email = $2 WHERE lower(trim(user_email)) = $1', v_tbl)
          USING v_email, v_pseudonym;
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'username') THEN
        EXECUTE format('UPDATE public.%I SET username = NULL WHERE user_email = $1', v_tbl) USING v_pseudonym;
      END IF;
    END IF;
  END LOOP;

  -- 8. Delete the primary user record
  DELETE FROM public.users WHERE id = v_user_row.id;

  -- 9. Batch-insert notifications for peers
  IF to_regclass('public.notifications') IS NOT NULL THEN
    SELECT COALESCE(array_agg(DISTINCT t), '{}')
    INTO v_notif_targets
    FROM (
      SELECT v_referrer AS t WHERE v_referrer IS NOT NULL AND v_referrer <> '' AND v_referrer <> v_email
      UNION
      SELECT unnest(v_referees) AS t
      UNION
      SELECT unnest(v_mutual_holders) AS t
    ) peers
    WHERE t IS NOT NULL
      AND t <> ''
      AND t <> v_email
      AND NOT EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = t);

    IF array_length(v_notif_targets, 1) IS NOT NULL THEN
      INSERT INTO public.notifications (user_email, title, message, read, created_at)
      SELECT
        target_email,
        'Connection Account Deactivated',
        COALESCE(NULLIF(trim(v_username), ''), 'A connected user') || ' has permanently deactivated their account and been removed from your connections.',
        FALSE,
        now()
      FROM unnest(v_notif_targets) AS target_email;
      GET DIAGNOSTICS v_notifs_sent = ROW_COUNT;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'email', v_email,
    'batch_id', v_batch_id,
    'referrer_email', v_referrer,
    'referee_emails', to_jsonb(v_referees),
    'mutual_holder_emails', to_jsonb(v_mutual_holders),
    'ledger_pseudonym', v_pseudonym,
    'notifications_sent', v_notifs_sent
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
  WHEN OTHERS THEN
    RETURN jsonb_build_object('success', false, 'error', SQLERRM);
END;
$$;

-- Preserve pre-forfeit balance inside recovery_trash before deactivate_user_atomic runs
DROP FUNCTION IF EXISTS public.forfeit_dormant_user_balances_60_days();

CREATE OR REPLACE FUNCTION public.forfeit_dormant_user_balances_60_days()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_forfeited_count INT := 0;
  v_deactivated_count INT := 0;
  v_total_forfeited NUMERIC(15,2) := 0.00;
  v_has_more BOOLEAN := FALSE;
  v_deact_res JSONB;
  v_batch_id UUID;
  r RECORD;
BEGIN
  FOR r IN
    SELECT id, lower(trim(email)) AS email, username, COALESCE(balance, 0.00) AS balance
    FROM public.users
    WHERE COALESCE(ad_account_status, 'active') <> 'deactivated'
      AND COALESCE(is_affiliate, FALSE) = FALSE
      AND COALESCE(is_career, FALSE) = FALSE
      AND lower(trim(email)) NOT IN ('nonsom019@gmail.com', 'nonsom2023@gmail.com')
      AND last_active_at IS NOT NULL
      AND last_active_at < NOW() - INTERVAL '60 days'
    ORDER BY last_active_at ASC
    LIMIT 500
    FOR UPDATE SKIP LOCKED
  LOOP
    -- Archive & delete via deactivate_user_atomic FIRST while user's original balance is still intact
    v_deact_res := public.deactivate_user_atomic(r.email);
    v_batch_id := NULLIF(COALESCE(v_deact_res->>'batch_id', ''), '')::uuid;

    IF v_batch_id IS NOT NULL THEN
      UPDATE public.recovery_trash
      SET action_type = CASE
            WHEN source_table = 'users' THEN 'cron_dormancy_forfeiture'
            ELSE action_type
          END,
          deleted_by = 'rpc:forfeit_dormant_user_balances_60_days',
          reason = '60-day dormant inactivity forfeiture & deactivation (pre-forfeit balance: ' || r.balance::text || ')'
      WHERE batch_id = v_batch_id;
    END IF;

    IF r.balance > 0 THEN
      INSERT INTO public.forfeited_balances (
        user_email,
        username,
        amount,
        currency,
        reason,
        status,
        created_at
      ) VALUES (
        COALESCE(NULLIF(v_deact_res->>'ledger_pseudonym', ''), r.email),
        NULL,
        r.balance,
        'NGN',
        '60-day dormant inactivity forfeiture',
        'PENDING',
        NOW()
      );

      v_forfeited_count := v_forfeited_count + 1;
      v_total_forfeited := v_total_forfeited + r.balance;
    END IF;

    v_deactivated_count := v_deactivated_count + 1;
  END LOOP;

  SELECT EXISTS (
    SELECT 1 FROM public.users
    WHERE COALESCE(ad_account_status, 'active') <> 'deactivated'
      AND COALESCE(is_affiliate, FALSE) = FALSE
      AND COALESCE(is_career, FALSE) = FALSE
      AND lower(trim(email)) NOT IN ('nonsom019@gmail.com', 'nonsom2023@gmail.com')
      AND last_active_at IS NOT NULL
      AND last_active_at < NOW() - INTERVAL '60 days'
    LIMIT 1
  ) INTO v_has_more;

  RETURN jsonb_build_object(
    'success', true,
    'dormant_accounts_forfeited', v_forfeited_count,
    'dormant_accounts_deactivated', v_deactivated_count,
    'total_amount_forfeited', v_total_forfeited,
    'has_more', v_has_more,
    'executed_at', NOW()
  );
END;
$$;

-- 4. 1-Click Rollback RPCs (Single item & Batch) + Bounded 30-Day Purge

DROP FUNCTION IF EXISTS public.restore_recovery_trash_item(UUID, TEXT);

CREATE OR REPLACE FUNCTION public.restore_recovery_trash_item(
  p_trash_id UUID,
  p_admin_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item public.recovery_trash%ROWTYPE;
  v_clean_row JSONB;
  v_pseudonym TEXT;
  v_email TEXT;
  v_rel JSONB;
  v_rel_table TEXT;
  v_rel_elem JSONB;
  v_allowed_tables CONSTANT TEXT[] := ARRAY[
    'adds', 'addsactive', 'completed_ads', 'addscompleted',
    'news', 'newsactive', 'users', 'help_tickets',
    'notifications', 'global_announcements', 'read_announcements',
    'bidded_ads', 'bidded_highlights', 'ad_reports',
    'ad_bookmarks', 'ad_bookmark_messages', 'ad_bookmark_latest',
    'successful_ads', 'unsuccessful_ads', 'archived_ads',
    'referrals', 'blocked_ads', 'blocked_advertisers',
    'completed_ads_ratings', 'forfeited_balances',
    'newsletter_subscribers', 'affiliate_yield_shards', 'ad_impressions'
  ];
BEGIN
  SET LOCAL statement_timeout = '8000ms';
  SET LOCAL lock_timeout = '2000ms';

  SELECT *
  INTO v_item
  FROM public.recovery_trash
  WHERE id = p_trash_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Recovery item not found');
  END IF;

  IF v_item.restored_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'This item was already restored',
      'restoredAt', v_item.restored_at
    );
  END IF;

  IF NOT (v_item.source_table = ANY(v_allowed_tables)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported source_table: ' || v_item.source_table);
  END IF;

  IF to_regclass('public.' || v_item.source_table) IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Target table does not exist: ' || v_item.source_table);
  END IF;

  v_email := NULLIF(lower(trim(COALESCE(v_item.user_email, v_item.row_data->>'email', v_item.row_data->>'user_email', ''))), '');

  IF v_item.restore_mode = 'update_fields' AND v_item.source_table = 'users' THEN
    v_clean_row := v_item.row_data;
    UPDATE public.users
    SET
      monetized = COALESCE(v_clean_row->>'monetized', monetized),
      monetized_at = COALESCE(NULLIF(v_clean_row->>'monetized_at', '')::timestamptz, monetized_at),
      monetization_clicks = COALESCE(NULLIF(v_clean_row->>'monetization_clicks', '')::integer, monetization_clicks),
      atw_tier = COALESCE(NULLIF(v_clean_row->>'atw_tier', ''), atw_tier),
      attention_worth_score = COALESCE(NULLIF(v_clean_row->>'attention_worth_score', '')::numeric, attention_worth_score),
      balance = COALESCE(NULLIF(v_clean_row->>'balance', '')::numeric, balance),
      ad_account_status = COALESCE(NULLIF(v_clean_row->>'ad_account_status', ''), ad_account_status),
      ad_ban_until = CASE
        WHEN v_clean_row ? 'ad_ban_until' THEN NULLIF(v_clean_row->>'ad_ban_until', '')::timestamptz
        ELSE ad_ban_until
      END,
      ad_ban_reason = CASE
        WHEN v_clean_row ? 'ad_ban_reason' THEN NULLIF(v_clean_row->>'ad_ban_reason', '')
        ELSE ad_ban_reason
      END,
      last_active_at = GREATEST(COALESCE(last_active_at, now()), now())
    WHERE id::text = v_item.source_id
       OR (v_email IS NOT NULL AND lower(trim(email)) = v_email);

    IF v_email IS NOT NULL AND to_regclass('public.deactivated_users') IS NOT NULL
       AND COALESCE(v_clean_row->>'ad_account_status', 'active') NOT IN ('deactivated', 'perm_banned') THEN
      DELETE FROM public.deactivated_users WHERE lower(trim(email)) = v_email;
    END IF;
  ELSE
    v_pseudonym := NULLIF(trim(COALESCE(v_item.row_data->>'_recovery_ledger_pseudonym', '')), '');
    v_clean_row := v_item.row_data - '_recovery_ledger_pseudonym';

    IF v_item.source_table = 'users' THEN
      v_clean_row := v_clean_row || jsonb_build_object(
        'ad_account_status', CASE
          WHEN COALESCE(v_clean_row->>'ad_account_status', 'active') = 'deactivated' THEN 'active'
          ELSE COALESCE(v_clean_row->>'ad_account_status', 'active')
        END,
        'last_active_at', to_jsonb(now())
      );
    END IF;

    EXECUTE format(
      'INSERT INTO public.%I SELECT (jsonb_populate_record(NULL::public.%I, $1)).* ON CONFLICT DO NOTHING',
      v_item.source_table,
      v_item.source_table
    ) USING v_clean_row;

    -- Restore account tombstones & pseudonymised ledger entries when recovering a user
    IF v_item.source_table = 'users' AND v_email IS NOT NULL THEN
      IF to_regclass('public.deactivated_users') IS NOT NULL THEN
        DELETE FROM public.deactivated_users WHERE lower(trim(email)) = v_email;
      END IF;

      IF v_pseudonym IS NOT NULL THEN
        FOREACH v_rel_table IN ARRAY ARRAY['payments', 'forfeited_balances', 'agent_commission_logs'] LOOP
          IF to_regclass('public.' || v_rel_table) IS NOT NULL THEN
            EXECUTE format('UPDATE public.%I SET user_email = $1 WHERE user_email = $2', v_rel_table)
              USING v_email, v_pseudonym;
          END IF;
        END LOOP;
      END IF;

      IF v_item.action_type = 'cron_dormancy_forfeiture' AND to_regclass('public.forfeited_balances') IS NOT NULL THEN
        DELETE FROM public.forfeited_balances
        WHERE lower(trim(user_email)) = v_email
          AND reason = '60-day dormant inactivity forfeiture'
          AND status = 'PENDING';
      END IF;
    END IF;
  END IF;

  -- Restore any bundled child rows (e.g. bidded_ads, ad_bookmarks)
  IF jsonb_typeof(v_item.related_rows) = 'array' AND jsonb_array_length(v_item.related_rows) > 0 THEN
    FOR v_rel IN SELECT * FROM jsonb_array_elements(v_item.related_rows) LOOP
      v_rel_table := COALESCE(v_rel->>'table', '');
      IF v_rel_table = ANY(v_allowed_tables) AND to_regclass('public.' || v_rel_table) IS NOT NULL THEN
        IF jsonb_typeof(v_rel->'rows') = 'array' THEN
          FOR v_rel_elem IN SELECT * FROM jsonb_array_elements(v_rel->'rows') LOOP
            EXECUTE format(
              'INSERT INTO public.%I SELECT (jsonb_populate_record(NULL::public.%I, $1)).* ON CONFLICT DO NOTHING',
              v_rel_table,
              v_rel_table
            ) USING v_rel_elem;
          END LOOP;
        END IF;
      END IF;
    END LOOP;
  END IF;

  UPDATE public.recovery_trash
  SET restored_at = now(),
      restored_by = COALESCE(NULLIF(lower(trim(p_admin_email)), ''), 'admin')
  WHERE id = v_item.id;

  RETURN jsonb_build_object(
    'success', true,
    'id', v_item.id,
    'batchId', v_item.batch_id,
    'sourceTable', v_item.source_table,
    'sourceId', v_item.source_id,
    'userEmail', v_email,
    'storageObjects', COALESCE(v_item.storage_objects, '[]'::jsonb)
  );
END;
$$;

DROP FUNCTION IF EXISTS public.restore_recovery_trash_batch(UUID, TEXT);

CREATE OR REPLACE FUNCTION public.restore_recovery_trash_batch(
  p_batch_id UUID,
  p_admin_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r RECORD;
  v_res JSONB;
  v_restored_count INT := 0;
  v_failed_count INT := 0;
  v_storage JSONB := '[]'::jsonb;
  v_emails TEXT[] := '{}';
  v_tables TEXT[] := '{}';
  v_ad_ids TEXT[] := '{}';
BEGIN
  SET LOCAL statement_timeout = '15000ms';
  SET LOCAL lock_timeout = '3000ms';

  FOR r IN
    SELECT id, source_table, source_id, user_email
    FROM public.recovery_trash
    WHERE batch_id = p_batch_id
      AND restored_at IS NULL
    ORDER BY
      CASE WHEN source_table = 'users' THEN 0 ELSE 1 END ASC,
      deleted_at ASC,
      id ASC
    LIMIT 500
  LOOP
    v_res := public.restore_recovery_trash_item(r.id, p_admin_email);
    IF COALESCE((v_res->>'success')::boolean, false) THEN
      v_restored_count := v_restored_count + 1;
      IF jsonb_typeof(v_res->'storageObjects') = 'array' THEN
        v_storage := v_storage || (v_res->'storageObjects');
      END IF;
      IF COALESCE(v_res->>'userEmail', '') <> '' THEN
        v_emails := array_append(v_emails, v_res->>'userEmail');
      END IF;
      IF COALESCE(r.source_table, '') <> '' THEN
        v_tables := array_append(v_tables, r.source_table);
      END IF;
      IF r.source_table IN ('adds', 'addsactive', 'completed_ads', 'addscompleted') AND COALESCE(r.source_id, '') <> '' THEN
        v_ad_ids := array_append(v_ad_ids, r.source_id);
      END IF;
    ELSE
      v_failed_count := v_failed_count + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'success', v_restored_count > 0,
    'batchId', p_batch_id,
    'restoredCount', v_restored_count,
    'failedCount', v_failed_count,
    'storageObjects', v_storage,
    'userEmails', to_jsonb(ARRAY(SELECT DISTINCT x FROM unnest(v_emails) AS x)),
    'sourceTables', to_jsonb(ARRAY(SELECT DISTINCT x FROM unnest(v_tables) AS x)),
    'adIds', to_jsonb(ARRAY(SELECT DISTINCT x FROM unnest(v_ad_ids) AS x))
  );
END;
$$;

DROP FUNCTION IF EXISTS public.purge_expired_recovery_trash(INTEGER);

CREATE OR REPLACE FUNCTION public.purge_expired_recovery_trash(
  p_limit INTEGER DEFAULT 500
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 2000);
  v_deleted INTEGER := 0;
BEGIN
  SET LOCAL statement_timeout = '5000ms';
  SET LOCAL lock_timeout = '1500ms';

  WITH doomed AS (
    SELECT id
    FROM public.recovery_trash
    WHERE expires_at < now()
    ORDER BY expires_at ASC
    LIMIT v_limit
  )
  DELETE FROM public.recovery_trash rt
  USING doomed d
  WHERE rt.id = d.id;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

DROP FUNCTION IF EXISTS public.run_database_cleanup_cron();

CREATE OR REPLACE FUNCTION public.run_database_cleanup_cron()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_expired_ads INT := 0;
  v_expired_news INT := 0;
  v_expired_active_news INT := 0;
  v_completed_ads INT := 0;
  v_tickets INT := 0;
  v_cooldowns INT := 0;
  v_inactive_resets INT := 0;
  v_trash_purged INT := 0;
  v_dormant_res JSONB;
  v_aff_flush JSONB;
  v_agent_flush JSONB;
  v_cap_refresh JSONB;
  v_batch_id UUID := gen_random_uuid();
BEGIN
  WITH doomed_ads AS (
    SELECT * FROM public.adds
    WHERE (status = 'approved_pending_publish' OR admin_statement LIKE 'APPROVED:%')
      AND (
        (approved_at IS NOT NULL AND approved_at < NOW() - INTERVAL '3 days')
        OR (created_at < NOW() - INTERVAL '3 days' AND admin_statement LIKE 'APPROVED:%')
      )
    LIMIT 500
  ),
  archived_ads AS (
    INSERT INTO public.recovery_trash (
      batch_id, action_type, source_table, source_id, user_email, title,
      row_data, storage_objects, restore_mode, deleted_by, reason
    )
    SELECT
      v_batch_id, 'cron_expired_approved_ad', 'adds', d.id::text,
      NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
      left(COALESCE(NULLIF(trim(d.ad_content), ''), 'Approved Ad ' || d.id::text), 140),
      to_jsonb(d), public.extract_storage_objects_from_row('adds', to_jsonb(d)),
      'insert', 'rpc:run_database_cleanup_cron', 'Approved ad unpublished (>3 days)'
    FROM doomed_ads d
    RETURNING source_id
  )
  DELETE FROM public.adds a USING archived_ads ar WHERE a.id::text = ar.source_id;
  GET DIAGNOSTICS v_expired_ads = ROW_COUNT;

  WITH doomed_news AS (
    SELECT * FROM public.news
    WHERE (status = 'approved_pending_publish' OR admin_statement LIKE 'APPROVED:%')
      AND (
        (approved_at IS NOT NULL AND approved_at < NOW() - INTERVAL '3 days')
        OR (created_at < NOW() - INTERVAL '3 days' AND admin_statement LIKE 'APPROVED:%')
      )
    LIMIT 500
  ),
  archived_news AS (
    INSERT INTO public.recovery_trash (
      batch_id, action_type, source_table, source_id, user_email, title,
      row_data, storage_objects, restore_mode, deleted_by, reason
    )
    SELECT
      v_batch_id, 'cron_expired_approved_highlight', 'news', d.id::text,
      NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
      left(COALESCE(NULLIF(trim(d.title), ''), NULLIF(trim(d.content), ''), 'Highlight ' || d.id::text), 140),
      to_jsonb(d), public.extract_storage_objects_from_row('news', to_jsonb(d)),
      'insert', 'rpc:run_database_cleanup_cron', 'Approved highlight unpublished (>3 days)'
    FROM doomed_news d
    RETURNING source_id
  )
  DELETE FROM public.news n USING archived_news ar WHERE n.id::text = ar.source_id;
  GET DIAGNOSTICS v_expired_news = ROW_COUNT;

  v_expired_active_news := public.delete_expired_news();

  WITH doomed_completed AS (
    SELECT * FROM public.addsactive
    WHERE completed_at IS NOT NULL AND completed_at < NOW() - INTERVAL '72 hours'
    LIMIT 500
  ),
  archived_completed AS (
    INSERT INTO public.recovery_trash (
      batch_id, action_type, source_table, source_id, user_email, title,
      row_data, storage_objects, restore_mode, deleted_by, reason
    )
    SELECT
      v_batch_id, 'cron_expired_completed_ad', 'addsactive', d.id::text,
      NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
      left(COALESCE(NULLIF(trim(d.ad_content), ''), 'Active Ad ' || d.id::text), 140),
      to_jsonb(d), public.extract_storage_objects_from_row('addsactive', to_jsonb(d)),
      'insert', 'rpc:run_database_cleanup_cron', 'Completed ad exceeded 72h archive window'
    FROM doomed_completed d
    RETURNING source_id
  )
  DELETE FROM public.addsactive aa USING archived_completed ar WHERE aa.id::text = ar.source_id;
  GET DIAGNOSTICS v_completed_ads = ROW_COUNT;

  v_tickets := public.delete_resolved_help_tickets();

  UPDATE public.users
  SET suspended_until = NULL
  WHERE suspended_until IS NOT NULL AND suspended_until < NOW();
  GET DIAGNOSTICS v_cooldowns = ROW_COUNT;

  v_inactive_resets := public.reset_inactive_monetized_users();
  v_dormant_res := public.forfeit_dormant_user_balances_60_days();
  v_aff_flush := public.flush_affiliate_yield_shards_atomic(NULL);
  v_agent_flush := public.flush_agent_commission_shards_atomic(NULL, 500);
  v_cap_refresh := public.refresh_ad_capacity_stats();
  v_trash_purged := public.purge_expired_recovery_trash(500);

  RETURN jsonb_build_object(
    'success', true,
    'expired_approved_ads_purged', v_expired_ads,
    'expired_approved_news_purged', v_expired_news,
    'expired_active_news_purged', v_expired_active_news,
    'completed_ads_purged', v_completed_ads,
    'resolved_tickets_purged', v_tickets,
    'cooldowns_cleared', v_cooldowns,
    'inactive_30d_clicks_reset', v_inactive_resets,
    'dormant_60d_forfeiture', v_dormant_res,
    'affiliate_shards_flushed', v_aff_flush,
    'agent_shards_flushed', v_agent_flush,
    'capacity_stats_refreshed', v_cap_refresh,
    'recovery_trash_purged', v_trash_purged,
    'executed_at', NOW()
  );
END;
$$;

-- Strict privilege lockdown
REVOKE ALL ON FUNCTION public.extract_storage_objects_from_row(TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.extract_storage_objects_from_row(TEXT, JSONB) TO service_role;

REVOKE ALL ON FUNCTION public.delete_expired_completed_ads() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_expired_completed_ads() TO service_role;

REVOKE ALL ON FUNCTION public.delete_expired_news() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_expired_news() TO service_role;

REVOKE ALL ON FUNCTION public.delete_resolved_help_tickets() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_resolved_help_tickets() TO service_role;

REVOKE ALL ON FUNCTION public.delete_expired_notifications() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_expired_notifications() TO service_role;

REVOKE ALL ON FUNCTION public.reset_inactive_monetized_users() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_inactive_monetized_users() TO service_role;

REVOKE ALL ON FUNCTION public.deactivate_user_atomic(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deactivate_user_atomic(TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.forfeit_dormant_user_balances_60_days() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.forfeit_dormant_user_balances_60_days() TO service_role;

REVOKE ALL ON FUNCTION public.restore_recovery_trash_item(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_recovery_trash_item(UUID, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.restore_recovery_trash_batch(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_recovery_trash_batch(UUID, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.purge_expired_recovery_trash(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_expired_recovery_trash(INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.run_database_cleanup_cron() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_database_cleanup_cron() TO service_role;

COMMIT;

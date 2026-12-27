-- ============================================================================
-- Migration: 20261226210000_harden_recovery_rpcs_and_search_path.sql
-- Purpose:   Step 6 / H1.4 Recovery Trash RPC Hardening
--   1. Expand permanent-deletion action blocklist in
--      `restore_recovery_trash_item` and `restore_recovery_trash_batch` to
--      include `user_deactivate`, `admin_delete_user`, and
--      `report_ban_advertiser`.
--   2. Pin `SET search_path = pg_catalog, public, pg_temp` on
--      `restore_recovery_trash_item`, `restore_recovery_trash_batch`,
--      `purge_expired_recovery_trash`, `delete_expired_notifications`, and
--      `ensure_recovery_trash_partitions`.
--
-- Idempotent & transaction-safe.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. Harden restore_recovery_trash_item (expanded permanent-deletion blocklist
--    + explicit pg_temp-safe search_path)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.restore_recovery_trash_item(
  p_trash_id UUID,
  p_admin_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_item public.recovery_trash%ROWTYPE;
  v_clean_row JSONB;
  v_email TEXT;
  v_rel JSONB;
  v_rel_table TEXT;
  v_rel_elem JSONB;
  v_has_resolved_forfeiture BOOLEAN := FALSE;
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
  SET LOCAL statement_timeout = '10s';
  SET LOCAL lock_timeout = '3s';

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

  -- Permanent erasure policy: deactivated/deleted users, bans & dormancy forfeitures CANNOT be restored
  IF v_item.action_type IN (
    'user_deactivate',
    'admin_delete_user',
    'account_deactivation',
    'account_deactivation_asset',
    'cron_dormancy_forfeiture',
    'report_ban_advertiser'
  )
  OR (v_item.source_table = 'users' AND v_item.restore_mode <> 'update_fields') THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'PERMANENT_ERASURE_NON_RESTORABLE',
      'error', 'Account deactivation and permanent deletion records cannot be restored or un-pseudonymised.'
    );
  END IF;

  IF NOT (v_item.source_table = ANY(v_allowed_tables)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported source_table: ' || v_item.source_table);
  END IF;

  IF to_regclass('public.' || v_item.source_table) IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Target table does not exist: ' || v_item.source_table);
  END IF;

  v_email := NULLIF(lower(trim(COALESCE(v_item.user_email, v_item.row_data->>'email', v_item.row_data->>'user_email', ''))), '');

  -- Do not restore assets for a permanently deactivated user
  IF v_email IS NOT NULL AND to_regclass('public.deactivated_users') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.deactivated_users du WHERE lower(trim(du.email)) = v_email) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'ACCOUNT_PERMANENTLY_DELETED',
      'error', 'Cannot restore records for a permanently deleted account.'
    );
  END IF;

  IF v_email IS NOT NULL AND to_regclass('public.forfeited_balances') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM public.forfeited_balances
      WHERE lower(trim(user_email)) = v_email
        AND status = 'RESOLVED'
    ) INTO v_has_resolved_forfeiture;
  END IF;

  IF v_item.restore_mode = 'update_fields' AND v_item.source_table = 'users' THEN
    -- Reversible non-deletion field rollback only (e.g. 30-day monetization reset)
    v_clean_row := v_item.row_data;
    UPDATE public.users
    SET
      monetized = COALESCE(v_clean_row->>'monetized', monetized),
      monetized_at = COALESCE(NULLIF(v_clean_row->>'monetized_at', '')::timestamptz, monetized_at),
      monetization_clicks = COALESCE(NULLIF(v_clean_row->>'monetization_clicks', '')::integer, monetization_clicks),
      atw_tier = COALESCE(NULLIF(v_clean_row->>'atw_tier', ''), atw_tier),
      attention_worth_score = COALESCE(NULLIF(v_clean_row->>'attention_worth_score', '')::numeric, attention_worth_score),
      balance = CASE
        WHEN v_has_resolved_forfeiture THEN balance
        ELSE COALESCE(NULLIF(v_clean_row->>'balance', '')::numeric, balance)
      END,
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
  ELSE
    v_clean_row := v_item.row_data - '_recovery_ledger_pseudonym';
    EXECUTE format(
      'INSERT INTO public.%I SELECT (jsonb_populate_record(NULL::public.%I, $1)).* ON CONFLICT DO NOTHING',
      v_item.source_table,
      v_item.source_table
    ) USING v_clean_row;
  END IF;

  IF jsonb_typeof(v_item.related_rows) = 'array' AND jsonb_array_length(v_item.related_rows) > 0 THEN
    FOR v_rel IN SELECT * FROM jsonb_array_elements(v_item.related_rows) LOOP
      v_rel_table := COALESCE(v_rel->>'table', '');
      IF v_rel_table = ANY(v_allowed_tables) AND v_rel_table <> 'users' AND to_regclass('public.' || v_rel_table) IS NOT NULL THEN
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
    'balanceZeroedDueToResolvedForfeiture', v_has_resolved_forfeiture,
    'storageObjects', COALESCE(v_item.storage_objects, '[]'::jsonb)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.restore_recovery_trash_item(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_recovery_trash_item(UUID, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Harden restore_recovery_trash_batch (expanded permanent-deletion blocklist
--    + explicit pg_temp-safe search_path)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.restore_recovery_trash_batch(
  p_batch_id UUID,
  p_admin_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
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
      AND action_type NOT IN (
        'user_deactivate',
        'admin_delete_user',
        'account_deactivation',
        'account_deactivation_asset',
        'cron_dormancy_forfeiture',
        'report_ban_advertiser'
      )
      AND NOT (source_table = 'users' AND restore_mode <> 'update_fields')
    ORDER BY deleted_at ASC, id ASC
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

REVOKE ALL ON FUNCTION public.restore_recovery_trash_batch(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_recovery_trash_batch(UUID, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Pin search_path = pg_catalog, public, pg_temp on purge_expired_recovery_trash,
--    delete_expired_notifications, and ensure_recovery_trash_partitions
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ensure_recovery_trash_partitions(
  p_weeks_ahead INTEGER DEFAULT 4
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_weeks INTEGER := LEAST(GREATEST(COALESCE(p_weeks_ahead, 4), 1), 16);
  v_base_week TIMESTAMPTZ := date_trunc('week', timezone('UTC', now())) AT TIME ZONE 'UTC';
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_part_name TEXT;
  v_created INTEGER := 0;
  v_i INTEGER;
BEGIN
  SET LOCAL lock_timeout = '1500ms';
  SET LOCAL statement_timeout = '4000ms';

  FOR v_i IN 0..v_weeks LOOP
    v_start := v_base_week + (v_i * INTERVAL '7 days');
    v_end := v_start + INTERVAL '7 days';
    v_part_name := 'recovery_trash_w' || to_char(v_start AT TIME ZONE 'UTC', 'YYYYMMDD');
    IF to_regclass('public.' || v_part_name) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.recovery_trash FOR VALUES FROM (%L) TO (%L)',
        v_part_name,
        v_start,
        v_end
      );
      v_created := v_created + 1;
    END IF;
  END LOOP;

  RETURN v_created;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_recovery_trash_partitions(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_recovery_trash_partitions(INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.purge_expired_recovery_trash(
  p_limit INTEGER DEFAULT 2000,
  p_max_batches INTEGER DEFAULT 10
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 2000), 100), 5000);
  v_max_batches INTEGER := LEAST(GREATEST(COALESCE(p_max_batches, 10), 1), 25);
  v_partitions_dropped INTEGER := 0;
  v_total_deleted INTEGER := 0;
  v_batch_deleted INTEGER := 0;
  v_batch_idx INTEGER := 0;
  v_has_more BOOLEAN := FALSE;
  v_part_end TIMESTAMPTZ;
  v_still_active BOOLEAN;
  r_part RECORD;
BEGIN
  SET LOCAL statement_timeout = '8000ms';
  SET LOCAL lock_timeout = '1500ms';

  PERFORM public.ensure_recovery_trash_partitions(4);

  FOR r_part IN
    SELECT c.relname
    FROM pg_catalog.pg_inherits i
    JOIN pg_catalog.pg_class p ON p.oid = i.inhparent
    JOIN pg_catalog.pg_namespace n ON n.oid = p.relnamespace
    JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
    WHERE n.nspname = 'public'
      AND p.relname = 'recovery_trash'
      AND c.relname ~ '^recovery_trash_w[0-9]{8}$'
    ORDER BY c.relname ASC
  LOOP
    v_part_end := (to_date(substring(r_part.relname FROM 17 FOR 8), 'YYYYMMDD')::timestamp AT TIME ZONE 'UTC') + INTERVAL '7 days';
    IF v_part_end <= (now() - INTERVAL '30 days') THEN
      EXECUTE format(
        'SELECT EXISTS (SELECT 1 FROM public.%I WHERE expires_at >= now() LIMIT 1)',
        r_part.relname
      ) INTO v_still_active;

      IF NOT COALESCE(v_still_active, false) THEN
        EXECUTE format('DROP TABLE IF EXISTS public.%I', r_part.relname);
        v_partitions_dropped := v_partitions_dropped + 1;
      END IF;
    END IF;
  END LOOP;

  FOR v_batch_idx IN 1..v_max_batches LOOP
    WITH doomed AS (
      SELECT id, deleted_at
      FROM public.recovery_trash
      WHERE expires_at < now()
      ORDER BY expires_at ASC
      LIMIT v_limit
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM public.recovery_trash rt
    USING doomed d
    WHERE rt.id = d.id
      AND rt.deleted_at = d.deleted_at;

    GET DIAGNOSTICS v_batch_deleted = ROW_COUNT;
    v_total_deleted := v_total_deleted + COALESCE(v_batch_deleted, 0);
    EXIT WHEN COALESCE(v_batch_deleted, 0) < v_limit;
  END LOOP;

  SELECT EXISTS (
    SELECT 1
    FROM public.recovery_trash
    WHERE expires_at < now()
    LIMIT 1
  ) INTO v_has_more;

  RETURN jsonb_build_object(
    'success', true,
    'partitionsDropped', v_partitions_dropped,
    'rowsDeleted', v_total_deleted,
    'hasMore', COALESCE(v_has_more, false)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.purge_expired_recovery_trash(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_expired_recovery_trash(INTEGER, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.delete_expired_notifications()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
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
      SELECT id
      FROM public.notifications
      WHERE created_at IS NOT NULL AND created_at < v_cutoff
      ORDER BY created_at ASC
      LIMIT 1000
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM public.notifications n
    USING doomed d
    WHERE n.id = d.id;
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
      FOR UPDATE SKIP LOCKED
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

REVOKE ALL ON FUNCTION public.delete_expired_notifications() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_expired_notifications() TO service_role;

COMMIT;

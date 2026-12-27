-- ============================================================================
-- Migration: 20261223070000_fix_hourly_purge_expired_approved_campaigns.sql
-- Purpose:
--   Fix the `hourly-purge-expired-approved-campaigns` pg_cron job originally
--   registered in migrations 012 & 013, which ran an unbounded hard DELETE on
--   public.adds and public.news without:
--     1. Guarding paid campaigns (`COALESCE(payment_status, 'unpaid') <> 'paid'`)
--     2. Archiving rows to `public.recovery_trash` before deletion
--     3. Bounding batch size with `FOR UPDATE SKIP LOCKED`
--     4. Respecting `approved_at` before falling back to `created_at`
--
--   Creates `public.purge_expired_approved_campaigns(p_batch_size INT)` as the
--   safe SECURITY DEFINER procedure and reschedules the hourly pg_cron job to
--   invoke it. Does NOT modify already-applied migrations 012/013.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.purge_expired_approved_campaigns(
  p_batch_size INT DEFAULT 500
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_batch_size INT := LEAST(GREATEST(COALESCE(p_batch_size, 500), 1), 2000);
  v_batch_id UUID := gen_random_uuid();
  v_expired_ads INT := 0;
  v_expired_news INT := 0;
BEGIN
  SET LOCAL statement_timeout = '5000ms';
  SET LOCAL lock_timeout = '1500ms';

  -- 1. Archive & purge expired approved unpaid ads (> 3 days from approval timestamp)
  WITH doomed_ads AS (
    SELECT *
    FROM public.adds
    WHERE (status = 'approved_pending_publish' OR admin_statement LIKE 'APPROVED:%')
      AND COALESCE(payment_status, 'unpaid') <> 'paid'
      AND COALESCE(approved_at, created_at) < NOW() - INTERVAL '3 days'
    LIMIT v_batch_size
    FOR UPDATE SKIP LOCKED
  ),
  archived_ads AS (
    INSERT INTO public.recovery_trash (
      batch_id, action_type, source_table, source_id, user_email, title,
      row_data, storage_objects, restore_mode, deleted_by, reason
    )
    SELECT
      v_batch_id,
      'cron_expired_approved_ad',
      'adds',
      d.id::text,
      NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
      left(COALESCE(NULLIF(trim(d.ad_content), ''), 'Approved Ad ' || d.id::text), 140),
      to_jsonb(d),
      public.extract_storage_objects_from_row('adds', to_jsonb(d)),
      'insert',
      'rpc:purge_expired_approved_campaigns',
      'Approved ad unpublished (>3 days)'
    FROM doomed_ads d
    RETURNING source_id
  )
  DELETE FROM public.adds a
  USING archived_ads ar
  WHERE a.id = ar.source_id::uuid;
  GET DIAGNOSTICS v_expired_ads = ROW_COUNT;

  -- 2. Archive & purge expired approved unpaid highlights (> 3 days from approval timestamp)
  WITH doomed_news AS (
    SELECT *
    FROM public.news
    WHERE (status = 'approved_pending_publish' OR admin_statement LIKE 'APPROVED:%')
      AND COALESCE(payment_status, 'unpaid') <> 'paid'
      AND COALESCE(approved_at, created_at) < NOW() - INTERVAL '3 days'
    LIMIT v_batch_size
    FOR UPDATE SKIP LOCKED
  ),
  archived_news AS (
    INSERT INTO public.recovery_trash (
      batch_id, action_type, source_table, source_id, user_email, title,
      row_data, storage_objects, restore_mode, deleted_by, reason
    )
    SELECT
      v_batch_id,
      'cron_expired_approved_highlight',
      'news',
      d.id::text,
      NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
      left(COALESCE(NULLIF(trim(d.title), ''), NULLIF(trim(d.content), ''), 'Highlight ' || d.id::text), 140),
      to_jsonb(d),
      public.extract_storage_objects_from_row('news', to_jsonb(d)),
      'insert',
      'rpc:purge_expired_approved_campaigns',
      'Approved highlight unpublished (>3 days)'
    FROM doomed_news d
    RETURNING source_id
  )
  DELETE FROM public.news n
  USING archived_news ar
  WHERE n.id = ar.source_id::uuid;
  GET DIAGNOSTICS v_expired_news = ROW_COUNT;

  RETURN jsonb_build_object(
    'success', true,
    'expired_approved_ads_purged', v_expired_ads,
    'expired_approved_news_purged', v_expired_news,
    'batch_size', v_batch_size,
    'executed_at', NOW()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.purge_expired_approved_campaigns(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_expired_approved_campaigns(INT) TO service_role;

-- Replace the legacy inline hard-DELETE pg_cron job with the safe RPC above
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
     AND EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron') THEN
    PERFORM cron.unschedule('hourly-purge-expired-approved-campaigns')
    WHERE EXISTS (
      SELECT 1 FROM cron.job WHERE jobname = 'hourly-purge-expired-approved-campaigns'
    );

    PERFORM cron.schedule(
      'hourly-purge-expired-approved-campaigns',
      '0 * * * *',
      'SELECT public.purge_expired_approved_campaigns(500);'
    );
  END IF;
END $$;

COMMIT;

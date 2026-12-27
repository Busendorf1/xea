-- ==============================================================================
-- Migration: 20261225080000_unify_moderation_boost_freeze_rec11.sql
-- Purpose:   Rec #11 (P1 #3) — Unify campaign moderation report counts with the
--            boost freeze rule (distinct pending reporters >= 3 OR escalated status).
--
-- Changes:
--   `get_campaign_moderation_counts(p_ad_ids UUID[])` now returns:
--     - `reportsMap`: distinct pending reporters per `ad_id` (excludes dismissed
--       rows and deduplicates multiple report rows by the same reporter email;
--       NEVER leaks reporter PII or raw reporter identifiers).
--     - `dismissalsMap`: unchanged (`blocked_ads` row count per `ad_id`).
--     - `escalatedReportsMap`: `{ [ad_id]: true }` when any row exists with status
--       in ('action_taken', 'suspended', 'rejected', 'removed', 'banned').
--
--   Preserves Rec #27 timeouts (`statement_timeout = '5s'`, `lock_timeout = '2s'`).
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.get_campaign_moderation_counts(
  p_ad_ids UUID[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_reports JSONB := '{}'::JSONB;
  v_dismissals JSONB := '{}'::JSONB;
  v_escalated JSONB := '{}'::JSONB;
BEGIN
  IF p_ad_ids IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
    RETURN jsonb_build_object(
      'reportsMap', v_reports,
      'dismissalsMap', v_dismissals,
      'escalatedReportsMap', v_escalated
    );
  END IF;

  SELECT COALESCE(jsonb_object_agg(ad_id::TEXT, cnt), '{}'::JSONB)
    INTO v_reports
  FROM (
    SELECT
      ad_id,
      COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(reporter_email)), ''), id::TEXT))::BIGINT AS cnt
    FROM public.ad_reports
    WHERE ad_id = ANY(p_ad_ids)
      AND LOWER(TRIM(COALESCE(status, ''))) = 'pending'
    GROUP BY ad_id
  ) r;

  SELECT COALESCE(jsonb_object_agg(ad_id::TEXT, true), '{}'::JSONB)
    INTO v_escalated
  FROM (
    SELECT DISTINCT ad_id
    FROM public.ad_reports
    WHERE ad_id = ANY(p_ad_ids)
      AND LOWER(TRIM(COALESCE(status, ''))) IN (
        'action_taken',
        'suspended',
        'rejected',
        'removed',
        'banned'
      )
  ) e;

  SELECT COALESCE(jsonb_object_agg(ad_id::TEXT, cnt), '{}'::JSONB)
    INTO v_dismissals
  FROM (
    SELECT ad_id, COUNT(*)::BIGINT AS cnt
    FROM public.blocked_ads
    WHERE ad_id = ANY(p_ad_ids)
    GROUP BY ad_id
  ) d;

  RETURN jsonb_build_object(
    'reportsMap', v_reports,
    'dismissalsMap', v_dismissals,
    'escalatedReportsMap', v_escalated
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_campaign_moderation_counts(UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_campaign_moderation_counts(UUID[]) TO service_role;

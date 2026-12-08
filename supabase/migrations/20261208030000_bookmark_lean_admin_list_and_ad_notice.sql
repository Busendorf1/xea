-- ============================================================================
-- Migration: 20261208030000_bookmark_lean_admin_list_and_ad_notice.sql
-- Purpose:   Ultra-lean Admin Bookmark Messages List & Advertiser Ad-Card Notice
--   1. Add sparse JSONB column `bookmark_moderation_notice` on ad tables so
--      advertisers see message deletion / suspension / permanent ban details
--      directly on their ad card via existing `SELECT *` with ZERO extra DB queries.
--   2. Create `admin_list_bookmark_messages_lean` RPC returning ONLY
--      (id, ad_id, message, created_at), deduplicated per ad + message, with
--      ZERO joins on active list scans and LIMIT + 1 pagination (NO COUNT(*)).
--   3. Strict service_role EXECUTE lockdown.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. Denormalized moderation notice column on ad tables (returned by existing SELECT *)
ALTER TABLE IF EXISTS public.addsactive
  ADD COLUMN IF NOT EXISTS bookmark_moderation_notice JSONB DEFAULT NULL;

ALTER TABLE IF EXISTS public.completed_ads
  ADD COLUMN IF NOT EXISTS bookmark_moderation_notice JSONB DEFAULT NULL;

ALTER TABLE IF EXISTS public.adds
  ADD COLUMN IF NOT EXISTS bookmark_moderation_notice JSONB DEFAULT NULL;

ALTER TABLE IF EXISTS public.addscompleted
  ADD COLUMN IF NOT EXISTS bookmark_moderation_notice JSONB DEFAULT NULL;

-- 2. Ultra-lean deduplicated Admin Bookmark Messages list RPC (ZERO joins, NO COUNT(*))
DROP FUNCTION IF EXISTS public.admin_list_bookmark_messages_lean(INTEGER, INTEGER, UUID, TEXT, BOOLEAN);

CREATE OR REPLACE FUNCTION public.admin_list_bookmark_messages_lean(
  p_limit INTEGER DEFAULT 50,
  p_offset INTEGER DEFAULT 0,
  p_search_ad_id UUID DEFAULT NULL,
  p_search_email TEXT DEFAULT NULL,
  p_restricted_only BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
  v_offset INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
  v_search_email TEXT := NULLIF(lower(trim(COALESCE(p_search_email, ''))), '');
  v_restricted_only BOOLEAN := COALESCE(p_restricted_only, false);
  v_row_count INTEGER := 0;
  v_has_more BOOLEAN := false;
  v_items JSONB := '[]'::jsonb;
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1000ms';

  WITH deduped AS (
    SELECT DISTINCT ON (m.ad_id, lower(trim(m.message)))
      m.id,
      m.ad_id,
      m.message,
      m.created_at
    FROM public.ad_bookmark_messages m
    WHERE (p_search_ad_id IS NULL OR m.ad_id = p_search_ad_id)
      AND (v_search_email IS NULL OR m.advertiser_email = v_search_email)
      AND (
        NOT v_restricted_only
        OR EXISTS (
          SELECT 1
          FROM public.users u
          WHERE u.email = lower(trim(m.advertiser_email))
            AND (
              COALESCE(u.bookmark_perm_banned, false) = true
              OR (u.bookmark_restricted_until IS NOT NULL AND u.bookmark_restricted_until > now())
            )
        )
      )
    ORDER BY
      m.ad_id,
      lower(trim(m.message)),
      m.created_at DESC,
      m.id DESC
  ),
  paged_plus_one AS (
    SELECT
      d.id,
      d.ad_id,
      d.message,
      d.created_at
    FROM deduped d
    ORDER BY d.created_at DESC, d.id DESC
    LIMIT (v_limit + 1)
    OFFSET v_offset
  ),
  limited AS (
    SELECT
      p.id,
      p.ad_id,
      p.message,
      p.created_at
    FROM paged_plus_one p
    LIMIT v_limit
  )
  SELECT
    (SELECT COUNT(*)::INTEGER FROM paged_plus_one),
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', l.id,
            'ad_id', l.ad_id,
            'message', l.message,
            'created_at', l.created_at
          )
          ORDER BY l.created_at DESC, l.id DESC
        )
        FROM limited l
      ),
      '[]'::jsonb
    )
  INTO v_row_count, v_items;

  v_has_more := COALESCE(v_row_count, 0) > v_limit;

  RETURN jsonb_build_object(
    'items', COALESCE(v_items, '[]'::jsonb),
    'hasMore', v_has_more
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_bookmark_messages_lean(INTEGER, INTEGER, UUID, TEXT, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_list_bookmark_messages_lean(INTEGER, INTEGER, UUID, TEXT, BOOLEAN)
  TO service_role;

COMMIT;

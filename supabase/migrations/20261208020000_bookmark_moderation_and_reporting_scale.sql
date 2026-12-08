-- ============================================================================
-- Migration: 20261208020000_bookmark_moderation_and_reporting_scale.sql
-- Purpose:   Bookmark Moderation, Admin Dedup Listing, Ad Reporting Scale & Zero-ILIKE Indexes
--   1. Add bookmark moderation columns & partial index on public.users
--   2. Add admin listing indexes on public.ad_bookmark_messages
--   3. Create admin_list_bookmark_messages_dedup RPC (exact indexed filters, ZERO ILIKE, ZERO duplicates)
--   4. Enforce bookmark restriction inside send_ad_bookmark_message_atomic,
--      toggle_ad_bookmark_atomic (block add/toggle-add, allow remove), and
--      flush_bookmark_messages_batch (skip restricted users cleanly)
--   5. Deduplicate public.ad_reports, add unique & scale indexes, and create
--      submit_ad_report_atomic RPC
--   6. Add zero-.ilike exact scale indexes on users, help_tickets, payout_requests, payments
--   7. Strict service_role EXECUTE lockdown on all new/replaced RPCs
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. Bookmark moderation columns & partial index on public.users
ALTER TABLE IF EXISTS public.users
  ADD COLUMN IF NOT EXISTS bookmark_restricted_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS bookmark_perm_banned BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS bookmark_restriction_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_users_bookmark_restricted
  ON public.users (email)
  WHERE bookmark_perm_banned = true OR bookmark_restricted_until IS NOT NULL;

-- 2. Admin bookmark message listing indexes
CREATE INDEX IF NOT EXISTS idx_ad_bookmark_messages_created_desc
  ON public.ad_bookmark_messages (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_ad_bookmark_messages_adv_created
  ON public.ad_bookmark_messages (advertiser_email, created_at DESC);

-- 3. Deduplicated Admin Bookmark Messages Listing RPC (exact indexed filters, ZERO ILIKE)
DROP FUNCTION IF EXISTS public.admin_list_bookmark_messages_dedup(INTEGER, INTEGER, UUID, TEXT, BOOLEAN);

CREATE OR REPLACE FUNCTION public.admin_list_bookmark_messages_dedup(
  p_limit INTEGER DEFAULT 20,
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
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100);
  v_offset INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
  v_search_email TEXT := NULLIF(lower(trim(COALESCE(p_search_email, ''))), '');
  v_restricted_only BOOLEAN := COALESCE(p_restricted_only, false);
  v_total INTEGER := 0;
  v_items JSONB := '[]'::jsonb;
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  WITH deduped AS (
    SELECT DISTINCT ON (m.ad_id, lower(trim(m.advertiser_email)), lower(trim(m.message)))
      m.id,
      m.ad_id,
      lower(trim(m.advertiser_email)) AS advertiser_email,
      m.message,
      m.created_at,
      u.bookmark_restricted_until,
      COALESCE(u.bookmark_perm_banned, false) AS bookmark_perm_banned,
      u.bookmark_restriction_reason
    FROM public.ad_bookmark_messages m
    LEFT JOIN public.users u
      ON u.email = lower(trim(m.advertiser_email))
    WHERE (p_search_ad_id IS NULL OR m.ad_id = p_search_ad_id)
      AND (v_search_email IS NULL OR m.advertiser_email = v_search_email)
      AND (
        NOT v_restricted_only
        OR COALESCE(u.bookmark_perm_banned, false) = true
        OR (u.bookmark_restricted_until IS NOT NULL AND u.bookmark_restricted_until > now())
      )
    ORDER BY
      m.ad_id,
      lower(trim(m.advertiser_email)),
      lower(trim(m.message)),
      m.created_at DESC,
      m.id DESC
  ),
  total_cte AS (
    SELECT COUNT(*)::INTEGER AS total_count
    FROM deduped
  ),
  paged AS (
    SELECT
      d.id,
      d.ad_id,
      d.advertiser_email,
      d.message,
      d.created_at,
      d.bookmark_restricted_until,
      d.bookmark_perm_banned,
      d.bookmark_restriction_reason,
      CASE
        WHEN a.id IS NOT NULL THEN
          CASE
            WHEN a.completed_at IS NOT NULL
              OR (COALESCE(a.impressions, 0) > 0 AND COALESCE(a.impression_count, 0) >= a.impressions)
              THEN 'completed'
            WHEN COALESCE(a.is_paused, false) = true THEN 'paused'
            ELSE 'active'
          END
        WHEN c.id IS NOT NULL THEN 'completed'
        ELSE 'deleted'
      END AS ad_status,
      left(COALESCE(NULLIF(trim(COALESCE(a.ad_content, c.ad_content, '')), ''), ''), 160) AS ad_content_preview,
      GREATEST(0, COALESCE(a.bookmark_count, c.bookmark_count, 0))::INTEGER AS bookmark_count
    FROM deduped d
    LEFT JOIN public.addsactive a ON a.id = d.ad_id
    LEFT JOIN public.completed_ads c ON c.id = d.ad_id
    ORDER BY d.created_at DESC, d.id DESC
    LIMIT v_limit
    OFFSET v_offset
  )
  SELECT
    t.total_count,
    COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', p.id,
            'ad_id', p.ad_id,
            'advertiser_email', p.advertiser_email,
            'message', p.message,
            'created_at', p.created_at,
            'ad_status', p.ad_status,
            'ad_content_preview', p.ad_content_preview,
            'bookmark_count', p.bookmark_count,
            'bookmark_restricted_until', p.bookmark_restricted_until,
            'bookmark_perm_banned', p.bookmark_perm_banned,
            'bookmark_restriction_reason', p.bookmark_restriction_reason
          )
          ORDER BY p.created_at DESC, p.id DESC
        )
        FROM paged p
      ),
      '[]'::jsonb
    )
  INTO v_total, v_items
  FROM total_cte t;

  RETURN jsonb_build_object(
    'items', COALESCE(v_items, '[]'::jsonb),
    'total', COALESCE(v_total, 0),
    'hasMore', (v_offset + jsonb_array_length(COALESCE(v_items, '[]'::jsonb))) < COALESCE(v_total, 0)
  );
END;
$$;

-- 4. Enforce bookmark restriction inside send_ad_bookmark_message_atomic
CREATE OR REPLACE FUNCTION public.send_ad_bookmark_message_atomic(
  p_advertiser_email TEXT,
  p_ad_id UUID,
  p_message TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_advertiser_email, '')));
  v_msg TEXT := trim(COALESCE(p_message, ''));
  v_perm_banned BOOLEAN := false;
  v_restricted_until TIMESTAMPTZ;
  v_restrict_reason TEXT;
  v_ad RECORD;
  v_recipient_count INTEGER := 0;
  v_has_any_bookmark BOOLEAN := false;
  v_sent_at TIMESTAMPTZ := now();
  v_next_allowed TIMESTAMPTZ;
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF v_email = '' OR p_ad_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Missing advertiser or campaign ID.');
  END IF;

  IF char_length(v_msg) < 1 OR char_length(v_msg) > 180 THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_MESSAGE', 'error', 'Message must be between 1 and 180 characters.');
  END IF;

  IF v_msg !~ '^[A-Za-z0-9\s.,?]+$' THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'UNSAFE_CHARACTERS',
      'error', 'Only plain words with fullstop, comma, and question mark are allowed.'
    );
  END IF;

  SELECT
    COALESCE(bookmark_perm_banned, false),
    bookmark_restricted_until,
    bookmark_restriction_reason
  INTO v_perm_banned, v_restricted_until, v_restrict_reason
  FROM public.users
  WHERE email = v_email
  LIMIT 1;

  IF COALESCE(v_perm_banned, false) = true OR (v_restricted_until IS NOT NULL AND v_restricted_until > now()) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BOOKMARK_RESTRICTED',
      'permanent', COALESCE(v_perm_banned, false),
      'restrictedUntil', v_restricted_until,
      'reason', v_restrict_reason,
      'error', CASE
        WHEN COALESCE(v_perm_banned, false) THEN 'Your bookmark privileges have been permanently restricted.'
        ELSE 'Your bookmark privileges are temporarily restricted.'
      END
    );
  END IF;

  SELECT id, user_email, completed_at, is_paused, impressions, impression_count, last_bookmark_message_at, bookmark_count
    INTO v_ad
  FROM public.addsactive
  WHERE id = p_ad_id
    AND lower(trim(user_email)) = v_email
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'CAMPAIGN_NOT_ACTIVE',
      'error', 'Only active campaigns you own can send bookmark reminders.'
    );
  END IF;

  IF v_ad.completed_at IS NOT NULL OR COALESCE(v_ad.is_paused, false) = true OR (COALESCE(v_ad.impressions, 0) > 0 AND COALESCE(v_ad.impression_count, 0) >= v_ad.impressions) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'CAMPAIGN_EXPIRED',
      'error', 'This campaign is paused or completed. Active campaigns only.'
    );
  END IF;

  v_recipient_count := GREATEST(0, COALESCE(v_ad.bookmark_count, 0));
  IF v_recipient_count <= 0 THEN
    SELECT EXISTS(
      SELECT 1 FROM public.ad_bookmarks WHERE ad_id = p_ad_id LIMIT 1
    ) INTO v_has_any_bookmark;

    IF NOT v_has_any_bookmark THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'NO_BOOKMARKS',
        'error', 'No users have bookmarked this ad yet.'
      );
    END IF;
    v_recipient_count := 1;
  END IF;

  IF v_ad.last_bookmark_message_at IS NOT NULL AND v_ad.last_bookmark_message_at > v_sent_at - interval '24 hours' THEN
    v_next_allowed := v_ad.last_bookmark_message_at + interval '24 hours';
    RETURN jsonb_build_object(
      'success', false,
      'code', 'COOLDOWN_24H',
      'nextAllowedAt', v_next_allowed,
      'error', 'You can only send 1 bookmark sales message every 24 hours per ad.'
    );
  END IF;

  INSERT INTO public.ad_bookmark_messages (ad_id, advertiser_email, message, created_at)
  VALUES (p_ad_id, v_email, v_msg, v_sent_at);

  UPDATE public.addsactive
  SET
    bookmark_count = GREATEST(COALESCE(bookmark_count, 0), v_recipient_count),
    last_bookmark_message = v_msg,
    last_bookmark_message_at = v_sent_at
  WHERE id = p_ad_id;

  INSERT INTO public.ad_bookmark_latest (ad_id, advertiser_email, message, sent_at)
  VALUES (p_ad_id, v_email, v_msg, v_sent_at)
  ON CONFLICT (ad_id) DO UPDATE
  SET
    advertiser_email = EXCLUDED.advertiser_email,
    message = EXCLUDED.message,
    sent_at = EXCLUDED.sent_at
  WHERE public.ad_bookmark_latest.sent_at <= EXCLUDED.sent_at;

  RETURN jsonb_build_object(
    'success', true,
    'adId', p_ad_id,
    'message', v_msg,
    'sentAt', v_sent_at,
    'recipientCount', v_recipient_count
  );
END;
$$;

-- 5. Enforce bookmark restriction inside toggle_ad_bookmark_atomic (block add/toggle-add, allow remove)
DROP FUNCTION IF EXISTS public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT);
DROP FUNCTION IF EXISTS public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT, BOOLEAN);

CREATE OR REPLACE FUNCTION public.toggle_ad_bookmark_atomic(
  p_user_email TEXT,
  p_ad_id UUID,
  p_action TEXT DEFAULT 'toggle',
  p_skip_ad_counter BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
  v_action TEXT := lower(trim(COALESCE(p_action, 'toggle')));
  v_exists BOOLEAN := FALSE;
  v_perm_banned BOOLEAN := FALSE;
  v_restricted_until TIMESTAMPTZ;
  v_restrict_reason TEXT;
  v_ad_exists BOOLEAN := FALSE;
  v_ad_active BOOLEAN := FALSE;
  v_allow_bookmark BOOLEAN := TRUE;
  v_affected INTEGER := 0;
  v_est_count INTEGER := 0;
  v_new_count INTEGER := 0;
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF p_ad_id IS NULL OR v_email = '' THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'INVALID_INPUT',
      'error', 'Missing user or ad.'
    );
  END IF;

  SELECT EXISTS(
    SELECT 1
    FROM public.ad_bookmarks
    WHERE user_email = v_email AND ad_id = p_ad_id
  ) INTO v_exists;

  IF v_action = 'remove' OR (v_action = 'toggle' AND v_exists) THEN
    DELETE FROM public.ad_bookmarks
    WHERE user_email = v_email AND ad_id = p_ad_id;

    GET DIAGNOSTICS v_affected = ROW_COUNT;

    IF v_affected > 0 AND NOT COALESCE(p_skip_ad_counter, FALSE) THEN
      UPDATE public.addsactive
      SET bookmark_count = GREATEST(0, COALESCE(bookmark_count, 0) - 1)
      WHERE id = p_ad_id
      RETURNING bookmark_count INTO v_new_count;

      IF NOT FOUND THEN
        UPDATE public.completed_ads
        SET bookmark_count = GREATEST(0, COALESCE(bookmark_count, 0) - 1)
        WHERE id = p_ad_id
        RETURNING bookmark_count INTO v_new_count;
      END IF;

      IF NOT FOUND THEN
        UPDATE public.addscompleted
        SET bookmark_count = GREATEST(0, COALESCE(bookmark_count, 0) - 1)
        WHERE id = p_ad_id
        RETURNING bookmark_count INTO v_new_count;
      END IF;
    ELSE
      SELECT COALESCE(bookmark_count, 0) INTO v_new_count
      FROM public.addsactive WHERE id = p_ad_id LIMIT 1;

      IF NOT FOUND THEN
        SELECT COALESCE(bookmark_count, 0) INTO v_new_count
        FROM public.completed_ads WHERE id = p_ad_id LIMIT 1;
      END IF;

      IF NOT FOUND THEN
        SELECT COALESCE(bookmark_count, 0) INTO v_new_count
        FROM public.addscompleted WHERE id = p_ad_id LIMIT 1;
      END IF;

      IF v_affected > 0 AND COALESCE(p_skip_ad_counter, FALSE) THEN
        v_new_count := GREATEST(0, COALESCE(v_new_count, 0) - 1);
      END IF;
    END IF;

    RETURN jsonb_build_object(
      'success', true,
      'bookmarked', false,
      'changed', (v_affected > 0),
      'bookmarkCount', GREATEST(0, COALESCE(v_new_count, 0))
    );
  END IF;

  -- Block adding a bookmark if user is restricted
  SELECT
    COALESCE(bookmark_perm_banned, false),
    bookmark_restricted_until,
    bookmark_restriction_reason
  INTO v_perm_banned, v_restricted_until, v_restrict_reason
  FROM public.users
  WHERE email = v_email
  LIMIT 1;

  IF COALESCE(v_perm_banned, false) = true OR (v_restricted_until IS NOT NULL AND v_restricted_until > now()) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BOOKMARK_RESTRICTED',
      'permanent', COALESCE(v_perm_banned, false),
      'restrictedUntil', v_restricted_until,
      'reason', v_restrict_reason,
      'error', CASE
        WHEN COALESCE(v_perm_banned, false) THEN 'Your bookmark privileges have been permanently restricted.'
        ELSE 'Your bookmark privileges are temporarily restricted.'
      END
    );
  END IF;

  -- Verify campaign is active and permits bookmarking when adding a bookmark
  SELECT
    TRUE,
    COALESCE(allow_bookmark, TRUE),
    (
      completed_at IS NULL
      AND COALESCE(is_paused, FALSE) = FALSE
      AND (COALESCE(impressions, 0) <= 0 OR COALESCE(impression_count, 0) < impressions)
    ),
    COALESCE(bookmark_count, 0)
  INTO v_ad_exists, v_allow_bookmark, v_ad_active, v_est_count
  FROM public.addsactive
  WHERE id = p_ad_id
  LIMIT 1;

  IF v_ad_exists AND v_allow_bookmark = FALSE THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BOOKMARK_DISABLED',
      'error', 'Bookmarks are disabled for this campaign.'
    );
  END IF;

  IF NOT COALESCE(v_ad_active, FALSE) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'AD_EXPIRED',
      'error', 'This ad is no longer active and cannot be bookmarked.'
    );
  END IF;

  INSERT INTO public.ad_bookmarks (user_email, ad_id, created_at)
  VALUES (v_email, p_ad_id, now())
  ON CONFLICT (user_email, ad_id) DO NOTHING;

  GET DIAGNOSTICS v_affected = ROW_COUNT;

  IF v_affected > 0 AND NOT COALESCE(p_skip_ad_counter, FALSE) THEN
    UPDATE public.addsactive
    SET bookmark_count = COALESCE(bookmark_count, 0) + 1
    WHERE id = p_ad_id
    RETURNING bookmark_count INTO v_new_count;
  ELSE
    v_new_count := COALESCE(v_est_count, 0) + CASE WHEN v_affected > 0 THEN 1 ELSE 0 END;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'bookmarked', true,
    'changed', (v_affected > 0),
    'bookmarkCount', GREATEST(0, COALESCE(v_new_count, 0))
  );
END;
$$;

-- 6. Skip restricted advertisers cleanly inside flush_bookmark_messages_batch
DROP FUNCTION IF EXISTS public.flush_bookmark_messages_batch(UUID[], TEXT[], TEXT[], TIMESTAMPTZ[]);

CREATE OR REPLACE FUNCTION public.flush_bookmark_messages_batch(
  p_ad_ids UUID[],
  p_advertiser_emails TEXT[],
  p_messages TEXT[],
  p_sent_ats TIMESTAMPTZ[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_total_input INTEGER := COALESCE(array_length(p_ad_ids, 1), 0);
  v_inserted INTEGER := 0;
  v_skipped INTEGER := 0;
BEGIN
  SET LOCAL statement_timeout = '6000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF v_total_input = 0 THEN
    RETURN jsonb_build_object('inserted', 0, 'skipped', 0);
  END IF;

  WITH raw_inputs AS (
    SELECT
      t.ad_id,
      lower(trim(COALESCE(t.adv_email, ''))) AS advertiser_email,
      trim(COALESCE(t.msg, '')) AS message,
      COALESCE(t.sent_at, now()) AS sent_at,
      t.ord
    FROM unnest(p_ad_ids, p_advertiser_emails, p_messages, p_sent_ats) WITH ORDINALITY AS t(ad_id, adv_email, msg, sent_at, ord)
  ),
  valid_format AS (
    SELECT *
    FROM raw_inputs
    WHERE ad_id IS NOT NULL
      AND advertiser_email <> ''
      AND char_length(message) BETWEEN 1 AND 180
      AND message ~ '^[A-Za-z0-9\s.,?]+$'
  ),
  deduped AS (
    SELECT DISTINCT ON (ad_id)
      ad_id,
      advertiser_email,
      message,
      sent_at
    FROM valid_format
    ORDER BY ad_id ASC, sent_at DESC, ord DESC
  ),
  deduped_ordered AS (
    SELECT
      d.ad_id,
      d.advertiser_email,
      d.message,
      d.sent_at
    FROM deduped d
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.email = d.advertiser_email
        AND (
          COALESCE(u.bookmark_perm_banned, false) = true
          OR (u.bookmark_restricted_until IS NOT NULL AND u.bookmark_restricted_until > now())
        )
    )
    ORDER BY d.ad_id ASC
  ),
  updated_ads AS (
    UPDATE public.addsactive a
    SET
      last_bookmark_message = d.message,
      last_bookmark_message_at = d.sent_at
    FROM deduped_ordered d
    WHERE a.id = d.ad_id
      AND lower(trim(a.user_email)) = d.advertiser_email
      AND a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      AND (
        a.last_bookmark_message_at IS NULL
        OR a.last_bookmark_message_at <= d.sent_at - interval '24 hours'
      )
    RETURNING a.id AS ad_id, d.advertiser_email, d.message, d.sent_at
  ),
  upserted_latest AS (
    INSERT INTO public.ad_bookmark_latest (ad_id, advertiser_email, message, sent_at)
    SELECT u.ad_id, u.advertiser_email, u.message, u.sent_at
    FROM updated_ads u
    ORDER BY u.ad_id ASC
    ON CONFLICT (ad_id) DO UPDATE
    SET
      advertiser_email = EXCLUDED.advertiser_email,
      message = EXCLUDED.message,
      sent_at = EXCLUDED.sent_at
    WHERE public.ad_bookmark_latest.sent_at <= EXCLUDED.sent_at
    RETURNING ad_id
  ),
  inserted_msgs AS (
    INSERT INTO public.ad_bookmark_messages (ad_id, advertiser_email, message, created_at)
    SELECT u.ad_id, u.advertiser_email, u.message, u.sent_at
    FROM updated_ads u
    RETURNING ad_id
  )
  SELECT COUNT(*)::INTEGER
    INTO v_inserted
  FROM inserted_msgs
  WHERE ad_id IN (SELECT ad_id FROM upserted_latest);

  v_skipped := GREATEST(0, v_total_input - COALESCE(v_inserted, 0));

  RETURN jsonb_build_object(
    'inserted', COALESCE(v_inserted, 0),
    'skipped', v_skipped
  );
END;
$$;

-- 7. Ad Reporting Scale & Deduplication
WITH ranked_reports AS (
  SELECT
    ctid,
    ROW_NUMBER() OVER (
      PARTITION BY reporter_email, ad_id, report_type
      ORDER BY created_at ASC NULLS LAST, id ASC
    ) AS rn
  FROM public.ad_reports
)
DELETE FROM public.ad_reports r
USING ranked_reports rr
WHERE r.ctid = rr.ctid
  AND rr.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS uq_ad_reports_reporter_ad_type
  ON public.ad_reports (reporter_email, ad_id, report_type);

CREATE INDEX IF NOT EXISTS idx_ad_reports_reporter_created
  ON public.ad_reports (reporter_email, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ad_reports_status_created
  ON public.ad_reports (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ad_reports_advertiser_created
  ON public.ad_reports (advertiser_email, created_at DESC)
  WHERE advertiser_email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ad_reports_created_desc
  ON public.ad_reports (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_blocked_ads_reporter_ad
  ON public.blocked_ads (reporter_email, ad_id);

CREATE INDEX IF NOT EXISTS idx_blocked_advertisers_reporter_adv
  ON public.blocked_advertisers (reporter_email, advertiser_email);

DROP FUNCTION IF EXISTS public.submit_ad_report_atomic(TEXT, UUID, TEXT, TEXT, TEXT, INTEGER);

CREATE OR REPLACE FUNCTION public.submit_ad_report_atomic(
  p_reporter_email TEXT,
  p_ad_id UUID,
  p_advertiser_email TEXT,
  p_report_type TEXT,
  p_reason TEXT,
  p_daily_limit INTEGER DEFAULT 4
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_reporter TEXT := lower(trim(COALESCE(p_reporter_email, '')));
  v_advertiser TEXT := NULLIF(lower(trim(COALESCE(p_advertiser_email, ''))), '');
  v_raw_type TEXT := lower(trim(COALESCE(p_report_type, '')));
  v_type TEXT;
  v_reason TEXT := NULLIF(left(trim(COALESCE(p_reason, '')), 500), '');
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_daily_limit, 4), 1), 50);
  v_already_reported BOOLEAN := false;
  v_recent_count INTEGER := 0;
  v_inserted INTEGER := 0;
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  v_type := CASE
    WHEN v_raw_type IN ('ad', 'block_ad') THEN 'ad'
    WHEN v_raw_type IN ('advertiser', 'block_advertiser') THEN 'advertiser'
    WHEN v_raw_type = 'dont_show' THEN 'dont_show'
    ELSE ''
  END;

  IF v_reporter = '' OR p_ad_id IS NULL OR v_type = '' THEN
    RETURN jsonb_build_object(
      'success', false,
      'alreadyReported', false,
      'rateLimited', false,
      'reportType', COALESCE(NULLIF(v_type, ''), v_raw_type),
      'error', 'Invalid report parameters.'
    );
  END IF;

  IF v_type = 'advertiser' AND v_advertiser IS NULL THEN
    RETURN jsonb_build_object(
      'success', false,
      'alreadyReported', false,
      'rateLimited', false,
      'reportType', v_type,
      'error', 'Advertiser not found for this campaign.'
    );
  END IF;

  IF v_type IN ('ad', 'advertiser') THEN
    SELECT EXISTS(
      SELECT 1
      FROM public.ad_reports
      WHERE reporter_email = v_reporter
        AND ad_id = p_ad_id
        AND report_type = v_type
    ) INTO v_already_reported;

    IF NOT v_already_reported THEN
      SELECT COUNT(*)::INTEGER
        INTO v_recent_count
      FROM (
        SELECT 1
        FROM public.ad_reports
        WHERE reporter_email = v_reporter
          AND created_at >= now() - interval '24 hours'
        LIMIT v_limit
      ) recent;

      IF v_recent_count >= v_limit THEN
        RETURN jsonb_build_object(
          'success', false,
          'alreadyReported', false,
          'rateLimited', true,
          'reportType', v_type,
          'error', 'Limit reached, try again later.'
        );
      END IF;

      INSERT INTO public.ad_reports (
        reporter_email,
        ad_id,
        advertiser_email,
        report_type,
        reason,
        status
      )
      VALUES (
        v_reporter,
        p_ad_id,
        v_advertiser,
        v_type,
        v_reason,
        'pending'
      )
      ON CONFLICT (reporter_email, ad_id, report_type) DO NOTHING;

      GET DIAGNOSTICS v_inserted = ROW_COUNT;
      IF v_inserted = 0 THEN
        v_already_reported := true;
      END IF;
    END IF;
  END IF;

  IF v_type IN ('ad', 'dont_show') THEN
    INSERT INTO public.blocked_ads (reporter_email, ad_id)
    VALUES (v_reporter, p_ad_id)
    ON CONFLICT (reporter_email, ad_id) DO NOTHING;
  ELSIF v_type = 'advertiser' AND v_advertiser IS NOT NULL THEN
    INSERT INTO public.blocked_advertisers (reporter_email, advertiser_email)
    VALUES (v_reporter, v_advertiser)
    ON CONFLICT (reporter_email, advertiser_email) DO NOTHING;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'alreadyReported', v_already_reported,
    'rateLimited', false,
    'reportType', v_type
  );
END;
$$;

-- 8. Zero-.ilike Scale Indexes
CREATE INDEX IF NOT EXISTS idx_users_username_lower_exact
  ON public.users (lower(username))
  WHERE username IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_referral_code_upper_exact
  ON public.users (upper(referral_code))
  WHERE referral_code IS NOT NULL;

DO $$
BEGIN
  IF to_regclass('public.help_tickets') IS NOT NULL THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_help_tickets_user_email_created ON public.help_tickets (user_email, created_at DESC)';
  END IF;
  IF to_regclass('public.payout_requests') IS NOT NULL THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_payout_requests_user_email_created ON public.payout_requests (user_email, created_at DESC)';
  END IF;
  IF to_regclass('public.payments') IS NOT NULL THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_payments_user_email_created ON public.payments (user_email, created_at DESC)';
  END IF;
END $$;

-- 9. Strict service_role EXECUTE lockdown for all new/replaced RPCs
REVOKE ALL ON FUNCTION public.admin_list_bookmark_messages_dedup(INTEGER, INTEGER, UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.send_ad_bookmark_message_atomic(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.flush_bookmark_messages_batch(UUID[], TEXT[], TEXT[], TIMESTAMPTZ[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.submit_ad_report_atomic(TEXT, UUID, TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.admin_list_bookmark_messages_dedup(INTEGER, INTEGER, UUID, TEXT, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.send_ad_bookmark_message_atomic(TEXT, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.flush_bookmark_messages_batch(UUID[], TEXT[], TEXT[], TIMESTAMPTZ[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.submit_ad_report_atomic(TEXT, UUID, TEXT, TEXT, TEXT, INTEGER) TO service_role;

COMMIT;

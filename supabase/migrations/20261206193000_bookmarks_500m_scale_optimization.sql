-- ==============================================================================
-- Migration: 20261206193000_bookmarks_500m_scale_optimization.sql
-- Purpose:   500M+ Scale Bookmark Optimization
--   1. Covering B-tree index on ad_bookmarks (user_email, created_at DESC) INCLUDE (ad_id)
--      for Index-Only Scans on bookmark feed & summary queries.
--   2. Rewrite `get_user_bookmark_summary_atomic` to:
--      - Cap to top 100 most recent bookmarks (matching feed cap, preventing unbounded arrays)
--      - Join `addsactive` ONCE and read denormalized `last_bookmark_message_at`
--        (eliminating the double join + `ad_bookmark_messages` fanout scan).
--   3. Rewrite `send_ad_bookmark_message_atomic` & `preserve_bookmark_metrics_on_archive`
--      to use O(1) denormalized `bookmark_count` instead of `SELECT COUNT(*)` over
--      hundreds of thousands of bookmark rows under a `FOR UPDATE` row lock.
-- ==============================================================================

-- 1. Covering index for Index-Only Scans on user's bookmark list
CREATE INDEX IF NOT EXISTS idx_ad_bookmarks_user_created_cover
  ON public.ad_bookmarks (user_email, created_at DESC)
  INCLUDE (ad_id);

-- 2. O(1) Bookmark Archive Trigger (avoid COUNT(*) scan when bookmark_count is already populated)
CREATE OR REPLACE FUNCTION public.preserve_bookmark_metrics_on_archive()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_msg TEXT;
  v_msg_at TIMESTAMPTZ;
BEGIN
  NEW.bookmark_count := GREATEST(0, COALESCE(NEW.bookmark_count, 0));

  IF NEW.last_bookmark_message IS NULL OR NEW.last_bookmark_message_at IS NULL THEN
    SELECT message, created_at
      INTO v_msg, v_msg_at
    FROM public.ad_bookmark_messages
    WHERE ad_id = NEW.id
    ORDER BY created_at DESC
    LIMIT 1;

    IF v_msg IS NOT NULL AND NEW.last_bookmark_message IS NULL THEN
      NEW.last_bookmark_message := v_msg;
    END IF;
    IF v_msg_at IS NOT NULL AND NEW.last_bookmark_message_at IS NULL THEN
      NEW.last_bookmark_message_at := v_msg_at;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- 3. Bounded Single-Pass Indexed Bookmark Summary RPC (LIMIT 100, zero message-table join)
CREATE OR REPLACE FUNCTION public.get_user_bookmark_summary_atomic(
  p_user_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
  v_last_viewed TIMESTAMPTZ;
  v_unread INTEGER := 0;
  v_ad_ids UUID[] := ARRAY[]::UUID[];
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('unreadCount', 0, 'bookmarkedAdIds', '[]'::jsonb);
  END IF;

  SELECT bookmarks_last_viewed_at
    INTO v_last_viewed
  FROM public.users
  WHERE email = v_email
  LIMIT 1;

  WITH recent_bookmarks AS (
    SELECT b.ad_id, b.created_at
    FROM public.ad_bookmarks b
    WHERE b.user_email = v_email
    ORDER BY b.created_at DESC
    LIMIT 100
  ),
  active_bookmarks AS (
    SELECT
      rb.ad_id,
      rb.created_at,
      a.last_bookmark_message_at
    FROM recent_bookmarks rb
    JOIN public.addsactive a ON a.id = rb.ad_id
    WHERE a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
  )
  SELECT
    COALESCE(array_agg(ab.ad_id ORDER BY ab.created_at DESC), ARRAY[]::UUID[]),
    COALESCE(
      COUNT(*) FILTER (
        WHERE ab.last_bookmark_message_at IS NOT NULL
          AND ab.last_bookmark_message_at > GREATEST(ab.created_at, COALESCE(v_last_viewed, to_timestamp(0)))
      )::INTEGER,
      0
    )
  INTO v_ad_ids, v_unread
  FROM active_bookmarks ab;

  RETURN jsonb_build_object(
    'unreadCount', COALESCE(v_unread, 0),
    'bookmarkedAdIds', to_jsonb(COALESCE(v_ad_ids, ARRAY[]::UUID[]))
  );
END;
$$;

-- 4. Lock-Safe O(1) Advertiser Sales Reminder RPC (no COUNT(*) scan under FOR UPDATE)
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
  v_ad RECORD;
  v_recipient_count INTEGER := 0;
  v_has_any_bookmark BOOLEAN := false;
  v_sent_at TIMESTAMPTZ := now();
  v_next_allowed TIMESTAMPTZ;
BEGIN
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

  SELECT id, user_email, completed_at, is_paused, impressions, impression_count, last_bookmark_message_at, bookmark_count
    INTO v_ad
  FROM public.addsactive
  WHERE id = p_ad_id
    AND lower(trim(user_email)) = v_email
  FOR UPDATE;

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

  -- O(1) read of denormalized bookmark_count; only probe EXISTS(LIMIT 1) if counter is 0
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

  RETURN jsonb_build_object(
    'success', true,
    'adId', p_ad_id,
    'message', v_msg,
    'sentAt', v_sent_at,
    'recipientCount', v_recipient_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_user_bookmark_summary_atomic(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.send_ad_bookmark_message_atomic(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_user_bookmark_summary_atomic(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.send_ad_bookmark_message_atomic(TEXT, UUID, TEXT) TO service_role;

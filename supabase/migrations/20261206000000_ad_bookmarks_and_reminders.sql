-- ============================================================================
-- Migration: 20261206000000_ad_bookmarks_and_reminders.sql
-- Purpose:   500M+ Scale Ad Bookmarks & Advertiser 24h Sales Reminder Messages
--            - ad_bookmarks & ad_bookmark_messages tables with B-tree indexes
--            - Denormalized bookmark_count & last_bookmark_message_* columns
--            - Preserves bookmarks on campaign completion -> continue_campaign
--            - Clears bookmarks on permanent ad deletion
--            - Unread badge tracking on users.bookmarks_last_viewed_at (NO notifications table)
--            - Strict RLS locked to service_role
-- ============================================================================

-- 1. Denormalized counters & tracking columns
ALTER TABLE IF EXISTS public.users
  ADD COLUMN IF NOT EXISTS bookmarks_last_viewed_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS public.adds
  ADD COLUMN IF NOT EXISTS bookmark_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_bookmark_message_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_bookmark_message TEXT;

ALTER TABLE IF EXISTS public.addsactive
  ADD COLUMN IF NOT EXISTS bookmark_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_bookmark_message_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_bookmark_message TEXT;

ALTER TABLE IF EXISTS public.completed_ads
  ADD COLUMN IF NOT EXISTS bookmark_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_bookmark_message_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_bookmark_message TEXT;

ALTER TABLE IF EXISTS public.addscompleted
  ADD COLUMN IF NOT EXISTS bookmark_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_bookmark_message_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_bookmark_message TEXT;

-- 2. Bookmarks table (indexed by user_email + created_at DESC and ad_id)
CREATE TABLE IF NOT EXISTS public.ad_bookmarks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_email TEXT NOT NULL,
  ad_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_ad_bookmarks_user_ad UNIQUE (user_email, ad_id)
);

CREATE INDEX IF NOT EXISTS idx_ad_bookmarks_user_created
  ON public.ad_bookmarks (user_email, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ad_bookmarks_ad_id
  ON public.ad_bookmarks (ad_id);

-- 3. Advertiser bookmark sales messages (1 row per campaign broadcast, NOT per-user fanout)
CREATE TABLE IF NOT EXISTS public.ad_bookmark_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ad_id UUID NOT NULL,
  advertiser_email TEXT NOT NULL,
  message TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 180),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ad_bookmark_messages_ad_created
  ON public.ad_bookmark_messages (ad_id, created_at DESC);

-- 4. Lock down tables with Row Level Security (service_role only)
ALTER TABLE public.ad_bookmarks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ad_bookmark_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ad_bookmarks_service_role_only" ON public.ad_bookmarks;
CREATE POLICY "ad_bookmarks_service_role_only"
  ON public.ad_bookmarks
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "ad_bookmark_messages_service_role_only" ON public.ad_bookmark_messages;
CREATE POLICY "ad_bookmark_messages_service_role_only"
  ON public.ad_bookmark_messages
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON public.ad_bookmarks FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.ad_bookmark_messages FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.ad_bookmarks TO service_role;
GRANT ALL ON public.ad_bookmark_messages TO service_role;

-- 5. Preserve bookmark_count & last_bookmark_message_* when an active ad archives to completed_ads / addscompleted
CREATE OR REPLACE FUNCTION public.preserve_bookmark_metrics_on_archive()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count INTEGER := 0;
  v_msg TEXT;
  v_msg_at TIMESTAMPTZ;
BEGIN
  SELECT COUNT(*)::INTEGER INTO v_count
  FROM public.ad_bookmarks
  WHERE ad_id = NEW.id;

  SELECT message, created_at
    INTO v_msg, v_msg_at
  FROM public.ad_bookmark_messages
  WHERE ad_id = NEW.id
  ORDER BY created_at DESC
  LIMIT 1;

  NEW.bookmark_count := GREATEST(COALESCE(NEW.bookmark_count, 0), COALESCE(v_count, 0));
  IF v_msg IS NOT NULL AND NEW.last_bookmark_message IS NULL THEN
    NEW.last_bookmark_message := v_msg;
  END IF;
  IF v_msg_at IS NOT NULL AND NEW.last_bookmark_message_at IS NULL THEN
    NEW.last_bookmark_message_at := v_msg_at;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_completed_ads_preserve_bookmarks ON public.completed_ads;
CREATE TRIGGER trg_completed_ads_preserve_bookmarks
  BEFORE INSERT ON public.completed_ads
  FOR EACH ROW
  EXECUTE FUNCTION public.preserve_bookmark_metrics_on_archive();

DROP TRIGGER IF EXISTS trg_addscompleted_preserve_bookmarks ON public.addscompleted;
CREATE TRIGGER trg_addscompleted_preserve_bookmarks
  BEFORE INSERT ON public.addscompleted
  FOR EACH ROW
  EXECUTE FUNCTION public.preserve_bookmark_metrics_on_archive();

-- 6. Atomic Bookmark Toggle RPC (O(1) per call)
CREATE OR REPLACE FUNCTION public.toggle_ad_bookmark_atomic(
  p_user_email TEXT,
  p_ad_id UUID,
  p_action TEXT DEFAULT 'toggle'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
  v_action TEXT := lower(trim(COALESCE(p_action, 'toggle')));
  v_exists BOOLEAN := false;
  v_ad_active BOOLEAN := false;
  v_count INTEGER := 0;
BEGIN
  IF v_email = '' OR p_ad_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Missing user or ad.');
  END IF;

  SELECT EXISTS(
    SELECT 1
    FROM public.ad_bookmarks
    WHERE user_email = v_email AND ad_id = p_ad_id
  ) INTO v_exists;

  IF v_action = 'remove' OR (v_action = 'toggle' AND v_exists) THEN
    IF v_exists THEN
      DELETE FROM public.ad_bookmarks
      WHERE user_email = v_email AND ad_id = p_ad_id;

      UPDATE public.addsactive
      SET bookmark_count = GREATEST(0, COALESCE(bookmark_count, 0) - 1)
      WHERE id = p_ad_id
      RETURNING bookmark_count INTO v_count;
    END IF;

    IF v_count IS NULL THEN
      SELECT COUNT(*)::INTEGER INTO v_count FROM public.ad_bookmarks WHERE ad_id = p_ad_id;
    END IF;

    RETURN jsonb_build_object(
      'success', true,
      'bookmarked', false,
      'bookmarkCount', COALESCE(v_count, 0)
    );
  END IF;

  -- Check that the ad is currently active and not expired/completed
  SELECT EXISTS(
    SELECT 1
    FROM public.addsactive
    WHERE id = p_ad_id
      AND completed_at IS NULL
      AND COALESCE(is_paused, false) = false
      AND (COALESCE(impressions, 0) <= 0 OR COALESCE(impression_count, 0) < impressions)
  ) INTO v_ad_active;

  IF NOT v_ad_active THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'AD_EXPIRED',
      'error', 'This ad is no longer active and cannot be bookmarked.'
    );
  END IF;

  IF NOT v_exists THEN
    INSERT INTO public.ad_bookmarks (user_email, ad_id)
    VALUES (v_email, p_ad_id)
    ON CONFLICT (user_email, ad_id) DO NOTHING;

    UPDATE public.addsactive
    SET bookmark_count = COALESCE(bookmark_count, 0) + 1
    WHERE id = p_ad_id
    RETURNING bookmark_count INTO v_count;
  ELSE
    SELECT COALESCE(bookmark_count, 0) INTO v_count FROM public.addsactive WHERE id = p_ad_id;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'bookmarked', true,
    'bookmarkCount', COALESCE(v_count, 0)
  );
END;
$$;

-- 7. Lightweight Indexed Unread Reminder Badge + Bookmarked IDs RPC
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

  SELECT
    COALESCE(array_agg(b.ad_id ORDER BY b.created_at DESC), ARRAY[]::UUID[]),
    COALESCE((
      SELECT COUNT(*)::INTEGER
      FROM public.ad_bookmarks b2
      JOIN public.addsactive a2 ON a2.id = b2.ad_id
      JOIN public.ad_bookmark_messages m ON m.ad_id = b2.ad_id
      WHERE b2.user_email = v_email
        AND a2.completed_at IS NULL
        AND COALESCE(a2.is_paused, false) = false
        AND (COALESCE(a2.impressions, 0) <= 0 OR COALESCE(a2.impression_count, 0) < a2.impressions)
        AND m.created_at > GREATEST(b2.created_at, COALESCE(v_last_viewed, to_timestamp(0)))
    ), 0)
  INTO v_ad_ids, v_unread
  FROM public.ad_bookmarks b
  JOIN public.addsactive a ON a.id = b.ad_id
  WHERE b.user_email = v_email
    AND a.completed_at IS NULL
    AND COALESCE(a.is_paused, false) = false
    AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions);

  RETURN jsonb_build_object(
    'unreadCount', COALESCE(v_unread, 0),
    'bookmarkedAdIds', to_jsonb(COALESCE(v_ad_ids, ARRAY[]::UUID[]))
  );
END;
$$;

-- 8. Clear unread bookmark badge when user opens Bookmark view
CREATE OR REPLACE FUNCTION public.mark_bookmarks_viewed_atomic(
  p_user_email TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
BEGIN
  IF v_email = '' THEN
    RETURN;
  END IF;
  UPDATE public.users
  SET bookmarks_last_viewed_at = now()
  WHERE email = v_email;
END;
$$;

-- 9. Atomic 24-Hour Rate-Limited Advertiser Sales Reminder Message RPC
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
  v_sent_at TIMESTAMPTZ := now();
  v_next_allowed TIMESTAMPTZ;
BEGIN
  IF v_email = '' OR p_ad_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Missing advertiser or campaign ID.');
  END IF;

  IF char_length(v_msg) < 1 OR char_length(v_msg) > 180 THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_MESSAGE', 'error', 'Message must be between 1 and 180 characters.');
  END IF;

  -- Strictly allow plain words, digits, whitespace, fullstop (.), comma (,), and question mark (?)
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

  SELECT COUNT(*)::INTEGER INTO v_recipient_count
  FROM public.ad_bookmarks
  WHERE ad_id = p_ad_id;

  IF v_recipient_count <= 0 THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'NO_BOOKMARKS',
      'error', 'No users have bookmarked this ad yet.'
    );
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
    bookmark_count = v_recipient_count,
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

-- 10. Clear bookmarks & messages when an ad is permanently deleted
CREATE OR REPLACE FUNCTION public.clear_ad_bookmarks_atomic(
  p_ad_id UUID
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted INTEGER := 0;
BEGIN
  IF p_ad_id IS NULL THEN
    RETURN 0;
  END IF;
  DELETE FROM public.ad_bookmark_messages WHERE ad_id = p_ad_id;
  DELETE FROM public.ad_bookmarks WHERE ad_id = p_ad_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  UPDATE public.adds SET bookmark_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
  UPDATE public.addsactive SET bookmark_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
  UPDATE public.completed_ads SET bookmark_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
  UPDATE public.addscompleted SET bookmark_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;

  RETURN COALESCE(v_deleted, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_user_bookmark_summary_atomic(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_bookmarks_viewed_atomic(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.send_ad_bookmark_message_atomic(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.clear_ad_bookmarks_atomic(UUID) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_user_bookmark_summary_atomic(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_bookmarks_viewed_atomic(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.send_ad_bookmark_message_atomic(TEXT, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.clear_ad_bookmarks_atomic(UUID) TO service_role;

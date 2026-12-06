-- ==============================================================================
-- Migration: Bookmark Opt-In/Out Flag (`allow_bookmark`) & 8-Hour Window Quota
-- ==============================================================================
-- 1. Adds `allow_bookmark BOOLEAN NOT NULL DEFAULT true` across ad lifecycle tables.
-- 2. Updates `toggle_ad_bookmark_atomic` to honor `allow_bookmark` on bookmark add
--    while still allowing users to remove an existing bookmark.
-- 3. Adds `public.ad_8h_engagement_windows` (service_role RLS) and lock-free
--    `public.consume_ad_8h_window_quota` RPC as DB fallback for the 8-hour
--    per-channel click and seen cap (`2 * X`, default `2` for 1x, `6` for 3x).
-- ==============================================================================

BEGIN;

ALTER TABLE IF EXISTS public.adds
  ADD COLUMN IF NOT EXISTS allow_bookmark BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE IF EXISTS public.addsactive
  ADD COLUMN IF NOT EXISTS allow_bookmark BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE IF EXISTS public.completed_ads
  ADD COLUMN IF NOT EXISTS allow_bookmark BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE IF EXISTS public.addscompleted
  ADD COLUMN IF NOT EXISTS allow_bookmark BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE IF EXISTS public.successful_ads
  ADD COLUMN IF NOT EXISTS allow_bookmark BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE IF EXISTS public.unsuccessful_ads
  ADD COLUMN IF NOT EXISTS allow_bookmark BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE IF EXISTS public.archived_ads
  ADD COLUMN IF NOT EXISTS allow_bookmark BOOLEAN NOT NULL DEFAULT true;

DROP FUNCTION IF EXISTS public.toggle_ad_bookmark_atomic(UUID, TEXT);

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
  v_email TEXT := LOWER(BTRIM(COALESCE(p_user_email, '')));
  v_action TEXT := LOWER(BTRIM(COALESCE(p_action, 'toggle')));
  v_exists BOOLEAN := FALSE;
  v_ad_exists BOOLEAN := FALSE;
  v_ad_active BOOLEAN := FALSE;
  v_allow_bookmark BOOLEAN := TRUE;
  v_new_count INT := 0;
BEGIN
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
    IF v_exists THEN
      DELETE FROM public.ad_bookmarks
      WHERE user_email = v_email AND ad_id = p_ad_id;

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
    END IF;

    IF v_new_count IS NULL THEN
      SELECT COUNT(*)::INTEGER INTO v_new_count FROM public.ad_bookmarks WHERE ad_id = p_ad_id;
    END IF;

    RETURN jsonb_build_object(
      'success', true,
      'bookmarked', false,
      'bookmarkCount', COALESCE(v_new_count, 0)
    );
  END IF;

  -- Verify campaign is active and permits bookmarking when adding a new bookmark
  SELECT
    TRUE,
    COALESCE(allow_bookmark, TRUE),
    (
      completed_at IS NULL
      AND COALESCE(is_paused, FALSE) = FALSE
      AND (COALESCE(impressions, 0) <= 0 OR COALESCE(impression_count, 0) < impressions)
    )
  INTO v_ad_exists, v_allow_bookmark, v_ad_active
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

  IF NOT v_exists THEN
    INSERT INTO public.ad_bookmarks (user_email, ad_id, created_at)
    VALUES (v_email, p_ad_id, now())
    ON CONFLICT (user_email, ad_id) DO NOTHING;

    UPDATE public.addsactive
    SET bookmark_count = COALESCE(bookmark_count, 0) + 1
    WHERE id = p_ad_id
    RETURNING bookmark_count INTO v_new_count;
  ELSE
    SELECT COALESCE(bookmark_count, 0) INTO v_new_count FROM public.addsactive WHERE id = p_ad_id;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'bookmarked', true,
    'bookmarkCount', COALESCE(v_new_count, 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT) TO service_role;

CREATE TABLE IF NOT EXISTS public.ad_8h_engagement_windows (
  user_email TEXT NOT NULL,
  ad_id UUID NOT NULL,
  channel TEXT NOT NULL,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  hit_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_email, ad_id, channel)
);

CREATE INDEX IF NOT EXISTS idx_ad_8h_windows_expiry
  ON public.ad_8h_engagement_windows (window_started_at);

ALTER TABLE public.ad_8h_engagement_windows ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_full_access_ad_8h_windows" ON public.ad_8h_engagement_windows;
CREATE POLICY "service_role_full_access_ad_8h_windows"
  ON public.ad_8h_engagement_windows
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE public.ad_8h_engagement_windows FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ad_8h_engagement_windows TO service_role;

DROP FUNCTION IF EXISTS public.consume_ad_8h_window_quota(UUID, TEXT, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.consume_ad_8h_window_quota(UUID, TEXT, TEXT, INTEGER, INTEGER);

CREATE OR REPLACE FUNCTION public.consume_ad_8h_window_quota(
  p_ad_id UUID,
  p_user_email TEXT,
  p_channel TEXT,
  p_limit INTEGER DEFAULT 2,
  p_window_seconds INTEGER DEFAULT 28800
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := LOWER(BTRIM(COALESCE(p_user_email, '')));
  v_channel TEXT := LOWER(BTRIM(COALESCE(p_channel, '')));
  v_limit INTEGER := GREATEST(1, COALESCE(p_limit, 2));
  v_now TIMESTAMPTZ := clock_timestamp();
  v_window_sec INTEGER := GREATEST(60, COALESCE(p_window_seconds, 28800));
  v_window_interval INTERVAL := MAKE_INTERVAL(secs => v_window_sec);
  v_row RECORD;
  v_next_count INTEGER := 0;
  v_reset_in INTEGER := v_window_sec;
BEGIN
  IF p_ad_id IS NULL OR v_email = '' OR v_channel = '' THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'count', 0,
      'limit', v_limit,
      'reset_in_seconds', v_window_sec
    );
  END IF;

  INSERT INTO public.ad_8h_engagement_windows (user_email, ad_id, channel, window_started_at, hit_count, updated_at)
  VALUES (v_email, p_ad_id, v_channel, v_now, 0, v_now)
  ON CONFLICT (user_email, ad_id, channel) DO NOTHING;

  SELECT window_started_at, hit_count
  INTO v_row
  FROM public.ad_8h_engagement_windows
  WHERE user_email = v_email AND ad_id = p_ad_id AND channel = v_channel
  FOR UPDATE;

  IF v_row.window_started_at <= (v_now - v_window_interval) THEN
    v_next_count := 1;
    v_reset_in := v_window_sec;
    UPDATE public.ad_8h_engagement_windows
    SET window_started_at = v_now,
        hit_count = 1,
        updated_at = v_now
    WHERE user_email = v_email AND ad_id = p_ad_id AND channel = v_channel;

    RETURN jsonb_build_object(
      'allowed', true,
      'count', v_next_count,
      'limit', v_limit,
      'reset_in_seconds', v_reset_in
    );
  END IF;

  v_reset_in := GREATEST(
    1,
    CEIL(EXTRACT(EPOCH FROM ((v_row.window_started_at + v_window_interval) - v_now)))::INTEGER
  );

  IF COALESCE(v_row.hit_count, 0) >= v_limit THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'count', COALESCE(v_row.hit_count, 0),
      'limit', v_limit,
      'reset_in_seconds', v_reset_in
    );
  END IF;

  v_next_count := COALESCE(v_row.hit_count, 0) + 1;
  UPDATE public.ad_8h_engagement_windows
  SET hit_count = v_next_count,
      updated_at = v_now
  WHERE user_email = v_email AND ad_id = p_ad_id AND channel = v_channel;

  RETURN jsonb_build_object(
    'allowed', true,
    'count', v_next_count,
    'limit', v_limit,
    'reset_in_seconds', v_reset_in
  );
END;
$$;

REVOKE ALL ON FUNCTION public.consume_ad_8h_window_quota(UUID, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_ad_8h_window_quota(UUID, TEXT, TEXT, INTEGER, INTEGER) TO service_role;

COMMIT;

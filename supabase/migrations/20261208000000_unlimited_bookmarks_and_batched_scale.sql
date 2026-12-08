-- ============================================================================
-- Migration: 20261208000000_unlimited_bookmarks_and_batched_scale.sql
-- Purpose:   Unlimited Bookmarks & Batched 500M+ Scale Optimization
--   1. Drop redundant idx_ad_bookmarks_user_created (covered by idx_ad_bookmarks_user_created_cover)
--   2. Add partial covering index on addsactive for active bookmark message lookup
--   3. Replace get_user_bookmark_summary_atomic (unlimited unread + totalBookmarks,
--      p_last_viewed_override, p_recent_ids_limit up to 500, zero LIMIT 100 cap)
--   4. Add keyset-paginated get_user_bookmarks_page_atomic
--   5. Update toggle_ad_bookmark_atomic with GET DIAGNOSTICS ROW_COUNT + p_skip_ad_counter
--   6. Add write-behind batch flush RPCs:
--      - apply_ad_bookmark_count_deltas_batch
--      - flush_bookmark_last_viewed_batch
--      - flush_bookmark_messages_batch
--   7. Update send_ad_bookmark_message_atomic to FOR NO KEY UPDATE + timeouts
--   8. Replace clear_ad_bookmarks_atomic with chunked ctid deletion returning { deleted, hasMore }
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. Drop redundant index & add partial covering index on addsactive
DROP INDEX IF EXISTS public.idx_ad_bookmarks_user_created;

CREATE INDEX IF NOT EXISTS idx_addsactive_active_bm_msg_cover
  ON public.addsactive (id)
  INCLUDE (last_bookmark_message_at, impressions, impression_count)
  WHERE completed_at IS NULL
    AND COALESCE(is_paused, false) = false
    AND last_bookmark_message_at IS NOT NULL;

-- 2. Unlimited-count Bookmark Summary RPC (with Redis last_viewed override & bounded ID window)
DROP FUNCTION IF EXISTS public.get_user_bookmark_summary_atomic(TEXT);
DROP FUNCTION IF EXISTS public.get_user_bookmark_summary_atomic(TEXT, TIMESTAMPTZ, INTEGER);

CREATE OR REPLACE FUNCTION public.get_user_bookmark_summary_atomic(
  p_user_email TEXT,
  p_last_viewed_override TIMESTAMPTZ DEFAULT NULL,
  p_recent_ids_limit INTEGER DEFAULT 250
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
  v_db_last_viewed TIMESTAMPTZ;
  v_effective_last_viewed TIMESTAMPTZ;
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_recent_ids_limit, 250), 1), 500);
  v_unread INTEGER := 0;
  v_total INTEGER := 0;
  v_ad_ids UUID[] := ARRAY[]::UUID[];
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF v_email = '' THEN
    RETURN jsonb_build_object(
      'unreadCount', 0,
      'totalBookmarks', 0,
      'bookmarkedAdIds', '[]'::jsonb
    );
  END IF;

  SELECT bookmarks_last_viewed_at
    INTO v_db_last_viewed
  FROM public.users
  WHERE email = v_email
  LIMIT 1;

  v_effective_last_viewed := GREATEST(
    COALESCE(v_db_last_viewed, to_timestamp(0)),
    COALESCE(p_last_viewed_override, to_timestamp(0))
  );

  WITH active_bookmarks AS (
    SELECT
      b.ad_id,
      b.created_at,
      a.last_bookmark_message_at,
      GREATEST(b.created_at, COALESCE(a.last_bookmark_message_at, b.created_at)) AS sort_ts
    FROM public.ad_bookmarks b
    JOIN public.addsactive a ON a.id = b.ad_id
    WHERE b.user_email = v_email
      AND a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
  ),
  counts AS (
    SELECT
      COUNT(*)::INTEGER AS total_count,
      COALESCE(
        COUNT(*) FILTER (
          WHERE ab.last_bookmark_message_at IS NOT NULL
            AND ab.last_bookmark_message_at > GREATEST(ab.created_at, v_effective_last_viewed)
        )::INTEGER,
        0
      ) AS unread_count
    FROM active_bookmarks ab
  ),
  recent_ids AS (
    SELECT ab.ad_id, ab.sort_ts
    FROM active_bookmarks ab
    ORDER BY ab.sort_ts DESC, ab.ad_id DESC
    LIMIT v_limit
  )
  SELECT
    c.total_count,
    c.unread_count,
    COALESCE(
      (SELECT array_agg(r.ad_id ORDER BY r.sort_ts DESC, r.ad_id DESC) FROM recent_ids r),
      ARRAY[]::UUID[]
    )
  INTO v_total, v_unread, v_ad_ids
  FROM counts c;

  RETURN jsonb_build_object(
    'unreadCount', COALESCE(v_unread, 0),
    'totalBookmarks', COALESCE(v_total, 0),
    'bookmarkedAdIds', to_jsonb(COALESCE(v_ad_ids, ARRAY[]::UUID[]))
  );
END;
$$;

-- 3. Keyset-Paginated Bookmarks Feed Page RPC (sorts active bookmarks by latest message or bookmark time)
DROP FUNCTION IF EXISTS public.get_user_bookmarks_page_atomic(TEXT, INTEGER, TIMESTAMPTZ, UUID);

CREATE OR REPLACE FUNCTION public.get_user_bookmarks_page_atomic(
  p_user_email TEXT,
  p_limit INTEGER DEFAULT 20,
  p_cursor_sort_ts TIMESTAMPTZ DEFAULT NULL,
  p_cursor_ad_id UUID DEFAULT NULL
)
RETURNS TABLE (
  ad_id UUID,
  bookmarked_at TIMESTAMPTZ,
  sort_ts TIMESTAMPTZ,
  last_bookmark_message TEXT,
  last_bookmark_message_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 50);
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF v_email = '' THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH active_bm AS (
    SELECT
      b.ad_id,
      b.created_at AS bookmarked_at,
      GREATEST(b.created_at, COALESCE(a.last_bookmark_message_at, b.created_at)) AS sort_ts,
      a.last_bookmark_message,
      a.last_bookmark_message_at
    FROM public.ad_bookmarks b
    JOIN public.addsactive a ON a.id = b.ad_id
    WHERE b.user_email = v_email
      AND a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
  )
  SELECT
    ab.ad_id,
    ab.bookmarked_at,
    ab.sort_ts,
    ab.last_bookmark_message,
    ab.last_bookmark_message_at
  FROM active_bm ab
  WHERE (
    p_cursor_sort_ts IS NULL
    OR ab.sort_ts < p_cursor_sort_ts
    OR (
      ab.sort_ts = p_cursor_sort_ts
      AND p_cursor_ad_id IS NOT NULL
      AND ab.ad_id < p_cursor_ad_id
    )
  )
  ORDER BY ab.sort_ts DESC, ab.ad_id DESC
  LIMIT v_limit + 1;
END;
$$;

-- 4. Lock-Decoupled Atomic Bookmark Toggle RPC (with ROW_COUNT accuracy + p_skip_ad_counter)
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

-- 5. Batch Bookmark Counter Deltas Flush RPC
DROP FUNCTION IF EXISTS public.apply_ad_bookmark_count_deltas_batch(UUID[], INTEGER[]);

CREATE OR REPLACE FUNCTION public.apply_ad_bookmark_count_deltas_batch(
  p_ad_ids UUID[],
  p_deltas INTEGER[]
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_updated INTEGER := 0;
BEGIN
  SET LOCAL statement_timeout = '5000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF p_ad_ids IS NULL OR p_deltas IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
    RETURN 0;
  END IF;

  WITH agg AS (
    SELECT
      t.a_id,
      SUM(COALESCE(t.d, 0))::INTEGER AS delta
    FROM unnest(p_ad_ids, p_deltas) AS t(a_id, d)
    WHERE t.a_id IS NOT NULL
    GROUP BY t.a_id
    HAVING SUM(COALESCE(t.d, 0)) <> 0
  )
  UPDATE public.addsactive a
  SET bookmark_count = GREATEST(0, COALESCE(a.bookmark_count, 0) + agg.delta)
  FROM agg
  WHERE a.id = agg.a_id;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN COALESCE(v_updated, 0);
END;
$$;

-- 6. Batch Bookmark Last-Viewed Flush RPC
DROP FUNCTION IF EXISTS public.flush_bookmark_last_viewed_batch(TEXT[], TIMESTAMPTZ[]);

CREATE OR REPLACE FUNCTION public.flush_bookmark_last_viewed_batch(
  p_emails TEXT[],
  p_viewed_at TIMESTAMPTZ[]
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_updated INTEGER := 0;
BEGIN
  SET LOCAL statement_timeout = '5000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF p_emails IS NULL OR p_viewed_at IS NULL OR array_length(p_emails, 1) IS NULL THEN
    RETURN 0;
  END IF;

  WITH agg AS (
    SELECT
      lower(trim(t.e)) AS email_lower,
      MAX(t.v_at) AS max_viewed_at
    FROM unnest(p_emails, p_viewed_at) AS t(e, v_at)
    WHERE t.e IS NOT NULL
      AND trim(t.e) <> ''
      AND t.v_at IS NOT NULL
    GROUP BY lower(trim(t.e))
  )
  UPDATE public.users u
  SET bookmarks_last_viewed_at = GREATEST(
    COALESCE(u.bookmarks_last_viewed_at, to_timestamp(0)),
    agg.max_viewed_at
  )
  FROM agg
  WHERE u.email = agg.email_lower
    AND (u.bookmarks_last_viewed_at IS NULL OR u.bookmarks_last_viewed_at < agg.max_viewed_at);

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN COALESCE(v_updated, 0);
END;
$$;

-- 7. Batch Bookmark Sales Messages Flush RPC (poison-pill resilient, deduplicated by ad_id)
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
  SET LOCAL statement_timeout = '5000ms';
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
    ORDER BY ad_id, sent_at DESC, ord DESC
  ),
  updated_ads AS (
    UPDATE public.addsactive a
    SET
      last_bookmark_message = d.message,
      last_bookmark_message_at = d.sent_at
    FROM deduped d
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
  inserted_msgs AS (
    INSERT INTO public.ad_bookmark_messages (ad_id, advertiser_email, message, created_at)
    SELECT u.ad_id, u.advertiser_email, u.message, u.sent_at
    FROM updated_ads u
    RETURNING ad_id
  )
  SELECT COUNT(*)::INTEGER INTO v_inserted FROM inserted_msgs;

  v_skipped := GREATEST(0, v_total_input - COALESCE(v_inserted, 0));

  RETURN jsonb_build_object(
    'inserted', COALESCE(v_inserted, 0),
    'skipped', v_skipped
  );
END;
$$;

-- 8. Harden send_ad_bookmark_message_atomic with FOR NO KEY UPDATE + timeouts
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

  RETURN jsonb_build_object(
    'success', true,
    'adId', p_ad_id,
    'message', v_msg,
    'sentAt', v_sent_at,
    'recipientCount', v_recipient_count
  );
END;
$$;

-- 9. Chunked ctid-based Clear Bookmarks RPC (safe for 500M+ scale viral ads)
DROP FUNCTION IF EXISTS public.clear_ad_bookmarks_atomic(UUID);
DROP FUNCTION IF EXISTS public.clear_ad_bookmarks_atomic(UUID, INTEGER);

CREATE OR REPLACE FUNCTION public.clear_ad_bookmarks_atomic(
  p_ad_id UUID,
  p_batch_limit INTEGER DEFAULT 5000
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_batch_limit, 5000), 1), 20000);
  v_deleted INTEGER := 0;
  v_has_more BOOLEAN := FALSE;
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF p_ad_id IS NULL THEN
    RETURN jsonb_build_object('deleted', 0, 'hasMore', false);
  END IF;

  DELETE FROM public.ad_bookmark_messages WHERE ad_id = p_ad_id;

  WITH target_rows AS (
    SELECT ctid
    FROM public.ad_bookmarks
    WHERE ad_id = p_ad_id
    LIMIT v_limit
  ),
  deleted_rows AS (
    DELETE FROM public.ad_bookmarks b
    USING target_rows t
    WHERE b.ctid = t.ctid
    RETURNING 1
  )
  SELECT COUNT(*)::INTEGER INTO v_deleted FROM deleted_rows;

  v_has_more := EXISTS(SELECT 1 FROM public.ad_bookmarks WHERE ad_id = p_ad_id LIMIT 1);

  IF NOT v_has_more THEN
    UPDATE public.adds SET bookmark_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
    UPDATE public.addsactive SET bookmark_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
    UPDATE public.completed_ads SET bookmark_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
    UPDATE public.addscompleted SET bookmark_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
  END IF;

  RETURN jsonb_build_object(
    'deleted', COALESCE(v_deleted, 0),
    'hasMore', v_has_more
  );
END;
$$;

-- 10. Strict service_role EXECUTE lockdown
REVOKE ALL ON FUNCTION public.get_user_bookmark_summary_atomic(TEXT, TIMESTAMPTZ, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_user_bookmarks_page_atomic(TEXT, INTEGER, TIMESTAMPTZ, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_ad_bookmark_count_deltas_batch(UUID[], INTEGER[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.flush_bookmark_last_viewed_batch(TEXT[], TIMESTAMPTZ[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.flush_bookmark_messages_batch(UUID[], TEXT[], TEXT[], TIMESTAMPTZ[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.send_ad_bookmark_message_atomic(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.clear_ad_bookmarks_atomic(UUID, INTEGER) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.get_user_bookmark_summary_atomic(TEXT, TIMESTAMPTZ, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_user_bookmarks_page_atomic(TEXT, INTEGER, TIMESTAMPTZ, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.apply_ad_bookmark_count_deltas_batch(UUID[], INTEGER[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.flush_bookmark_last_viewed_batch(TEXT[], TIMESTAMPTZ[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.flush_bookmark_messages_batch(UUID[], TEXT[], TEXT[], TIMESTAMPTZ[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.send_ad_bookmark_message_atomic(TEXT, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.clear_ad_bookmarks_atomic(UUID, INTEGER) TO service_role;

COMMIT;

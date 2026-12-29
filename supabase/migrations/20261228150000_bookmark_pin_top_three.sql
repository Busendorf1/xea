-- ==============================================================================
-- Migration: 20261228150000_bookmark_pin_top_three.sql
-- Purpose:   Allow users to pin up to 3 bookmarks to the top of their Bookmarks
--            feed (newest pinned appears topmost: #1 -> #2 -> #3), enforce the
--            cap atomically with per-user advisory locking, and track denormalized
--            `pin_count` for advertisers and admins.
--   1. Add nullable `pinned_at TIMESTAMPTZ` to `public.ad_bookmarks`
--   2. Add `pin_count INTEGER NOT NULL DEFAULT 0` to ad lifecycle & insight tables
--   3. Add `public.pin_ad_bookmark_atomic(p_user_email, p_ad_id, p_action)` RPC
--   4. Update `public.toggle_ad_bookmark_atomic` to decrement `pin_count` when a
--      pinned bookmark is removed
--   5. Update `public.get_user_bookmarks_page_atomic` to sort pinned-first with
--      exact keyset pagination across the pinned -> unpinned boundary
--   6. Update `public.clear_ad_bookmarks_atomic` to reset `pin_count = 0`
--   7. Update `public.preserve_bookmark_metrics_on_archive` to preserve `pin_count`
--
-- Companion concurrent index migration: 20261228150100_bookmark_pin_concurrent_indexes.sql
-- LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. Nullable pin timestamp on ad_bookmarks (NULL = unpinned)
ALTER TABLE IF EXISTS public.ad_bookmarks
  ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ;

-- 2. Denormalized pin_count across ad lifecycle and insight tables
ALTER TABLE IF EXISTS public.adds
  ADD COLUMN IF NOT EXISTS pin_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.addsactive
  ADD COLUMN IF NOT EXISTS pin_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.completed_ads
  ADD COLUMN IF NOT EXISTS pin_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.addscompleted
  ADD COLUMN IF NOT EXISTS pin_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.successful_ads
  ADD COLUMN IF NOT EXISTS pin_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.unsuccessful_ads
  ADD COLUMN IF NOT EXISTS pin_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.archived_ads
  ADD COLUMN IF NOT EXISTS pin_count INTEGER NOT NULL DEFAULT 0;

-- 3. Preserve pin_count in archive trigger
CREATE OR REPLACE FUNCTION public.preserve_bookmark_metrics_on_archive()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_msg TEXT;
  v_msg_at TIMESTAMPTZ;
BEGIN
  NEW.bookmark_count := GREATEST(COALESCE(NEW.bookmark_count, 0), 0);
  NEW.pin_count := GREATEST(COALESCE(NEW.pin_count, 0), 0);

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

-- 4. Atomic Pin / Unpin Bookmark RPC (max 3 active pins per user, newest pinned topmost)
CREATE OR REPLACE FUNCTION public.pin_ad_bookmark_atomic(
  p_user_email TEXT,
  p_ad_id UUID,
  p_action TEXT DEFAULT 'toggle'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
  v_action TEXT := lower(trim(COALESCE(p_action, 'toggle')));
  v_max_pins CONSTANT INTEGER := 3;
  v_bm_pinned_at TIMESTAMPTZ;
  v_ad_active BOOLEAN := FALSE;
  v_active_pin_count INTEGER := 0;
  v_max_pinned_at TIMESTAMPTZ;
  v_pinned_ad_ids UUID[] := ARRAY[]::UUID[];
  v_new_pinned_at TIMESTAMPTZ;
  v_ad_pin_count INTEGER := 0;
  v_next_pinned_count INTEGER := 0;
BEGIN
  IF p_ad_id IS NULL OR v_email = '' THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'INVALID_INPUT',
      'error', 'Missing user or ad identifier.'
    );
  END IF;

  IF v_action NOT IN ('pin', 'unpin', 'toggle') THEN
    v_action := 'toggle';
  END IF;

  -- Serialize pin mutations per user so concurrent requests can never exceed 3 active pins.
  -- Lock order matches toggle_ad_bookmark_atomic: ad_bookmarks row -> ads table row.
  PERFORM pg_advisory_xact_lock(hashtextextended('bm_pin:' || v_email, 0));

  SELECT b.pinned_at
    INTO v_bm_pinned_at
  FROM public.ad_bookmarks b
  WHERE b.user_email = v_email
    AND b.ad_id = p_ad_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'NOT_BOOKMARKED',
      'error', 'Bookmark this ad first before pinning it.'
    );
  END IF;

  -- Snapshot current active pinned bookmarks for this user (partial index scan, <= 3 typical rows).
  -- Matches broadeningPlan.ts isExpiredPlatformPost so expired unpaid platform posts never consume a slot.
  SELECT
    COUNT(*)::INTEGER,
    MAX(b.pinned_at),
    COALESCE(
      array_agg(b.ad_id ORDER BY b.pinned_at DESC, b.ad_id DESC),
      ARRAY[]::UUID[]
    )
  INTO v_active_pin_count, v_max_pinned_at, v_pinned_ad_ids
  FROM public.ad_bookmarks b
  JOIN public.addsactive a ON a.id = b.ad_id
  CROSS JOIN LATERAL (
    SELECT GREATEST(
      COALESCE(a.approved_at, a.created_at, now()),
      COALESCE(a.scheduled_start_at, COALESCE(a.approved_at, a.created_at, now()))
    ) AS start_ts
  ) sched
  WHERE b.user_email = v_email
    AND b.pinned_at IS NOT NULL
    AND a.completed_at IS NULL
    AND COALESCE(a.is_paused, FALSE) = FALSE
    AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
    AND NOT (
      (
        (COALESCE(a.is_admin_post, FALSE) AND COALESCE(a.cost_per_impression, 0) <= 0)
        OR (a.cost_per_impression IS NOT NULL AND a.cost_per_impression <= 0)
        OR (a.impressions IS NOT NULL AND a.impressions <= 0)
      )
      AND (a.scheduled_start_at IS NULL OR a.scheduled_start_at <= now())
      AND now() >= (
        sched.start_ts
        + GREATEST(
            interval '1 hour',
            CASE
              WHEN a.scheduled_end_at IS NOT NULL AND a.scheduled_end_at > sched.start_ts
                THEN a.scheduled_end_at - sched.start_ts
              ELSE make_interval(days => GREATEST(1, LEAST(365, COALESCE(a.campaign_days, 1)))::INTEGER)
            END
          )
      )
    );

  -- UNPIN path
  IF v_action = 'unpin' OR (v_action = 'toggle' AND v_bm_pinned_at IS NOT NULL) THEN
    IF v_bm_pinned_at IS NULL THEN
      SELECT COALESCE(pin_count, 0) INTO v_ad_pin_count
      FROM public.addsactive WHERE id = p_ad_id LIMIT 1;
      IF NOT FOUND AND to_regclass('public.completed_ads') IS NOT NULL THEN
        SELECT COALESCE(pin_count, 0) INTO v_ad_pin_count
        FROM public.completed_ads WHERE id = p_ad_id LIMIT 1;
      END IF;
      IF NOT FOUND AND to_regclass('public.addscompleted') IS NOT NULL THEN
        SELECT COALESCE(pin_count, 0) INTO v_ad_pin_count
        FROM public.addscompleted WHERE id = p_ad_id LIMIT 1;
      END IF;

      RETURN jsonb_build_object(
        'success', true,
        'pinned', false,
        'changed', false,
        'pinnedAt', NULL,
        'pinnedCount', COALESCE(v_active_pin_count, 0),
        'maxPins', v_max_pins,
        'pinnedAdIds', to_jsonb(COALESCE(v_pinned_ad_ids, ARRAY[]::UUID[])),
        'pinCount', GREATEST(0, COALESCE(v_ad_pin_count, 0))
      );
    END IF;

    UPDATE public.ad_bookmarks
    SET pinned_at = NULL
    WHERE user_email = v_email
      AND ad_id = p_ad_id;

    UPDATE public.addsactive
    SET pin_count = GREATEST(0, COALESCE(pin_count, 0) - 1)
    WHERE id = p_ad_id
    RETURNING pin_count INTO v_ad_pin_count;

    IF NOT FOUND AND to_regclass('public.completed_ads') IS NOT NULL THEN
      UPDATE public.completed_ads
      SET pin_count = GREATEST(0, COALESCE(pin_count, 0) - 1)
      WHERE id = p_ad_id
      RETURNING pin_count INTO v_ad_pin_count;
    END IF;

    IF NOT FOUND AND to_regclass('public.addscompleted') IS NOT NULL THEN
      UPDATE public.addscompleted
      SET pin_count = GREATEST(0, COALESCE(pin_count, 0) - 1)
      WHERE id = p_ad_id
      RETURNING pin_count INTO v_ad_pin_count;
    END IF;

    SELECT
      COUNT(*)::INTEGER,
      COALESCE(
        array_agg(b.ad_id ORDER BY b.pinned_at DESC, b.ad_id DESC),
        ARRAY[]::UUID[]
      )
    INTO v_next_pinned_count, v_pinned_ad_ids
    FROM public.ad_bookmarks b
    JOIN public.addsactive a ON a.id = b.ad_id
    CROSS JOIN LATERAL (
      SELECT GREATEST(
        COALESCE(a.approved_at, a.created_at, now()),
        COALESCE(a.scheduled_start_at, COALESCE(a.approved_at, a.created_at, now()))
      ) AS start_ts
    ) sched
    WHERE b.user_email = v_email
      AND b.pinned_at IS NOT NULL
      AND a.completed_at IS NULL
      AND COALESCE(a.is_paused, FALSE) = FALSE
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      AND NOT (
        (
          (COALESCE(a.is_admin_post, FALSE) AND COALESCE(a.cost_per_impression, 0) <= 0)
          OR (a.cost_per_impression IS NOT NULL AND a.cost_per_impression <= 0)
          OR (a.impressions IS NOT NULL AND a.impressions <= 0)
        )
        AND (a.scheduled_start_at IS NULL OR a.scheduled_start_at <= now())
        AND now() >= (
          sched.start_ts
          + GREATEST(
              interval '1 hour',
              CASE
                WHEN a.scheduled_end_at IS NOT NULL AND a.scheduled_end_at > sched.start_ts
                  THEN a.scheduled_end_at - sched.start_ts
                ELSE make_interval(days => GREATEST(1, LEAST(365, COALESCE(a.campaign_days, 1)))::INTEGER)
              END
            )
        )
      );

    RETURN jsonb_build_object(
      'success', true,
      'pinned', false,
      'changed', true,
      'pinnedAt', NULL,
      'pinnedCount', COALESCE(v_next_pinned_count, 0),
      'maxPins', v_max_pins,
      'pinnedAdIds', to_jsonb(COALESCE(v_pinned_ad_ids, ARRAY[]::UUID[])),
      'pinCount', GREATEST(0, COALESCE(v_ad_pin_count, 0))
    );
  END IF;

  -- PIN path: lock active ad row FOR NO KEY UPDATE (matches ad_bookmarks -> addsactive lock order)
  -- so archive_completed_ad cannot move the ad between validation and pin_count increment.
  SELECT
    (
      a.completed_at IS NULL
      AND COALESCE(a.is_paused, FALSE) = FALSE
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      AND NOT (
        (
          (COALESCE(a.is_admin_post, FALSE) AND COALESCE(a.cost_per_impression, 0) <= 0)
          OR (a.cost_per_impression IS NOT NULL AND a.cost_per_impression <= 0)
          OR (a.impressions IS NOT NULL AND a.impressions <= 0)
        )
        AND (a.scheduled_start_at IS NULL OR a.scheduled_start_at <= now())
        AND now() >= (
          sched.start_ts
          + GREATEST(
              interval '1 hour',
              CASE
                WHEN a.scheduled_end_at IS NOT NULL AND a.scheduled_end_at > sched.start_ts
                  THEN a.scheduled_end_at - sched.start_ts
                ELSE make_interval(days => GREATEST(1, LEAST(365, COALESCE(a.campaign_days, 1)))::INTEGER)
              END
            )
        )
      )
    ),
    COALESCE(a.pin_count, 0)
  INTO v_ad_active, v_ad_pin_count
  FROM public.addsactive a
  CROSS JOIN LATERAL (
    SELECT GREATEST(
      COALESCE(a.approved_at, a.created_at, now()),
      COALESCE(a.scheduled_start_at, COALESCE(a.approved_at, a.created_at, now()))
    ) AS start_ts
  ) sched
  WHERE a.id = p_ad_id
  FOR NO KEY UPDATE OF a;

  IF NOT FOUND OR NOT COALESCE(v_ad_active, FALSE) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'AD_EXPIRED',
      'error', 'This ad is no longer active and cannot be pinned.'
    );
  END IF;

  -- Idempotent explicit pin on an already-pinned bookmark
  IF v_bm_pinned_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', true,
      'pinned', true,
      'changed', false,
      'pinnedAt', v_bm_pinned_at,
      'pinnedCount', COALESCE(v_active_pin_count, 0),
      'maxPins', v_max_pins,
      'pinnedAdIds', to_jsonb(COALESCE(v_pinned_ad_ids, ARRAY[]::UUID[])),
      'pinCount', GREATEST(0, COALESCE(v_ad_pin_count, 0))
    );
  END IF;

  -- Enforce max 3 active pins: user must clear one of the pinned bookmarks first
  IF COALESCE(v_active_pin_count, 0) >= v_max_pins THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'PIN_LIMIT_REACHED',
      'pinnedCount', v_active_pin_count,
      'maxPins', v_max_pins,
      'pinnedAdIds', to_jsonb(COALESCE(v_pinned_ad_ids, ARRAY[]::UUID[])),
      'error', 'You can pin up to 3 bookmarks. Unpin or remove one of your pinned bookmarks to clear space.'
    );
  END IF;

  -- Strictly monotonic timestamp ensures the newly pinned bookmark always ranks #1 topmost
  v_new_pinned_at := GREATEST(
    clock_timestamp(),
    COALESCE(v_max_pinned_at, to_timestamp(0)) + interval '1 millisecond'
  );

  UPDATE public.ad_bookmarks
  SET pinned_at = v_new_pinned_at
  WHERE user_email = v_email
    AND ad_id = p_ad_id;

  UPDATE public.addsactive
  SET pin_count = COALESCE(pin_count, 0) + 1
  WHERE id = p_ad_id
  RETURNING pin_count INTO v_ad_pin_count;

  v_pinned_ad_ids := array_prepend(p_ad_id, COALESCE(v_pinned_ad_ids, ARRAY[]::UUID[]));

  RETURN jsonb_build_object(
    'success', true,
    'pinned', true,
    'changed', true,
    'pinnedAt', v_new_pinned_at,
    'pinnedCount', COALESCE(v_active_pin_count, 0) + 1,
    'maxPins', v_max_pins,
    'pinnedAdIds', to_jsonb(v_pinned_ad_ids),
    'pinCount', GREATEST(0, COALESCE(v_ad_pin_count, 0))
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BUSY',
      'error', 'Bookmark pin service is busy, please try again shortly.'
    );
END;
$$;

-- 5. Update toggle_ad_bookmark_atomic (keep exact 4-arg signature; decrement pin_count if deleted row was pinned)
CREATE OR REPLACE FUNCTION public.toggle_ad_bookmark_atomic(
  p_user_email TEXT,
  p_ad_id UUID,
  p_action TEXT DEFAULT 'toggle',
  p_skip_ad_counter BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '1500ms'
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
  v_deleted_pinned_at TIMESTAMPTZ;
  v_est_count INTEGER := 0;
  v_new_count INTEGER := 0;
  v_new_pin_count INTEGER := 0;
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
    DELETE FROM public.ad_bookmarks
    WHERE user_email = v_email AND ad_id = p_ad_id
    RETURNING pinned_at INTO v_deleted_pinned_at;

    GET DIAGNOSTICS v_affected = ROW_COUNT;

    IF v_affected > 0 AND NOT COALESCE(p_skip_ad_counter, FALSE) THEN
      UPDATE public.addsactive
      SET
        bookmark_count = GREATEST(0, COALESCE(bookmark_count, 0) - 1),
        pin_count = CASE
          WHEN v_deleted_pinned_at IS NOT NULL THEN GREATEST(0, COALESCE(pin_count, 0) - 1)
          ELSE COALESCE(pin_count, 0)
        END
      WHERE id = p_ad_id
      RETURNING bookmark_count, pin_count INTO v_new_count, v_new_pin_count;

      IF NOT FOUND AND to_regclass('public.completed_ads') IS NOT NULL THEN
        UPDATE public.completed_ads
        SET
          bookmark_count = GREATEST(0, COALESCE(bookmark_count, 0) - 1),
          pin_count = CASE
            WHEN v_deleted_pinned_at IS NOT NULL THEN GREATEST(0, COALESCE(pin_count, 0) - 1)
            ELSE COALESCE(pin_count, 0)
          END
        WHERE id = p_ad_id
        RETURNING bookmark_count, pin_count INTO v_new_count, v_new_pin_count;
      END IF;

      IF NOT FOUND AND to_regclass('public.addscompleted') IS NOT NULL THEN
        UPDATE public.addscompleted
        SET
          bookmark_count = GREATEST(0, COALESCE(bookmark_count, 0) - 1),
          pin_count = CASE
            WHEN v_deleted_pinned_at IS NOT NULL THEN GREATEST(0, COALESCE(pin_count, 0) - 1)
            ELSE COALESCE(pin_count, 0)
          END
        WHERE id = p_ad_id
        RETURNING bookmark_count, pin_count INTO v_new_count, v_new_pin_count;
      END IF;
    ELSE
      IF v_affected > 0 AND v_deleted_pinned_at IS NOT NULL THEN
        UPDATE public.addsactive
        SET pin_count = GREATEST(0, COALESCE(pin_count, 0) - 1)
        WHERE id = p_ad_id
        RETURNING bookmark_count, pin_count INTO v_new_count, v_new_pin_count;

        IF NOT FOUND AND to_regclass('public.completed_ads') IS NOT NULL THEN
          UPDATE public.completed_ads
          SET pin_count = GREATEST(0, COALESCE(pin_count, 0) - 1)
          WHERE id = p_ad_id
          RETURNING bookmark_count, pin_count INTO v_new_count, v_new_pin_count;
        END IF;

        IF NOT FOUND AND to_regclass('public.addscompleted') IS NOT NULL THEN
          UPDATE public.addscompleted
          SET pin_count = GREATEST(0, COALESCE(pin_count, 0) - 1)
          WHERE id = p_ad_id
          RETURNING bookmark_count, pin_count INTO v_new_count, v_new_pin_count;
        END IF;
      ELSE
        SELECT COALESCE(bookmark_count, 0), COALESCE(pin_count, 0)
          INTO v_new_count, v_new_pin_count
        FROM public.addsactive WHERE id = p_ad_id LIMIT 1;

        IF NOT FOUND AND to_regclass('public.completed_ads') IS NOT NULL THEN
          SELECT COALESCE(bookmark_count, 0), COALESCE(pin_count, 0)
            INTO v_new_count, v_new_pin_count
          FROM public.completed_ads WHERE id = p_ad_id LIMIT 1;
        END IF;

        IF NOT FOUND AND to_regclass('public.addscompleted') IS NOT NULL THEN
          SELECT COALESCE(bookmark_count, 0), COALESCE(pin_count, 0)
            INTO v_new_count, v_new_pin_count
          FROM public.addscompleted WHERE id = p_ad_id LIMIT 1;
        END IF;
      END IF;

      IF v_affected > 0 AND COALESCE(p_skip_ad_counter, FALSE) THEN
        v_new_count := GREATEST(0, COALESCE(v_new_count, 0) - 1);
      END IF;
    END IF;

    RETURN jsonb_build_object(
      'success', true,
      'bookmarked', false,
      'changed', (v_affected > 0),
      'wasPinned', (v_affected > 0 AND v_deleted_pinned_at IS NOT NULL),
      'bookmarkCount', GREATEST(0, COALESCE(v_new_count, 0)),
      'pinCount', GREATEST(0, COALESCE(v_new_pin_count, 0))
    );
  END IF;

  -- Block adding a bookmark if user is restricted (preserved from 20261208020000)
  SELECT
    COALESCE(bookmark_perm_banned, FALSE),
    bookmark_restricted_until,
    bookmark_restriction_reason
  INTO v_perm_banned, v_restricted_until, v_restrict_reason
  FROM public.users
  WHERE email = v_email
  LIMIT 1;

  IF COALESCE(v_perm_banned, FALSE) = TRUE
     OR (v_restricted_until IS NOT NULL AND v_restricted_until > now()) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BOOKMARK_RESTRICTED',
      'permanent', COALESCE(v_perm_banned, FALSE),
      'restrictedUntil', v_restricted_until,
      'reason', v_restrict_reason,
      'error', CASE
        WHEN COALESCE(v_perm_banned, FALSE) THEN 'Your bookmark privileges have been permanently restricted.'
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
    COALESCE(bookmark_count, 0),
    COALESCE(pin_count, 0)
  INTO v_ad_exists, v_allow_bookmark, v_ad_active, v_est_count, v_new_pin_count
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
    RETURNING bookmark_count, COALESCE(pin_count, 0) INTO v_new_count, v_new_pin_count;
  ELSE
    v_new_count := COALESCE(v_est_count, 0) + CASE WHEN v_affected > 0 THEN 1 ELSE 0 END;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'bookmarked', true,
    'changed', (v_affected > 0),
    'wasPinned', false,
    'bookmarkCount', GREATEST(0, COALESCE(v_new_count, 0)),
    'pinCount', GREATEST(0, COALESCE(v_new_pin_count, 0))
  );
END;
$$;

-- 6. Keyset-Paginated Bookmarks Feed Page RPC (pinned first, newest pinned topmost)
DROP FUNCTION IF EXISTS public.get_user_bookmarks_page_atomic(TEXT, INTEGER, TIMESTAMPTZ, UUID);
DROP FUNCTION IF EXISTS public.get_user_bookmarks_page_atomic(TEXT, INTEGER, TIMESTAMPTZ, UUID, TIMESTAMPTZ);

CREATE OR REPLACE FUNCTION public.get_user_bookmarks_page_atomic(
  p_user_email TEXT,
  p_limit INTEGER DEFAULT 20,
  p_cursor_sort_ts TIMESTAMPTZ DEFAULT NULL,
  p_cursor_ad_id UUID DEFAULT NULL,
  p_cursor_pinned_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS TABLE (
  ad_id UUID,
  bookmarked_at TIMESTAMPTZ,
  sort_ts TIMESTAMPTZ,
  last_bookmark_message TEXT,
  last_bookmark_message_at TIMESTAMPTZ,
  pinned_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 50);
BEGIN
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
      a.last_bookmark_message_at,
      b.pinned_at
    FROM public.ad_bookmarks b
    JOIN public.addsactive a ON a.id = b.ad_id
    CROSS JOIN LATERAL (
      SELECT GREATEST(
        COALESCE(a.approved_at, a.created_at, now()),
        COALESCE(a.scheduled_start_at, COALESCE(a.approved_at, a.created_at, now()))
      ) AS start_ts
    ) sched
    WHERE b.user_email = v_email
      AND a.completed_at IS NULL
      AND COALESCE(a.is_paused, FALSE) = FALSE
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      AND NOT (
        (
          (COALESCE(a.is_admin_post, FALSE) AND COALESCE(a.cost_per_impression, 0) <= 0)
          OR (a.cost_per_impression IS NOT NULL AND a.cost_per_impression <= 0)
          OR (a.impressions IS NOT NULL AND a.impressions <= 0)
        )
        AND (a.scheduled_start_at IS NULL OR a.scheduled_start_at <= now())
        AND now() >= (
          sched.start_ts
          + GREATEST(
              interval '1 hour',
              CASE
                WHEN a.scheduled_end_at IS NOT NULL AND a.scheduled_end_at > sched.start_ts
                  THEN a.scheduled_end_at - sched.start_ts
                ELSE make_interval(days => GREATEST(1, LEAST(365, COALESCE(a.campaign_days, 1)))::INTEGER)
              END
            )
        )
      )
  )
  SELECT
    ab.ad_id,
    ab.bookmarked_at,
    ab.sort_ts,
    ab.last_bookmark_message,
    ab.last_bookmark_message_at,
    ab.pinned_at
  FROM active_bm ab
  WHERE (
    (p_cursor_pinned_at IS NULL AND p_cursor_sort_ts IS NULL)
    OR (
      p_cursor_pinned_at IS NOT NULL
      AND (
        (
          ab.pinned_at IS NOT NULL
          AND (
            ab.pinned_at < p_cursor_pinned_at
            OR (
              ab.pinned_at = p_cursor_pinned_at
              AND p_cursor_ad_id IS NOT NULL
              AND ab.ad_id < p_cursor_ad_id
            )
          )
        )
        OR ab.pinned_at IS NULL
      )
    )
    OR (
      p_cursor_pinned_at IS NULL
      AND p_cursor_sort_ts IS NOT NULL
      AND ab.pinned_at IS NULL
      AND (
        ab.sort_ts < p_cursor_sort_ts
        OR (
          ab.sort_ts = p_cursor_sort_ts
          AND p_cursor_ad_id IS NOT NULL
          AND ab.ad_id < p_cursor_ad_id
        )
      )
    )
  )
  ORDER BY (ab.pinned_at IS NULL) ASC, ab.pinned_at DESC NULLS LAST, ab.sort_ts DESC, ab.ad_id DESC
  LIMIT v_limit + 1;
END;
$$;

-- 7. Update clear_ad_bookmarks_atomic to also reset pin_count = 0
CREATE OR REPLACE FUNCTION public.clear_ad_bookmarks_atomic(
  p_ad_id UUID,
  p_batch_limit INTEGER DEFAULT 5000
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_batch_limit, 5000), 1), 20000);
  v_deleted INTEGER := 0;
  v_has_more BOOLEAN := FALSE;
BEGIN
  IF p_ad_id IS NULL THEN
    RETURN jsonb_build_object('deleted', 0, 'hasMore', false);
  END IF;

  DELETE FROM public.ad_bookmark_messages WHERE ad_id = p_ad_id;
  IF to_regclass('public.ad_bookmark_latest') IS NOT NULL THEN
    DELETE FROM public.ad_bookmark_latest WHERE ad_id = p_ad_id;
  END IF;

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
    UPDATE public.adds SET bookmark_count = 0, pin_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
    UPDATE public.addsactive SET bookmark_count = 0, pin_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
    IF to_regclass('public.completed_ads') IS NOT NULL THEN
      UPDATE public.completed_ads SET bookmark_count = 0, pin_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
    END IF;
    IF to_regclass('public.addscompleted') IS NOT NULL THEN
      UPDATE public.addscompleted SET bookmark_count = 0, pin_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'deleted', COALESCE(v_deleted, 0),
    'hasMore', v_has_more
  );
END;
$$;

-- 8. Strict service_role EXECUTE lockdown
REVOKE ALL ON FUNCTION public.preserve_bookmark_metrics_on_archive() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.pin_ad_bookmark_atomic(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_user_bookmarks_page_atomic(TEXT, INTEGER, TIMESTAMPTZ, UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.clear_ad_bookmarks_atomic(UUID, INTEGER) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.pin_ad_bookmark_atomic(TEXT, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_user_bookmarks_page_atomic(TEXT, INTEGER, TIMESTAMPTZ, UUID, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.clear_ad_bookmarks_atomic(UUID, INTEGER) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

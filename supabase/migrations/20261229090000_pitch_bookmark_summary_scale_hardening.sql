-- ==============================================================================
-- Migration: 20261229090000_pitch_bookmark_summary_scale_hardening.sql
-- Purpose:   Harden pitch shard draining, bookmark message batch flushing, and
--            bookmark summary reads for 500M+ concurrency:
--   1. public.flush_ad_pitch_shards_batch(p_max_ads INT):
--      - Fair FIFO picking by oldest (updated_at ASC, ad_id ASC) bounded to
--        v_limit * 16 index entries (eliminates low-UUID starvation).
--      - Lossless per-table FOR UPDATE SKIP LOCKED in canonical order
--        (addsactive -> completed_ads -> addscompleted -> ad_pitch_shards) so
--        one locked viral ad never aborts 499 sibling ads with BUSY.
--      - Returns has_more and skipped_ads for caller drain loops.
--      - Catches both lock_not_available and deadlock_detected -> BUSY.
--   2. public.flush_bookmark_messages_batch(...):
--      - Uses FOR NO KEY UPDATE OF a SKIP LOCKED ordered by ad_id ASC so one
--        locked viral ad never rolls back the other 999 ads in the batch.
--      - Guards against flushing reminders for cleared ads via
--        COALESCE(a.bookmark_count, 0) > 0 OR EXISTS (ad_bookmarks index probe)
--        so cleared ads never re-insert ad_bookmark_messages / ad_bookmark_latest
--        or bump reminder_sent_count, while newly bookmarked ads with buffered
--        Redis deltas (p_skip_ad_counter = true) are not falsely dropped.
--      - Returns busy_ad_ids so callers re-queue contended ads losslessly.
--   3. public.get_user_bookmark_summary_atomic(...):
--      - Bounds inner bookmark scan to the 10,000 most recent bookmarks using
--        idx_ad_bookmarks_user_created_cover (user_email, created_at DESC)
--        to prevent power-user statement_timeout (3000ms).
--      - Adds isExpiredPlatformPost exclusion parity with pin_ad_bookmark_atomic
--        and toggle_ad_bookmark_atomic (20261229030000).
--      - Moves search_path = public, pg_temp and timeouts to function header.
--
-- Companion concurrent index migration: 20261229090100_pitch_shards_fifo_index_cleanup.sql
-- LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ------------------------------------------------------------------------------
-- 1. Fair FIFO + Lossless SKIP LOCKED Pitch Shard Batch Flush RPC
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.flush_ad_pitch_shards_batch(
  p_max_ads INT DEFAULT 500
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '8000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_limit INT := LEAST(GREATEST(COALESCE(p_max_ads, 500), 1), 1000);
  v_ad_ids UUID[] := '{}'::UUID[];
  v_existing_active_ids UUID[] := '{}'::UUID[];
  v_locked_active_ids UUID[] := '{}'::UUID[];
  v_existing_completed_ids UUID[] := '{}'::UUID[];
  v_locked_completed_ids UUID[] := '{}'::UUID[];
  v_existing_legacy_ids UUID[] := '{}'::UUID[];
  v_locked_legacy_ids UUID[] := '{}'::UUID[];
  v_blocked_ids UUID[] := '{}'::UUID[];
  v_eligible_ids UUID[] := '{}'::UUID[];
  v_drained_rows INT := 0;
  v_agg_count INT := 0;
  v_agg JSONB := '[]'::JSONB;
  v_total_req BIGINT := 0;
  v_total_pending BIGINT := 0;
  v_active_ids UUID[] := '{}'::UUID[];
  v_completed_ids UUID[] := '{}'::UUID[];
  v_legacy_completed_ids UUID[] := '{}'::UUID[];
  v_flushed_ads INT := 0;
  v_dropped_orphans INT := 0;
  v_skipped_ads INT := 0;
  v_has_more BOOLEAN := FALSE;
BEGIN
  IF to_regclass('public.ad_pitch_shards') IS NULL THEN
    RETURN jsonb_build_object(
      'success', true,
      'flushed_ads', 0,
      'skipped_ads', 0,
      'drained_rows', 0,
      'dropped_orphans', 0,
      'request_delta', 0,
      'pending_delta', 0,
      'has_more', false
    );
  END IF;

  -- Fair FIFO selection: each ad has at most 16 shards (0..15), so the oldest
  -- v_limit * 16 rows ordered by (updated_at ASC, ad_id ASC) are guaranteed to
  -- contain the global oldest v_limit distinct ad_ids (prevents UUID starvation).
  SELECT COALESCE(array_agg(picked.ad_id ORDER BY picked.ad_id ASC), '{}'::UUID[])
  INTO v_ad_ids
  FROM (
    SELECT sub.ad_id
    FROM (
      SELECT s.ad_id, s.updated_at
      FROM public.ad_pitch_shards s
      ORDER BY s.updated_at ASC, s.ad_id ASC
      LIMIT (v_limit * 16)
    ) sub
    GROUP BY sub.ad_id
    ORDER BY MIN(sub.updated_at) ASC, sub.ad_id ASC
    LIMIT v_limit
  ) picked;

  IF COALESCE(array_length(v_ad_ids, 1), 0) = 0 THEN
    RETURN jsonb_build_object(
      'success', true,
      'flushed_ads', 0,
      'skipped_ads', 0,
      'drained_rows', 0,
      'dropped_orphans', 0,
      'request_delta', 0,
      'pending_delta', 0,
      'has_more', false
    );
  END IF;

  -- Canonical lock order: addsactive -> completed_ads -> addscompleted (id ASC) -> ad_pitch_shards.
  -- Lossless SKIP LOCKED: any ad that exists in a table but could not be locked is placed in
  -- v_blocked_ids so its shard deltas stay untouched for the next tick (zero drops/double-counts).
  IF to_regclass('public.addsactive') IS NOT NULL THEN
    SELECT COALESCE(array_agg(a.id ORDER BY a.id ASC), '{}'::UUID[])
    INTO v_existing_active_ids
    FROM public.addsactive a
    WHERE a.id = ANY(v_ad_ids);

    IF COALESCE(array_length(v_existing_active_ids, 1), 0) > 0 THEN
      SELECT COALESCE(array_agg(locked.id ORDER BY locked.id ASC), '{}'::UUID[])
      INTO v_locked_active_ids
      FROM (
        SELECT a.id
        FROM public.addsactive a
        WHERE a.id = ANY(v_existing_active_ids)
        ORDER BY a.id ASC
        FOR UPDATE OF a SKIP LOCKED
      ) locked;

      v_blocked_ids := COALESCE(
        ARRAY(
          SELECT id
          FROM unnest(v_existing_active_ids) AS x(id)
          WHERE NOT (x.id = ANY(COALESCE(v_locked_active_ids, '{}'::UUID[])))
        ),
        '{}'::UUID[]
      );
    END IF;
  END IF;

  IF to_regclass('public.completed_ads') IS NOT NULL THEN
    SELECT COALESCE(array_agg(ca.id ORDER BY ca.id ASC), '{}'::UUID[])
    INTO v_existing_completed_ids
    FROM public.completed_ads ca
    WHERE ca.id = ANY(v_ad_ids)
      AND NOT (ca.id = ANY(COALESCE(v_existing_active_ids, '{}'::UUID[])))
      AND NOT (ca.id = ANY(COALESCE(v_blocked_ids, '{}'::UUID[])));

    IF COALESCE(array_length(v_existing_completed_ids, 1), 0) > 0 THEN
      SELECT COALESCE(array_agg(locked.id ORDER BY locked.id ASC), '{}'::UUID[])
      INTO v_locked_completed_ids
      FROM (
        SELECT ca.id
        FROM public.completed_ads ca
        WHERE ca.id = ANY(v_existing_completed_ids)
        ORDER BY ca.id ASC
        FOR UPDATE OF ca SKIP LOCKED
      ) locked;

      v_blocked_ids := v_blocked_ids || COALESCE(
        ARRAY(
          SELECT id
          FROM unnest(v_existing_completed_ids) AS x(id)
          WHERE NOT (x.id = ANY(COALESCE(v_locked_completed_ids, '{}'::UUID[])))
        ),
        '{}'::UUID[]
      );
    END IF;
  END IF;

  IF to_regclass('public.addscompleted') IS NOT NULL THEN
    SELECT COALESCE(array_agg(ac.id ORDER BY ac.id ASC), '{}'::UUID[])
    INTO v_existing_legacy_ids
    FROM public.addscompleted ac
    WHERE ac.id = ANY(v_ad_ids)
      AND NOT (ac.id = ANY(COALESCE(v_existing_active_ids, '{}'::UUID[])))
      AND NOT (ac.id = ANY(COALESCE(v_blocked_ids, '{}'::UUID[])));

    IF COALESCE(array_length(v_existing_legacy_ids, 1), 0) > 0 THEN
      SELECT COALESCE(array_agg(locked.id ORDER BY locked.id ASC), '{}'::UUID[])
      INTO v_locked_legacy_ids
      FROM (
        SELECT ac.id
        FROM public.addscompleted ac
        WHERE ac.id = ANY(v_existing_legacy_ids)
        ORDER BY ac.id ASC
        FOR UPDATE OF ac SKIP LOCKED
      ) locked;

      v_blocked_ids := v_blocked_ids || COALESCE(
        ARRAY(
          SELECT id
          FROM unnest(v_existing_legacy_ids) AS x(id)
          WHERE NOT (x.id = ANY(COALESCE(v_locked_legacy_ids, '{}'::UUID[])))
        ),
        '{}'::UUID[]
      );
    END IF;
  END IF;

  SELECT COUNT(DISTINCT x.id)::INT
  INTO v_skipped_ads
  FROM unnest(COALESCE(v_blocked_ids, '{}'::UUID[])) AS x(id);

  SELECT COALESCE(array_agg(x.id ORDER BY x.id ASC), '{}'::UUID[])
  INTO v_eligible_ids
  FROM unnest(v_ad_ids) AS x(id)
  WHERE NOT (x.id = ANY(COALESCE(v_blocked_ids, '{}'::UUID[])));

  IF COALESCE(array_length(v_eligible_ids, 1), 0) > 0 THEN
    WITH unlocked_shards AS (
      SELECT s.ad_id, s.shard_id
      FROM public.ad_pitch_shards s
      WHERE s.ad_id = ANY(v_eligible_ids)
      ORDER BY s.ad_id ASC, s.shard_id ASC
      FOR UPDATE OF s SKIP LOCKED
    ),
    drained AS (
      DELETE FROM public.ad_pitch_shards s
      USING unlocked_shards u
      WHERE s.ad_id = u.ad_id
        AND s.shard_id = u.shard_id
      RETURNING s.ad_id, s.request_delta, s.pending_delta
    ),
    agg AS (
      SELECT
        d.ad_id,
        COALESCE(SUM(d.request_delta), 0)::INT AS req_delta,
        COALESCE(SUM(d.pending_delta), 0)::INT AS pending_delta
      FROM drained d
      GROUP BY d.ad_id
      ORDER BY d.ad_id ASC
    )
    SELECT
      (SELECT COUNT(*)::INT FROM drained),
      (SELECT COUNT(*)::INT FROM agg),
      COALESCE(
        (SELECT jsonb_agg(jsonb_build_object(
          'ad_id', agg.ad_id,
          'req_delta', agg.req_delta,
          'pending_delta', agg.pending_delta
        ) ORDER BY agg.ad_id ASC) FROM agg),
        '[]'::JSONB
      ),
      COALESCE((SELECT SUM(agg.req_delta)::BIGINT FROM agg), 0),
      COALESCE((SELECT SUM(agg.pending_delta)::BIGINT FROM agg), 0)
    INTO
      v_drained_rows,
      v_agg_count,
      v_agg,
      v_total_req,
      v_total_pending;
  END IF;

  IF COALESCE(v_agg_count, 0) > 0 THEN
    IF to_regclass('public.addsactive') IS NOT NULL
       AND COALESCE(array_length(v_locked_active_ids, 1), 0) > 0 THEN
      WITH upd_active AS (
        UPDATE public.addsactive a
        SET pitch_request_count = GREATEST(0, COALESCE(a.pitch_request_count, 0) + agg.req_delta),
            pending_pitch_count = GREATEST(0, COALESCE(a.pending_pitch_count, 0) + agg.pending_delta)
        FROM jsonb_to_recordset(v_agg) AS agg(ad_id UUID, req_delta INT, pending_delta INT)
        WHERE a.id = agg.ad_id
          AND a.id = ANY(v_locked_active_ids)
        RETURNING a.id
      )
      SELECT COALESCE(array_agg(id ORDER BY id ASC), '{}'::UUID[])
      INTO v_active_ids
      FROM upd_active;
    END IF;

    IF to_regclass('public.completed_ads') IS NOT NULL
       AND COALESCE(array_length(v_locked_completed_ids, 1), 0) > 0 THEN
      WITH upd_completed AS (
        UPDATE public.completed_ads ca
        SET pitch_request_count = GREATEST(0, COALESCE(ca.pitch_request_count, 0) + agg.req_delta),
            pending_pitch_count = GREATEST(0, COALESCE(ca.pending_pitch_count, 0) + agg.pending_delta)
        FROM jsonb_to_recordset(v_agg) AS agg(ad_id UUID, req_delta INT, pending_delta INT)
        WHERE ca.id = agg.ad_id
          AND ca.id = ANY(v_locked_completed_ids)
          AND NOT (agg.ad_id = ANY(COALESCE(v_active_ids, '{}'::UUID[])))
        RETURNING ca.id
      )
      SELECT COALESCE(array_agg(id ORDER BY id ASC), '{}'::UUID[])
      INTO v_completed_ids
      FROM upd_completed;
    END IF;

    IF to_regclass('public.addscompleted') IS NOT NULL
       AND COALESCE(array_length(v_locked_legacy_ids, 1), 0) > 0 THEN
      WITH upd_legacy_completed AS (
        UPDATE public.addscompleted ac
        SET pitch_request_count = GREATEST(0, COALESCE(ac.pitch_request_count, 0) + agg.req_delta),
            pending_pitch_count = GREATEST(0, COALESCE(ac.pending_pitch_count, 0) + agg.pending_delta)
        FROM jsonb_to_recordset(v_agg) AS agg(ad_id UUID, req_delta INT, pending_delta INT)
        WHERE ac.id = agg.ad_id
          AND ac.id = ANY(v_locked_legacy_ids)
          AND NOT (agg.ad_id = ANY(COALESCE(v_active_ids, '{}'::UUID[])))
        RETURNING ac.id
      )
      SELECT COALESCE(array_agg(id ORDER BY id ASC), '{}'::UUID[])
      INTO v_legacy_completed_ids
      FROM upd_legacy_completed;
    END IF;

    SELECT COUNT(DISTINCT u.id)::INT
    INTO v_flushed_ads
    FROM unnest(
      COALESCE(v_active_ids, '{}'::UUID[]) ||
      COALESCE(v_completed_ids, '{}'::UUID[]) ||
      COALESCE(v_legacy_completed_ids, '{}'::UUID[])
    ) AS u(id);

    v_dropped_orphans := GREATEST(0, v_agg_count - COALESCE(v_flushed_ads, 0));
  END IF;

  v_has_more := EXISTS(SELECT 1 FROM public.ad_pitch_shards LIMIT 1);

  RETURN jsonb_build_object(
    'success', true,
    'flushed_ads', COALESCE(v_flushed_ads, 0),
    'skipped_ads', COALESCE(v_skipped_ads, 0),
    'drained_rows', COALESCE(v_drained_rows, 0),
    'dropped_orphans', COALESCE(v_dropped_orphans, 0),
    'request_delta', COALESCE(v_total_req, 0),
    'pending_delta', COALESCE(v_total_pending, 0),
    'has_more', v_has_more
  );
EXCEPTION
  WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BUSY',
      'flushed_ads', 0,
      'skipped_ads', 0,
      'drained_rows', 0,
      'dropped_orphans', 0,
      'has_more', true,
      'error', 'Pitch shard flush deferred due to lock contention.'
    );
END;
$$;

-- ------------------------------------------------------------------------------
-- 2. Lossless SKIP LOCKED + Cleared-Ad Guard in flush_bookmark_messages_batch
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.flush_bookmark_messages_batch(
  p_ad_ids UUID[],
  p_advertiser_emails TEXT[],
  p_messages TEXT[],
  p_sent_ats TIMESTAMPTZ[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '6000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_total_input INTEGER := COALESCE(array_length(p_ad_ids, 1), 0);
  v_inserted INTEGER := 0;
  v_busy_ad_ids UUID[] := '{}'::UUID[];
  v_skipped INTEGER := 0;
BEGIN
  IF v_total_input = 0 THEN
    RETURN jsonb_build_object(
      'inserted', 0,
      'skipped', 0,
      'busy_ad_ids', '[]'::JSONB
    );
  END IF;

  WITH raw_inputs AS (
    SELECT
      t.ad_id,
      lower(trim(COALESCE(t.adv_email, ''))) AS advertiser_email,
      trim(COALESCE(t.msg, '')) AS message,
      COALESCE(t.sent_at, now()) AS sent_at,
      t.ord
    FROM unnest(p_ad_ids, p_advertiser_emails, p_messages, p_sent_ats)
      WITH ORDINALITY AS t(ad_id, adv_email, msg, sent_at, ord)
  ),
  valid_format AS (
    SELECT *
    FROM raw_inputs
    WHERE ad_id IS NOT NULL
      AND advertiser_email <> ''
      AND char_length(message) BETWEEN 1 AND 180
      AND message ~ '^[A-Za-z0-9\s.,?!''’:/()%$₦-]+$'
      AND message !~* '(//|\m(https?|ftp|www|wa\.me|t\.me|bit\.ly|tinyurl|goo\.gl|youtu\.be|linktr\.ee)\M|\m[a-z0-9-]{2,}\.[a-z]{2,}\M)'
      AND message !~* '(<[[:space:]]*script|javascript[[:space:]]*:|vbscript[[:space:]]*:|data[[:space:]]*:[[:space:]]*(text|image|application|video|audio|xml|multipart)([[:space:]]*[/;,]|$)|onerror[[:space:]]*=|onload[[:space:]]*=|--|/\*|\*/|union[[:space:]]+select|drop[[:space:]]+table|insert[[:space:]]+into|delete[[:space:]]+from|alter[[:space:]]+table|truncate[[:space:]]+table|select[[:space:]]+\*[[:space:]]+from)'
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
  deduped_ordered AS MATERIALIZED (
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
  -- Eligible snapshot before locking so locked rows can be returned as busy_ad_ids
  -- for lossless Redis re-queueing instead of silently dropping valid messages.
  candidate_ads AS MATERIALIZED (
    SELECT d.ad_id
    FROM deduped_ordered d
    JOIN public.addsactive a ON a.id = d.ad_id
    WHERE lower(trim(a.user_email)) = d.advertiser_email
      AND a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      AND (
        a.last_bookmark_message_at IS NULL
        OR a.last_bookmark_message_at <= d.sent_at - interval '24 hours'
      )
      AND (
        COALESCE(a.bookmark_count, 0) > 0
        OR EXISTS (SELECT 1 FROM public.ad_bookmarks b WHERE b.ad_id = a.id LIMIT 1)
      )
  ),
  -- Lock strictly candidate_ads in canonical id ASC order with zero duplicate EXISTS probes.
  -- Keeping eligibility predicates out of locked_ads avoids EPQ false-positives where a
  -- concurrently paused/completed/reminded row would be misclassified as busy_ad_ids.
  locked_ads AS MATERIALIZED (
    SELECT a.id AS ad_id
    FROM public.addsactive a
    JOIN candidate_ads c ON c.ad_id = a.id
    ORDER BY a.id ASC
    FOR NO KEY UPDATE OF a SKIP LOCKED
  ),
  busy_ads AS (
    SELECT c.ad_id
    FROM candidate_ads c
    WHERE NOT EXISTS (SELECT 1 FROM locked_ads l WHERE l.ad_id = c.ad_id)
    ORDER BY c.ad_id ASC
  ),
  updated_ads AS (
    UPDATE public.addsactive a
    SET
      last_bookmark_message = d.message,
      last_bookmark_message_at = d.sent_at,
      reminder_sent_count = COALESCE(a.reminder_sent_count, 0) + 1
    FROM deduped_ordered d
    JOIN locked_ads l ON l.ad_id = d.ad_id
    WHERE a.id = d.ad_id
      AND lower(trim(a.user_email)) = d.advertiser_email
      AND a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      AND (
        a.last_bookmark_message_at IS NULL
        OR a.last_bookmark_message_at <= d.sent_at - interval '24 hours'
      )
      AND (
        COALESCE(a.bookmark_count, 0) > 0
        OR EXISTS (SELECT 1 FROM public.ad_bookmarks b WHERE b.ad_id = a.id LIMIT 1)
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
  SELECT
    (
      SELECT COUNT(*)::INTEGER
      FROM inserted_msgs
      WHERE ad_id IN (SELECT ad_id FROM upserted_latest)
    ),
    COALESCE(
      (SELECT array_agg(b.ad_id ORDER BY b.ad_id ASC) FROM busy_ads b),
      '{}'::UUID[]
    )
  INTO v_inserted, v_busy_ad_ids;

  v_skipped := GREATEST(
    0,
    v_total_input - COALESCE(v_inserted, 0) - COALESCE(array_length(v_busy_ad_ids, 1), 0)
  );

  RETURN jsonb_build_object(
    'inserted', COALESCE(v_inserted, 0),
    'skipped', v_skipped,
    'busy_ad_ids', to_jsonb(COALESCE(v_busy_ad_ids, '{}'::UUID[]))
  );
END;
$$;

-- ------------------------------------------------------------------------------
-- 3. Bounded + Expired-Platform-Post Parity get_user_bookmark_summary_atomic
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_user_bookmark_summary_atomic(
  p_user_email TEXT,
  p_last_viewed_override TIMESTAMPTZ DEFAULT NULL,
  p_recent_ids_limit INTEGER DEFAULT 250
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
  v_db_last_viewed TIMESTAMPTZ;
  v_effective_last_viewed TIMESTAMPTZ;
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_recent_ids_limit, 250), 1), 500);
  v_scan_cap CONSTANT INTEGER := 10000;
  v_unread INTEGER := 0;
  v_total INTEGER := 0;
  v_ad_ids UUID[] := ARRAY[]::UUID[];
BEGIN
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

  -- Bounded index-only scan matching idx_ad_bookmarks_user_created_cover (user_email, created_at DESC)
  WITH candidate_bookmarks AS (
    SELECT b.ad_id, b.created_at
    FROM public.ad_bookmarks b
    WHERE b.user_email = v_email
    ORDER BY b.created_at DESC
    LIMIT v_scan_cap
  ),
  active_bookmarks AS (
    SELECT
      b.ad_id,
      b.created_at,
      a.last_bookmark_message_at,
      GREATEST(b.created_at, COALESCE(a.last_bookmark_message_at, b.created_at)) AS sort_ts
    FROM candidate_bookmarks b
    JOIN public.addsactive a ON a.id = b.ad_id
    CROSS JOIN LATERAL (
      SELECT GREATEST(
        COALESCE(a.approved_at, a.created_at, now()),
        COALESCE(a.scheduled_start_at, COALESCE(a.approved_at, a.created_at, now()))
      ) AS start_ts
    ) sched
    WHERE a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      -- Exclude expired platform/free posts (parity with pin_ad_bookmark_atomic & toggle_ad_bookmark_atomic)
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

-- ------------------------------------------------------------------------------
-- 4. Strict service_role EXECUTE lockdown
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.flush_ad_pitch_shards_batch(INT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.flush_bookmark_messages_batch(UUID[], TEXT[], TEXT[], TIMESTAMPTZ[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_user_bookmark_summary_atomic(TEXT, TIMESTAMPTZ, INTEGER) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.flush_ad_pitch_shards_batch(INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.flush_bookmark_messages_batch(UUID[], TEXT[], TEXT[], TIMESTAMPTZ[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_user_bookmark_summary_atomic(TEXT, TIMESTAMPTZ, INTEGER) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- ==============================================================================
-- Migration: 20261228150200_sharded_async_pin_counters.sql
-- Purpose (500M+ Scale — Non-Blocking Lock-Free Bookmark Pins & Two-Branch Pagination):
--   1. Create `public.ad_pin_shards (ad_id, shard_id, pin_delta, updated_at)`
--      (16 shards, zero PII, strict RLS service_role only) so viral campaigns suffer
--      ZERO hot-row lock contention on `addsactive` / `completed_ads` / `addscompleted`.
--   2. Add `public.get_ad_pin_shard_deltas(p_ad_ids UUID[])` (bounded <= 200 distinct IDs,
--      service_role only) for exact read-your-writes overlay without double-counting.
--   3. Add `public.flush_ad_pin_shards_batch(p_max_ads INT DEFAULT 500)`:
--      Canonical lock order `addsactive` -> `completed_ads` -> `addscompleted` (id ASC)
--      -> `ad_pin_shards` (`ad_id ASC, shard_id ASC`), `GREATEST(0, ...)` floor, orphan drop.
--   4. Rewrite `public.pin_ad_bookmark_atomic`:
--      - Remove `FOR NO KEY UPDATE OF a` and synchronous `UPDATE` on ad tables.
--      - Deterministic shard `hashtextextended(email || ':' || ad_id, 0) & 15` so a
--        user's +1 pin and -1 unpin/remove cancel in-place on the same shard.
--      - Eliminate duplicate pinned-bookmarks re-scan on the unpin path.
--   5. Rewrite `public.toggle_ad_bookmark_atomic` (exact 4-arg signature + BOOKMARK_RESTRICTED
--      guard preserved): emit -1 delta to `public.ad_pin_shards` when removing a pinned
--      bookmark instead of synchronously updating `addsactive` / `completed_ads` / `addscompleted`.
--   6. Rewrite `public.get_user_bookmarks_page_atomic` as a two-branch query:
--      - Branch 1: pinned-only (`idx_ad_bookmarks_user_pinned`, <= 3 typical rows).
--      - Branch 2: unpinned-only (`b.pinned_at IS NULL`), skipped when Branch 1 satisfies
--        `LIMIT v_limit + 1`, preserving `sort_ts` reminder bumping.
--   7. Update `public.clear_ad_bookmarks_atomic` to clear `public.ad_pin_shards` when
--      resetting `pin_count = 0`.
--   8. Update `public.archive_completed_ad` preserving all `20261228130000` invariants
--      while also draining `public.ad_pin_shards` into `pin_count`.
--
-- Companion concurrent index migration: 20261228150300_bookmark_pin_scale_indexes.sql
-- LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ------------------------------------------------------------------------------
-- 1. 16-Shard Lock-Free Pin Counter Delta Table (zero PII)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ad_pin_shards (
  ad_id UUID NOT NULL,
  shard_id SMALLINT NOT NULL CHECK (shard_id >= 0 AND shard_id < 16),
  pin_delta INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  PRIMARY KEY (ad_id, shard_id)
);

CREATE INDEX IF NOT EXISTS idx_ad_pin_shards_nonzero -- ci:allow-blocking-index (new empty table)
  ON public.ad_pin_shards (ad_id)
  WHERE pin_delta <> 0;

ALTER TABLE public.ad_pin_shards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ad_pin_shards FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ad_pin_shards TO service_role;

-- ------------------------------------------------------------------------------
-- 2. Bounded Read-Your-Writes Pin Delta Overlay Helper (service_role only)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_ad_pin_shard_deltas(
  p_ad_ids UUID[]
)
RETURNS TABLE (
  ad_id UUID,
  pin_delta BIGINT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '2000ms'
AS $$
  WITH target_ids AS (
    SELECT DISTINCT u.a_id AS ad_id
    FROM unnest(COALESCE(p_ad_ids, '{}'::UUID[])) AS u(a_id)
    WHERE u.a_id IS NOT NULL
    LIMIT 200
  )
  SELECT
    s.ad_id,
    COALESCE(SUM(s.pin_delta), 0)::BIGINT AS pin_delta
  FROM public.ad_pin_shards s
  JOIN target_ids t ON t.ad_id = s.ad_id
  GROUP BY s.ad_id
  HAVING COALESCE(SUM(s.pin_delta), 0) <> 0;
$$;

REVOKE ALL ON FUNCTION public.get_ad_pin_shard_deltas(UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_ad_pin_shard_deltas(UUID[]) TO service_role;

-- ------------------------------------------------------------------------------
-- 3. Batch Flush RPC (canonical lock order, GREATEST(0, ...), orphan drop)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.flush_ad_pin_shards_batch(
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
  v_drained_rows INT := 0;
  v_agg_count INT := 0;
  v_agg JSONB := '[]'::JSONB;
  v_total_pin BIGINT := 0;
  v_active_ids UUID[] := '{}'::UUID[];
  v_completed_ids UUID[] := '{}'::UUID[];
  v_legacy_completed_ids UUID[] := '{}'::UUID[];
  v_flushed_ads INT := 0;
  v_dropped_orphans INT := 0;
BEGIN
  SELECT COALESCE(array_agg(picked.ad_id ORDER BY picked.ad_id ASC), '{}'::UUID[])
  INTO v_ad_ids
  FROM (
    SELECT DISTINCT s.ad_id
    FROM public.ad_pin_shards s
    ORDER BY s.ad_id ASC
    LIMIT v_limit
  ) picked;

  IF COALESCE(array_length(v_ad_ids, 1), 0) = 0 THEN
    RETURN jsonb_build_object(
      'success', true,
      'flushed_ads', 0,
      'drained_rows', 0,
      'dropped_orphans', 0,
      'pin_delta', 0
    );
  END IF;

  -- Canonical lock order: addsactive -> completed_ads -> addscompleted (id ASC) -> ad_pin_shards
  IF to_regclass('public.addsactive') IS NOT NULL THEN
    PERFORM a.id
    FROM public.addsactive a
    WHERE a.id = ANY(v_ad_ids)
    ORDER BY a.id ASC
    FOR UPDATE OF a;
  END IF;

  IF to_regclass('public.completed_ads') IS NOT NULL THEN
    PERFORM ca.id
    FROM public.completed_ads ca
    WHERE ca.id = ANY(v_ad_ids)
    ORDER BY ca.id ASC
    FOR UPDATE OF ca;
  END IF;

  IF to_regclass('public.addscompleted') IS NOT NULL THEN
    PERFORM ac.id
    FROM public.addscompleted ac
    WHERE ac.id = ANY(v_ad_ids)
    ORDER BY ac.id ASC
    FOR UPDATE OF ac;
  END IF;

  PERFORM s.ad_id
  FROM public.ad_pin_shards s
  WHERE s.ad_id = ANY(v_ad_ids)
  ORDER BY s.ad_id ASC, s.shard_id ASC
  FOR UPDATE OF s;

  WITH drained AS (
    DELETE FROM public.ad_pin_shards s
    WHERE s.ad_id = ANY(v_ad_ids)
    RETURNING s.ad_id, s.pin_delta
  ),
  agg AS (
    SELECT
      d.ad_id,
      COALESCE(SUM(d.pin_delta), 0)::INT AS pin_delta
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
        'pin_delta', agg.pin_delta
      ) ORDER BY agg.ad_id ASC) FROM agg),
      '[]'::JSONB
    ),
    COALESCE((SELECT SUM(agg.pin_delta)::BIGINT FROM agg), 0)
  INTO
    v_drained_rows,
    v_agg_count,
    v_agg,
    v_total_pin;

  IF COALESCE(v_agg_count, 0) > 0 THEN
    IF to_regclass('public.addsactive') IS NOT NULL THEN
      WITH upd_active AS (
        UPDATE public.addsactive a
        SET pin_count = GREATEST(0, COALESCE(a.pin_count, 0) + agg.pin_delta)
        FROM jsonb_to_recordset(v_agg) AS agg(ad_id UUID, pin_delta INT)
        WHERE a.id = agg.ad_id
        RETURNING a.id
      )
      SELECT COALESCE(array_agg(id ORDER BY id ASC), '{}'::UUID[])
      INTO v_active_ids
      FROM upd_active;
    END IF;

    IF to_regclass('public.completed_ads') IS NOT NULL THEN
      WITH upd_completed AS (
        UPDATE public.completed_ads ca
        SET pin_count = GREATEST(0, COALESCE(ca.pin_count, 0) + agg.pin_delta)
        FROM jsonb_to_recordset(v_agg) AS agg(ad_id UUID, pin_delta INT)
        WHERE ca.id = agg.ad_id
          AND NOT (agg.ad_id = ANY(COALESCE(v_active_ids, '{}'::UUID[])))
        RETURNING ca.id
      )
      SELECT COALESCE(array_agg(id ORDER BY id ASC), '{}'::UUID[])
      INTO v_completed_ids
      FROM upd_completed;
    END IF;

    IF to_regclass('public.addscompleted') IS NOT NULL THEN
      WITH upd_legacy_completed AS (
        UPDATE public.addscompleted ac
        SET pin_count = GREATEST(0, COALESCE(ac.pin_count, 0) + agg.pin_delta)
        FROM jsonb_to_recordset(v_agg) AS agg(ad_id UUID, pin_delta INT)
        WHERE ac.id = agg.ad_id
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

  RETURN jsonb_build_object(
    'success', true,
    'flushed_ads', COALESCE(v_flushed_ads, 0),
    'drained_rows', COALESCE(v_drained_rows, 0),
    'dropped_orphans', COALESCE(v_dropped_orphans, 0),
    'pin_delta', COALESCE(v_total_pin, 0)
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BUSY',
      'flushed_ads', 0,
      'drained_rows', 0,
      'dropped_orphans', 0,
      'error', 'Pin shard flush deferred due to lock contention.'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.flush_ad_pin_shards_batch(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flush_ad_pin_shards_batch(INT) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Lock-Free Pin / Unpin RPC (zero row lock / zero UPDATE on ads tables)
-- ------------------------------------------------------------------------------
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
  v_base_pin_count INTEGER := 0;
  v_pending_pin_delta BIGINT := 0;
  v_ad_pin_count INTEGER := 0;
  v_next_pinned_count INTEGER := 0;
  v_shard_id SMALLINT;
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

  -- Per-user advisory lock guarantees max 3 active pins without cross-user blocking.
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

  -- Single snapshot of active pinned bookmarks (partial index scan, <= 3 typical rows).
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

  v_shard_id := (hashtextextended(v_email || ':' || p_ad_id::TEXT, 0) & 15)::SMALLINT;

  -- UNPIN path (zero hot-row update on ads tables; reuses loaded snapshot)
  IF v_action = 'unpin' OR (v_action = 'toggle' AND v_bm_pinned_at IS NOT NULL) THEN
    IF v_bm_pinned_at IS NULL THEN
      SELECT COALESCE(pin_count, 0) INTO v_base_pin_count
      FROM public.addsactive WHERE id = p_ad_id LIMIT 1;
      IF NOT FOUND AND to_regclass('public.completed_ads') IS NOT NULL THEN
        SELECT COALESCE(pin_count, 0) INTO v_base_pin_count
        FROM public.completed_ads WHERE id = p_ad_id LIMIT 1;
      END IF;
      IF NOT FOUND AND to_regclass('public.addscompleted') IS NOT NULL THEN
        SELECT COALESCE(pin_count, 0) INTO v_base_pin_count
        FROM public.addscompleted WHERE id = p_ad_id LIMIT 1;
      END IF;

      SELECT COALESCE(SUM(pin_delta), 0)::BIGINT
        INTO v_pending_pin_delta
      FROM public.ad_pin_shards
      WHERE ad_id = p_ad_id;

      v_ad_pin_count := GREATEST(0, COALESCE(v_base_pin_count, 0) + COALESCE(v_pending_pin_delta, 0))::INTEGER;

      RETURN jsonb_build_object(
        'success', true,
        'pinned', false,
        'changed', false,
        'pinnedAt', NULL,
        'pinnedCount', COALESCE(v_active_pin_count, 0),
        'maxPins', v_max_pins,
        'pinnedAdIds', to_jsonb(COALESCE(v_pinned_ad_ids, ARRAY[]::UUID[])),
        'pinCount', v_ad_pin_count
      );
    END IF;

    UPDATE public.ad_bookmarks
    SET pinned_at = NULL
    WHERE user_email = v_email
      AND ad_id = p_ad_id;

    INSERT INTO public.ad_pin_shards (ad_id, shard_id, pin_delta, updated_at)
    VALUES (p_ad_id, v_shard_id, -1, timezone('utc'::text, now()))
    ON CONFLICT (ad_id, shard_id) DO UPDATE
    SET pin_delta = public.ad_pin_shards.pin_delta - 1,
        updated_at = timezone('utc'::text, now());

    IF p_ad_id = ANY(COALESCE(v_pinned_ad_ids, ARRAY[]::UUID[])) THEN
      v_pinned_ad_ids := array_remove(v_pinned_ad_ids, p_ad_id);
      v_next_pinned_count := GREATEST(0, COALESCE(v_active_pin_count, 0) - 1);
    ELSE
      v_next_pinned_count := COALESCE(v_active_pin_count, 0);
    END IF;

    SELECT COALESCE(pin_count, 0) INTO v_base_pin_count
    FROM public.addsactive WHERE id = p_ad_id LIMIT 1;
    IF NOT FOUND AND to_regclass('public.completed_ads') IS NOT NULL THEN
      SELECT COALESCE(pin_count, 0) INTO v_base_pin_count
      FROM public.completed_ads WHERE id = p_ad_id LIMIT 1;
    END IF;
    IF NOT FOUND AND to_regclass('public.addscompleted') IS NOT NULL THEN
      SELECT COALESCE(pin_count, 0) INTO v_base_pin_count
      FROM public.addscompleted WHERE id = p_ad_id LIMIT 1;
    END IF;

    SELECT COALESCE(SUM(pin_delta), 0)::BIGINT
      INTO v_pending_pin_delta
    FROM public.ad_pin_shards
    WHERE ad_id = p_ad_id;

    v_ad_pin_count := GREATEST(0, COALESCE(v_base_pin_count, 0) + COALESCE(v_pending_pin_delta, 0))::INTEGER;

    RETURN jsonb_build_object(
      'success', true,
      'pinned', false,
      'changed', true,
      'pinnedAt', NULL,
      'pinnedCount', COALESCE(v_next_pinned_count, 0),
      'maxPins', v_max_pins,
      'pinnedAdIds', to_jsonb(COALESCE(v_pinned_ad_ids, ARRAY[]::UUID[])),
      'pinCount', v_ad_pin_count
    );
  END IF;

  -- PIN path: read-only validation on addsactive (zero row lock on viral ads)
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
  INTO v_ad_active, v_base_pin_count
  FROM public.addsactive a
  CROSS JOIN LATERAL (
    SELECT GREATEST(
      COALESCE(a.approved_at, a.created_at, now()),
      COALESCE(a.scheduled_start_at, COALESCE(a.approved_at, a.created_at, now()))
    ) AS start_ts
  ) sched
  WHERE a.id = p_ad_id
  LIMIT 1;

  IF NOT FOUND OR NOT COALESCE(v_ad_active, FALSE) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'AD_EXPIRED',
      'error', 'This ad is no longer active and cannot be pinned.'
    );
  END IF;

  -- Idempotent explicit pin on an already-pinned bookmark
  IF v_bm_pinned_at IS NOT NULL THEN
    SELECT COALESCE(SUM(pin_delta), 0)::BIGINT
      INTO v_pending_pin_delta
    FROM public.ad_pin_shards
    WHERE ad_id = p_ad_id;

    v_ad_pin_count := GREATEST(0, COALESCE(v_base_pin_count, 0) + COALESCE(v_pending_pin_delta, 0))::INTEGER;

    RETURN jsonb_build_object(
      'success', true,
      'pinned', true,
      'changed', false,
      'pinnedAt', v_bm_pinned_at,
      'pinnedCount', COALESCE(v_active_pin_count, 0),
      'maxPins', v_max_pins,
      'pinnedAdIds', to_jsonb(COALESCE(v_pinned_ad_ids, ARRAY[]::UUID[])),
      'pinCount', v_ad_pin_count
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

  INSERT INTO public.ad_pin_shards (ad_id, shard_id, pin_delta, updated_at)
  VALUES (p_ad_id, v_shard_id, 1, timezone('utc'::text, now()))
  ON CONFLICT (ad_id, shard_id) DO UPDATE
  SET pin_delta = public.ad_pin_shards.pin_delta + 1,
      updated_at = timezone('utc'::text, now());

  SELECT COALESCE(SUM(pin_delta), 0)::BIGINT
    INTO v_pending_pin_delta
  FROM public.ad_pin_shards
  WHERE ad_id = p_ad_id;

  v_ad_pin_count := GREATEST(0, COALESCE(v_base_pin_count, 0) + COALESCE(v_pending_pin_delta, 0))::INTEGER;
  v_pinned_ad_ids := array_prepend(p_ad_id, COALESCE(v_pinned_ad_ids, ARRAY[]::UUID[]));

  RETURN jsonb_build_object(
    'success', true,
    'pinned', true,
    'changed', true,
    'pinnedAt', v_new_pinned_at,
    'pinnedCount', COALESCE(v_active_pin_count, 0) + 1,
    'maxPins', v_max_pins,
    'pinnedAdIds', to_jsonb(v_pinned_ad_ids),
    'pinCount', v_ad_pin_count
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

-- ------------------------------------------------------------------------------
-- 5. Update toggle_ad_bookmark_atomic (lock-free pin_count decrement via shards;
--    exact 4-arg signature & BOOKMARK_RESTRICTED guard preserved)
-- ------------------------------------------------------------------------------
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
  v_base_pin_count INTEGER := 0;
  v_pending_pin_delta BIGINT := 0;
  v_new_pin_count INTEGER := 0;
  v_shard_id SMALLINT;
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

    IF v_affected > 0 AND v_deleted_pinned_at IS NOT NULL THEN
      v_shard_id := (hashtextextended(v_email || ':' || p_ad_id::TEXT, 0) & 15)::SMALLINT;
      INSERT INTO public.ad_pin_shards (ad_id, shard_id, pin_delta, updated_at)
      VALUES (p_ad_id, v_shard_id, -1, timezone('utc'::text, now()))
      ON CONFLICT (ad_id, shard_id) DO UPDATE
      SET pin_delta = public.ad_pin_shards.pin_delta - 1,
          updated_at = timezone('utc'::text, now());
    END IF;

    IF v_affected > 0 AND NOT COALESCE(p_skip_ad_counter, FALSE) THEN
      UPDATE public.addsactive
      SET bookmark_count = GREATEST(0, COALESCE(bookmark_count, 0) - 1)
      WHERE id = p_ad_id
      RETURNING bookmark_count, COALESCE(pin_count, 0) INTO v_new_count, v_base_pin_count;

      IF NOT FOUND AND to_regclass('public.completed_ads') IS NOT NULL THEN
        UPDATE public.completed_ads
        SET bookmark_count = GREATEST(0, COALESCE(bookmark_count, 0) - 1)
        WHERE id = p_ad_id
        RETURNING bookmark_count, COALESCE(pin_count, 0) INTO v_new_count, v_base_pin_count;
      END IF;

      IF NOT FOUND AND to_regclass('public.addscompleted') IS NOT NULL THEN
        UPDATE public.addscompleted
        SET bookmark_count = GREATEST(0, COALESCE(bookmark_count, 0) - 1)
        WHERE id = p_ad_id
        RETURNING bookmark_count, COALESCE(pin_count, 0) INTO v_new_count, v_base_pin_count;
      END IF;
    ELSE
      SELECT COALESCE(bookmark_count, 0), COALESCE(pin_count, 0)
        INTO v_new_count, v_base_pin_count
      FROM public.addsactive WHERE id = p_ad_id LIMIT 1;

      IF NOT FOUND AND to_regclass('public.completed_ads') IS NOT NULL THEN
        SELECT COALESCE(bookmark_count, 0), COALESCE(pin_count, 0)
          INTO v_new_count, v_base_pin_count
        FROM public.completed_ads WHERE id = p_ad_id LIMIT 1;
      END IF;

      IF NOT FOUND AND to_regclass('public.addscompleted') IS NOT NULL THEN
        SELECT COALESCE(bookmark_count, 0), COALESCE(pin_count, 0)
          INTO v_new_count, v_base_pin_count
        FROM public.addscompleted WHERE id = p_ad_id LIMIT 1;
      END IF;

      IF v_affected > 0 AND COALESCE(p_skip_ad_counter, FALSE) THEN
        v_new_count := GREATEST(0, COALESCE(v_new_count, 0) - 1);
      END IF;
    END IF;

    SELECT COALESCE(SUM(pin_delta), 0)::BIGINT
      INTO v_pending_pin_delta
    FROM public.ad_pin_shards
    WHERE ad_id = p_ad_id;

    v_new_pin_count := GREATEST(0, COALESCE(v_base_pin_count, 0) + COALESCE(v_pending_pin_delta, 0))::INTEGER;

    RETURN jsonb_build_object(
      'success', true,
      'bookmarked', false,
      'changed', (v_affected > 0),
      'wasPinned', (v_affected > 0 AND v_deleted_pinned_at IS NOT NULL),
      'bookmarkCount', GREATEST(0, COALESCE(v_new_count, 0)),
      'pinCount', v_new_pin_count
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
  INTO v_ad_exists, v_allow_bookmark, v_ad_active, v_est_count, v_base_pin_count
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
    RETURNING bookmark_count, COALESCE(pin_count, 0) INTO v_new_count, v_base_pin_count;
  ELSE
    v_new_count := COALESCE(v_est_count, 0) + CASE WHEN v_affected > 0 THEN 1 ELSE 0 END;
  END IF;

  SELECT COALESCE(SUM(pin_delta), 0)::BIGINT
    INTO v_pending_pin_delta
  FROM public.ad_pin_shards
  WHERE ad_id = p_ad_id;

  v_new_pin_count := GREATEST(0, COALESCE(v_base_pin_count, 0) + COALESCE(v_pending_pin_delta, 0))::INTEGER;

  RETURN jsonb_build_object(
    'success', true,
    'bookmarked', true,
    'changed', (v_affected > 0),
    'wasPinned', false,
    'bookmarkCount', GREATEST(0, COALESCE(v_new_count, 0)),
    'pinCount', v_new_pin_count
  );
END;
$$;

-- ------------------------------------------------------------------------------
-- 6. Two-Branch Bookmarks Page RPC (no OR across pinned/unpinned boundary)
-- ------------------------------------------------------------------------------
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
  v_target INTEGER := v_limit + 1;
  v_returned INTEGER := 0;
BEGIN
  IF v_email = '' THEN
    RETURN;
  END IF;

  -- Branch 1: Pinned active rows via partial index idx_ad_bookmarks_user_pinned (<= 3 typical rows)
  IF p_cursor_pinned_at IS NOT NULL OR p_cursor_sort_ts IS NULL THEN
    RETURN QUERY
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
      )
      AND (
        p_cursor_pinned_at IS NULL
        OR b.pinned_at < p_cursor_pinned_at
        OR (
          b.pinned_at = p_cursor_pinned_at
          AND p_cursor_ad_id IS NOT NULL
          AND b.ad_id < p_cursor_ad_id
        )
      )
    ORDER BY b.pinned_at DESC, b.ad_id DESC
    LIMIT v_target;

    GET DIAGNOSTICS v_returned = ROW_COUNT;
  END IF;

  IF v_returned >= v_target THEN
    RETURN;
  END IF;

  -- Branch 2: Unpinned active rows via partial index idx_ad_bookmarks_user_unpinned_created,
  -- preserving reminder bump ordering (sort_ts = GREATEST(created_at, last_bookmark_message_at)).
  RETURN QUERY
  SELECT
    u.ad_id,
    u.bookmarked_at,
    u.sort_ts,
    u.last_bookmark_message,
    u.last_bookmark_message_at,
    NULL::TIMESTAMPTZ AS pinned_at
  FROM (
    SELECT
      b.ad_id,
      b.created_at AS bookmarked_at,
      GREATEST(b.created_at, COALESCE(a.last_bookmark_message_at, b.created_at)) AS sort_ts,
      a.last_bookmark_message,
      a.last_bookmark_message_at
    FROM public.ad_bookmarks b
    JOIN public.addsactive a ON a.id = b.ad_id
    CROSS JOIN LATERAL (
      SELECT GREATEST(
        COALESCE(a.approved_at, a.created_at, now()),
        COALESCE(a.scheduled_start_at, COALESCE(a.approved_at, a.created_at, now()))
      ) AS start_ts
    ) sched
    WHERE b.user_email = v_email
      AND b.pinned_at IS NULL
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
  ) u
  WHERE (
    p_cursor_pinned_at IS NOT NULL
    OR p_cursor_sort_ts IS NULL
    OR u.sort_ts < p_cursor_sort_ts
    OR (
      u.sort_ts = p_cursor_sort_ts
      AND p_cursor_ad_id IS NOT NULL
      AND u.ad_id < p_cursor_ad_id
    )
  )
  ORDER BY u.sort_ts DESC, u.ad_id DESC
  LIMIT (v_target - v_returned);
END;
$$;

-- ------------------------------------------------------------------------------
-- 7. Update clear_ad_bookmarks_atomic to drain pending ad_pin_shards before reset
-- ------------------------------------------------------------------------------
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
    IF to_regclass('public.ad_pin_shards') IS NOT NULL THEN
      DELETE FROM public.ad_pin_shards WHERE ad_id = p_ad_id;
    END IF;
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

-- ------------------------------------------------------------------------------
-- 8. Update archive_completed_ad (preserves ALL 20261228130000 invariants +
--    drains public.ad_pin_shards atomically into pin_count)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.archive_completed_ad(p_ad_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_target_table TEXT;
    v_src_has_ad_media BOOLEAN := FALSE;
    v_src_has_ad_media_url BOOLEAN := FALSE;
    v_src_has_boosted_amount BOOLEAN := FALSE;
    v_tgt_has_poll_total_votes BOOLEAN := FALSE;
    v_src_has_poll_total_votes BOOLEAN := FALSE;
    v_tgt_has_id BOOLEAN := FALSE;
    v_has_inq_rows BOOLEAN := FALSE;
    v_inq_bought INTEGER := 0;
    v_inq_talking INTEGER := 0;
    v_inq_not_yet INTEGER := 0;
    v_pitch_req_delta INTEGER := 0;
    v_pitch_pending_delta INTEGER := 0;
    v_pin_delta INTEGER := 0;
    v_col RECORD;
    v_insert_cols TEXT;
    v_select_exprs TEXT;
    v_update_sets TEXT;
    v_select_expr TEXT;
    v_update_expr TEXT;
    v_sql TEXT;
BEGIN
    IF p_ad_id IS NULL OR to_regclass('public.addsactive') IS NULL THEN
        RETURN;
    END IF;

    -- Canonical lock order: lock addsactive row BEFORE draining shard tables.
    PERFORM 1 FROM public.addsactive WHERE id = p_ad_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF to_regclass('public.ad_pitch_shards') IS NOT NULL THEN
        PERFORM s.ad_id
        FROM public.ad_pitch_shards s
        WHERE s.ad_id = p_ad_id
        ORDER BY s.ad_id ASC, s.shard_id ASC
        FOR UPDATE OF s;

        WITH drained_pitch AS (
            DELETE FROM public.ad_pitch_shards
            WHERE ad_id = p_ad_id
            RETURNING request_delta, pending_delta
        )
        SELECT
            COALESCE(SUM(request_delta), 0)::INTEGER,
            COALESCE(SUM(pending_delta), 0)::INTEGER
        INTO v_pitch_req_delta, v_pitch_pending_delta
        FROM drained_pitch;
    END IF;

    IF to_regclass('public.ad_pin_shards') IS NOT NULL THEN
        PERFORM s.ad_id
        FROM public.ad_pin_shards s
        WHERE s.ad_id = p_ad_id
        ORDER BY s.ad_id ASC, s.shard_id ASC
        FOR UPDATE OF s;

        WITH drained_pins AS (
            DELETE FROM public.ad_pin_shards
            WHERE ad_id = p_ad_id
            RETURNING pin_delta
        )
        SELECT COALESCE(SUM(pin_delta), 0)::INTEGER
        INTO v_pin_delta
        FROM drained_pins;
    END IF;

    IF to_regclass('public.ad_inquiry_outcomes') IS NOT NULL THEN
        SELECT
            COALESCE(COUNT(*) FILTER (WHERE outcome = 'bought_booked'), 0)::INTEGER,
            COALESCE(COUNT(*) FILTER (WHERE outcome = 'talking'), 0)::INTEGER,
            COALESCE(COUNT(*) FILTER (WHERE outcome = 'not_yet'), 0)::INTEGER
        INTO v_inq_bought, v_inq_talking, v_inq_not_yet
        FROM public.ad_inquiry_outcomes
        WHERE ad_id = p_ad_id;
        v_has_inq_rows := (v_inq_bought + v_inq_talking + v_inq_not_yet) > 0;
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'ad_media'
    ) INTO v_src_has_ad_media;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'ad_media_url'
    ) INTO v_src_has_ad_media_url;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'boosted_amount'
    ) INTO v_src_has_boosted_amount;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'poll_total_votes'
    ) INTO v_src_has_poll_total_votes;

    FOREACH v_target_table IN ARRAY ARRAY['completed_ads', 'addscompleted'] LOOP
        IF to_regclass('public.' || v_target_table) IS NULL THEN
            CONTINUE;
        END IF;

        v_insert_cols := NULL;
        v_select_exprs := NULL;
        v_update_sets := NULL;
        v_tgt_has_id := FALSE;
        v_tgt_has_poll_total_votes := FALSE;

        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = v_target_table AND column_name = 'id'
        ) INTO v_tgt_has_id;

        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = v_target_table AND column_name = 'poll_total_votes'
        ) INTO v_tgt_has_poll_total_votes;

        FOR v_col IN
            SELECT c_tgt.column_name, c_src.column_name AS src_column_name
            FROM information_schema.columns c_tgt
            LEFT JOIN information_schema.columns c_src
              ON c_src.table_schema = c_tgt.table_schema
             AND c_src.table_name = 'addsactive'
             AND c_src.column_name = c_tgt.column_name
            WHERE c_tgt.table_schema = 'public'
              AND c_tgt.table_name = v_target_table
              AND COALESCE(c_tgt.is_generated, 'NEVER') = 'NEVER'
              AND (
                    c_src.column_name IS NOT NULL
                    OR (c_tgt.column_name = 'ad_media_url' AND (v_src_has_ad_media OR v_src_has_ad_media_url))
                    OR c_tgt.column_name = 'completed_at'
              )
            ORDER BY c_tgt.ordinal_position
        LOOP
            v_select_expr := NULL;
            IF v_col.column_name = 'ad_media_url' THEN
                IF v_src_has_ad_media AND v_src_has_ad_media_url THEN
                    v_select_expr := 'COALESCE(NULLIF(BTRIM(src.ad_media), ''''), NULLIF(BTRIM(src.ad_media_url), ''''))';
                ELSIF v_src_has_ad_media THEN
                    v_select_expr := 'src.ad_media';
                ELSE
                    v_select_expr := 'src.ad_media_url';
                END IF;
            ELSIF v_col.column_name = 'completed_at' THEN
                IF v_col.src_column_name IS NOT NULL THEN
                    v_select_expr := 'COALESCE(src.completed_at, timezone(''utc''::text, now()))';
                ELSE
                    v_select_expr := 'timezone(''utc''::text, now())';
                END IF;
            ELSIF v_col.column_name = 'is_boosted' THEN
                IF v_src_has_boosted_amount THEN
                    v_select_expr := '(COALESCE(src.is_boosted, FALSE) OR COALESCE(src.boosted_amount, 0) > 0)';
                ELSE
                    v_select_expr := 'COALESCE(src.is_boosted, FALSE)';
                END IF;
            ELSIF v_col.column_name IN ('is_bidded', 'is_admin_post', 'is_ai_content', 'is_rollover') THEN
                v_select_expr := format('COALESCE(src.%I, FALSE)', v_col.src_column_name);
            ELSIF v_col.column_name IN ('allow_bookmark', 'display_mutual_button') THEN
                v_select_expr := format('COALESCE(src.%I, TRUE)', v_col.src_column_name);
            ELSIF v_col.column_name = 'inquiry_bought_count' THEN
                v_select_expr := CASE WHEN v_has_inq_rows THEN format('%s::INTEGER', v_inq_bought) ELSE format('COALESCE(src.%I, 0)', v_col.src_column_name) END;
            ELSIF v_col.column_name = 'inquiry_talking_count' THEN
                v_select_expr := CASE WHEN v_has_inq_rows THEN format('%s::INTEGER', v_inq_talking) ELSE format('COALESCE(src.%I, 0)', v_col.src_column_name) END;
            ELSIF v_col.column_name = 'inquiry_not_yet_count' THEN
                v_select_expr := CASE WHEN v_has_inq_rows THEN format('%s::INTEGER', v_inq_not_yet) ELSE format('COALESCE(src.%I, 0)', v_col.src_column_name) END;
            ELSIF v_col.column_name = 'pitch_request_count' THEN
                v_select_expr := format('GREATEST(0, COALESCE(src.%I, 0) + (%s))', v_col.src_column_name, v_pitch_req_delta);
            ELSIF v_col.column_name = 'pending_pitch_count' THEN
                v_select_expr := format('GREATEST(0, COALESCE(src.%I, 0) + (%s))', v_col.src_column_name, v_pitch_pending_delta);
            ELSIF v_col.column_name = 'pin_count' THEN
                v_select_expr := format('GREATEST(0, COALESCE(src.%I, 0) + (%s))', v_col.src_column_name, v_pin_delta);
            ELSIF v_col.column_name IN (
                'boosted_amount', 'impression_count', 'mutual_impression_count',
                'mutual_adds_count', 'fraud_intercepted_count', 'bookmark_count',
                'clicks_phone', 'clicks_whatsapp', 'clicks_website', 'clicks_share', 'clicks_email',
                'clicks_product_cta', 'clicks_ios', 'clicks_android',
                'clicks_watch_now', 'clicks_read_more', 'clicks_poll',
                'poll_total_votes', 'daily_impression_count', 'rollover_balance',
                'broadening_stage'
            ) THEN
                v_select_expr := format('COALESCE(src.%I, 0)', v_col.src_column_name);
            ELSIF v_col.column_name = 'mutual_targets' THEN
                v_select_expr := 'COALESCE(src.mutual_targets, ''{}''::TEXT[])';
            ELSIF v_col.column_name IN ('poll_options', 'poll_vote_counts') THEN
                v_select_expr := format('COALESCE(src.%I, ''[]''::JSONB)', v_col.src_column_name);
            ELSIF v_col.column_name = 'post_style' THEN
                v_select_expr := 'COALESCE(src.post_style, ''standard'')';
            ELSIF v_col.column_name = 'ad_type' THEN
                v_select_expr := 'COALESCE(src.ad_type, ''Standard'')';
            ELSE
                v_select_expr := format('src.%I', v_col.src_column_name);
            END IF;

            v_insert_cols := CASE WHEN v_insert_cols IS NULL THEN quote_ident(v_col.column_name) ELSE v_insert_cols || ', ' || quote_ident(v_col.column_name) END;
            v_select_exprs := CASE WHEN v_select_exprs IS NULL THEN v_select_expr ELSE v_select_exprs || ', ' || v_select_expr END;

            IF v_col.column_name = 'id' THEN
                CONTINUE;
            END IF;

            IF v_col.column_name = 'completed_at' THEN
                v_update_expr := 'completed_at = COALESCE(EXCLUDED.completed_at, timezone(''utc''::text, now()))';
            ELSIF v_col.column_name = 'created_at' THEN
                v_update_expr := format('created_at = COALESCE(public.%I.created_at, EXCLUDED.created_at)', v_target_table);
            ELSIF v_col.column_name IN ('is_boosted', 'is_bidded', 'is_rollover', 'is_ai_content') THEN
                v_update_expr := format('%I = COALESCE(public.%I.%I, FALSE) OR COALESCE(EXCLUDED.%I, FALSE)', v_col.column_name, v_target_table, v_col.column_name, v_col.column_name);
            ELSIF v_col.column_name IN ('inquiry_bought_count', 'inquiry_talking_count', 'inquiry_not_yet_count', 'pending_pitch_count') THEN
                v_update_expr := format('%I = COALESCE(EXCLUDED.%I, 0)', v_col.column_name, v_col.column_name);
            ELSIF v_col.column_name IN (
                'boosted_amount', 'bid_price',
                'impression_count', 'mutual_impression_count', 'mutual_adds_count',
                'fraud_intercepted_count', 'bookmark_count', 'pin_count',
                'pitch_request_count',
                'clicks_phone', 'clicks_whatsapp', 'clicks_website', 'clicks_share', 'clicks_email',
                'clicks_product_cta', 'clicks_ios', 'clicks_android',
                'clicks_watch_now', 'clicks_read_more', 'clicks_poll',
                'poll_total_votes', 'daily_impression_count', 'rollover_balance',
                'broadening_stage'
            ) THEN
                v_update_expr := format('%I = GREATEST(COALESCE(public.%I.%I, 0), COALESCE(EXCLUDED.%I, 0))', v_col.column_name, v_target_table, v_col.column_name, v_col.column_name);
            ELSIF v_col.column_name = 'mutual_targets' THEN
                v_update_expr := format('mutual_targets = CASE WHEN COALESCE(array_length(EXCLUDED.mutual_targets, 1), 0) > 0 THEN EXCLUDED.mutual_targets ELSE COALESCE(public.%I.mutual_targets, ''{}''::TEXT[]) END', v_target_table);
            ELSIF v_col.column_name = 'poll_options' THEN
                v_update_expr := format('poll_options = CASE WHEN jsonb_typeof(EXCLUDED.poll_options) = ''array'' AND jsonb_array_length(EXCLUDED.poll_options) > 0 THEN EXCLUDED.poll_options ELSE public.%I.poll_options END', v_target_table);
            ELSIF v_col.column_name = 'poll_vote_counts' THEN
                IF v_tgt_has_poll_total_votes AND v_src_has_poll_total_votes THEN
                    v_update_expr := format('poll_vote_counts = CASE WHEN COALESCE(EXCLUDED.poll_total_votes, 0) >= COALESCE(public.%I.poll_total_votes, 0) THEN EXCLUDED.poll_vote_counts ELSE public.%I.poll_vote_counts END', v_target_table, v_target_table);
                ELSE
                    v_update_expr := format('poll_vote_counts = COALESCE(EXCLUDED.poll_vote_counts, public.%I.poll_vote_counts)', v_target_table);
                END IF;
            ELSIF v_col.column_name = 'post_style' THEN
                v_update_expr := format('post_style = COALESCE(EXCLUDED.post_style, public.%I.post_style, ''standard'')', v_target_table);
            ELSIF v_col.column_name = 'is_admin_post' THEN
                v_update_expr := format('is_admin_post = COALESCE(EXCLUDED.is_admin_post, public.%I.is_admin_post, FALSE)', v_target_table);
            ELSIF v_col.column_name IN ('allow_bookmark', 'display_mutual_button') THEN
                v_update_expr := format('%I = COALESCE(EXCLUDED.%I, public.%I.%I, TRUE)', v_col.column_name, v_col.column_name, v_target_table, v_col.column_name);
            ELSIF v_col.column_name IN ('ad_media_url', 'ad_media') THEN
                v_update_expr := format('%I = COALESCE(NULLIF(BTRIM(EXCLUDED.%I), ''''), public.%I.%I)', v_col.column_name, v_col.column_name, v_target_table, v_col.column_name);
            ELSIF v_col.column_name = 'last_reset_date' THEN
                v_update_expr := format('last_reset_date = GREATEST(public.%I.last_reset_date, EXCLUDED.last_reset_date)', v_target_table);
            ELSE
                v_update_expr := format('%I = COALESCE(EXCLUDED.%I, public.%I.%I)', v_col.column_name, v_col.column_name, v_target_table, v_col.column_name);
            END IF;

            v_update_sets := CASE WHEN v_update_sets IS NULL THEN v_update_expr ELSE v_update_sets || ', ' || v_update_expr END;
        END LOOP;

        IF v_insert_cols IS NOT NULL AND v_insert_cols <> '' AND v_tgt_has_id THEN
            IF v_update_sets IS NOT NULL AND v_update_sets <> '' THEN
                v_sql := format('INSERT INTO public.%I (%s) SELECT %s FROM public.addsactive src WHERE src.id = $1 ON CONFLICT (id) DO UPDATE SET %s', v_target_table, v_insert_cols, v_select_exprs, v_update_sets);
            ELSE
                v_sql := format('INSERT INTO public.%I (%s) SELECT %s FROM public.addsactive src WHERE src.id = $1 ON CONFLICT (id) DO NOTHING', v_target_table, v_insert_cols, v_select_exprs);
            END IF;

            EXECUTE v_sql USING p_ad_id;
        END IF;
    END LOOP;

    IF to_regclass('public.bidded_ads') IS NOT NULL THEN
        DELETE FROM public.bidded_ads WHERE ad_id = p_ad_id;
    END IF;

    DELETE FROM public.addsactive WHERE id = p_ad_id;
END;
$$;

-- ------------------------------------------------------------------------------
-- 9. Strict service_role EXECUTE lockdown
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.pin_ad_bookmark_atomic(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_user_bookmarks_page_atomic(TEXT, INTEGER, TIMESTAMPTZ, UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.clear_ad_bookmarks_atomic(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.archive_completed_ad(UUID) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.pin_ad_bookmark_atomic(TEXT, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.toggle_ad_bookmark_atomic(TEXT, UUID, TEXT, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_user_bookmarks_page_atomic(TEXT, INTEGER, TIMESTAMPTZ, UUID, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.clear_ad_bookmarks_atomic(UUID, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.archive_completed_ad(UUID) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- ==============================================================================
-- Migration: 20261228130000_sharded_async_pitch_counters.sql
-- Purpose (Scale Roadmap Step 1 — Decouple Pitches from Synchronous Hot-Row Locks):
--   1. Create `public.ad_pitch_shards (ad_id, shard_id, request_delta, pending_delta, updated_at)`
--      (16 shards, zero PII, strict RLS service_role only) so viral campaigns suffer
--      ZERO hot-row lock contention on `addsactive` / `completed_ads` / `addscompleted`.
--   2. Add `public.get_ad_pitch_shard_deltas(p_ad_ids UUID[])` (bounded <= 200 distinct IDs,
--      service_role only) for exact read-your-writes overlay without double-counting.
--   3. Rewrite `public.request_ad_pitch_atomic` & `public.send_ad_pitch_atomic`:
--        - Eliminate `FOR UPDATE` row lock on `addsactive` / `completed_ads`.
--        - Eliminate synchronous `UPDATE` on `addsactive` / `completed_ads` / `addscompleted`.
--        - Use read-only campaign validation + UNIQUE dedup on `ad_pitch_requests`
--          + atomic sharded delta upsert into `public.ad_pitch_shards`.
--        - Deterministic shard `hashtextextended(buyer_email || ':' || ad_id, 0) & 15`
--          so a buyer's +1 request and -1 send cancel in-place on the same shard and
--          never overflow `abs(hashtext(...))`.
--        - Keep `FOR UPDATE` strictly on the single `ad_pitch_requests` row inside
--          `send_ad_pitch_atomic` to preserve irreversible 1-time send semantics.
--        - Keep `SET search_path = public, pg_temp`, function-header timeouts, and
--          `lock_not_available -> BUSY` JSONB contract.
--   4. Add `public.flush_ad_pitch_shards_batch(p_max_ads INT DEFAULT 500)`:
--        - `SECURITY DEFINER`, `SET search_path = public, pg_temp`, function-header
--          timeouts, `service_role`-only grants.
--        - Canonical lock order: `addsactive` -> `completed_ads` -> `addscompleted`
--          (each `id ASC`) -> `ad_pitch_shards` (`ad_id ASC, shard_id ASC`).
--        - Atomically deletes drained shard rows and increments/decrements counters
--          with `GREATEST(0, ...)` floor; drops orphan deltas for GDPR-deleted ads.
--   5. Update `public.archive_completed_ad(p_ad_id UUID)`:
--        - Add `IF NOT FOUND THEN RETURN; END IF;` guard after locking `addsactive`
--          so archiving an already-archived ad never drains un-flushed shard deltas.
--        - Drain `public.ad_pitch_shards` for `p_ad_id` under the `addsactive` lock
--          and fold deltas into `pitch_request_count` & `pending_pitch_count`.
--        - Fix `ON CONFLICT` for `pending_pitch_count` to use `EXCLUDED.pending_pitch_count`
--          (live gauge) instead of `GREATEST(...)` so resolved pitches are never resurrected.
--        - Preserve all Step 1 / Step 7A / Rec #1 / Rec #3 / Rec #6 invariants.
--
--   Note: `public.ad_pitch_shards` stores zero PII (only `ad_id`, `shard_id`, integer
--   deltas, and `updated_at`). GDPR deletion of `public.ad_pitch_requests` remains
--   handled by `deactivate_user_atomic` and deactivation fallbacks, and orphaned
--   shard rows for deleted ads are automatically dropped by `flush_ad_pitch_shards_batch`.
--
--   LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ------------------------------------------------------------------------------
-- 1. 16-Shard Lock-Free Pitch Counter Delta Table (zero PII)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ad_pitch_shards (
  ad_id UUID NOT NULL,
  shard_id SMALLINT NOT NULL CHECK (shard_id >= 0 AND shard_id < 16),
  request_delta INTEGER NOT NULL DEFAULT 0,
  pending_delta INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  PRIMARY KEY (ad_id, shard_id)
);

CREATE INDEX IF NOT EXISTS idx_ad_pitch_shards_nonzero -- ci:allow-blocking-index (new empty table)
  ON public.ad_pitch_shards (ad_id)
  WHERE request_delta <> 0 OR pending_delta <> 0;

ALTER TABLE public.ad_pitch_shards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ad_pitch_shards FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ad_pitch_shards TO service_role;

-- ------------------------------------------------------------------------------
-- 2. Bounded Read-Your-Writes Delta Overlay Helper (service_role only)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_ad_pitch_shard_deltas(
  p_ad_ids UUID[]
)
RETURNS TABLE (
  ad_id UUID,
  request_delta BIGINT,
  pending_delta BIGINT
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
    COALESCE(SUM(s.request_delta), 0)::BIGINT AS request_delta,
    COALESCE(SUM(s.pending_delta), 0)::BIGINT AS pending_delta
  FROM public.ad_pitch_shards s
  JOIN target_ids t ON t.ad_id = s.ad_id
  GROUP BY s.ad_id
  HAVING COALESCE(SUM(s.request_delta), 0) <> 0
      OR COALESCE(SUM(s.pending_delta), 0) <> 0;
$$;

REVOKE ALL ON FUNCTION public.get_ad_pitch_shard_deltas(UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_ad_pitch_shard_deltas(UUID[]) TO service_role;

-- ------------------------------------------------------------------------------
-- 3. public.request_ad_pitch_atomic (zero FOR UPDATE / zero UPDATE on ads tables)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.request_ad_pitch_atomic(
  p_buyer_email TEXT,
  p_ad_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_buyer TEXT := lower(trim(COALESCE(p_buyer_email, '')));
  v_adv_email TEXT;
  v_allow_bm BOOLEAN := TRUE;
  v_base_req INTEGER := 0;
  v_base_pending INTEGER := 0;
  v_shard_id SMALLINT;
  v_req_delta INTEGER := 0;
  v_pending_delta INTEGER := 0;
  v_existing public.ad_pitch_requests%ROWTYPE;
  v_inserted public.ad_pitch_requests%ROWTYPE;
BEGIN
  IF p_ad_id IS NULL OR v_buyer = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Missing buyer or ad.');
  END IF;

  SELECT * INTO v_existing
  FROM public.ad_pitch_requests
  WHERE ad_id = p_ad_id AND buyer_email = v_buyer
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', true,
      'alreadyRequested', true,
      'request', jsonb_build_object(
        'id', v_existing.id,
        'ad_id', v_existing.ad_id,
        'status', v_existing.status,
        'pitch_message', CASE WHEN v_existing.status = 'pitched' THEN v_existing.pitch_message ELSE NULL END,
        'requested_at', v_existing.requested_at,
        'pitched_at', v_existing.pitched_at
      )
    );
  END IF;

  -- Read-only validation (no row lock on public.addsactive so viral ads never contend).
  SELECT
    lower(trim(COALESCE(user_email, ''))),
    COALESCE(allow_bookmark, true),
    COALESCE(pitch_request_count, 0),
    COALESCE(pending_pitch_count, 0)
  INTO v_adv_email, v_allow_bm, v_base_req, v_base_pending
  FROM public.addsactive
  WHERE id = p_ad_id
    AND completed_at IS NULL
    AND COALESCE(is_paused, false) = false
  LIMIT 1;

  IF NOT FOUND OR v_adv_email = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'AD_NOT_FOUND', 'error', 'This ad is no longer active.');
  END IF;

  IF NOT v_allow_bm THEN
    RETURN jsonb_build_object('success', false, 'code', 'BOOKMARKS_DISABLED', 'error', 'Bookmarks and pitch requests are disabled for this ad.');
  END IF;

  IF v_adv_email = v_buyer THEN
    RETURN jsonb_build_object('success', false, 'code', 'SELF_PITCH', 'error', 'You cannot request a pitch on your own ad.');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.ad_bookmarks
    WHERE user_email = v_buyer AND ad_id = p_ad_id
  ) THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_BOOKMARKED', 'error', 'Bookmark this ad first before requesting a pitch.');
  END IF;

  INSERT INTO public.ad_pitch_requests (ad_id, buyer_email, advertiser_email, status)
  VALUES (p_ad_id, v_buyer, v_adv_email, 'pending')
  ON CONFLICT (ad_id, buyer_email) DO NOTHING
  RETURNING * INTO v_inserted;

  IF NOT FOUND THEN
    SELECT * INTO v_existing
    FROM public.ad_pitch_requests
    WHERE ad_id = p_ad_id AND buyer_email = v_buyer
    LIMIT 1;
    RETURN jsonb_build_object(
      'success', true,
      'alreadyRequested', true,
      'request', jsonb_build_object(
        'id', v_existing.id,
        'ad_id', v_existing.ad_id,
        'status', v_existing.status,
        'pitch_message', CASE WHEN v_existing.status = 'pitched' THEN v_existing.pitch_message ELSE NULL END,
        'requested_at', v_existing.requested_at,
        'pitched_at', v_existing.pitched_at
      )
    );
  END IF;

  -- Bitwise mask on 64-bit hash guarantees uniform 0..15 shard without INT abs() overflow.
  v_shard_id := (hashtextextended(v_buyer || ':' || p_ad_id::text, 0) & 15)::SMALLINT;

  INSERT INTO public.ad_pitch_shards (ad_id, shard_id, request_delta, pending_delta, updated_at)
  VALUES (p_ad_id, v_shard_id, 1, 1, timezone('utc'::text, now()))
  ON CONFLICT (ad_id, shard_id) DO UPDATE
  SET request_delta = public.ad_pitch_shards.request_delta + 1,
      pending_delta = public.ad_pitch_shards.pending_delta + 1,
      updated_at = timezone('utc'::text, now());

  -- Bounded PK scan (<= 16 shard rows, zero exclusive locks) for exact read-your-writes counts.
  SELECT
    COALESCE(SUM(request_delta), 0)::INTEGER,
    COALESCE(SUM(pending_delta), 0)::INTEGER
  INTO v_req_delta, v_pending_delta
  FROM public.ad_pitch_shards
  WHERE ad_id = p_ad_id;

  RETURN jsonb_build_object(
    'success', true,
    'alreadyRequested', false,
    'pitchRequestCount', GREATEST(1, COALESCE(v_base_req, 0) + GREATEST(1, COALESCE(v_req_delta, 1))),
    'pendingPitchCount', GREATEST(0, COALESCE(v_base_pending, 0) + COALESCE(v_pending_delta, 0)),
    'request', jsonb_build_object(
      'id', v_inserted.id,
      'ad_id', v_inserted.ad_id,
      'status', v_inserted.status,
      'pitch_message', NULL,
      'requested_at', v_inserted.requested_at,
      'pitched_at', NULL
    )
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BUSY',
      'error', 'Pitch service is busy, please try again shortly.'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.request_ad_pitch_atomic(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_ad_pitch_atomic(TEXT, UUID) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. public.send_ad_pitch_atomic (zero UPDATE on ads tables; sharded pending_delta)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.send_ad_pitch_atomic(
  p_advertiser_email TEXT,
  p_request_id UUID,
  p_pitch_message TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_adv TEXT := lower(trim(COALESCE(p_advertiser_email, '')));
  v_msg TEXT := trim(COALESCE(p_pitch_message, ''));
  v_row public.ad_pitch_requests%ROWTYPE;
  v_shard_id SMALLINT;
BEGIN
  IF p_request_id IS NULL OR v_adv = '' OR v_msg = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Missing pitch details.');
  END IF;

  IF char_length(v_msg) > 500 THEN
    RETURN jsonb_build_object('success', false, 'code', 'TOO_LONG', 'error', 'Pitch must be 500 characters or fewer.');
  END IF;

  -- Lock strictly the single per-(ad_id, buyer_email) request row to enforce 1-time send.
  SELECT * INTO v_row
  FROM public.ad_pitch_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Pitch request not found.');
  END IF;

  IF v_row.advertiser_email <> v_adv THEN
    RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'Not authorized to pitch this request.');
  END IF;

  IF v_row.pitched_at IS NOT NULL OR v_row.status = 'pitched' THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'PITCH_LIMIT_REACHED',
      'error', 'This pitch has already been sent. It cannot be unsent or sent again.'
    );
  END IF;

  UPDATE public.ad_pitch_requests
  SET pitch_message = v_msg,
      status = 'pitched',
      pitched_at = now()
  WHERE id = p_request_id
  RETURNING * INTO v_row;

  -- Route -1 pending_delta to the same shard as the buyer's +1 request so quick replies cancel in-place.
  v_shard_id := (hashtextextended(lower(trim(COALESCE(v_row.buyer_email, ''))) || ':' || v_row.ad_id::text, 0) & 15)::SMALLINT;

  INSERT INTO public.ad_pitch_shards (ad_id, shard_id, request_delta, pending_delta, updated_at)
  VALUES (v_row.ad_id, v_shard_id, 0, -1, timezone('utc'::text, now()))
  ON CONFLICT (ad_id, shard_id) DO UPDATE
  SET pending_delta = public.ad_pitch_shards.pending_delta - 1,
      updated_at = timezone('utc'::text, now());

  -- `buyer_email` is returned strictly to service_role callers to send the buyer notification
  -- and MUST be stripped before replying to the advertiser client.
  RETURN jsonb_build_object(
    'success', true,
    'buyer_email', v_row.buyer_email,
    'request', jsonb_build_object(
      'id', v_row.id,
      'ad_id', v_row.ad_id,
      'status', v_row.status,
      'pitch_message', v_row.pitch_message,
      'requested_at', v_row.requested_at,
      'pitched_at', v_row.pitched_at
    )
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BUSY',
      'error', 'Pitch request is busy, please try again shortly.'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.send_ad_pitch_atomic(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.send_ad_pitch_atomic(TEXT, UUID, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 5. public.flush_ad_pitch_shards_batch(p_max_ads INT DEFAULT 500)
--    Canonical lock order:
--      addsactive (id ASC) -> completed_ads (id ASC) -> addscompleted (id ASC)
--      -> ad_pitch_shards (ad_id ASC, shard_id ASC)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.flush_ad_pitch_shards_batch(
  p_max_ads INT DEFAULT 500
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_max_ads INT := GREATEST(1, LEAST(COALESCE(p_max_ads, 500), 2000));
  v_ad_ids UUID[];
  v_agg JSONB := '[]'::JSONB;
  v_agg_count INT := 0;
  v_active_ids UUID[] := '{}'::UUID[];
  v_completed_ids UUID[] := '{}'::UUID[];
  v_legacy_completed_ids UUID[] := '{}'::UUID[];
  v_drained_rows INT := 0;
  v_flushed_ads INT := 0;
  v_dropped_orphans INT := 0;
  v_total_req BIGINT := 0;
  v_total_pending BIGINT := 0;
BEGIN
  IF to_regclass('public.ad_pitch_shards') IS NULL THEN
    RETURN jsonb_build_object(
      'success', true,
      'flushed_ads', 0,
      'drained_rows', 0,
      'dropped_orphans', 0,
      'request_delta', 0,
      'pending_delta', 0
    );
  END IF;

  SELECT array_agg(picked.ad_id ORDER BY picked.ad_id ASC)
  INTO v_ad_ids
  FROM (
    SELECT DISTINCT s.ad_id
    FROM public.ad_pitch_shards s
    ORDER BY s.ad_id ASC
    LIMIT v_max_ads
  ) picked;

  IF v_ad_ids IS NULL OR array_length(v_ad_ids, 1) IS NULL THEN
    RETURN jsonb_build_object(
      'success', true,
      'flushed_ads', 0,
      'drained_rows', 0,
      'dropped_orphans', 0,
      'request_delta', 0,
      'pending_delta', 0
    );
  END IF;

  -- Canonical table-first, row-id ASC lock ordering to prevent 40P01 deadlocks
  -- with archive_completed_ad and impression/click batch flush RPCs.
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
  FROM public.ad_pitch_shards s
  WHERE s.ad_id = ANY(v_ad_ids)
  ORDER BY s.ad_id ASC, s.shard_id ASC
  FOR UPDATE OF s;

  WITH drained AS (
    DELETE FROM public.ad_pitch_shards s
    WHERE s.ad_id = ANY(v_ad_ids)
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

  -- Guard each target table with to_regclass() so missing legacy tables (e.g. addscompleted)
  -- never abort the flush with 42P01 at runtime.
  IF COALESCE(v_agg_count, 0) > 0 THEN
    IF to_regclass('public.addsactive') IS NOT NULL THEN
      WITH upd_active AS (
        UPDATE public.addsactive a
        SET pitch_request_count = GREATEST(0, COALESCE(a.pitch_request_count, 0) + agg.req_delta),
            pending_pitch_count = GREATEST(0, COALESCE(a.pending_pitch_count, 0) + agg.pending_delta)
        FROM jsonb_to_recordset(v_agg) AS agg(ad_id UUID, req_delta INT, pending_delta INT)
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
        SET pitch_request_count = GREATEST(0, COALESCE(ca.pitch_request_count, 0) + agg.req_delta),
            pending_pitch_count = GREATEST(0, COALESCE(ca.pending_pitch_count, 0) + agg.pending_delta)
        FROM jsonb_to_recordset(v_agg) AS agg(ad_id UUID, req_delta INT, pending_delta INT)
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
        SET pitch_request_count = GREATEST(0, COALESCE(ac.pitch_request_count, 0) + agg.req_delta),
            pending_pitch_count = GREATEST(0, COALESCE(ac.pending_pitch_count, 0) + agg.pending_delta)
        FROM jsonb_to_recordset(v_agg) AS agg(ad_id UUID, req_delta INT, pending_delta INT)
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
    'request_delta', COALESCE(v_total_req, 0),
    'pending_delta', COALESCE(v_total_pending, 0)
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BUSY',
      'flushed_ads', 0,
      'drained_rows', 0,
      'dropped_orphans', 0,
      'error', 'Pitch shard flush deferred due to lock contention.'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.flush_ad_pitch_shards_batch(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flush_ad_pitch_shards_batch(INT) TO service_role;

-- ------------------------------------------------------------------------------
-- 6. public.archive_completed_ad(p_ad_id UUID)
--    Preserves all Step 1 / Step 7A / Rec #1 / Rec #3 / Rec #6 invariants while:
--      - Returning early when p_ad_id is absent from addsactive (never steals
--        un-flushed shard deltas from an already-archived completed_ads row).
--      - Draining public.ad_pitch_shards for p_ad_id under addsactive FOR UPDATE
--        and folding deltas into pitch_request_count & pending_pitch_count.
--      - Replacing GREATEST() with EXCLUDED.pending_pitch_count on conflict so
--        resolved pending pitches are never resurrected.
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

    -- Canonical lock order: lock addsactive row BEFORE reading ad_inquiry_outcomes
    -- or draining ad_pitch_shards. Exit immediately if already archived so we never
    -- steal un-flushed shard deltas belonging to completed_ads.
    PERFORM 1 FROM public.addsactive WHERE id = p_ad_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    -- Drain any un-flushed pitch shard deltas for this ad atomically.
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

    -- Compute authoritative mutable inquiry outcome counts directly from ad_inquiry_outcomes
    -- so transitions (e.g., talking -> bought_booked) never double-count under GREATEST().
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
                -- Authoritative replacement avoids GREATEST() resurrecting mutated outcomes or resolved pending pitches.
                v_update_expr := format('%I = COALESCE(EXCLUDED.%I, 0)', v_col.column_name, v_col.column_name);
            ELSIF v_col.column_name IN (
                'boosted_amount', 'bid_price',
                'impression_count', 'mutual_impression_count', 'mutual_adds_count',
                'fraud_intercepted_count', 'bookmark_count',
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

REVOKE ALL ON FUNCTION public.archive_completed_ad(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.archive_completed_ad(UUID) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

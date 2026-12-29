-- ==============================================================================
-- Migration: 20261229020000_saved_audience_clear_and_visibility.sql
-- Purpose (500M+ Scale — O(1) Instant Clear Audience & Visibility Gate):
--   1. Instant metadata-only DDL on `public.advertiser_audience_stats` (PG 11+):
--        - `cleared_at TIMESTAMPTZ NULL`: logical epoch boundary so clearing a
--          10M-row audience is O(1) (<1ms, 1 PK upsert + <=16 shard rows deleted,
--          ZERO bulk DELETE on `advertiser_audience`).
--        - `hidden_until_completion BOOLEAN NOT NULL DEFAULT TRUE`: hides Saved
--          Audience for brand-new advertisers with no completed paid ad AND
--          immediately after clearing until the advertiser completes another ad.
--        - `has_completed_ad BOOLEAN NOT NULL DEFAULT FALSE`: tracks whether the
--          advertiser completed a paid ad since inception / last clear.
--        - `audience_version BIGINT NOT NULL DEFAULT 1`: monotonic cache-busting
--          token (no Redis SCAN/KEYS needed).
--        - `clear_epoch BIGINT NOT NULL DEFAULT 0`: monotonic epoch incremented
--          ONLY by `clear_advertiser_audience` (also added to
--          `public.advertiser_audience_stats_shards`) so concurrent pre-clear
--          deltas are dropped deadlock-free with zero hot-row locks.
--   2. Backfills `hidden_until_completion = FALSE, has_completed_ad = TRUE` for
--      existing advertisers with `total_count > 0` OR positive unflushed shard
--      deltas (`SUM(total_delta) > 0`) so zero existing advertisers lose visibility.
--   3. Creates `public.clear_advertiser_audience(UUID)` (service_role only, O(1),
--      canonical lock order stats -> shards matching shard flush worker).
--   4. Creates lightweight completion trigger on `addsactive` (fires ONCE per
--      completed paid ad, never per view/click) and `completed_ads` INSERT to
--      reveal Saved Audience automatically when an advertiser completes an ad.
--   5. Updates:
--        - `get_advertiser_audience_summary(UUID)` -> returns `hidden`, `clearedAt`,
--          `audienceVersion`, `hasCompletedAd`, filters shards by `clear_epoch`,
--          and masks counts to 0 while hidden.
--        - `get_advertiser_audience_count(...)` -> returns 0 when hidden,
--          returns `audienceVersion`, and filters `> cleared_at` on Index-Only Scans.
--        - `match_viewer_saved_audiences(UUID, UUID[])` -> excludes rows
--          with `last_seen_at <= cleared_at`.
--        - `apply_advertiser_audience_event(...)` -> resets pre-clear viewer
--          rows cleanly on first post-clear engagement and stamps `clear_epoch`
--          on shards so racing pre-clear events can never poison post-clear totals.
--        - `flush_advertiser_audience_stats_shards_batch(INT)` -> ignores stale
--          pre-clear shard deltas (`d.clear_epoch < COALESCE(st.clear_epoch, 0)`)
--          and defaults new stats rows to `hidden_until_completion = TRUE`.
--        - `trg_saved_aud_from_impression()` -> ignores pre-clear audience rows
--          when evaluating custom-cap enrollment.
--        - `delete_advertiser_audience_for_user(UUID, INT)` -> skips negative
--          deltas for pre-clear rows and stamps `clear_epoch` on emitted deltas.
--        - `claim_ad_earning_atomic(...)` -> preserves ALL 20261229000300
--          delivery-control, saved-audience, and Step 4 invariants while adding
--          the `cleared_at` filter on the `advertiser_audience` lookup.
--
--   LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ------------------------------------------------------------------------------
-- 1. Metadata-only columns on tiny 1-row-per-advertiser stats table
-- ------------------------------------------------------------------------------
ALTER TABLE public.advertiser_audience_stats
  ADD COLUMN IF NOT EXISTS cleared_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS hidden_until_completion BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS has_completed_ad BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS audience_version BIGINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS clear_epoch BIGINT NOT NULL DEFAULT 0;

ALTER TABLE public.advertiser_audience_stats_shards
  ADD COLUMN IF NOT EXISTS clear_epoch BIGINT NOT NULL DEFAULT 0;

-- Ensure existing advertisers with unflushed positive shards (and no stats row yet)
-- keep visibility after this migration runs.
INSERT INTO public.advertiser_audience_stats (
  advertiser_id,
  hidden_until_completion,
  has_completed_ad,
  audience_version,
  clear_epoch,
  updated_at
)
SELECT
  s.advertiser_id,
  FALSE,
  TRUE,
  1,
  0,
  timezone('utc'::text, now())
FROM public.advertiser_audience_stats_shards s
GROUP BY s.advertiser_id
HAVING SUM(s.total_delta) > 0
ON CONFLICT (advertiser_id) DO NOTHING;

-- Preserve visibility for existing advertisers who already have saved audience
-- (either flushed total_count > 0 or positive unflushed shard deltas).
UPDATE public.advertiser_audience_stats st
SET hidden_until_completion = FALSE,
    has_completed_ad = TRUE
WHERE st.cleared_at IS NULL
  AND st.hidden_until_completion = TRUE
  AND st.has_completed_ad = FALSE
  AND (
    st.total_count > 0
    OR st.advertiser_id IN (
      SELECT s.advertiser_id
      FROM public.advertiser_audience_stats_shards s
      GROUP BY s.advertiser_id
      HAVING SUM(s.total_delta) > 0
    )
  );

-- ------------------------------------------------------------------------------
-- 2. O(1) Instant Clear Audience RPC (zero DELETE on advertiser_audience)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.clear_advertiser_audience(
  p_advertiser_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '2000ms'
AS $$
DECLARE
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_version BIGINT := 1;
BEGIN
  IF p_advertiser_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_ADVERTISER_ID');
  END IF;

  -- Canonical lock order: stats row FIRST, then shard rows (matches flush worker)
  INSERT INTO public.advertiser_audience_stats (
    advertiser_id,
    total_count, viewed_count, clicked_cta_count, no_cta_click_count,
    bookmarked_count, pinned_count, pitch_requested_count, pitched_count,
    inquiry_bought_count, inquiry_talking_count, inquiry_not_yet_count,
    polled_count, shared_count,
    cleared_at, hidden_until_completion, has_completed_ad, audience_version, clear_epoch,
    updated_at
  ) VALUES (
    p_advertiser_id,
    0, 0, 0, 0,
    0, 0, 0, 0,
    0, 0, 0,
    0, 0,
    v_now, TRUE, FALSE, 2, 1,
    v_now
  )
  ON CONFLICT (advertiser_id) DO UPDATE SET
    total_count = 0,
    viewed_count = 0,
    clicked_cta_count = 0,
    no_cta_click_count = 0,
    bookmarked_count = 0,
    pinned_count = 0,
    pitch_requested_count = 0,
    pitched_count = 0,
    inquiry_bought_count = 0,
    inquiry_talking_count = 0,
    inquiry_not_yet_count = 0,
    polled_count = 0,
    shared_count = 0,
    cleared_at = v_now,
    hidden_until_completion = TRUE,
    has_completed_ad = FALSE,
    audience_version = public.advertiser_audience_stats.audience_version + 1,
    clear_epoch = public.advertiser_audience_stats.clear_epoch + 1,
    updated_at = v_now
  RETURNING audience_version INTO v_version;

  -- Delete at most 16 tiny shard rows (O(1))
  DELETE FROM public.advertiser_audience_stats_shards
  WHERE advertiser_id = p_advertiser_id;

  RETURN jsonb_build_object(
    'success', true,
    'clearedAt', v_now,
    'hidden', true,
    'hasCompletedAd', false,
    'audienceVersion', v_version
  );
END;
$$;

REVOKE ALL ON FUNCTION public.clear_advertiser_audience(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.clear_advertiser_audience(UUID) TO service_role;

-- ------------------------------------------------------------------------------
-- 3. Automatic O(1) reveal when an advertiser completes a paid ad
--    (fires ONCE per completed campaign — never on views/clicks)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reveal_advertiser_saved_audience_on_complete()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_owner_id UUID;
BEGIN
  IF COALESCE(NEW.is_admin_post, FALSE)
     OR COALESCE((to_jsonb(NEW)->>'is_paused')::boolean, FALSE)
     OR COALESCE(NEW.cost_per_impression, 0) <= 0
     OR COALESCE(NEW.impressions, 0) <= 0
     OR (
       CASE
         WHEN btrim(COALESCE(to_jsonb(NEW)->>'impression_count', '')) ~ '^[0-9]+$'
           THEN (btrim(to_jsonb(NEW)->>'impression_count'))::bigint
         WHEN btrim(COALESCE(to_jsonb(NEW)->>'impression_count', '')) ~ '^[0-9]+\.[0-9]+$'
           THEN FLOOR((btrim(to_jsonb(NEW)->>'impression_count'))::numeric)::bigint
         ELSE 0
       END
     ) <= 0
     OR upper(btrim(COALESCE(to_jsonb(NEW)->>'admin_statement', ''))) ~ '^(REJECTED|BLOCKED|CANCELLED|DEACTIVATED|BANNED):'
     OR lower(btrim(COALESCE(to_jsonb(NEW)->>'status', ''))) IN ('cancelled', 'canceled', 'rejected', 'blocked', 'deactivated', 'banned') THEN
    RETURN NEW;
  END IF;

  IF NEW.user_email IS NULL OR btrim(NEW.user_email) = '' THEN
    RETURN NEW;
  END IF;

  SELECT u.id INTO v_owner_id
  FROM public.users u
  WHERE lower(u.email) = lower(btrim(NEW.user_email))
  LIMIT 1;

  IF v_owner_id IS NULL THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.advertiser_audience_stats (
    advertiser_id,
    hidden_until_completion,
    has_completed_ad,
    audience_version,
    updated_at
  ) VALUES (
    v_owner_id,
    FALSE,
    TRUE,
    1,
    timezone('utc'::text, now())
  )
  ON CONFLICT (advertiser_id) DO UPDATE SET
    hidden_until_completion = FALSE,
    has_completed_ad = TRUE,
    audience_version = CASE
      WHEN public.advertiser_audience_stats.hidden_until_completion = TRUE
        THEN public.advertiser_audience_stats.audience_version + 1
      ELSE public.advertiser_audience_stats.audience_version
    END,
    updated_at = timezone('utc'::text, now())
  WHERE public.advertiser_audience_stats.hidden_until_completion = TRUE
     OR public.advertiser_audience_stats.has_completed_ad = FALSE;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.reveal_advertiser_saved_audience_on_complete() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF to_regclass('public.addsactive') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_reveal_saved_audience_on_ad_complete ON public.addsactive;
    CREATE TRIGGER trg_reveal_saved_audience_on_ad_complete
      AFTER UPDATE OF completed_at ON public.addsactive
      FOR EACH ROW
      WHEN (OLD.completed_at IS NULL AND NEW.completed_at IS NOT NULL)
      EXECUTE FUNCTION public.reveal_advertiser_saved_audience_on_complete();
  END IF;

  IF to_regclass('public.completed_ads') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_reveal_saved_audience_on_completed_insert ON public.completed_ads;
    CREATE TRIGGER trg_reveal_saved_audience_on_completed_insert
      AFTER INSERT ON public.completed_ads
      FOR EACH ROW
      WHEN (NEW.completed_at IS NOT NULL)
      EXECUTE FUNCTION public.reveal_advertiser_saved_audience_on_complete();
  END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- 3b. Defense-in-depth mask sanitization on paayh_saved_audience_row_matches
--     and O(1)-indexed DISTINCT RPC for active retargeting advertisers
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.paayh_saved_audience_row_matches(
  p_spec JSONB,
  p_flags SMALLINT,
  p_cta_mask SMALLINT,
  p_category_mask SMALLINT,
  p_view_count INTEGER,
  p_last_seen_at TIMESTAMPTZ,
  p_last_engaged_at TIMESTAMPTZ DEFAULT NULL,
  p_first_seen_at TIMESTAMPTZ DEFAULT NULL,
  p_cutoff_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_include INT := GREATEST(0, COALESCE((p_spec->>'includeMask')::INT, 0)) & 2047;
  v_any INT := GREATEST(0, COALESCE((p_spec->>'anyMask')::INT, 0)) & 2047;
  v_exclude INT := (GREATEST(0, COALESCE((p_spec->>'excludeMask')::INT, 0)) & 2047) & ~v_include;
  v_cta INT := GREATEST(0, COALESCE((p_spec->>'ctaMask')::INT, 0)) & 2047;
  v_cat INT := GREATEST(0, COALESCE((p_spec->>'categoryMask')::INT, 0)) & 63;
  v_recency INT := COALESCE((p_spec->>'recencyDays')::INT, 0);
  v_min_views INT := GREATEST(1, COALESCE((p_spec->>'minViews')::INT, 1));
  v_flags INT := COALESCE(p_flags, 0)::INT;
  v_use_engaged BOOLEAN := ((v_include & 2046) <> 0) OR (v_any > 0 AND (v_any & 1) = 0) OR (v_cta <> 0);
  v_recency_ts TIMESTAMPTZ;
BEGIN
  IF p_spec IS NULL OR jsonb_typeof(p_spec) <> 'object' THEN
    RETURN FALSE;
  END IF;
  -- Block hybrid/broadened self-seeding: viewer must have existed in advertiser_audience strictly before campaign creation
  IF p_cutoff_at IS NOT NULL THEN
    IF p_first_seen_at IS NULL OR p_first_seen_at >= p_cutoff_at THEN
      RETURN FALSE;
    END IF;
  END IF;
  IF (v_flags & v_include) <> v_include THEN RETURN FALSE; END IF;
  IF v_any > 0 AND (v_flags & v_any) = 0 THEN RETURN FALSE; END IF;
  IF v_exclude > 0 AND (v_flags & v_exclude) <> 0 THEN RETURN FALSE; END IF;
  IF v_cta > 0 AND (COALESCE(p_cta_mask, 0)::INT & v_cta) = 0 THEN RETURN FALSE; END IF;
  IF v_cat > 0 AND (COALESCE(p_category_mask, 0)::INT & v_cat) = 0 THEN RETURN FALSE; END IF;
  IF v_min_views > 1 AND COALESCE(p_view_count, 0) < v_min_views THEN RETURN FALSE; END IF;
  IF v_recency > 0 THEN
    v_recency_ts := CASE WHEN v_use_engaged THEN COALESCE(p_last_engaged_at, p_last_seen_at) ELSE p_last_seen_at END;
    IF v_recency_ts IS NULL OR v_recency_ts < (timezone('utc'::text, now()) - make_interval(days => LEAST(v_recency, 365))) THEN
      RETURN FALSE;
    END IF;
  END IF;
  RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_active_retarget_advertiser_ids()
RETURNS UUID[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '2000ms'
AS $$
  SELECT COALESCE(array_agg(DISTINCT adv_id), ARRAY[]::UUID[])
  FROM (
    SELECT lower(btrim(a.retarget_spec->>'advertiserId'))::UUID AS adv_id
    FROM public.addsactive a
    WHERE a.completed_at IS NULL
      AND COALESCE(a.is_paused, FALSE) = FALSE
      AND a.retarget_spec IS NOT NULL
      AND jsonb_typeof(a.retarget_spec) = 'object'
      AND lower(btrim(COALESCE(a.retarget_spec->>'advertiserId', ''))) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND upper(btrim(COALESCE(a.admin_statement, ''))) !~ '^(REJECTED|BLOCKED):'
  ) sub;
$$;

REVOKE ALL ON FUNCTION public.get_active_retarget_advertiser_ids() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_retarget_advertiser_ids() TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Update apply_advertiser_audience_event to respect cleared_at cleanly
--    (resets pre-clear viewer rows on first fresh post-clear event)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_advertiser_audience_event(
  p_advertiser_id UUID,
  p_viewer_id UUID,
  p_add_flags SMALLINT DEFAULT 0,
  p_clear_flags SMALLINT DEFAULT 0,
  p_cta_mask SMALLINT DEFAULT 0,
  p_category_mask SMALLINT DEFAULT 0,
  p_view_delta INTEGER DEFAULT 0,
  p_event_ts TIMESTAMPTZ DEFAULT timezone('utc'::text, now()),
  p_is_engaged BOOLEAN DEFAULT FALSE
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ts TIMESTAMPTZ := COALESCE(p_event_ts, timezone('utc'::text, now()));
  v_add INT := COALESCE(p_add_flags, 0)::INT & 2047;
  v_clear INT := COALESCE(p_clear_flags, 0)::INT & 2047;
  v_cta INT := COALESCE(p_cta_mask, 0)::INT & 2047;
  v_cat INT := COALESCE(p_category_mask, 0)::INT & 63;
  v_vdelta INT := GREATEST(0, COALESCE(p_view_delta, 0));
  v_cleared_at TIMESTAMPTZ := NULL;
  v_clear_epoch BIGINT := 0;
  v_cleared_at_now TIMESTAMPTZ := NULL;
  v_clear_epoch_now BIGINT := 0;
  v_old_last_seen TIMESTAMPTZ := NULL;
  v_old_flags INT := 0;
  v_orig_flags SMALLINT := 0;
  v_orig_cta SMALLINT := 0;
  v_orig_cat SMALLINT := 0;
  v_orig_views INT := 0;
  v_orig_first_seen TIMESTAMPTZ := NULL;
  v_orig_last_seen TIMESTAMPTZ := NULL;
  v_orig_last_engaged TIMESTAMPTZ := NULL;
  v_new_flags INT := 0;
  v_existed BOOLEAN := FALSE;
  v_was_stale BOOLEAN := FALSE;
  v_force_stale_reset BOOLEAN := FALSE;
  v_shard SMALLINT;
  v_d_total INT := 0;
  v_d_viewed INT := 0;
  v_d_clicked INT := 0;
  v_d_no_cta INT := 0;
  v_d_bm INT := 0;
  v_d_pin INT := 0;
  v_d_preq INT := 0;
  v_d_pitched INT := 0;
  v_d_bought INT := 0;
  v_d_talking INT := 0;
  v_d_not_yet INT := 0;
  v_d_polled INT := 0;
  v_d_shared INT := 0;
  v_old_no_cta BOOLEAN := FALSE;
  v_new_no_cta BOOLEAN := FALSE;
BEGIN
  IF p_advertiser_id IS NULL OR p_viewer_id IS NULL OR p_advertiser_id = p_viewer_id THEN
    RETURN;
  END IF;

  -- Single hot PK lookup on tiny 1-row-per-advertiser stats table (MVCC read — zero hot-row locks)
  SELECT st.cleared_at, COALESCE(st.clear_epoch, 0)
    INTO v_cleared_at, v_clear_epoch
  FROM public.advertiser_audience_stats st
  WHERE st.advertiser_id = p_advertiser_id;
  v_clear_epoch := COALESCE(v_clear_epoch, 0);

  -- Ignore historical/delayed events older than or equal to cleared_at
  IF v_cleared_at IS NOT NULL AND v_ts <= v_cleared_at THEN
    RETURN;
  END IF;

  -- Lock-free fast path (only for rows already strictly newer than cleared_at)
  IF v_clear = 0 AND v_vdelta >= 0 THEN
    UPDATE public.advertiser_audience a
    SET category_mask = (COALESCE(a.category_mask, 0)::INT | v_cat)::SMALLINT,
        view_count = COALESCE(a.view_count, 0) + v_vdelta,
        last_seen_at = GREATEST(COALESCE(a.last_seen_at, v_ts), v_ts),
        last_engaged_at = CASE
          WHEN p_is_engaged THEN GREATEST(COALESCE(a.last_engaged_at, v_ts), v_ts)
          ELSE a.last_engaged_at
        END
    WHERE a.advertiser_id = p_advertiser_id
      AND a.viewer_id = p_viewer_id
      AND (v_cleared_at IS NULL OR a.last_seen_at > v_cleared_at)
      AND (COALESCE(a.flags, 0)::INT & v_add) = v_add
      AND (COALESCE(a.cta_mask, 0)::INT & v_cta) = v_cta;
    IF FOUND THEN
      -- Lock-free post-check against concurrent clear_advertiser_audience commit.
      -- Prevents bumping last_seen_at past a new cleared_at while preserving pre-clear flags/views.
      SELECT st.cleared_at, COALESCE(st.clear_epoch, 0)
        INTO v_cleared_at_now, v_clear_epoch_now
      FROM public.advertiser_audience_stats st
      WHERE st.advertiser_id = p_advertiser_id;
      v_clear_epoch_now := COALESCE(v_clear_epoch_now, 0);

      IF v_clear_epoch_now <= v_clear_epoch THEN
        RETURN;
      END IF;
      IF v_cleared_at_now IS NOT NULL AND v_ts <= v_cleared_at_now THEN
        RETURN;
      END IF;
      -- Rare concurrent clear race with v_ts > new_cleared_at: adopt new epoch and handle cleanly below.
      v_cleared_at := v_cleared_at_now;
      v_clear_epoch := v_clear_epoch_now;
      IF v_add = 0 AND v_vdelta = 0 THEN
        IF v_cleared_at_now IS NOT NULL THEN
          UPDATE public.advertiser_audience a
          SET last_seen_at = v_cleared_at_now,
              last_engaged_at = CASE
                WHEN p_is_engaged AND a.last_engaged_at = v_ts THEN v_cleared_at_now
                ELSE a.last_engaged_at
              END
          WHERE a.advertiser_id = p_advertiser_id
            AND a.viewer_id = p_viewer_id
            AND (a.first_seen_at IS NULL OR a.first_seen_at <= v_cleared_at_now)
            AND a.last_seen_at = v_ts;
        END IF;
        RETURN;
      END IF;
      v_force_stale_reset := TRUE;
    END IF;
  END IF;

  -- Slow path: lock viewer row FIRST (strictly consistent lock order: advertiser_audience -> stats_shards;
  -- stats table is only read via MVCC PK SELECTs, never locked here, preventing deadlocks with clear/GDPR).
  SELECT COALESCE(a.flags, 0)::INT, a.last_seen_at,
         COALESCE(a.flags, 0)::SMALLINT, COALESCE(a.cta_mask, 0)::SMALLINT,
         COALESCE(a.category_mask, 0)::SMALLINT, COALESCE(a.view_count, 0),
         a.first_seen_at, a.last_seen_at, a.last_engaged_at
    INTO v_old_flags, v_old_last_seen,
         v_orig_flags, v_orig_cta, v_orig_cat, v_orig_views,
         v_orig_first_seen, v_orig_last_seen, v_orig_last_engaged
  FROM public.advertiser_audience a
  WHERE a.advertiser_id = p_advertiser_id
    AND a.viewer_id = p_viewer_id
  FOR UPDATE;

  v_existed := FOUND;

  -- Re-check clear_epoch BEFORE mutating advertiser_audience so stale pre-clear events
  -- and early-return no-ops never mutate rows without observing a concurrent clear.
  SELECT st.cleared_at, COALESCE(st.clear_epoch, 0)
    INTO v_cleared_at_now, v_clear_epoch_now
  FROM public.advertiser_audience_stats st
  WHERE st.advertiser_id = p_advertiser_id;
  v_clear_epoch_now := COALESCE(v_clear_epoch_now, 0);

  IF v_clear_epoch_now > v_clear_epoch THEN
    v_cleared_at := v_cleared_at_now;
    v_clear_epoch := v_clear_epoch_now;
    -- Only treat the locked row as stale if it is pre-clear; do NOT wipe or double-count
    -- an already-post-clear row committed by another transaction in the new epoch.
    IF v_existed
       AND v_cleared_at_now IS NOT NULL
       AND v_orig_first_seen IS NOT NULL
       AND v_orig_first_seen > v_cleared_at_now
       AND v_orig_last_seen IS NOT NULL
       AND v_orig_last_seen > v_cleared_at_now THEN
      v_force_stale_reset := FALSE;
    ELSIF v_force_stale_reset THEN
      v_force_stale_reset := TRUE;
    END IF;
  END IF;

  IF v_cleared_at IS NOT NULL AND v_ts <= v_cleared_at THEN
    RETURN;
  END IF;

  IF NOT v_existed THEN
    -- Never insert empty ghost rows on clear-only events (e.g. unbookmark with v_add = 0, v_vdelta = 0)
    IF v_add = 0 AND v_vdelta = 0 THEN
      RETURN;
    END IF;
    v_old_flags := 0;
    v_new_flags := v_add;
    INSERT INTO public.advertiser_audience (
      advertiser_id, viewer_id, flags, cta_mask, category_mask,
      view_count, first_seen_at, last_seen_at, last_engaged_at
    ) VALUES (
      p_advertiser_id, p_viewer_id, v_new_flags::SMALLINT, v_cta::SMALLINT, v_cat::SMALLINT,
      v_vdelta, v_ts, v_ts, CASE WHEN p_is_engaged THEN v_ts ELSE NULL END
    )
    ON CONFLICT (advertiser_id, viewer_id) DO NOTHING;

    IF NOT FOUND THEN
      SELECT COALESCE(a.flags, 0)::INT, a.last_seen_at,
             COALESCE(a.flags, 0)::SMALLINT, COALESCE(a.cta_mask, 0)::SMALLINT,
             COALESCE(a.category_mask, 0)::SMALLINT, COALESCE(a.view_count, 0),
             a.first_seen_at, a.last_seen_at, a.last_engaged_at
        INTO v_old_flags, v_old_last_seen,
             v_orig_flags, v_orig_cta, v_orig_cat, v_orig_views,
             v_orig_first_seen, v_orig_last_seen, v_orig_last_engaged
      FROM public.advertiser_audience a
      WHERE a.advertiser_id = p_advertiser_id
        AND a.viewer_id = p_viewer_id
      FOR UPDATE;
      v_existed := TRUE;
      -- Re-check clear_epoch after re-locking the concurrently inserted row
      SELECT st.cleared_at, COALESCE(st.clear_epoch, 0)
        INTO v_cleared_at_now, v_clear_epoch_now
      FROM public.advertiser_audience_stats st
      WHERE st.advertiser_id = p_advertiser_id;
      v_clear_epoch_now := COALESCE(v_clear_epoch_now, 0);
      IF v_clear_epoch_now > v_clear_epoch THEN
        v_cleared_at := v_cleared_at_now;
        v_clear_epoch := v_clear_epoch_now;
        IF v_cleared_at_now IS NOT NULL
           AND v_orig_first_seen IS NOT NULL
           AND v_orig_first_seen > v_cleared_at_now
           AND v_orig_last_seen IS NOT NULL
           AND v_orig_last_seen > v_cleared_at_now THEN
          v_force_stale_reset := FALSE;
        END IF;
      END IF;
      IF v_cleared_at IS NOT NULL AND v_ts <= v_cleared_at THEN
        RETURN;
      END IF;
    END IF;
  END IF;

  IF v_existed THEN
    IF (v_force_stale_reset AND (v_cleared_at IS NULL OR v_orig_first_seen IS NULL OR v_orig_first_seen <= v_cleared_at))
       OR (v_cleared_at IS NOT NULL AND (v_old_last_seen IS NULL OR v_old_last_seen <= v_cleared_at)) THEN
      -- Pre-clear / raced row: never emit empty ghost rows on clear-only events (v_add = 0, v_vdelta = 0)
      IF v_add = 0 AND v_vdelta = 0 THEN
        IF v_force_stale_reset AND v_cleared_at IS NOT NULL THEN
          UPDATE public.advertiser_audience a
          SET last_seen_at = LEAST(COALESCE(a.last_seen_at, v_cleared_at), v_cleared_at),
              last_engaged_at = CASE
                WHEN p_is_engaged AND a.last_engaged_at = v_ts THEN v_cleared_at
                ELSE a.last_engaged_at
              END
          WHERE a.advertiser_id = p_advertiser_id
            AND a.viewer_id = p_viewer_id;
        END IF;
        RETURN;
      END IF;
      v_was_stale := TRUE;
      v_old_flags := 0;
      v_new_flags := v_add;
      UPDATE public.advertiser_audience a
      SET flags = v_new_flags::SMALLINT,
          cta_mask = v_cta::SMALLINT,
          category_mask = v_cat::SMALLINT,
          view_count = v_vdelta,
          first_seen_at = v_ts,
          last_seen_at = v_ts,
          last_engaged_at = CASE WHEN p_is_engaged THEN v_ts ELSE NULL END
      WHERE a.advertiser_id = p_advertiser_id
        AND a.viewer_id = p_viewer_id;
    ELSE
      v_new_flags := (v_old_flags & (~v_clear)) | v_add;
      UPDATE public.advertiser_audience a
      SET flags = v_new_flags::SMALLINT,
          cta_mask = (COALESCE(a.cta_mask, 0)::INT | v_cta)::SMALLINT,
          category_mask = (COALESCE(a.category_mask, 0)::INT | v_cat)::SMALLINT,
          view_count = COALESCE(a.view_count, 0) + v_vdelta,
          last_seen_at = GREATEST(COALESCE(a.last_seen_at, v_ts), v_ts),
          last_engaged_at = CASE
            WHEN p_is_engaged THEN GREATEST(COALESCE(a.last_engaged_at, v_ts), v_ts)
            ELSE a.last_engaged_at
          END
      WHERE a.advertiser_id = p_advertiser_id
        AND a.viewer_id = p_viewer_id;
    END IF;
  END IF;

  v_d_total := CASE WHEN (NOT v_existed OR v_was_stale) THEN 1 ELSE 0 END;
  v_d_viewed := ((v_new_flags & 1) <> 0)::INT - ((v_old_flags & 1) <> 0)::INT;
  v_d_clicked := ((v_new_flags & 2) <> 0)::INT - ((v_old_flags & 2) <> 0)::INT;
  v_old_no_cta := ((v_old_flags & 1) <> 0 AND (v_old_flags & 2) = 0);
  v_new_no_cta := ((v_new_flags & 1) <> 0 AND (v_new_flags & 2) = 0);
  v_d_no_cta := v_new_no_cta::INT - v_old_no_cta::INT;
  v_d_bm := ((v_new_flags & 4) <> 0)::INT - ((v_old_flags & 4) <> 0)::INT;
  v_d_pin := ((v_new_flags & 8) <> 0)::INT - ((v_old_flags & 8) <> 0)::INT;
  v_d_preq := ((v_new_flags & 16) <> 0)::INT - ((v_old_flags & 16) <> 0)::INT;
  v_d_pitched := ((v_new_flags & 32) <> 0)::INT - ((v_old_flags & 32) <> 0)::INT;
  v_d_bought := ((v_new_flags & 64) <> 0)::INT - ((v_old_flags & 64) <> 0)::INT;
  v_d_talking := ((v_new_flags & 128) <> 0)::INT - ((v_old_flags & 128) <> 0)::INT;
  v_d_not_yet := ((v_new_flags & 256) <> 0)::INT - ((v_old_flags & 256) <> 0)::INT;
  v_d_polled := ((v_new_flags & 512) <> 0)::INT - ((v_old_flags & 512) <> 0)::INT;
  v_d_shared := ((v_new_flags & 1024) <> 0)::INT - ((v_old_flags & 1024) <> 0)::INT;

  -- Re-verify clear_epoch BEFORE any early return or shard INSERT (slow path only — zero hot-row
  -- contention on the view fast path). Closes overlapping clear race between row UPDATE and return/shard.
  SELECT st.cleared_at, COALESCE(st.clear_epoch, 0)
    INTO v_cleared_at_now, v_clear_epoch_now
  FROM public.advertiser_audience_stats st
  WHERE st.advertiser_id = p_advertiser_id;
  v_clear_epoch_now := COALESCE(v_clear_epoch_now, 0);

  IF v_clear_epoch_now > v_clear_epoch THEN
    IF v_cleared_at_now IS NOT NULL AND v_ts <= v_cleared_at_now THEN
      -- Revert in-transaction row mutation cleanly before returning so pre-clear state is untouched.
      IF v_existed THEN
        UPDATE public.advertiser_audience a
        SET flags = v_orig_flags,
            cta_mask = v_orig_cta,
            category_mask = v_orig_cat,
            view_count = v_orig_views,
            first_seen_at = v_orig_first_seen,
            last_seen_at = CASE
              WHEN v_orig_last_seen IS NOT NULL AND v_orig_last_seen <= v_cleared_at_now THEN v_orig_last_seen
              ELSE v_cleared_at_now
            END,
            last_engaged_at = CASE
              WHEN v_orig_last_engaged IS NOT NULL AND v_orig_last_engaged > v_cleared_at_now THEN v_cleared_at_now
              ELSE v_orig_last_engaged
            END
        WHERE a.advertiser_id = p_advertiser_id
          AND a.viewer_id = p_viewer_id;
      ELSE
        DELETE FROM public.advertiser_audience a
        WHERE a.advertiser_id = p_advertiser_id
          AND a.viewer_id = p_viewer_id
          AND a.last_seen_at = v_ts
          AND a.flags = v_new_flags::SMALLINT;
      END IF;
      RETURN;
    END IF;
    -- If row already belonged strictly to the new post-clear epoch, adopt epoch without wiping/double-counting.
    IF v_existed
       AND v_cleared_at_now IS NOT NULL
       AND v_orig_first_seen IS NOT NULL
       AND v_orig_first_seen > v_cleared_at_now
       AND v_orig_last_seen IS NOT NULL
       AND v_orig_last_seen > v_cleared_at_now THEN
      v_clear_epoch := v_clear_epoch_now;
    ELSIF v_add = 0 AND v_vdelta = 0 THEN
      -- Clear committed with v_ts > cleared_at_now: guard against writing an empty ghost row
      IF v_existed THEN
        UPDATE public.advertiser_audience a
        SET flags = v_orig_flags,
            cta_mask = v_orig_cta,
            category_mask = v_orig_cat,
            view_count = v_orig_views,
            first_seen_at = v_orig_first_seen,
            last_seen_at = CASE
              WHEN v_cleared_at_now IS NOT NULL THEN LEAST(COALESCE(v_orig_last_seen, v_cleared_at_now), v_cleared_at_now)
              ELSE v_orig_last_seen
            END,
            last_engaged_at = CASE
              WHEN v_cleared_at_now IS NOT NULL AND v_orig_last_engaged IS NOT NULL
                THEN LEAST(v_orig_last_engaged, v_cleared_at_now)
              ELSE v_orig_last_engaged
            END
        WHERE a.advertiser_id = p_advertiser_id
          AND a.viewer_id = p_viewer_id;
      ELSE
        DELETE FROM public.advertiser_audience a
        WHERE a.advertiser_id = p_advertiser_id
          AND a.viewer_id = p_viewer_id
          AND a.last_seen_at = v_ts
          AND a.flags = v_new_flags::SMALLINT;
      END IF;
      RETURN;
    ELSE
      -- Reset viewer row cleanly to fresh post-clear state and recompute deltas with the new epoch.
      v_clear_epoch := v_clear_epoch_now;
      v_new_flags := v_add;
      UPDATE public.advertiser_audience a
      SET flags = v_new_flags::SMALLINT,
          cta_mask = v_cta::SMALLINT,
          category_mask = v_cat::SMALLINT,
          view_count = v_vdelta,
          first_seen_at = v_ts,
          last_seen_at = v_ts,
          last_engaged_at = CASE WHEN p_is_engaged THEN v_ts ELSE NULL END
      WHERE a.advertiser_id = p_advertiser_id
        AND a.viewer_id = p_viewer_id;

      v_d_total := 1;
      v_d_viewed := ((v_new_flags & 1) <> 0)::INT;
      v_d_clicked := ((v_new_flags & 2) <> 0)::INT;
      v_d_no_cta := ((v_new_flags & 1) <> 0 AND (v_new_flags & 2) = 0)::INT;
      v_d_bm := ((v_new_flags & 4) <> 0)::INT;
      v_d_pin := ((v_new_flags & 8) <> 0)::INT;
      v_d_preq := ((v_new_flags & 16) <> 0)::INT;
      v_d_pitched := ((v_new_flags & 32) <> 0)::INT;
      v_d_bought := ((v_new_flags & 64) <> 0)::INT;
      v_d_talking := ((v_new_flags & 128) <> 0)::INT;
      v_d_not_yet := ((v_new_flags & 256) <> 0)::INT;
      v_d_polled := ((v_new_flags & 512) <> 0)::INT;
      v_d_shared := ((v_new_flags & 1024) <> 0)::INT;
    END IF;
  END IF;

  IF v_d_total = 0 AND v_d_viewed = 0 AND v_d_clicked = 0 AND v_d_no_cta = 0
     AND v_d_bm = 0 AND v_d_pin = 0 AND v_d_preq = 0 AND v_d_pitched = 0
     AND v_d_bought = 0 AND v_d_talking = 0 AND v_d_not_yet = 0
     AND v_d_polled = 0 AND v_d_shared = 0 THEN
    RETURN;
  END IF;

  v_shard := (hashtextextended(p_viewer_id::TEXT, 0) & 15)::SMALLINT;

  INSERT INTO public.advertiser_audience_stats_shards (
    advertiser_id, shard_id, clear_epoch,
    total_delta, viewed_delta, clicked_cta_delta, no_cta_click_delta,
    bookmarked_delta, pinned_delta, pitch_requested_delta, pitched_delta,
    inquiry_bought_delta, inquiry_talking_delta, inquiry_not_yet_delta,
    polled_delta, shared_delta, updated_at
  ) VALUES (
    p_advertiser_id, v_shard, v_clear_epoch,
    v_d_total, v_d_viewed, v_d_clicked, v_d_no_cta,
    v_d_bm, v_d_pin, v_d_preq, v_d_pitched,
    v_d_bought, v_d_talking, v_d_not_yet,
    v_d_polled, v_d_shared, timezone('utc'::text, now())
  )
  ON CONFLICT (advertiser_id, shard_id) DO UPDATE SET
    clear_epoch = EXCLUDED.clear_epoch,
    total_delta = CASE
      WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.total_delta
      ELSE public.advertiser_audience_stats_shards.total_delta + EXCLUDED.total_delta
    END,
    viewed_delta = CASE
      WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.viewed_delta
      ELSE public.advertiser_audience_stats_shards.viewed_delta + EXCLUDED.viewed_delta
    END,
    clicked_cta_delta = CASE
      WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.clicked_cta_delta
      ELSE public.advertiser_audience_stats_shards.clicked_cta_delta + EXCLUDED.clicked_cta_delta
    END,
    no_cta_click_delta = CASE
      WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.no_cta_click_delta
      ELSE public.advertiser_audience_stats_shards.no_cta_click_delta + EXCLUDED.no_cta_click_delta
    END,
    bookmarked_delta = CASE
      WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.bookmarked_delta
      ELSE public.advertiser_audience_stats_shards.bookmarked_delta + EXCLUDED.bookmarked_delta
    END,
    pinned_delta = CASE
      WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.pinned_delta
      ELSE public.advertiser_audience_stats_shards.pinned_delta + EXCLUDED.pinned_delta
    END,
    pitch_requested_delta = CASE
      WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.pitch_requested_delta
      ELSE public.advertiser_audience_stats_shards.pitch_requested_delta + EXCLUDED.pitch_requested_delta
    END,
    pitched_delta = CASE
      WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.pitched_delta
      ELSE public.advertiser_audience_stats_shards.pitched_delta + EXCLUDED.pitched_delta
    END,
    inquiry_bought_delta = CASE
      WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.inquiry_bought_delta
      ELSE public.advertiser_audience_stats_shards.inquiry_bought_delta + EXCLUDED.inquiry_bought_delta
    END,
    inquiry_talking_delta = CASE
      WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.inquiry_talking_delta
      ELSE public.advertiser_audience_stats_shards.inquiry_talking_delta + EXCLUDED.inquiry_talking_delta
    END,
    inquiry_not_yet_delta = CASE
      WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.inquiry_not_yet_delta
      ELSE public.advertiser_audience_stats_shards.inquiry_not_yet_delta + EXCLUDED.inquiry_not_yet_delta
    END,
    polled_delta = CASE
      WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.polled_delta
      ELSE public.advertiser_audience_stats_shards.polled_delta + EXCLUDED.polled_delta
    END,
    shared_delta = CASE
      WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.shared_delta
      ELSE public.advertiser_audience_stats_shards.shared_delta + EXCLUDED.shared_delta
    END,
    updated_at = timezone('utc'::text, now())
  WHERE public.advertiser_audience_stats_shards.clear_epoch <= EXCLUDED.clear_epoch;
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. Update O(1) Summary RPC (masks counts to 0 while hidden_until_completion)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_advertiser_audience_summary(
  p_advertiser_id UUID
)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '2000ms'
AS $$
  WITH base AS (
    SELECT * FROM public.advertiser_audience_stats WHERE advertiser_id = p_advertiser_id
  ),
  deltas AS (
    SELECT
      COALESCE(SUM(total_delta), 0)::BIGINT AS total_delta,
      COALESCE(SUM(viewed_delta), 0)::BIGINT AS viewed_delta,
      COALESCE(SUM(clicked_cta_delta), 0)::BIGINT AS clicked_cta_delta,
      COALESCE(SUM(no_cta_click_delta), 0)::BIGINT AS no_cta_click_delta,
      COALESCE(SUM(bookmarked_delta), 0)::BIGINT AS bookmarked_delta,
      COALESCE(SUM(pinned_delta), 0)::BIGINT AS pinned_delta,
      COALESCE(SUM(pitch_requested_delta), 0)::BIGINT AS pitch_requested_delta,
      COALESCE(SUM(pitched_delta), 0)::BIGINT AS pitched_delta,
      COALESCE(SUM(inquiry_bought_delta), 0)::BIGINT AS inquiry_bought_delta,
      COALESCE(SUM(inquiry_talking_delta), 0)::BIGINT AS inquiry_talking_delta,
      COALESCE(SUM(inquiry_not_yet_delta), 0)::BIGINT AS inquiry_not_yet_delta,
      COALESCE(SUM(polled_delta), 0)::BIGINT AS polled_delta,
      COALESCE(SUM(shared_delta), 0)::BIGINT AS shared_delta
    FROM public.advertiser_audience_stats_shards s
    WHERE s.advertiser_id = p_advertiser_id
      AND s.clear_epoch >= COALESCE((SELECT clear_epoch FROM base), 0)
  ),
  raw_totals AS (
    SELECT
      GREATEST(0, COALESCE((SELECT total_count FROM base), 0) + (SELECT total_delta FROM deltas)) AS total_c,
      GREATEST(0, COALESCE((SELECT viewed_count FROM base), 0) + (SELECT viewed_delta FROM deltas)) AS viewed_c,
      GREATEST(0, COALESCE((SELECT clicked_cta_count FROM base), 0) + (SELECT clicked_cta_delta FROM deltas)) AS clicked_c,
      GREATEST(0, COALESCE((SELECT no_cta_click_count FROM base), 0) + (SELECT no_cta_click_delta FROM deltas)) AS no_cta_c,
      GREATEST(0, COALESCE((SELECT bookmarked_count FROM base), 0) + (SELECT bookmarked_delta FROM deltas)) AS bm_c,
      GREATEST(0, COALESCE((SELECT pinned_count FROM base), 0) + (SELECT pinned_delta FROM deltas)) AS pin_c,
      GREATEST(0, COALESCE((SELECT pitch_requested_count FROM base), 0) + (SELECT pitch_requested_delta FROM deltas)) AS preq_c,
      GREATEST(0, COALESCE((SELECT pitched_count FROM base), 0) + (SELECT pitched_delta FROM deltas)) AS pitched_c,
      GREATEST(0, COALESCE((SELECT inquiry_bought_count FROM base), 0) + (SELECT inquiry_bought_delta FROM deltas)) AS bought_c,
      GREATEST(0, COALESCE((SELECT inquiry_talking_count FROM base), 0) + (SELECT inquiry_talking_delta FROM deltas)) AS talking_c,
      GREATEST(0, COALESCE((SELECT inquiry_not_yet_count FROM base), 0) + (SELECT inquiry_not_yet_delta FROM deltas)) AS not_yet_c,
      GREATEST(0, COALESCE((SELECT polled_count FROM base), 0) + (SELECT polled_delta FROM deltas)) AS polled_c,
      GREATEST(0, COALESCE((SELECT shared_count FROM base), 0) + (SELECT shared_delta FROM deltas)) AS shared_c,
      COALESCE((SELECT hidden_until_completion FROM base), TRUE) AS is_hidden_flag,
      COALESCE((SELECT has_completed_ad FROM base), FALSE) AS has_done_ad,
      (SELECT cleared_at FROM base) AS cleared_at_ts,
      COALESCE((SELECT audience_version FROM base), 1) AS aud_ver
  )
  SELECT jsonb_build_object(
    'totalCount', CASE WHEN is_hidden_flag THEN 0 ELSE total_c END,
    'viewedCount', CASE WHEN is_hidden_flag THEN 0 ELSE viewed_c END,
    'clickedCtaCount', CASE WHEN is_hidden_flag THEN 0 ELSE clicked_c END,
    'noCtaClickCount', CASE WHEN is_hidden_flag THEN 0 ELSE no_cta_c END,
    'bookmarkedCount', CASE WHEN is_hidden_flag THEN 0 ELSE bm_c END,
    'pinnedCount', CASE WHEN is_hidden_flag THEN 0 ELSE pin_c END,
    'pitchRequestedCount', CASE WHEN is_hidden_flag THEN 0 ELSE preq_c END,
    'pitchedCount', CASE WHEN is_hidden_flag THEN 0 ELSE pitched_c END,
    'inquiryBoughtCount', CASE WHEN is_hidden_flag THEN 0 ELSE bought_c END,
    'inquiryTalkingCount', CASE WHEN is_hidden_flag THEN 0 ELSE talking_c END,
    'inquiryNotYetCount', CASE WHEN is_hidden_flag THEN 0 ELSE not_yet_c END,
    'polledCount', CASE WHEN is_hidden_flag THEN 0 ELSE polled_c END,
    'sharedCount', CASE WHEN is_hidden_flag THEN 0 ELSE shared_c END,
    'hidden', (is_hidden_flag OR total_c <= 0),
    'hasCompletedAd', has_done_ad,
    'clearedAt', cleared_at_ts,
    'audienceVersion', aud_ver
  )
  FROM raw_totals;
$$;

-- ------------------------------------------------------------------------------
-- 6. Update bounded count RPC to honor hidden & cleared_at
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_advertiser_audience_count(
  p_advertiser_id UUID,
  p_include_mask INT DEFAULT 0,
  p_any_mask INT DEFAULT 0,
  p_exclude_mask INT DEFAULT 0,
  p_cta_mask INT DEFAULT 0,
  p_category_mask INT DEFAULT 0,
  p_recency_days INT DEFAULT NULL,
  p_min_views INT DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '2000ms'
AS $$
DECLARE
  v_inc INT := GREATEST(0, COALESCE(p_include_mask, 0)) & 2047;
  v_any INT := GREATEST(0, COALESCE(p_any_mask, 0)) & 2047;
  v_exc INT := (GREATEST(0, COALESCE(p_exclude_mask, 0)) & 2047) & (~v_inc);
  v_cta INT := GREATEST(0, COALESCE(p_cta_mask, 0)) & 2047;
  v_cat INT := GREATEST(0, COALESCE(p_category_mask, 0)) & 63;
  v_recency INT := CASE WHEN p_recency_days IS NOT NULL AND p_recency_days > 0 THEN LEAST(p_recency_days, 365) ELSE NULL END;
  v_min_views INT := GREATEST(1, LEAST(COALESCE(p_min_views, 1), 1000));
  v_scan_cap CONSTANT INT := 250000;
  v_summary JSONB;
  v_fast BIGINT;
  v_cleared_at TIMESTAMPTZ := NULL;
  v_is_hidden BOOLEAN := TRUE;
  v_aud_ver BIGINT := 1;
  v_cutoff TIMESTAMPTZ;
  v_scanned BIGINT := 0;
  v_count BIGINT := 0;
  v_use_engaged_idx BOOLEAN := FALSE;
BEGIN
  IF p_advertiser_id IS NULL THEN
    RETURN jsonb_build_object('count', 0, 'isEstimate', false, 'capped', false, 'audienceVersion', 1);
  END IF;

  SELECT st.cleared_at, COALESCE(st.hidden_until_completion, TRUE), COALESCE(st.audience_version, 1)
    INTO v_cleared_at, v_is_hidden, v_aud_ver
  FROM public.advertiser_audience_stats st
  WHERE st.advertiser_id = p_advertiser_id;
  v_aud_ver := COALESCE(v_aud_ver, 1);

  IF NOT FOUND OR v_is_hidden THEN
    RETURN jsonb_build_object('count', 0, 'isEstimate', false, 'capped', false, 'audienceVersion', v_aud_ver);
  END IF;

  IF v_cta = 0 AND v_cat = 0 AND v_recency IS NULL AND v_min_views <= 1 AND v_any = 0 THEN
    v_summary := public.get_advertiser_audience_summary(p_advertiser_id);
    IF v_inc = 0 AND v_exc = 0 THEN
      v_fast := COALESCE((v_summary->>'totalCount')::BIGINT, 0);
    ELSIF v_inc = 1 AND v_exc = 2 THEN
      v_fast := COALESCE((v_summary->>'noCtaClickCount')::BIGINT, 0);
    ELSIF v_exc = 0 THEN
      v_fast := CASE v_inc
        WHEN 1 THEN (v_summary->>'viewedCount')::BIGINT
        WHEN 2 THEN (v_summary->>'clickedCtaCount')::BIGINT
        WHEN 4 THEN (v_summary->>'bookmarkedCount')::BIGINT
        WHEN 8 THEN (v_summary->>'pinnedCount')::BIGINT
        WHEN 16 THEN (v_summary->>'pitchRequestedCount')::BIGINT
        WHEN 32 THEN (v_summary->>'pitchedCount')::BIGINT
        WHEN 64 THEN (v_summary->>'inquiryBoughtCount')::BIGINT
        WHEN 128 THEN (v_summary->>'inquiryTalkingCount')::BIGINT
        WHEN 256 THEN (v_summary->>'inquiryNotYetCount')::BIGINT
        WHEN 512 THEN (v_summary->>'polledCount')::BIGINT
        WHEN 1024 THEN (v_summary->>'sharedCount')::BIGINT
        ELSE NULL
      END;
    END IF;
    IF v_fast IS NOT NULL THEN
      RETURN jsonb_build_object('count', GREATEST(0, v_fast), 'isEstimate', false, 'capped', false, 'audienceVersion', v_aud_ver);
    END IF;
  END IF;

  v_cutoff := CASE WHEN v_recency IS NOT NULL THEN timezone('utc'::text, now()) - make_interval(days => v_recency) ELSE NULL END;
  v_use_engaged_idx := ((v_inc & 2046) <> 0) OR (v_any > 0 AND (v_any & 1) = 0) OR (v_cta <> 0);

  IF v_use_engaged_idx THEN
    WITH scanned AS MATERIALIZED (
      SELECT a.flags, a.cta_mask, a.category_mask, a.view_count
      FROM public.advertiser_audience a
      WHERE a.advertiser_id = p_advertiser_id
        AND (a.flags::INT & 2046) <> 0
        AND (v_cleared_at IS NULL OR (a.last_engaged_at > v_cleared_at AND a.last_seen_at > v_cleared_at))
        AND (v_cutoff IS NULL OR a.last_engaged_at >= v_cutoff)
      ORDER BY a.last_engaged_at DESC
      LIMIT (v_scan_cap + 1)
    )
    SELECT
      COUNT(*)::BIGINT,
      COUNT(*) FILTER (
        WHERE (flags::INT & v_inc) = v_inc
          AND (v_any = 0 OR (flags::INT & v_any) <> 0)
          AND (v_exc = 0 OR (flags::INT & v_exc) = 0)
          AND (v_cta = 0 OR (cta_mask::INT & v_cta) <> 0)
          AND (v_cat = 0 OR (category_mask::INT & v_cat) <> 0)
          AND view_count >= CASE WHEN v_min_views > 1 THEN v_min_views ELSE 0 END
      )::BIGINT
    INTO v_scanned, v_count
    FROM scanned;
  ELSE
    WITH scanned AS MATERIALIZED (
      SELECT a.flags, a.cta_mask, a.category_mask, a.view_count
      FROM public.advertiser_audience a
      WHERE a.advertiser_id = p_advertiser_id
        AND (v_cleared_at IS NULL OR a.last_seen_at > v_cleared_at)
        AND (v_cutoff IS NULL OR a.last_seen_at >= v_cutoff)
      ORDER BY a.last_seen_at DESC
      LIMIT (v_scan_cap + 1)
    )
    SELECT
      COUNT(*)::BIGINT,
      COUNT(*) FILTER (
        WHERE (flags::INT & v_inc) = v_inc
          AND (v_any = 0 OR (flags::INT & v_any) <> 0)
          AND (v_exc = 0 OR (flags::INT & v_exc) = 0)
          AND (v_cta = 0 OR (cta_mask::INT & v_cta) <> 0)
          AND (v_cat = 0 OR (category_mask::INT & v_cat) <> 0)
          AND view_count >= CASE WHEN v_min_views > 1 THEN v_min_views ELSE 0 END
      )::BIGINT
    INTO v_scanned, v_count
    FROM scanned;
  END IF;

  IF v_scanned > v_scan_cap THEN
    RETURN jsonb_build_object(
      'count', GREATEST(0, LEAST(v_count, v_scan_cap)),
      'isEstimate', true,
      'capped', true,
      'audienceVersion', v_aud_ver
    );
  END IF;
  RETURN jsonb_build_object('count', GREATEST(0, v_count), 'isEstimate', false, 'capped', false, 'audienceVersion', v_aud_ver);
END;
$$;

-- ------------------------------------------------------------------------------
-- 7. Feed Reverse Lookup respects cleared_at (zero pre-clear ghost matches)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.match_viewer_saved_audiences(
  p_viewer_id UUID,
  p_advertiser_ids UUID[]
)
RETURNS TABLE (
  advertiser_id UUID,
  flags SMALLINT,
  cta_mask SMALLINT,
  category_mask SMALLINT,
  view_count INTEGER,
  last_seen_at TIMESTAMPTZ,
  last_engaged_at TIMESTAMPTZ,
  first_seen_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '1500ms'
AS $$
  WITH target_adv AS (
    SELECT DISTINCT u.adv_id AS advertiser_id
    FROM unnest(COALESCE(p_advertiser_ids, '{}'::UUID[])) AS u(adv_id)
    WHERE u.adv_id IS NOT NULL
    LIMIT 200
  )
  SELECT a.advertiser_id, a.flags, a.cta_mask, a.category_mask, a.view_count, a.last_seen_at, a.last_engaged_at, a.first_seen_at
  FROM public.advertiser_audience a
  JOIN target_adv t ON t.advertiser_id = a.advertiser_id
  LEFT JOIN public.advertiser_audience_stats st ON st.advertiser_id = a.advertiser_id
  WHERE a.viewer_id = p_viewer_id
    AND (st.cleared_at IS NULL OR a.last_seen_at > st.cleared_at);
$$;

-- ------------------------------------------------------------------------------
-- 8. Update flush_advertiser_audience_stats_shards_batch to drop stale pre-clear
--    deltas via clear_epoch and default new stats rows to hidden_until_completion
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.flush_advertiser_audience_stats_shards_batch(
  p_max_advertisers INT DEFAULT 500
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_max INT := GREATEST(1, LEAST(COALESCE(p_max_advertisers, 500), 2000));
  v_adv_ids UUID[];
  v_ad_ids UUID[];
  v_drained_adv_rows INT := 0;
  v_flushed_adv INT := 0;
  v_flushed_ads INT := 0;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('saved_aud_stats_flush', 0)) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BUSY',
      'error', 'Saved audience shard flush already running.'
    );
  END IF;

  -- 1. Drain advertiser_audience_stats_shards -> advertiser_audience_stats
  SELECT array_agg(picked.advertiser_id ORDER BY picked.advertiser_id ASC)
    INTO v_adv_ids
  FROM (
    SELECT DISTINCT s.advertiser_id
    FROM public.advertiser_audience_stats_shards s
    ORDER BY s.advertiser_id ASC
    LIMIT v_max
  ) picked;

  IF v_adv_ids IS NOT NULL AND array_length(v_adv_ids, 1) IS NOT NULL THEN
    -- Ensure placeholder stats rows exist BEFORE taking any shard locks so flush and
    -- clear_advertiser_audience strictly follow canonical stats -> shards order (no AB/BA deadlock).
    INSERT INTO public.advertiser_audience_stats (
      advertiser_id,
      hidden_until_completion,
      has_completed_ad,
      audience_version,
      clear_epoch,
      updated_at
    )
    SELECT u.adv_id, TRUE, FALSE, 1, 0, timezone('utc'::text, now())
    FROM unnest(v_adv_ids) AS u(adv_id)
    ORDER BY u.adv_id ASC
    ON CONFLICT (advertiser_id) DO NOTHING;

    PERFORM st.advertiser_id
    FROM public.advertiser_audience_stats st
    WHERE st.advertiser_id = ANY(v_adv_ids)
    ORDER BY st.advertiser_id ASC
    FOR UPDATE OF st;

    PERFORM s.advertiser_id
    FROM public.advertiser_audience_stats_shards s
    WHERE s.advertiser_id = ANY(v_adv_ids)
    ORDER BY s.advertiser_id ASC, s.shard_id ASC
    FOR UPDATE OF s;

    WITH drained AS (
      DELETE FROM public.advertiser_audience_stats_shards s
      WHERE s.advertiser_id = ANY(v_adv_ids)
      RETURNING *
    ),
    agg AS (
      SELECT
        d.advertiser_id,
        MAX(d.clear_epoch)::BIGINT AS max_epoch,
        COALESCE(SUM(d.total_delta), 0)::BIGINT AS total_d,
        COALESCE(SUM(d.viewed_delta), 0)::BIGINT AS viewed_d,
        COALESCE(SUM(d.clicked_cta_delta), 0)::BIGINT AS clicked_d,
        COALESCE(SUM(d.no_cta_click_delta), 0)::BIGINT AS no_cta_d,
        COALESCE(SUM(d.bookmarked_delta), 0)::BIGINT AS bm_d,
        COALESCE(SUM(d.pinned_delta), 0)::BIGINT AS pin_d,
        COALESCE(SUM(d.pitch_requested_delta), 0)::BIGINT AS preq_d,
        COALESCE(SUM(d.pitched_delta), 0)::BIGINT AS pitched_d,
        COALESCE(SUM(d.inquiry_bought_delta), 0)::BIGINT AS bought_d,
        COALESCE(SUM(d.inquiry_talking_delta), 0)::BIGINT AS talking_d,
        COALESCE(SUM(d.inquiry_not_yet_delta), 0)::BIGINT AS not_yet_d,
        COALESCE(SUM(d.polled_delta), 0)::BIGINT AS polled_d,
        COALESCE(SUM(d.shared_delta), 0)::BIGINT AS shared_d
      FROM drained d
      LEFT JOIN public.advertiser_audience_stats st ON st.advertiser_id = d.advertiser_id
      WHERE d.clear_epoch >= COALESCE(st.clear_epoch, 0)
      GROUP BY d.advertiser_id
    ),
    updated AS (
      UPDATE public.advertiser_audience_stats st
      SET
        total_count = GREATEST(0, st.total_count + agg.total_d),
        viewed_count = GREATEST(0, st.viewed_count + agg.viewed_d),
        clicked_cta_count = GREATEST(0, st.clicked_cta_count + agg.clicked_d),
        no_cta_click_count = GREATEST(0, st.no_cta_click_count + agg.no_cta_d),
        bookmarked_count = GREATEST(0, st.bookmarked_count + agg.bm_d),
        pinned_count = GREATEST(0, st.pinned_count + agg.pin_d),
        pitch_requested_count = GREATEST(0, st.pitch_requested_count + agg.preq_d),
        pitched_count = GREATEST(0, st.pitched_count + agg.pitched_d),
        inquiry_bought_count = GREATEST(0, st.inquiry_bought_count + agg.bought_d),
        inquiry_talking_count = GREATEST(0, st.inquiry_talking_count + agg.talking_d),
        inquiry_not_yet_count = GREATEST(0, st.inquiry_not_yet_count + agg.not_yet_d),
        polled_count = GREATEST(0, st.polled_count + agg.polled_d),
        shared_count = GREATEST(0, st.shared_count + agg.shared_d),
        updated_at = timezone('utc'::text, now())
      FROM agg
      WHERE st.advertiser_id = agg.advertiser_id
      RETURNING st.advertiser_id
    ),
    inserted AS (
      INSERT INTO public.advertiser_audience_stats (
        advertiser_id, total_count, viewed_count, clicked_cta_count, no_cta_click_count,
        bookmarked_count, pinned_count, pitch_requested_count, pitched_count,
        inquiry_bought_count, inquiry_talking_count, inquiry_not_yet_count,
        polled_count, shared_count,
        hidden_until_completion, has_completed_ad, audience_version, clear_epoch,
        updated_at
      )
      SELECT
        agg.advertiser_id,
        GREATEST(0, agg.total_d), GREATEST(0, agg.viewed_d), GREATEST(0, agg.clicked_d), GREATEST(0, agg.no_cta_d),
        GREATEST(0, agg.bm_d), GREATEST(0, agg.pin_d), GREATEST(0, agg.preq_d), GREATEST(0, agg.pitched_d),
        GREATEST(0, agg.bought_d), GREATEST(0, agg.talking_d), GREATEST(0, agg.not_yet_d),
        GREATEST(0, agg.polled_d), GREATEST(0, agg.shared_d),
        TRUE, FALSE, 1, agg.max_epoch,
        timezone('utc'::text, now())
      FROM agg
      WHERE NOT EXISTS (SELECT 1 FROM updated u WHERE u.advertiser_id = agg.advertiser_id)
      ON CONFLICT (advertiser_id) DO NOTHING
      RETURNING advertiser_id
    )
    SELECT
      (SELECT COUNT(*)::INT FROM drained),
      ((SELECT COUNT(*)::INT FROM updated) + (SELECT COUNT(*)::INT FROM inserted))
    INTO v_drained_adv_rows, v_flushed_adv;
  END IF;

  -- 2. Drain ad_saved_audience_shards -> addsactive / completed_ads
  SELECT array_agg(picked.ad_id ORDER BY picked.ad_id ASC)
    INTO v_ad_ids
  FROM (
    SELECT DISTINCT s.ad_id
    FROM public.ad_saved_audience_shards s
    ORDER BY s.ad_id ASC
    LIMIT v_max
  ) picked;

  IF v_ad_ids IS NOT NULL AND array_length(v_ad_ids, 1) IS NOT NULL THEN
    IF to_regclass('public.addsactive') IS NOT NULL THEN
      PERFORM a.id FROM public.addsactive a WHERE a.id = ANY(v_ad_ids) ORDER BY a.id ASC FOR UPDATE OF a;
    END IF;
    IF to_regclass('public.completed_ads') IS NOT NULL THEN
      PERFORM ca.id FROM public.completed_ads ca WHERE ca.id = ANY(v_ad_ids) ORDER BY ca.id ASC FOR UPDATE OF ca;
    END IF;
    PERFORM s.ad_id FROM public.ad_saved_audience_shards s WHERE s.ad_id = ANY(v_ad_ids) ORDER BY s.ad_id ASC, s.shard_id ASC FOR UPDATE OF s;

    WITH drained_ads AS (
      DELETE FROM public.ad_saved_audience_shards s
      WHERE s.ad_id = ANY(v_ad_ids)
      RETURNING s.ad_id, s.enrolled_delta
    ),
    agg_ads AS (
      SELECT ad_id, COALESCE(SUM(enrolled_delta), 0)::INT AS d
      FROM drained_ads
      GROUP BY ad_id
    ),
    upd_active AS (
      UPDATE public.addsactive a
      SET saved_audience_enrolled = GREATEST(0, COALESCE(a.saved_audience_enrolled, 0) + agg_ads.d)
      FROM agg_ads
      WHERE a.id = agg_ads.ad_id
      RETURNING a.id
    ),
    upd_completed AS (
      UPDATE public.completed_ads ca
      SET saved_audience_enrolled = GREATEST(0, COALESCE(ca.saved_audience_enrolled, 0) + agg_ads.d)
      FROM agg_ads
      WHERE ca.id = agg_ads.ad_id
        AND NOT EXISTS (SELECT 1 FROM upd_active ua WHERE ua.id = agg_ads.ad_id)
      RETURNING ca.id
    )
    SELECT ((SELECT COUNT(*)::INT FROM upd_active) + (SELECT COUNT(*)::INT FROM upd_completed))
      INTO v_flushed_ads;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'flushed_advertisers', COALESCE(v_flushed_adv, 0),
    'drained_adv_rows', COALESCE(v_drained_adv_rows, 0),
    'flushed_ads', COALESCE(v_flushed_ads, 0)
  );
EXCEPTION
  WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BUSY',
      'error', 'Saved audience shard flush deferred due to lock contention.'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.flush_advertiser_audience_stats_shards_batch(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flush_advertiser_audience_stats_shards_batch(INT) TO service_role;

-- ------------------------------------------------------------------------------
-- 9. Impression trigger skips pre-clear rows when evaluating custom-cap enrollment
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_saved_aud_from_impression()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_viewer_id UUID := NEW.user_id;
  v_delta INT;
  v_owner RECORD;
  v_cat SMALLINT;
  v_existing_row public.advertiser_audience%ROWTYPE;
  v_should_enroll BOOLEAN := FALSE;
BEGIN
  v_delta := CASE
    WHEN TG_OP = 'INSERT' THEN GREATEST(0, COALESCE(NEW.view_count, 1))
    ELSE GREATEST(0, COALESCE(NEW.view_count, 0) - COALESCE(OLD.view_count, 0))
  END;
  IF v_delta <= 0 THEN
    RETURN NEW;
  END IF;

  IF v_viewer_id IS NULL AND COALESCE(trim(NEW.user_email), '') <> '' THEN
    SELECT u.id INTO v_viewer_id
    FROM public.users u
    WHERE u.email IS NOT NULL AND u.email <> '' AND lower(u.email) = lower(trim(NEW.user_email))
    LIMIT 1;
  END IF;
  IF v_viewer_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_owner FROM public.resolve_ad_owner_info(NEW.ad_id) LIMIT 1;
  IF v_owner.advertiser_id IS NULL OR v_owner.advertiser_id = v_viewer_id THEN
    RETURN NEW;
  END IF;

  -- Evaluate enrollment eligibility against PRIOR post-clear audience state before mutating it,
  -- then write ad_saved_audience_shards AFTER apply_advertiser_audience_event so lock order
  -- matches flush_advertiser_audience_stats_shards_batch (stats_shards -> ad_saved_audience_shards).
  IF (TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND COALESCE(OLD.view_count, 0) = 0))
     AND v_owner.retarget_spec IS NOT NULL
     AND COALESCE(v_owner.retarget_spec->>'mode', '') = 'custom' THEN
    SELECT a.* INTO v_existing_row
    FROM public.advertiser_audience a
    LEFT JOIN public.advertiser_audience_stats st ON st.advertiser_id = a.advertiser_id
    WHERE a.advertiser_id = v_owner.advertiser_id
      AND a.viewer_id = v_viewer_id
      AND (st.cleared_at IS NULL OR a.last_seen_at > st.cleared_at)
    LIMIT 1;
    IF FOUND AND public.paayh_saved_audience_row_matches(
      v_owner.retarget_spec,
      v_existing_row.flags,
      v_existing_row.cta_mask,
      v_existing_row.category_mask,
      v_existing_row.view_count,
      v_existing_row.last_seen_at,
      v_existing_row.last_engaged_at,
      v_existing_row.first_seen_at,
      v_owner.created_at
    ) THEN
      v_should_enroll := TRUE;
    END IF;
  END IF;

  v_cat := public.paayh_ad_category_bit(v_owner.ad_type);
  PERFORM public.apply_advertiser_audience_event(
    v_owner.advertiser_id,
    v_viewer_id,
    1::SMALLINT,
    0::SMALLINT,
    0::SMALLINT,
    v_cat,
    v_delta,
    COALESCE(NEW.last_viewed_at, timezone('utc'::text, now())),
    FALSE
  );

  IF v_should_enroll THEN
    INSERT INTO public.ad_saved_audience_shards (ad_id, shard_id, enrolled_delta, updated_at)
    VALUES (NEW.ad_id, (hashtextextended(v_viewer_id::TEXT, 0) & 15)::SMALLINT, 1, timezone('utc'::text, now()))
    ON CONFLICT (ad_id, shard_id) DO UPDATE SET
      enrolled_delta = public.ad_saved_audience_shards.enrolled_delta + 1,
      updated_at = timezone('utc'::text, now());
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_saved_aud_from_impression() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------------------------
-- 10. GDPR cleanup skips negative deltas for pre-clear rows & stamps clear_epoch
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_advertiser_audience_for_user(
  p_user_id UUID,
  p_batch_limit INT DEFAULT 5000
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_limit INT := GREATEST(1, LEAST(COALESCE(p_batch_limit, 5000), 20000));
  v_deleted_viewer INT := 0;
  v_deleted_adv INT := 0;
  v_has_more BOOLEAN := FALSE;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN jsonb_build_object('deletedViewer', 0, 'deletedAdvertiser', 0, 'hasMore', false);
  END IF;

  WITH target_v AS (
    SELECT ctid FROM public.advertiser_audience WHERE viewer_id = p_user_id LIMIT v_limit
  ),
  del_v AS (
    DELETE FROM public.advertiser_audience a USING target_v t
    WHERE a.ctid = t.ctid
    RETURNING a.advertiser_id, a.flags, a.last_seen_at
  ),
  dec_agg AS (
    SELECT
      d.advertiser_id,
      COALESCE(MAX(st.clear_epoch), 0)::BIGINT AS clear_epoch,
      COUNT(*)::INT AS total_c,
      SUM(((d.flags::INT & 1) <> 0)::INT)::INT AS viewed_c,
      SUM(((d.flags::INT & 2) <> 0)::INT)::INT AS clicked_c,
      SUM((((d.flags::INT & 1) <> 0) AND ((d.flags::INT & 2) = 0))::INT)::INT AS no_cta_c,
      SUM(((d.flags::INT & 4) <> 0)::INT)::INT AS bm_c,
      SUM(((d.flags::INT & 8) <> 0)::INT)::INT AS pin_c,
      SUM(((d.flags::INT & 16) <> 0)::INT)::INT AS preq_c,
      SUM(((d.flags::INT & 32) <> 0)::INT)::INT AS pitched_c,
      SUM(((d.flags::INT & 64) <> 0)::INT)::INT AS bought_c,
      SUM(((d.flags::INT & 128) <> 0)::INT)::INT AS talking_c,
      SUM(((d.flags::INT & 256) <> 0)::INT)::INT AS not_yet_c,
      SUM(((d.flags::INT & 512) <> 0)::INT)::INT AS polled_c,
      SUM(((d.flags::INT & 1024) <> 0)::INT)::INT AS shared_c
    FROM del_v d
    LEFT JOIN public.advertiser_audience_stats st ON st.advertiser_id = d.advertiser_id
    WHERE st.cleared_at IS NULL OR d.last_seen_at > st.cleared_at
    GROUP BY d.advertiser_id
  ),
  emit_dec AS (
    INSERT INTO public.advertiser_audience_stats_shards (
      advertiser_id, shard_id, clear_epoch,
      total_delta, viewed_delta, clicked_cta_delta, no_cta_click_delta,
      bookmarked_delta, pinned_delta, pitch_requested_delta, pitched_delta,
      inquiry_bought_delta, inquiry_talking_delta, inquiry_not_yet_delta,
      polled_delta, shared_delta, updated_at
    )
    SELECT
      da.advertiser_id,
      (hashtextextended(p_user_id::TEXT, 0) & 15)::SMALLINT,
      da.clear_epoch,
      -da.total_c, -da.viewed_c, -da.clicked_c, -da.no_cta_c,
      -da.bm_c, -da.pin_c, -da.preq_c, -da.pitched_c,
      -da.bought_c, -da.talking_c, -da.not_yet_c,
      -da.polled_c, -da.shared_c, timezone('utc'::text, now())
    FROM dec_agg da
    ON CONFLICT (advertiser_id, shard_id) DO UPDATE SET
      clear_epoch = EXCLUDED.clear_epoch,
      total_delta = CASE
        WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.total_delta
        ELSE public.advertiser_audience_stats_shards.total_delta + EXCLUDED.total_delta
      END,
      viewed_delta = CASE
        WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.viewed_delta
        ELSE public.advertiser_audience_stats_shards.viewed_delta + EXCLUDED.viewed_delta
      END,
      clicked_cta_delta = CASE
        WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.clicked_cta_delta
        ELSE public.advertiser_audience_stats_shards.clicked_cta_delta + EXCLUDED.clicked_cta_delta
      END,
      no_cta_click_delta = CASE
        WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.no_cta_click_delta
        ELSE public.advertiser_audience_stats_shards.no_cta_click_delta + EXCLUDED.no_cta_click_delta
      END,
      bookmarked_delta = CASE
        WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.bookmarked_delta
        ELSE public.advertiser_audience_stats_shards.bookmarked_delta + EXCLUDED.bookmarked_delta
      END,
      pinned_delta = CASE
        WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.pinned_delta
        ELSE public.advertiser_audience_stats_shards.pinned_delta + EXCLUDED.pinned_delta
      END,
      pitch_requested_delta = CASE
        WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.pitch_requested_delta
        ELSE public.advertiser_audience_stats_shards.pitch_requested_delta + EXCLUDED.pitch_requested_delta
      END,
      pitched_delta = CASE
        WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.pitched_delta
        ELSE public.advertiser_audience_stats_shards.pitched_delta + EXCLUDED.pitched_delta
      END,
      inquiry_bought_delta = CASE
        WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.inquiry_bought_delta
        ELSE public.advertiser_audience_stats_shards.inquiry_bought_delta + EXCLUDED.inquiry_bought_delta
      END,
      inquiry_talking_delta = CASE
        WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.inquiry_talking_delta
        ELSE public.advertiser_audience_stats_shards.inquiry_talking_delta + EXCLUDED.inquiry_talking_delta
      END,
      inquiry_not_yet_delta = CASE
        WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.inquiry_not_yet_delta
        ELSE public.advertiser_audience_stats_shards.inquiry_not_yet_delta + EXCLUDED.inquiry_not_yet_delta
      END,
      polled_delta = CASE
        WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.polled_delta
        ELSE public.advertiser_audience_stats_shards.polled_delta + EXCLUDED.polled_delta
      END,
      shared_delta = CASE
        WHEN public.advertiser_audience_stats_shards.clear_epoch < EXCLUDED.clear_epoch THEN EXCLUDED.shared_delta
        ELSE public.advertiser_audience_stats_shards.shared_delta + EXCLUDED.shared_delta
      END,
      updated_at = timezone('utc'::text, now())
    WHERE public.advertiser_audience_stats_shards.clear_epoch <= EXCLUDED.clear_epoch
    RETURNING 1
  )
  SELECT COALESCE((SELECT COUNT(*)::INT FROM del_v), 0)::INT
    INTO v_deleted_viewer
  FROM (SELECT COUNT(*) FROM emit_dec) _exec_dec;

  WITH target_a AS (
    SELECT ctid FROM public.advertiser_audience WHERE advertiser_id = p_user_id LIMIT v_limit
  ),
  del_a AS (
    DELETE FROM public.advertiser_audience a USING target_a t WHERE a.ctid = t.ctid RETURNING 1
  )
  SELECT COUNT(*)::INT INTO v_deleted_adv FROM del_a;

  v_has_more :=
    EXISTS(SELECT 1 FROM public.advertiser_audience WHERE viewer_id = p_user_id LIMIT 1)
    OR EXISTS(SELECT 1 FROM public.advertiser_audience WHERE advertiser_id = p_user_id LIMIT 1);

  IF NOT v_has_more THEN
    DELETE FROM public.advertiser_audience_stats WHERE advertiser_id = p_user_id;
    DELETE FROM public.advertiser_audience_stats_shards WHERE advertiser_id = p_user_id;
  END IF;

  RETURN jsonb_build_object(
    'deletedViewer', v_deleted_viewer,
    'deletedAdvertiser', v_deleted_adv,
    'hasMore', v_has_more
  );
END;
$$;

REVOKE ALL ON FUNCTION public.delete_advertiser_audience_for_user(UUID, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_advertiser_audience_for_user(UUID, INT) TO service_role;

-- ------------------------------------------------------------------------------
-- 11. Preserve 20261229000300 claim_ad_earning_atomic with cleared_at filter
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_ad_earning_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_expected_rate NUMERIC DEFAULT NULL, -- DEPRECATED & IGNORED (Rec #11): rate is computed authoritatively in SQL
    p_device_id TEXT DEFAULT NULL,
    p_skip_ad_counter BOOLEAN DEFAULT FALSE,
    p_bonus_seconds INT DEFAULT 0,
    p_skip_progress_counter BOOLEAN DEFAULT FALSE -- Rec #15: TRUE when used:feed_progress was already burned for this token
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email_lower TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_user_id UUID;
    v_current_bal NUMERIC(12,2);
    v_current_clicks INT;
    v_attention_score NUMERIC(12,4);
    v_current_tier TEXT;
    v_old_level INT;
    v_monetized_val TEXT;
    v_is_affiliate BOOLEAN;
    v_is_career BOOLEAN;
    v_is_db_admin BOOLEAN := FALSE;
    v_is_admin_role BOOLEAN := FALSE;
    v_is_platform_affiliate BOOLEAN := FALSE;
    v_earner_is_agent BOOLEAN := FALSE;
    v_has_cancelled BOOLEAN;
    v_suspended_until TIMESTAMPTZ;
    v_acct_status TEXT;
    v_is_exempt BOOLEAN := FALSE;
    v_is_monetized BOOLEAN := FALSE;

    -- Read-only agent referral pre-flight (Phase 1 — zero FOR UPDATE on agent row)
    v_ref_id BIGINT := NULL;
    v_agent_email TEXT := NULL;
    v_agent_user_id UUID := NULL;
    v_agent_is_agent BOOLEAN := FALSE;
    v_agent_banned_until TIMESTAMPTZ := NULL;
    v_agent_suspended_until TIMESTAMPTZ := NULL;
    v_agent_acct_status TEXT := 'active';
    v_agent_ad_ban_until TIMESTAMPTZ := NULL;
    v_agent_eligible BOOLEAN := FALSE;
    v_agent_rate NUMERIC(6,4) := 0.0100;
    v_agent_commission NUMERIC(12,2) := 0.00;
    v_agent_shard SMALLINT := 0;
    v_agent_sharded BOOLEAN := FALSE;
    v_comm_tx_ref TEXT := NULL;
    v_comm_meta JSONB := '{}'::jsonb;
    v_agent_comm_kobo BIGINT := 0;

    v_raw_cpi NUMERIC(12,2);
    v_user_freq_cap INT;
    v_impressions_target INT;
    v_impressions_count INT;
    v_ad_completed BOOLEAN;
    v_ad_completed_at TIMESTAMPTZ := NULL;
    v_is_final_seen_completion BOOLEAN := FALSE;
    v_from_completed_ads BOOLEAN := FALSE;
    v_ad_paused BOOLEAN;
    v_ad_is_admin BOOLEAN;
    v_ad_admin_stmt TEXT;
    v_ad_created_at TIMESTAMPTZ;
    v_ad_approved_at TIMESTAMPTZ;
    v_sched_start TIMESTAMPTZ;
    v_sched_end TIMESTAMPTZ;
    v_campaign_days INT;
    v_ad_owner_email TEXT;
    v_ad_mutual_targets TEXT[] := '{}'::TEXT[];
    v_ad_category TEXT;
    v_ad_is_bidded BOOLEAN := FALSE;
    v_ad_poll_options JSONB := NULL;
    v_ad_custom_brand TEXT;
    v_ad_custom_sponsor TEXT;
    v_ad_product_name TEXT;

    v_is_platform BOOLEAN := FALSE;
    v_is_future BOOLEAN := FALSE;
    v_dur_ratio NUMERIC := 0;
    v_imp_ratio NUMERIC := 0;
    v_broadening_stage SMALLINT := 0;
    v_is_rollover BOOLEAN := FALSE;
    v_allow_new_signups BOOLEAN := FALSE;
    v_allow_smart_broadening BOOLEAN := TRUE;
    v_broadening_ctrl_updated_at TIMESTAMPTZ := NULL;
    v_hold_strict_targeting BOOLEAN := FALSE;
    v_effective_cap INT := 1;
    v_cohort_cap INT := 1;
    v_cohort_min_spacing_ms NUMERIC := 0;
    v_is_expired_platform BOOLEAN := FALSE;
    v_eff_start TIMESTAMPTZ;
    v_eff_end TIMESTAMPTZ;

    v_duration_ms NUMERIC := 86400000;
    v_elapsed_ms NUMERIC := 0;
    v_safe_days INT := 1;
    v_base_daily_cap INT := 1;
    v_remaining_days INT := 1;
    v_daily_user_cap INT := 1;
    v_min_spacing_ms NUMERIC := 0;
    v_elapsed_since_last_ms NUMERIC := 0;
    v_retry_after_sec INT := 0;

    v_stale_cutoff TIMESTAMPTZ := NULL;
    v_remaining_budget INT := 0;
    v_reserved_slots INT := 0;
    v_unreserved_slots INT := 0;
    v_cc_enrolled_count INT := 0;
    v_cc_reserved_slots INT := 0;
    v_cc_effective_cap INT := 1;
    v_cc_stage SMALLINT := 0;
    v_cc_stale_synced_at TIMESTAMPTZ := NULL;
    v_counter_locked BOOLEAN := FALSE;

    v_imp_found BOOLEAN := FALSE;
    v_is_fresh_enrollment BOOLEAN := FALSE;
    v_existing_views INT := NULL;
    v_existing_today_views INT := 0;
    v_last_viewed_at TIMESTAMPTZ := NULL;
    v_last_earned_at TIMESTAMPTZ := NULL;
    v_earned_count INT := 0;
    v_today_earned_count INT := 0;
    v_total_earned NUMERIC(12,2) := 0.00;
    v_has_prior_earn BOOLEAN := FALSE;
    v_effective_earned_count INT := 0;
    v_effective_last_earned_at TIMESTAMPTZ := NULL;
    v_effective_today_earns INT := 0;
    v_skip_progress BOOLEAN := COALESCE(p_skip_progress_counter, FALSE);
    v_today_utc DATE := (timezone('utc'::text, now()))::date;

    v_next_clicks INT;
    v_next_level INT;
    v_next_tier TEXT;
    v_holding_cap NUMERIC(12,2);
    v_bonus_seconds INT := 0;
    v_attention_share NUMERIC(10,6) := 0.492000;
    v_earn_rate NUMERIC(12,2) := 0.00;
    v_next_bal NUMERIC(12,2);
    v_gross_credited NUMERIC(12,2) := 0.00;
    v_earner_net NUMERIC(12,2) := 0.00;
    v_platform_fee NUMERIC(12,2) := 0.00;
    v_is_capped BOOLEAN := FALSE;
    v_effective_cpi NUMERIC(12,2) := 0.00;
    v_aff_res JSONB := NULL;
    v_affiliate_credited BOOLEAN := FALSE;
    v_next_monetized TEXT;
    v_next_monetized_bool BOOLEAN := FALSE;
    v_monetization_notified BOOLEAN := FALSE;
    v_atw_notified BOOLEAN := FALSE;
    v_notifications_to_emit JSONB := '[]'::jsonb;
    v_updated_ad RECORD;
    v_is_exhausted BOOLEAN := FALSE;

    v_owner_user_id UUID := NULL;
    v_ad_owner_user_id UUID := NULL;
    v_ad_retarget_spec JSONB := NULL;
    v_ad_saved_enrolled INT := 0;
    v_retarget_mode TEXT := '';
    v_retarget_adv_text TEXT := '';
    v_retarget_adv_id UUID := NULL;
    v_expected_adv_id UUID := NULL;
    v_claimant_id_pre UUID := NULL;
    v_saved_cap_raw TEXT := '';
    v_saved_freq_cap INT := 1;
    v_target_count_raw TEXT := '';
    v_retarget_target_count INT := NULL;
    v_aud_flags SMALLINT := 0;
    v_aud_cta_mask SMALLINT := 0;
    v_aud_cat_mask SMALLINT := 0;
    v_aud_view_count INT := 0;
    v_aud_last_seen_at TIMESTAMPTZ := NULL;
    v_aud_last_engaged_at TIMESTAMPTZ := NULL;
    v_aud_first_seen_at TIMESTAMPTZ := NULL;
    v_is_saved_match BOOLEAN := FALSE;
    v_retarget_active BOOLEAN := FALSE;
    v_retarget_include_new BOOLEAN := TRUE;
    v_retarget_auto_broaden BOOLEAN := TRUE;
    v_retarget_exclude_mask INT := 0;
    v_aud_row_found BOOLEAN := FALSE;
    v_retarget_grace_ok BOOLEAN := FALSE;
    v_saved_enrolled_now BIGINT := 0;
    v_saved_daily_cap INT := 1;
    v_owner_biz_name TEXT;
    v_owner_first_name TEXT;
    v_owner_username TEXT;
    v_payer_email TEXT := 'platform@paayh.com';
    v_earner_net_kobo BIGINT := 0;
    v_ledger_written BOOLEAN := FALSE;
    v_brand_name TEXT := 'Advertiser';
    v_category_key TEXT := 'business';
    v_category_label TEXT := 'Business';
    v_is_bidded BOOLEAN := FALSE;
    v_is_poll BOOLEAN := FALSE;
    v_source_kind TEXT := 'ad';
    v_source_label TEXT := 'Ad View';
    v_tx_ref TEXT := NULL;
    v_description TEXT;
    v_earning_meta JSONB := '{}'::jsonb;
BEGIN
    IF v_email_lower = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_USER', 'error', 'Invalid user identity.');
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_email_lower AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_DEACTIVATED', 'error', 'Account is deactivated.');
    END IF;

    -- ========================================================================
    -- PHASE 1: READ-ONLY PRE-FLIGHT, EXEMPTION, REFERRAL & ADVERTISER LOOKUPS
    -- Executed strictly BEFORE acquiring claimant public.users FOR UPDATE so
    -- the row-lock hold window is kept as short as possible (Rec #28).
    -- ========================================================================
    SELECT
        cost_per_impression,
        COALESCE(user_frequency_cap, 1),
        COALESCE(impressions, 0),
        COALESCE(impression_count, 0),
        (completed_at IS NOT NULL),
        completed_at,
        COALESCE(is_paused, FALSE),
        COALESCE(is_admin_post, FALSE),
        admin_statement,
        created_at,
        approved_at,
        scheduled_start_at,
        scheduled_end_at,
        COALESCE(campaign_days, 1),
        user_email,
        COALESCE(mutual_targets, '{}'::TEXT[]),
        ad_type,
        COALESCE(is_bidded, FALSE),
        poll_options,
        custom_brand_name,
        custom_sponsor_name,
        product_name,
        CASE WHEN (to_jsonb(addsactive)->>'user_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             THEN (to_jsonb(addsactive)->>'user_id')::UUID ELSE NULL END,
        to_jsonb(addsactive)->'retarget_spec',
        CASE WHEN COALESCE(to_jsonb(addsactive)->>'saved_audience_enrolled', '') ~ '^[0-9]{1,9}$'
             THEN (to_jsonb(addsactive)->>'saved_audience_enrolled')::INT ELSE 0 END,
        COALESCE(allow_new_signups, FALSE),
        COALESCE(allow_smart_broadening, TRUE),
        broadening_control_updated_at
    INTO
        v_raw_cpi,
        v_user_freq_cap,
        v_impressions_target,
        v_impressions_count,
        v_ad_completed,
        v_ad_completed_at,
        v_ad_paused,
        v_ad_is_admin,
        v_ad_admin_stmt,
        v_ad_created_at,
        v_ad_approved_at,
        v_sched_start,
        v_sched_end,
        v_campaign_days,
        v_ad_owner_email,
        v_ad_mutual_targets,
        v_ad_category,
        v_ad_is_bidded,
        v_ad_poll_options,
        v_ad_custom_brand,
        v_ad_custom_sponsor,
        v_ad_product_name,
        v_ad_owner_user_id,
        v_ad_retarget_spec,
        v_ad_saved_enrolled,
        v_allow_new_signups,
        v_allow_smart_broadening,
        v_broadening_ctrl_updated_at
    FROM public.addsactive
    WHERE id = p_ad_id;

    IF NOT FOUND THEN
        IF v_skip_progress AND to_regclass('public.completed_ads') IS NOT NULL THEN
            SELECT
                ca.cost_per_impression,
                COALESCE(ca.user_frequency_cap, 1),
                COALESCE(ca.impressions, 0),
                COALESCE(ca.impression_count, 0),
                (ca.completed_at IS NOT NULL),
                ca.completed_at,
                COALESCE((to_jsonb(ca)->>'is_paused')::boolean, FALSE),
                COALESCE(ca.is_admin_post, FALSE),
                to_jsonb(ca)->>'admin_statement',
                ca.created_at,
                public.safe_parse_timestamptz(to_jsonb(ca)->>'approved_at'),
                public.safe_parse_timestamptz(to_jsonb(ca)->>'scheduled_start_at'),
                public.safe_parse_timestamptz(to_jsonb(ca)->>'scheduled_end_at'),
                COALESCE(ca.campaign_days, 1),
                ca.user_email,
                CASE
                    WHEN jsonb_typeof(to_jsonb(ca)->'mutual_targets') = 'array'
                    THEN ARRAY(SELECT jsonb_array_elements_text(to_jsonb(ca)->'mutual_targets'))
                    ELSE '{}'::TEXT[]
                END,
                ca.ad_type,
                COALESCE((to_jsonb(ca)->>'is_bidded')::boolean, FALSE),
                to_jsonb(ca)->'poll_options',
                to_jsonb(ca)->>'custom_brand_name',
                to_jsonb(ca)->>'custom_sponsor_name',
                to_jsonb(ca)->>'product_name',
                CASE WHEN (to_jsonb(ca)->>'user_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                     THEN (to_jsonb(ca)->>'user_id')::UUID ELSE NULL END,
                to_jsonb(ca)->'retarget_spec',
                CASE WHEN COALESCE(to_jsonb(ca)->>'saved_audience_enrolled', '') ~ '^[0-9]{1,9}$'
                     THEN (to_jsonb(ca)->>'saved_audience_enrolled')::INT ELSE 0 END,
                COALESCE((to_jsonb(ca)->>'allow_new_signups')::boolean, FALSE),
                COALESCE((to_jsonb(ca)->>'allow_smart_broadening')::boolean, TRUE),
                public.safe_parse_timestamptz(to_jsonb(ca)->>'broadening_control_updated_at')
            INTO
                v_raw_cpi,
                v_user_freq_cap,
                v_impressions_target,
                v_impressions_count,
                v_ad_completed,
                v_ad_completed_at,
                v_ad_paused,
                v_ad_is_admin,
                v_ad_admin_stmt,
                v_ad_created_at,
                v_ad_approved_at,
                v_sched_start,
                v_sched_end,
                v_campaign_days,
                v_ad_owner_email,
                v_ad_mutual_targets,
                v_ad_category,
                v_ad_is_bidded,
                v_ad_poll_options,
                v_ad_custom_brand,
                v_ad_custom_sponsor,
                v_ad_product_name,
                v_ad_owner_user_id,
                v_ad_retarget_spec,
                v_ad_saved_enrolled,
                v_allow_new_signups,
                v_allow_smart_broadening,
                v_broadening_ctrl_updated_at
            FROM public.completed_ads ca
            WHERE ca.id = p_ad_id;

            IF FOUND THEN
                IF NOT v_ad_paused
                   AND NOT v_ad_is_admin
                   AND COALESCE(v_raw_cpi, 0) > 0
                   AND v_impressions_target > 0
                   AND v_impressions_count = v_impressions_target
                   AND v_ad_completed_at IS NOT NULL
                   AND v_ad_completed_at >= now() - INTERVAL '10 minutes'
                   AND v_ad_completed_at <= now() + INTERVAL '1 minute' THEN
                    v_from_completed_ads := TRUE;
                ELSE
                    RETURN jsonb_build_object(
                        'success', false,
                        'code', 'CAMPAIGN_COMPLETED',
                        'error', 'Campaign has finished, is paused, or is outside its active schedule.'
                    );
                END IF;
            END IF;
        END IF;

        IF NOT v_from_completed_ads THEN
            RETURN jsonb_build_object('success', false, 'code', 'CAMPAIGN_NOT_FOUND', 'error', 'Ad campaign is not active or does not exist.');
        END IF;
    END IF;

    IF upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'REJECTED:%'
       OR upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'BLOCKED:%' THEN
        RETURN jsonb_build_object('success', false, 'code', 'CAMPAIGN_COMPLETED', 'error', 'Campaign has been moderated and is not eligible for rewards.');
    END IF;

    IF v_ad_is_admin OR COALESCE(v_raw_cpi, 0) <= 0 OR COALESCE(v_impressions_target, 0) <= 0 THEN
        RETURN jsonb_build_object('success', false, 'code', 'PLATFORM_POST', 'error', 'Platform announcements do not pay direct earning rewards.');
    END IF;

    IF v_ad_owner_email IS NOT NULL AND lower(trim(v_ad_owner_email)) = v_email_lower THEN
        RETURN jsonb_build_object('success', false, 'code', 'SELF_EARN_FORBIDDEN', 'error', 'You cannot earn from your own campaign.');
    END IF;

    IF EXISTS (
        SELECT 1
        FROM unnest(COALESCE(v_ad_mutual_targets, '{}'::TEXT[])) AS mt
        WHERE lower(trim(COALESCE(mt, ''))) = v_email_lower
    ) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MUTUAL_AD_NOT_EARNABLE',
            'error', 'Mutual ads do not pay earning rewards.'
        );
    END IF;

    SELECT
        rs.is_platform_post,
        rs.is_scheduled_future,
        rs.duration_ratio,
        rs.impression_ratio,
        rs.broadening_stage,
        rs.is_rollover,
        rs.effective_user_cap,
        rs.is_expired_platform,
        rs.effective_start_at,
        rs.effective_end_at
    INTO
        v_is_platform,
        v_is_future,
        v_dur_ratio,
        v_imp_ratio,
        v_broadening_stage,
        v_is_rollover,
        v_effective_cap,
        v_is_expired_platform,
        v_eff_start,
        v_eff_end
    FROM public.get_campaign_rollover_state(
        v_ad_created_at,
        v_ad_approved_at,
        v_sched_start,
        v_sched_end,
        v_campaign_days,
        v_impressions_target,
        v_impressions_count,
        v_raw_cpi,
        v_ad_is_admin,
        v_user_freq_cap,
        now()
    ) rs;

    IF v_is_platform THEN
        RETURN jsonb_build_object('success', false, 'code', 'PLATFORM_POST', 'error', 'Platform announcements do not pay direct earning rewards.');
    END IF;

    -- Stage 0 holdStrictTargeting override (matches broadeningPlan.ts, get_ads_reserved_slots,
    -- and process_ad_rollover_batch): when advertiser explicitly saved Extend-Days-only
    -- (allow_smart_broadening = FALSE AND allow_new_signups = FALSE) inside 0.8..1.0 elapsed,
    -- hold strict Stage 0 so pacing, spacing, and ad_cohort_counters stay aligned with Stage 0.
    v_hold_strict_targeting := (
        v_broadening_ctrl_updated_at IS NOT NULL
        AND NOT v_allow_smart_broadening
        AND NOT v_allow_new_signups
        AND v_dur_ratio < 1.0
    );
    IF v_hold_strict_targeting AND v_broadening_stage = 1 THEN
        v_broadening_stage := 0;
        v_is_rollover := FALSE;
        v_effective_cap := GREATEST(1, LEAST(5000000, COALESCE(v_user_freq_cap, 1)));
    END IF;

    -- MAM #3: Enforce DB remaining-budget check even when p_skip_ad_counter = TRUE.
    -- When v_skip_progress = TRUE, /api/seen -> record_ad_seen -> increment_ad_impressions_bulk
    -- may have just incremented impression_count to equal impressions AND stamped completed_at = now()
    -- for the legitimate final viewer (allow = target within 10m when not paused; reject > or stale).
    -- When v_skip_progress = FALSE, reject completed_at or impression_count >= impressions.
    v_is_final_seen_completion := (
        v_skip_progress
        AND NOT v_ad_paused
        AND NOT v_ad_is_admin
        AND v_impressions_target > 0
        AND v_impressions_count = v_impressions_target
        AND v_ad_completed_at IS NOT NULL
        AND v_ad_completed_at >= now() - INTERVAL '10 minutes'
        AND v_ad_completed_at <= now() + INTERVAL '1 minute'
    );
    IF (v_ad_completed AND NOT v_is_final_seen_completion)
       OR v_ad_paused
       OR v_is_future
       OR v_is_expired_platform
       OR (
           NOT v_ad_is_admin
           AND v_impressions_target > 0
           AND (
               CASE
                   WHEN v_skip_progress THEN v_impressions_count > v_impressions_target
                   ELSE v_impressions_count >= v_impressions_target
               END
           )
       ) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CAMPAIGN_COMPLETED',
            'error', 'Campaign has finished, is paused, or is outside its active schedule.'
        );
    END IF;

    v_safe_days := GREATEST(1, LEAST(365, COALESCE(v_campaign_days, 1)));
    v_duration_ms := GREATEST(3600000.0, EXTRACT(EPOCH FROM (v_eff_end - v_eff_start)) * 1000.0);
    v_elapsed_ms := GREATEST(0.0, EXTRACT(EPOCH FROM (now() - v_eff_start)) * 1000.0);
    v_remaining_days := GREATEST(1, CEIL((v_duration_ms - LEAST(v_elapsed_ms, v_duration_ms * 0.95)) / 86400000.0)::INT);
    v_base_daily_cap := GREATEST(1, CEIL(GREATEST(1, COALESCE(v_user_freq_cap, 1))::DOUBLE PRECISION / v_safe_days::DOUBLE PRECISION)::INT);

    IF v_broadening_stage >= 2 THEN
        v_daily_user_cap := GREATEST(v_base_daily_cap + 1, CEIL(v_effective_cap::DOUBLE PRECISION / GREATEST(1, v_remaining_days)::DOUBLE PRECISION)::INT);
    ELSIF v_broadening_stage = 1 THEN
        v_daily_user_cap := GREATEST(v_base_daily_cap, CEIL(v_effective_cap::DOUBLE PRECISION / GREATEST(1, v_remaining_days)::DOUBLE PRECISION)::INT);
    ELSE
        v_daily_user_cap := v_base_daily_cap;
    END IF;

    IF v_effective_cap <= 1 THEN
        v_min_spacing_ms := v_duration_ms * 2.0;
    ELSIF v_daily_user_cap > 12 THEN
        v_min_spacing_ms := GREATEST(300000.0, FLOOR(86400000.0 / GREATEST(1, v_daily_user_cap)));
    ELSE
        v_min_spacing_ms := GREATEST(7200000.0, LEAST(86400000.0, FLOOR(86400000.0 / GREATEST(1, v_daily_user_cap))));
    END IF;
    v_cohort_cap := v_effective_cap;
    v_cohort_min_spacing_ms := v_min_spacing_ms;

    -- Read-only DB-driven exemption checks (zero hardcoded emails — matches Rec #8 / Rec #22 / MAM #2)
    SELECT EXISTS (
        SELECT 1
        FROM public.admin_roles ar
        WHERE lower(trim(ar.email)) = v_email_lower
          AND ar.is_active = TRUE
    ) INTO v_is_admin_role;

    SELECT EXISTS (
        SELECT 1
        FROM public.platform_affiliates pa
        WHERE lower(trim(pa.email)) = v_email_lower
          AND pa.is_active = TRUE
    ) INTO v_is_platform_affiliate;

    -- Read-only active referral & agent eligibility lookup (strictly NO FOR UPDATE on agent row)
    SELECT r.id, lower(trim(r.referrer_email))
    INTO v_ref_id, v_agent_email
    FROM public.referrals r
    WHERE r.referee_email = v_email_lower
      AND r.status IS DISTINCT FROM 'opted_out'
      AND COALESCE(r.is_opted_out, FALSE) = FALSE
      AND COALESCE(r.opt_out_status, 'none') NOT IN ('accepted', 'forced')
    LIMIT 1;

    IF v_ref_id IS NOT NULL
       AND v_agent_email IS NOT NULL
       AND v_agent_email <> ''
       AND v_agent_email <> v_email_lower
       AND NOT EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_agent_email AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
        SELECT
            u.id,
            COALESCE(u.is_agent, FALSE),
            u.agent_banned_until,
            u.suspended_until,
            lower(trim(COALESCE(u.ad_account_status, 'active'))),
            public.safe_parse_timestamptz(to_jsonb(u)->>'ad_ban_until')
        INTO
            v_agent_user_id,
            v_agent_is_agent,
            v_agent_banned_until,
            v_agent_suspended_until,
            v_agent_acct_status,
            v_agent_ad_ban_until
        FROM public.users u
        WHERE u.email = v_agent_email
        ORDER BY u.created_at ASC
        LIMIT 1;

        v_agent_eligible := (
            v_agent_user_id IS NOT NULL
            AND COALESCE(v_agent_is_agent, FALSE) = TRUE
            AND (v_agent_banned_until IS NULL OR v_agent_banned_until <= now())
            AND (v_agent_suspended_until IS NULL OR v_agent_suspended_until <= now())
            AND v_agent_acct_status NOT IN ('perm_banned', 'banned', 'deactivated')
            AND NOT (
                v_agent_acct_status IN ('temp_banned', 'temp_blocked', 'suspended')
                AND (v_agent_ad_ban_until IS NULL OR v_agent_ad_ban_until > now())
            )
            AND (v_agent_ad_ban_until IS NULL OR v_agent_ad_ban_until <= now())
        );
    END IF;

    -- Read-only advertiser & statement enrichment lookups (strictly BEFORE users FOR UPDATE)
    v_is_bidded := COALESCE(v_ad_is_bidded, FALSE);
    IF NOT v_is_bidded AND to_regclass('public.bidded_ads') IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 FROM public.bidded_ads ba
            WHERE ba.ad_id = p_ad_id AND COALESCE(ba.is_active, TRUE) = TRUE
        ) INTO v_is_bidded;
    END IF;

    v_is_poll := (
        v_ad_poll_options IS NOT NULL
        AND jsonb_typeof(v_ad_poll_options) = 'array'
        AND jsonb_array_length(v_ad_poll_options) >= 2
    );
    IF NOT v_is_poll AND to_regclass('public.ad_poll_votes') IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 FROM public.ad_poll_votes pv
            WHERE pv.ad_id = p_ad_id AND pv.user_email = v_email_lower
        ) INTO v_is_poll;
    END IF;

    IF v_ad_owner_email IS NOT NULL AND trim(v_ad_owner_email) <> '' THEN
        v_payer_email := lower(trim(v_ad_owner_email));
        SELECT id, business_name, "firstName", username
        INTO v_owner_user_id, v_owner_biz_name, v_owner_first_name, v_owner_username
        FROM public.users
        WHERE email = v_payer_email
        ORDER BY created_at ASC
        LIMIT 1;
    ELSE
        v_payer_email := 'platform@paayh.com';
    END IF;

    -- Saved-audience match check (read-only PK lookup in Phase 1; skipped when retarget_spec is NULL).
    -- Never promotes cold/new viewers and never overrides excluded viewers.
    IF v_ad_retarget_spec IS NOT NULL
       AND jsonb_typeof(v_ad_retarget_spec) = 'object'
       AND to_regclass('public.advertiser_audience') IS NOT NULL
       AND to_regprocedure('public.paayh_saved_audience_row_matches(jsonb,smallint,smallint,smallint,integer,timestamp with time zone,timestamp with time zone,timestamp with time zone,timestamp with time zone)') IS NOT NULL THEN
        v_retarget_mode := lower(trim(COALESCE(v_ad_retarget_spec->>'mode', '')));
        v_retarget_adv_text := lower(trim(COALESCE(v_ad_retarget_spec->>'advertiserId', '')));
        IF v_retarget_mode IN ('all', 'all_plus_new', 'custom')
           AND v_retarget_adv_text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            v_retarget_adv_id := v_retarget_adv_text::UUID;
            v_expected_adv_id := COALESCE(v_ad_owner_user_id, v_owner_user_id);
            v_saved_cap_raw := trim(COALESCE(v_ad_retarget_spec->>'savedFrequencyCap', ''));
            IF v_saved_cap_raw ~ '^[0-9]{1,9}(\.[0-9]+)?$' THEN
                v_saved_freq_cap := LEAST(5000000, GREATEST(1, FLOOR(v_saved_cap_raw::NUMERIC)::INT));
            ELSIF v_saved_cap_raw ~ '^[0-9]+(\.[0-9]+)?$' THEN
                v_saved_freq_cap := 5000000;
            ELSE
                v_saved_freq_cap := 1;
            END IF;

            IF v_retarget_mode = 'custom' THEN
                v_target_count_raw := trim(COALESCE(v_ad_retarget_spec->>'targetCount', ''));
                IF v_target_count_raw ~ '^[0-9]{1,9}(\.[0-9]+)?$' THEN
                    v_retarget_target_count := LEAST(5000000, GREATEST(1, FLOOR(v_target_count_raw::NUMERIC)::INT));
                ELSIF v_target_count_raw ~ '^[0-9]+(\.[0-9]+)?$' THEN
                    v_retarget_target_count := 5000000;
                ELSE
                    v_retarget_target_count := 1;
                END IF;
            END IF;

            SELECT u.id INTO v_claimant_id_pre
            FROM public.users u
            WHERE u.email IS NOT NULL AND u.email <> '' AND lower(u.email) = v_email_lower
            ORDER BY u.created_at ASC
            LIMIT 1;

            IF v_claimant_id_pre IS NOT NULL
               AND v_expected_adv_id IS NOT NULL
               AND v_retarget_adv_id = v_expected_adv_id
               AND v_retarget_adv_id <> v_claimant_id_pre THEN
                v_retarget_active := TRUE;
                v_retarget_include_new := (
                    v_retarget_mode = 'all_plus_new'
                    OR (
                        v_retarget_mode = 'custom'
                        AND lower(trim(COALESCE(v_ad_retarget_spec->>'includeNew', v_ad_retarget_spec->>'include_new', 'false'))) IN ('true', 't', '1')
                    )
                );
                v_retarget_auto_broaden := (
                    lower(trim(COALESCE(v_ad_retarget_spec->>'autoBroaden', v_ad_retarget_spec->>'auto_broaden', 'true'))) <> 'false'
                );
                v_retarget_exclude_mask := GREATEST(0, COALESCE(
                    CASE WHEN trim(COALESCE(v_ad_retarget_spec->>'excludeMask', '')) ~ '^[0-9]+$'
                         THEN (v_ad_retarget_spec->>'excludeMask')::INT ELSE 0 END,
                    0
                )) & 2047;

                SELECT a.flags, a.cta_mask, a.category_mask, a.view_count, a.last_seen_at, a.last_engaged_at, a.first_seen_at
                INTO v_aud_flags, v_aud_cta_mask, v_aud_cat_mask, v_aud_view_count, v_aud_last_seen_at, v_aud_last_engaged_at, v_aud_first_seen_at
                FROM public.advertiser_audience a
                LEFT JOIN public.advertiser_audience_stats st ON st.advertiser_id = a.advertiser_id
                WHERE a.advertiser_id = v_retarget_adv_id
                  AND a.viewer_id = v_claimant_id_pre
                  AND (st.cleared_at IS NULL OR a.last_seen_at > st.cleared_at)
                LIMIT 1;
                v_aud_row_found := FOUND;

                IF v_aud_row_found AND public.paayh_saved_audience_row_matches(
                    v_ad_retarget_spec,
                    v_aud_flags,
                    v_aud_cta_mask,
                    v_aud_cat_mask,
                    v_aud_view_count,
                    v_aud_last_seen_at,
                    v_aud_last_engaged_at,
                    v_aud_first_seen_at,
                    v_ad_created_at
                ) THEN
                    v_is_saved_match := TRUE;
                END IF;
            END IF;
        END IF;
    END IF;

    v_brand_name := COALESCE(
        NULLIF(CASE WHEN COALESCE(v_ad_custom_brand, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_ad_custom_brand, '') NOT LIKE 'enc:v2:%' THEN trim(v_ad_custom_brand) ELSE '' END, ''),
        NULLIF(CASE WHEN COALESCE(v_ad_custom_sponsor, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_ad_custom_sponsor, '') NOT LIKE 'enc:v2:%' THEN trim(v_ad_custom_sponsor) ELSE '' END, ''),
        NULLIF(CASE WHEN COALESCE(v_owner_biz_name, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_owner_biz_name, '') NOT LIKE 'enc:v2:%' THEN trim(v_owner_biz_name) ELSE '' END, ''),
        NULLIF(CASE WHEN COALESCE(v_owner_first_name, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_owner_first_name, '') NOT LIKE 'enc:v2:%' THEN trim(v_owner_first_name) ELSE '' END, ''),
        NULLIF(regexp_replace(trim(COALESCE(v_owner_username, '')), '^@+', ''), ''),
        NULLIF(trim(COALESCE(v_ad_product_name, '')), ''),
        CASE WHEN v_ad_is_admin THEN 'Paayh' ELSE 'Advertiser' END
    );

    v_category_key := COALESCE(NULLIF(lower(trim(COALESCE(v_ad_category, ''))), ''), 'business');
    v_category_label := CASE v_category_key
        WHEN 'individual' THEN 'Individual'
        WHEN 'creators_and_artist' THEN 'Creators and Artist'
        WHEN 'business' THEN 'Business'
        WHEN 'product_sales' THEN 'Product Sales'
        WHEN 'government' THEN 'Government'
        WHEN 'politics' THEN 'Politics'
        WHEN 'religion' THEN 'Religion (Legacy)'
        ELSE initcap(replace(v_category_key, '_', ' '))
    END;

    IF v_is_bidded AND v_is_poll THEN
        v_source_kind := 'bidded_poll';
        v_source_label := 'Bidded Ad • From Poll';
    ELSIF v_is_bidded THEN
        v_source_kind := 'bidded_ad';
        v_source_label := 'Bidded Ad';
    ELSIF v_is_poll THEN
        v_source_kind := 'poll';
        v_source_label := 'From Poll';
    ELSE
        v_source_kind := 'ad';
        v_source_label := 'Ad View';
    END IF;

    -- ========================================================================
    -- PHASE 2: MINIMAL CRITICAL SECTION (claimant users FOR UPDATE)
    -- ========================================================================
    SELECT
        u.id,
        COALESCE(u.balance, 0),
        COALESCE(u.monetization_clicks, 0),
        COALESCE(u.attention_worth_score, 0.1000),
        COALESCE(u.atw_tier, 'ATW1'),
        lower(COALESCE(u.monetized::TEXT, 'false')),
        COALESCE(u.is_affiliate, FALSE),
        COALESCE(u.is_career, FALSE),
        (
            lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) IN ('true', 't', '1', 'yes')
            OR lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) IN ('admin', 'super_admin')
        ),
        COALESCE(u.is_agent, FALSE),
        COALESCE(u.has_cancelled_monetization, FALSE),
        u.suspended_until,
        lower(trim(COALESCE(u.ad_account_status, 'active')))
    INTO
        v_user_id,
        v_current_bal,
        v_current_clicks,
        v_attention_score,
        v_current_tier,
        v_monetized_val,
        v_is_affiliate,
        v_is_career,
        v_is_db_admin,
        v_earner_is_agent,
        v_has_cancelled,
        v_suspended_until,
        v_acct_status
    FROM public.users u
    WHERE u.email = v_email_lower
    ORDER BY u.created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'USER_NOT_FOUND', 'error', 'User account not found.');
    END IF;

    IF v_acct_status IN ('banned', 'perm_banned', 'temp_blocked', 'temp_banned', 'suspended', 'deactivated') THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_SUSPENDED',
            'error', 'Account is currently restricted from earning.'
        );
    END IF;

    IF v_suspended_until IS NOT NULL AND v_suspended_until > now() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_SUSPENDED',
            'error', 'Account is currently suspended.',
            'suspended_until', v_suspended_until
        );
    END IF;

    -- MAM #3: Full DB-driven exemption parity (zero hardcoded emails)
    v_is_exempt := (v_is_affiliate OR v_is_career OR v_is_db_admin OR v_is_admin_role OR v_is_platform_affiliate);

    v_is_monetized := (
        NOT COALESCE(v_has_cancelled, FALSE)
        AND v_monetized_val <> 'no'
        AND (
            v_monetized_val IN ('true', 'yes', '1', 't')
            OR v_current_clicks >= 500
            OR v_is_exempt
        )
    );

    IF NOT v_is_monetized THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MONETIZATION_REQUIRED',
            'error', 'Account is not yet monetized.',
            'monetized', false,
            'has_cancelled_monetization', v_has_cancelled
        );
    END IF;

    v_old_level := public.compute_atw_level(v_current_clicks, v_attention_score, v_current_tier);

    SELECT
        COALESCE(view_count, 0),
        CASE
            WHEN last_viewed_at IS NOT NULL AND (last_viewed_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN COALESCE(today_view_count, 0)
            ELSE 0
        END,
        last_viewed_at,
        last_earned_at,
        COALESCE(earned_count, 0),
        CASE
            WHEN last_earned_at IS NOT NULL AND (last_earned_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN COALESCE(today_earned_count, 0)
            ELSE 0
        END,
        COALESCE(total_earned, 0.00)
    INTO
        v_existing_views,
        v_existing_today_views,
        v_last_viewed_at,
        v_last_earned_at,
        v_earned_count,
        v_today_earned_count,
        v_total_earned
    FROM public.ad_impressions
    WHERE ad_id = p_ad_id
      AND user_email = v_email_lower
    FOR UPDATE;

    v_imp_found := FOUND;
    v_is_fresh_enrollment := (NOT v_imp_found OR COALESCE(v_existing_views, 0) = 0);

    -- Rec #15: Derive authoritative earn-only history so prior /api/seen, CTA clicks, or Poll votes
    -- NEVER falsely trigger FREQUENCY_CAP_REACHED or 429 RETARGET_COOLDOWN on a user's first Earn+.
    v_has_prior_earn := (
        v_last_earned_at IS NOT NULL
        OR COALESCE(v_earned_count, 0) > 0
        OR (COALESCE(v_existing_views, 0) > 0 AND COALESCE(v_total_earned, 0.00) > 0)
    );
    v_effective_earned_count := CASE
        WHEN COALESCE(v_earned_count, 0) > 0 THEN v_earned_count
        WHEN v_last_earned_at IS NOT NULL THEN GREATEST(1, COALESCE(v_existing_views, 1))
        WHEN COALESCE(v_existing_views, 0) > 0 AND COALESCE(v_total_earned, 0.00) > 0 THEN GREATEST(1, v_existing_views)
        ELSE 0
    END;
    v_effective_last_earned_at := COALESCE(
        v_last_earned_at,
        CASE WHEN COALESCE(v_total_earned, 0.00) > 0 THEN v_last_viewed_at ELSE NULL END
    );
    v_effective_today_earns := CASE
        WHEN v_effective_last_earned_at IS NOT NULL AND (v_effective_last_earned_at AT TIME ZONE 'utc')::date = v_today_utc
        THEN CASE
            WHEN COALESCE(v_today_earned_count, 0) > 0 THEN v_today_earned_count
            ELSE COALESCE(v_existing_today_views, 0)
        END
        ELSE 0
    END;

    -- Step 4 / P0-5: When reading from archived completed_ads inside the 10-minute
    -- final-viewer grace window, require database-level ad_impressions seen proof
    -- so only a viewer who actually recorded a view within 10 minutes can earn.
    IF v_from_completed_ads THEN
        IF NOT v_imp_found
           OR COALESCE(v_existing_views, 0) <= 0
           OR v_last_viewed_at IS NULL
           OR v_last_viewed_at < now() - INTERVAL '10 minutes'
           OR v_last_viewed_at > now() + INTERVAL '1 minute'
           OR (v_has_prior_earn AND COALESCE(v_existing_views, 0) <= v_effective_earned_count) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'CAMPAIGN_COMPLETED',
                'error', 'Campaign has finished and final-viewer eligibility could not be verified.'
            );
        END IF;
    END IF;

    -- Enforce custom saved-audience targetCount on fresh enrollment, then apply savedFrequencyCap
    -- strictly to matched saved viewers (never cold/new or excluded viewers) without inflating v_cohort_cap.
    IF v_is_saved_match
       AND v_retarget_mode = 'custom'
       AND v_retarget_target_count IS NOT NULL
       AND COALESCE(v_existing_views, 0) = 0 THEN
        v_saved_enrolled_now := GREATEST(0, COALESCE(v_ad_saved_enrolled, 0))::BIGINT;
        IF to_regclass('public.ad_saved_audience_shards') IS NOT NULL THEN
            SELECT v_saved_enrolled_now + COALESCE(SUM(s.enrolled_delta), 0)::BIGINT
            INTO v_saved_enrolled_now
            FROM public.ad_saved_audience_shards s
            WHERE s.ad_id = p_ad_id;
        END IF;
        IF v_saved_enrolled_now >= v_retarget_target_count THEN
            v_is_saved_match := FALSE;
        END IF;
    END IF;

    -- Enforce autoBroaden=false parity with Web/Edge delivery evaluators:
    -- when a legacy/direct row has autoBroaden=false and includeNew=false, reject non-saved
    -- viewers even at Stage 1/2 broadening (preserving enrolled-viewer grace only).
    IF v_retarget_active
       AND NOT v_is_saved_match
       AND NOT v_retarget_include_new
       AND NOT v_retarget_auto_broaden THEN
        v_retarget_grace_ok := (
            COALESCE(v_existing_views, 0) > 0
            AND v_aud_row_found
            AND v_aud_first_seen_at IS NOT NULL
            AND v_ad_created_at IS NOT NULL
            AND v_aud_first_seen_at < v_ad_created_at
            AND (v_retarget_exclude_mask = 0 OR (COALESCE(v_aud_flags, 0)::INT & v_retarget_exclude_mask) = 0)
            AND COALESCE(v_existing_views, 0) < v_saved_freq_cap
        );
        IF NOT v_retarget_grace_ok THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'RETARGET_ONLY',
                'error', 'This campaign is restricted to saved audience matches.'
            );
        END IF;
        v_is_saved_match := TRUE;
    END IF;

    IF v_is_saved_match THEN
        v_effective_cap := LEAST(5000000, GREATEST(v_effective_cap, GREATEST(1, COALESCE(v_user_freq_cap, 1)), v_saved_freq_cap));
        v_saved_daily_cap := GREATEST(1, CEIL(v_effective_cap::DOUBLE PRECISION / v_safe_days::DOUBLE PRECISION)::INT);
        IF v_saved_daily_cap > v_daily_user_cap OR v_effective_cap > v_cohort_cap THEN
            v_daily_user_cap := GREATEST(v_daily_user_cap, v_saved_daily_cap);
            IF v_effective_cap <= 1 THEN
                v_min_spacing_ms := v_duration_ms * 2.0;
            ELSIF v_daily_user_cap > 12 THEN
                v_min_spacing_ms := GREATEST(300000.0, FLOOR(86400000.0 / GREATEST(1, v_daily_user_cap)));
            ELSE
                v_min_spacing_ms := GREATEST(7200000.0, LEAST(86400000.0, FLOOR(86400000.0 / GREATEST(1, v_daily_user_cap))));
            END IF;
        END IF;
    END IF;

    -- Rec #28: O(1) Cohort Lock-In Guard via public.ad_cohort_counters (uses v_cohort_cap so
    -- a matched saved viewer's higher savedFrequencyCap never inflates cold-viewer reservations).
    IF NOT v_skip_progress AND v_is_fresh_enrollment AND v_cohort_cap > 1 THEN
        IF v_broadening_stage >= 2 THEN
            v_stale_cutoff := now() - make_interval(secs => GREATEST(21600.0, v_cohort_min_spacing_ms / 1000.0));
        ELSIF v_broadening_stage = 1 THEN
            v_stale_cutoff := now() - make_interval(secs => GREATEST(86400.0, (v_cohort_min_spacing_ms * 2.0) / 1000.0));
        ELSE
            v_stale_cutoff := NULL;
        END IF;

        SELECT acc.enrolled_count, acc.reserved_slots, acc.effective_cap, acc.broadening_stage, acc.stale_synced_at
        INTO v_cc_enrolled_count, v_cc_reserved_slots, v_cc_effective_cap, v_cc_stage, v_cc_stale_synced_at
        FROM public.ad_cohort_counters acc
        WHERE acc.ad_id = p_ad_id
        FOR UPDATE;

        v_counter_locked := FOUND;

        IF NOT v_counter_locked THEN
            INSERT INTO public.ad_cohort_counters (
                ad_id, enrolled_count, reserved_slots, effective_cap, broadening_stage, stale_synced_at, updated_at
            )
            SELECT
                p_ad_id,
                COUNT(*)::INT,
                COALESCE(SUM(v_cohort_cap - ai.view_count), 0)::INT,
                v_cohort_cap,
                v_broadening_stage,
                CASE WHEN v_broadening_stage >= 1 THEN now() ELSE NULL END,
                now()
            FROM public.ad_impressions ai
            WHERE ai.ad_id = p_ad_id
              AND ai.view_count > 0
              AND ai.view_count < v_cohort_cap
              AND (v_stale_cutoff IS NULL OR ai.last_viewed_at >= v_stale_cutoff)
              AND NOT EXISTS (
                  SELECT 1 FROM public.deactivated_users du
                  WHERE du.email = ai.user_email
                    AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))
              )
            ON CONFLICT (ad_id) DO NOTHING;

            SELECT acc.enrolled_count, acc.reserved_slots, acc.effective_cap, acc.broadening_stage, acc.stale_synced_at
            INTO v_cc_enrolled_count, v_cc_reserved_slots, v_cc_effective_cap, v_cc_stage, v_cc_stale_synced_at
            FROM public.ad_cohort_counters acc
            WHERE acc.ad_id = p_ad_id
            FOR UPDATE;

            v_counter_locked := FOUND;
        ELSIF v_cc_effective_cap <> v_cohort_cap
              OR v_cc_stage < v_broadening_stage
              OR (v_hold_strict_targeting AND v_cc_stage <> v_broadening_stage)
              OR (v_broadening_stage >= 1 AND (v_cc_stale_synced_at IS NULL OR v_cc_stale_synced_at < now() - INTERVAL '1 hour')) THEN
            SELECT
                COUNT(*)::INT,
                COALESCE(SUM(v_cohort_cap - ai.view_count), 0)::INT
            INTO v_cc_enrolled_count, v_cc_reserved_slots
            FROM public.ad_impressions ai
            WHERE ai.ad_id = p_ad_id
              AND ai.view_count > 0
              AND ai.view_count < v_cohort_cap
              AND (v_stale_cutoff IS NULL OR ai.last_viewed_at >= v_stale_cutoff)
              AND NOT EXISTS (
                  SELECT 1 FROM public.deactivated_users du
                  WHERE du.email = ai.user_email
                    AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))
              );

            UPDATE public.ad_cohort_counters
            SET enrolled_count = v_cc_enrolled_count,
                reserved_slots = v_cc_reserved_slots,
                effective_cap = v_cohort_cap,
                broadening_stage = CASE
                    WHEN v_hold_strict_targeting THEN v_broadening_stage
                    ELSE GREATEST(broadening_stage, v_broadening_stage)
                END,
                stale_synced_at = CASE
                    WHEN v_broadening_stage >= 1 THEN now()
                    WHEN v_hold_strict_targeting THEN NULL
                    ELSE stale_synced_at
                END,
                updated_at = now()
            WHERE ad_id = p_ad_id;
            v_cc_effective_cap := v_cohort_cap;
        END IF;

        SELECT GREATEST(0, COALESCE(impressions, 0) - COALESCE(impression_count, 0))
        INTO v_remaining_budget
        FROM public.addsactive
        WHERE id = p_ad_id;

        v_reserved_slots := LEAST(v_remaining_budget, GREATEST(0, COALESCE(v_cc_reserved_slots, 0)));
        v_unreserved_slots := GREATEST(0, v_remaining_budget - v_reserved_slots);

        IF v_remaining_budget <= 0 THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'CAMPAIGN_COMPLETED',
                'error', 'Campaign has reached its impression budget.'
            );
        END IF;

        IF NOT v_is_saved_match
           AND v_unreserved_slots < v_cohort_cap
           AND v_broadening_stage < 2
           AND NOT ((v_impressions_target < v_cohort_cap OR v_reserved_slots = 0) AND v_unreserved_slots > 0) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'SLOTS_RESERVED',
                'error', 'This campaign''s remaining slots are currently reserved for enrolled viewers.',
                'reserved_slots', v_reserved_slots,
                'unreserved_slots', v_unreserved_slots,
                'effective_user_cap', v_cohort_cap,
                'broadening_stage', v_broadening_stage
            );
        END IF;
    ELSIF NOT v_skip_progress AND v_cohort_cap > 1 THEN
        SELECT acc.effective_cap
        INTO v_cc_effective_cap
        FROM public.ad_cohort_counters acc
        WHERE acc.ad_id = p_ad_id
        FOR UPDATE;

        v_counter_locked := FOUND;
    END IF;

    IF v_effective_earned_count >= v_effective_cap THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'FREQUENCY_CAP_REACHED',
            'error', 'Frequency cap reached for this campaign.',
            'views', COALESCE(v_existing_views, v_effective_earned_count),
            'views_used', COALESCE(v_existing_views, v_effective_earned_count),
            'earned_count', v_effective_earned_count,
            'cap', v_effective_cap,
            'max_views', v_effective_cap,
            'daily_user_cap', v_daily_user_cap,
            'is_rollover', v_is_rollover,
            'broadening_stage', v_broadening_stage
        );
    END IF;

    IF v_has_prior_earn AND v_effective_today_earns >= v_daily_user_cap THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'RETARGET_COOLDOWN',
            'error', 'Daily retarget earn limit reached for this campaign. Please try again tomorrow.',
            'views', COALESCE(v_existing_views, 0),
            'views_used', COALESCE(v_existing_views, 0),
            'earned_count', v_effective_earned_count,
            'cap', v_effective_cap,
            'daily_user_cap', v_daily_user_cap,
            'retryAfterSeconds', 3600
        );
    END IF;

    IF v_has_prior_earn AND v_effective_last_earned_at IS NOT NULL THEN
        v_elapsed_since_last_ms := GREATEST(0.0, EXTRACT(EPOCH FROM (now() - v_effective_last_earned_at)) * 1000.0);
        IF (v_elapsed_since_last_ms + 120000.0) < v_min_spacing_ms THEN
            v_retry_after_sec := GREATEST(1, CEIL((v_min_spacing_ms - v_elapsed_since_last_ms) / 1000.0)::INT);
            RETURN jsonb_build_object(
                'success', false,
                'code', 'RETARGET_COOLDOWN',
                'error', 'Retarget earn reward is spaced across 24 hours. Please try again later.',
                'views', COALESCE(v_existing_views, 0),
                'views_used', COALESCE(v_existing_views, 0),
                'earned_count', v_effective_earned_count,
                'cap', v_effective_cap,
                'daily_user_cap', v_daily_user_cap,
                'retryAfterSeconds', v_retry_after_sec
            );
        END IF;
    END IF;

    IF NOT v_from_completed_ads AND NOT COALESCE(p_skip_ad_counter, FALSE) THEN
        UPDATE public.addsactive
        SET
            impression_count = COALESCE(impression_count, 0) + 1,
            is_rollover = v_is_rollover,
            broadening_stage = CASE
                WHEN broadening_control_updated_at IS NOT NULL
                     AND COALESCE(allow_smart_broadening, TRUE) = FALSE
                     AND COALESCE(allow_new_signups, FALSE) = FALSE
                     AND v_dur_ratio < 1.0
                     AND v_broadening_stage = 1
                THEN 0::SMALLINT
                ELSE GREATEST(COALESCE(broadening_stage, 0), v_broadening_stage)
            END,
            rollover_started_at = CASE
                WHEN v_is_rollover THEN COALESCE(rollover_started_at, now())
                ELSE rollover_started_at
            END,
            completed_at = CASE
                WHEN (impressions > 0 AND (COALESCE(impression_count, 0) + 1) >= impressions) THEN now()
                ELSE completed_at
            END
        WHERE id = p_ad_id
          AND completed_at IS NULL
          AND (is_paused IS NULL OR is_paused = FALSE)
          AND (COALESCE(impressions, 0) <= 0 OR COALESCE(impression_count, 0) < impressions)
        RETURNING * INTO v_updated_ad;

        IF NOT FOUND THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'CAMPAIGN_COMPLETED',
                'error', 'Campaign has finished, is paused, or reached its impression budget.'
            );
        END IF;

        v_is_exhausted := (v_updated_ad.completed_at IS NOT NULL);
        IF v_is_exhausted THEN
            PERFORM public.archive_completed_ad(p_ad_id);
        END IF;
    ELSE
        -- MAM #3: Live DB remaining-budget guard even when p_skip_ad_counter = TRUE
        -- (does NOT increment impression_count, does NOT take FOR UPDATE hot-row lock).
        -- When v_skip_progress = TRUE (/api/seen already reserved/counted this exact view),
        -- impression_count = impressions is allowed for the legitimate final viewer;
        -- strictly reject when impression_count > impressions.
        IF v_from_completed_ads THEN
            SELECT
                COALESCE(ca.impressions, 0),
                COALESCE(ca.impression_count, 0),
                (ca.completed_at IS NOT NULL),
                ca.completed_at,
                COALESCE((to_jsonb(ca)->>'is_paused')::boolean, FALSE)
            INTO
                v_impressions_target,
                v_impressions_count,
                v_ad_completed,
                v_ad_completed_at,
                v_ad_paused
            FROM public.completed_ads ca
            WHERE ca.id = p_ad_id;
        ELSE
            SELECT
                COALESCE(impressions, 0),
                COALESCE(impression_count, 0),
                (completed_at IS NOT NULL),
                completed_at,
                COALESCE(is_paused, FALSE)
            INTO
                v_impressions_target,
                v_impressions_count,
                v_ad_completed,
                v_ad_completed_at,
                v_ad_paused
            FROM public.addsactive
            WHERE id = p_ad_id;

            IF NOT FOUND AND v_skip_progress AND to_regclass('public.completed_ads') IS NOT NULL THEN
                SELECT
                    COALESCE(ca.impressions, 0),
                    COALESCE(ca.impression_count, 0),
                    (ca.completed_at IS NOT NULL),
                    ca.completed_at,
                    COALESCE((to_jsonb(ca)->>'is_paused')::boolean, FALSE),
                    COALESCE(ca.is_admin_post, FALSE),
                    ca.cost_per_impression,
                    to_jsonb(ca)->>'admin_statement'
                INTO
                    v_impressions_target,
                    v_impressions_count,
                    v_ad_completed,
                    v_ad_completed_at,
                    v_ad_paused,
                    v_ad_is_admin,
                    v_raw_cpi,
                    v_ad_admin_stmt
                FROM public.completed_ads ca
                WHERE ca.id = p_ad_id;

                IF FOUND THEN
                    IF upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'REJECTED:%'
                       OR upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'BLOCKED:%'
                       OR v_ad_is_admin
                       OR COALESCE(v_raw_cpi, 0) <= 0
                       OR NOT v_imp_found
                       OR COALESCE(v_existing_views, 0) <= 0
                       OR v_last_viewed_at IS NULL
                       OR v_last_viewed_at < now() - INTERVAL '10 minutes'
                       OR v_last_viewed_at > now() + INTERVAL '1 minute'
                       OR (v_has_prior_earn AND COALESCE(v_existing_views, 0) <= v_effective_earned_count) THEN
                        RETURN jsonb_build_object(
                            'success', false,
                            'code', 'CAMPAIGN_COMPLETED',
                            'error', 'Campaign has finished and final-viewer eligibility could not be verified.'
                        );
                    END IF;
                    v_from_completed_ads := TRUE;
                END IF;
            END IF;
        END IF;

        v_is_final_seen_completion := (
            v_skip_progress
            AND NOT v_ad_paused
            AND NOT v_ad_is_admin
            AND v_impressions_target > 0
            AND v_impressions_count = v_impressions_target
            AND v_ad_completed_at IS NOT NULL
            AND v_ad_completed_at >= now() - INTERVAL '10 minutes'
            AND v_ad_completed_at <= now() + INTERVAL '1 minute'
        );

        IF NOT FOUND
           OR (v_ad_completed AND NOT v_is_final_seen_completion)
           OR v_ad_paused
           OR (
               NOT v_ad_is_admin
               AND v_impressions_target > 0
               AND (
                   CASE
                       WHEN v_skip_progress THEN v_impressions_count > v_impressions_target
                       ELSE v_impressions_count >= v_impressions_target
                   END
               )
           ) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'CAMPAIGN_COMPLETED',
                'error', 'Campaign has finished, is paused, or reached its impression budget.'
            );
        END IF;
        IF v_is_final_seen_completion THEN
            v_is_exhausted := TRUE;
        END IF;
    END IF;

    -- Rec #15: Do not double-increment monetization_clicks when /api/seen, click, or poll
    -- already credited progress for this exact feed token.
    v_next_clicks := CASE WHEN v_skip_progress THEN v_current_clicks ELSE v_current_clicks + 1 END;
    v_next_level := public.compute_atw_level(v_next_clicks, v_attention_score, v_current_tier);
    v_next_tier := CASE WHEN v_is_exempt THEN 'Unlimited' ELSE 'ATW' || v_next_level::TEXT END;
    v_holding_cap := CASE WHEN v_is_exempt THEN 999999999.00 ELSE (v_next_level * 30000.00)::NUMERIC(12,2) END;

    -- Rec #11: Authoritative payout rate from addsactive.cost_per_impression and bounded
    -- server-verified p_bonus_seconds. Caller-supplied p_expected_rate is NEVER trusted.
    -- Mandate: 18% minimum platform charge (49.2% mandatory 20s -> 82.0% max w/ optional 20s).
    v_raw_cpi := GREATEST(0.00, COALESCE(v_raw_cpi, 25.00));
    v_bonus_seconds := LEAST(GREATEST(COALESCE(p_bonus_seconds, 0), 0), 20);
    IF v_has_prior_earn AND v_effective_last_earned_at IS NOT NULL THEN
        v_bonus_seconds := LEAST(
            v_bonus_seconds,
            LEAST(20, GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - v_effective_last_earned_at))) - 20))::INT
        );
    END IF;
    v_attention_share := 0.492 + (v_bonus_seconds::NUMERIC / 20.0) * 0.328;
    v_earn_rate := ROUND((v_raw_cpi * v_attention_share)::numeric, 2);

    IF v_current_bal >= v_holding_cap THEN
        v_is_capped := TRUE;
        v_gross_credited := 0.00;
    ELSE
        v_gross_credited := GREATEST(
            0.00,
            ROUND((LEAST(v_holding_cap, ROUND((v_current_bal + v_earn_rate)::numeric, 2)) - v_current_bal)::numeric, 2)
        );
        v_is_capped := ((v_current_bal + v_gross_credited) >= v_holding_cap AND v_gross_credited < v_earn_rate);
    END IF;

    -- MAM #3: Atomic agent commission calculation (deducted from earner's gross share).
    -- Conservation invariant: v_earner_net + v_agent_commission = v_gross_credited (kobo-exact).
    -- Mandate: 1% if earner is NOT an agent, 2% if earner IS an agent.
    v_agent_rate := CASE WHEN v_earner_is_agent THEN 0.0200 ELSE 0.0100 END;
    IF v_is_monetized AND v_gross_credited > 0 AND v_agent_eligible THEN
        v_agent_commission := LEAST(v_gross_credited, ROUND(v_gross_credited * v_agent_rate, 2));
    ELSE
        v_agent_commission := 0.00;
    END IF;
    v_earner_net := GREATEST(0.00, ROUND(v_gross_credited - v_agent_commission, 2));
    v_next_bal := ROUND(v_current_bal + v_earner_net, 2);

    -- Platform fee & affiliate pool basis (computed from gross_credited so agent cut never shrinks 1.8% pool)
    IF v_gross_credited > 0 AND v_earn_rate > 0 THEN
        v_effective_cpi := ROUND(v_raw_cpi * (v_gross_credited / v_earn_rate), 2);
        v_platform_fee := GREATEST(0.00, ROUND(v_effective_cpi - v_gross_credited, 2));
    ELSE
        v_effective_cpi := 0.00;
        v_platform_fee := 0.00;
    END IF;

    -- MAM #3: Fix ad_impressions.view_count double-count race.
    -- When v_skip_progress = TRUE (/api/seen already buffered +1 in Redis), insert
    -- initial view_count = 0 & today_view_count = 0 (and do NOT force GREATEST(1, ...)
    -- on conflict) so the flush worker's +1 lands at exactly 1 (never 2).
    INSERT INTO public.ad_impressions (
        ad_id, user_email, view_count, today_view_count, last_viewed_at,
        last_earned_at, earned_count, today_earned_count
    )
    VALUES (
        p_ad_id,
        v_email_lower,
        CASE WHEN v_skip_progress THEN 0 ELSE 1 END,
        CASE WHEN v_skip_progress THEN 0 ELSE 1 END,
        now(),
        now(),
        1,
        1
    )
    ON CONFLICT (ad_id, user_email) DO UPDATE SET
        view_count = CASE
            WHEN v_skip_progress THEN COALESCE(public.ad_impressions.view_count, 0)
            ELSE COALESCE(public.ad_impressions.view_count, 0) + 1
        END,
        today_view_count = CASE
            WHEN v_skip_progress THEN COALESCE(public.ad_impressions.today_view_count, 0)
            WHEN public.ad_impressions.last_viewed_at IS NOT NULL
                 AND (public.ad_impressions.last_viewed_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN COALESCE(public.ad_impressions.today_view_count, 0) + 1
            ELSE 1
        END,
        last_viewed_at = CASE
            WHEN v_skip_progress THEN COALESCE(public.ad_impressions.last_viewed_at, now())
            ELSE now()
        END,
        last_earned_at = now(),
        earned_count = GREATEST(COALESCE(public.ad_impressions.earned_count, 0), v_effective_earned_count) + 1,
        today_earned_count = CASE
            WHEN v_effective_last_earned_at IS NOT NULL
                 AND (v_effective_last_earned_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN v_effective_today_earns + 1
            ELSE 1
        END;

    -- Rec #28: Atomic O(1) cohort counter maintenance (uses v_cohort_cap for non-saved parity).
    IF NOT v_skip_progress AND v_cohort_cap > 1 AND v_counter_locked THEN
        IF v_is_exhausted THEN
            UPDATE public.ad_cohort_counters
            SET enrolled_count = 0,
                reserved_slots = 0,
                effective_cap = v_cohort_cap,
                broadening_stage = CASE
                    WHEN v_hold_strict_targeting THEN v_broadening_stage
                    ELSE GREATEST(broadening_stage, v_broadening_stage)
                END,
                updated_at = now()
            WHERE ad_id = p_ad_id;
        ELSIF v_is_fresh_enrollment THEN
            UPDATE public.ad_cohort_counters
            SET enrolled_count = enrolled_count + 1,
                reserved_slots = reserved_slots + GREATEST(0, v_cohort_cap - 1),
                updated_at = now()
            WHERE ad_id = p_ad_id
              AND effective_cap = v_cohort_cap;
        ELSIF v_cc_effective_cap = v_cohort_cap AND COALESCE(v_existing_views, 0) < v_cohort_cap THEN
            IF (COALESCE(v_existing_views, 0) + 1) >= v_cohort_cap THEN
                UPDATE public.ad_cohort_counters
                SET enrolled_count = GREATEST(0, enrolled_count - 1),
                    reserved_slots = GREATEST(0, reserved_slots - 1),
                    updated_at = now()
                WHERE ad_id = p_ad_id;
            ELSE
                UPDATE public.ad_cohort_counters
                SET reserved_slots = GREATEST(0, reserved_slots - 1),
                    updated_at = now()
                WHERE ad_id = p_ad_id;
            END IF;
        END IF;
    END IF;

    v_next_monetized_bool := (NOT v_has_cancelled AND (v_is_monetized OR v_next_clicks >= 500));
    v_next_monetized := CASE WHEN v_next_monetized_bool THEN 'true' ELSE 'false' END;

    -- Updates strictly the claimant's own row (never any agent or affiliate row)
    UPDATE public.users
    SET
        balance = v_next_bal,
        monetization_clicks = v_next_clicks,
        atw_tier = v_next_tier,
        monetized = v_next_monetized,
        monetized_at = CASE WHEN v_next_monetized_bool THEN COALESCE(monetized_at, now()) ELSE monetized_at END,
        last_active_at = now()
    WHERE id = v_user_id;

    -- MANDATORY statement + balanced double-entry ledger writes (Rec #5 & MAM #3 — ZERO silent swallows)
    IF v_gross_credited > 0 THEN
        IF to_regclass('public.payments') IS NULL THEN
            RAISE EXCEPTION 'Cannot credit user earning: public.payments statement table is missing.'
                USING ERRCODE = '42P01';
        END IF;

        v_tx_ref := 'earn_' || replace(gen_random_uuid()::text, '-', '');
        IF v_agent_commission > 0 THEN
            v_comm_tx_ref := v_tx_ref || '_agent_comm';
        END IF;

        v_description := 'Earned from ' || v_brand_name || ' (' || v_category_label || ' • ' || v_source_label || ')';
        v_earning_meta := jsonb_build_object(
            'ad_id', p_ad_id::TEXT,
            'transaction_id', v_tx_ref,
            'brand_name', v_brand_name,
            'advertiser_email', lower(trim(COALESCE(v_ad_owner_email, ''))),
            'ad_category', v_category_key,
            'ad_category_label', v_category_label,
            'is_bidded', v_is_bidded,
            'is_poll', v_is_poll,
            'earning_source', v_source_kind,
            'earning_source_label', v_source_label,
            'raw_cpi', v_raw_cpi,
            'bonus_seconds', v_bonus_seconds,
            'focus_duration_seconds', 20 + v_bonus_seconds,
            'attention_share', ROUND(v_attention_share, 4),
            'gross_amount', v_gross_credited,
            'net_amount', v_earner_net,
            'platform_fee', v_platform_fee,
            'agent_commission_deducted', v_agent_commission,
            'agent_commission_rate', CASE WHEN v_agent_commission > 0 THEN v_agent_rate ELSE 0 END,
            'agent_email', CASE WHEN v_agent_commission > 0 THEN v_agent_email ELSE NULL END,
            'agent_commission_reference', v_comm_tx_ref
        );

        -- 1. Earner net payments row + balanced double-entry ledger pair (exact match: earner_net)
        IF v_earner_net > 0 THEN
            INSERT INTO public.payments (
                user_email, reference, amount, currency, status, type, description, metadata, created_at
            ) VALUES (
                v_email_lower, v_tx_ref, v_earner_net, 'NGN', 'success', 'earning', v_description, v_earning_meta, now()
            )
            ON CONFLICT (reference) DO NOTHING;

            v_earner_net_kobo := ROUND(v_earner_net * 100)::BIGINT;
            PERFORM public.write_double_entry_ledger_pair(
                v_tx_ref,
                v_payer_email,
                v_email_lower,
                v_earner_net_kobo,
                v_owner_user_id,
                v_user_id,
                NULL,
                ROUND(v_next_bal * 100)::BIGINT,
                v_earning_meta || jsonb_build_object('source_type', 'ad_earning')
            );
            v_ledger_written := TRUE;
        END IF;

        -- 2. Agent commission: 64-way sharded credit + referral stats + log + payments row + ledger pair
        IF v_agent_commission > 0 THEN
            IF to_regclass('public.agent_commission_shards') IS NULL THEN
                RAISE EXCEPTION 'Cannot credit agent commission: public.agent_commission_shards table is missing.'
                    USING ERRCODE = '42P01';
            END IF;

            v_agent_sharded := TRUE;
            v_agent_shard := (
                (hashtextextended(v_email_lower || ':' || COALESCE(p_ad_id::TEXT, ''), 0) & 9223372036854775807) % 64
            )::SMALLINT;

            INSERT INTO public.agent_commission_shards (agent_email, shard_id, pending_amount, updated_at)
            VALUES (v_agent_email, v_agent_shard, v_agent_commission, timezone('utc'::text, now()))
            ON CONFLICT (agent_email, shard_id)
            DO UPDATE SET
                pending_amount = ROUND(public.agent_commission_shards.pending_amount + EXCLUDED.pending_amount, 4),
                updated_at = timezone('utc'::text, now());

            UPDATE public.referrals
            SET total_commission_earned = ROUND(COALESCE(total_commission_earned, 0) + v_agent_commission, 2),
                commission_rate = v_agent_rate
            WHERE id = v_ref_id;

            IF to_regclass('public.agent_commission_logs') IS NOT NULL THEN
                INSERT INTO public.agent_commission_logs (
                    agent_email, referee_email, source_type, ad_id, gross_earning, deducted_commission, net_referee_earning, commission_rate
                ) VALUES (
                    v_agent_email, v_email_lower, 'ad_earn', p_ad_id, v_gross_credited, v_agent_commission, v_earner_net, v_agent_rate
                );
            END IF;

            v_comm_meta := jsonb_build_object(
                'ad_id', p_ad_id::TEXT,
                'parent_earning_reference', v_tx_ref,
                'referee_email', v_email_lower,
                'gross_earning', v_gross_credited,
                'net_referee_earning', v_earner_net,
                'commission_amount', v_agent_commission,
                'commission_rate', v_agent_rate,
                'sharded', TRUE
            );

            INSERT INTO public.payments (
                user_email, reference, amount, currency, status, type, description, metadata, created_at
            ) VALUES (
                v_agent_email, v_comm_tx_ref, v_agent_commission, 'NGN', 'success', 'agent_commission',
                'Agent commission from ad earning', v_comm_meta, now()
            )
            ON CONFLICT (reference) DO NOTHING;

            v_agent_comm_kobo := ROUND(v_agent_commission * 100)::BIGINT;
            PERFORM public.write_double_entry_ledger_pair(
                v_comm_tx_ref,
                v_payer_email,
                v_agent_email,
                v_agent_comm_kobo,
                v_owner_user_id,
                v_agent_user_id,
                NULL,
                NULL,
                v_comm_meta || jsonb_build_object('source_type', 'agent_commission')
            );
            v_ledger_written := TRUE;
        END IF;
    END IF;

    -- Rec #28: Always write affiliate yield (1.8% of effective CPI) to 64-way affiliate_yield_shards
    IF v_is_monetized AND v_gross_credited > 0 AND v_effective_cpi > 0 THEN
        v_aff_res := public.credit_affiliate_platform_share_atomic(v_effective_cpi, p_ad_id::TEXT, v_email_lower);
        v_affiliate_credited := COALESCE((v_aff_res->>'success')::boolean, FALSE);
    END IF;

    -- MAM #10: Populate public.user_monetization_daily atomically with committed earn claims.
    -- Zero double-count:
    --   - When v_skip_progress = TRUE (/api/seen already buffered +1 view & +20s base in Redis),
    --     only add bonus focus seconds [0..20] and exact earner net payout (matches payments.amount).
    --   - When v_skip_progress = FALSE (direct earn without prior /api/seen),
    --     also record +1 click and +20s mandatory base attention.
    IF v_skip_progress THEN
        IF v_earner_net > 0 OR v_bonus_seconds > 0 THEN
            INSERT INTO public.user_monetization_daily (
                user_email, day_date, time_spent_seconds, clicks_count, cta_clicks_count, amount_earned_ngn, updated_at
            )
            VALUES (
                v_email_lower,
                v_today_utc,
                GREATEST(0, v_bonus_seconds)::BIGINT,
                0,
                0,
                GREATEST(0, v_earner_net)::NUMERIC(18, 4),
                now()
            )
            ON CONFLICT (user_email, day_date) DO UPDATE SET
                time_spent_seconds = public.user_monetization_daily.time_spent_seconds + EXCLUDED.time_spent_seconds,
                amount_earned_ngn = public.user_monetization_daily.amount_earned_ngn + EXCLUDED.amount_earned_ngn,
                updated_at = now();
        END IF;
    ELSE
        INSERT INTO public.user_monetization_daily (
            user_email, day_date, time_spent_seconds, clicks_count, cta_clicks_count, amount_earned_ngn, updated_at
        )
        VALUES (
            v_email_lower,
            v_today_utc,
            (20 + GREATEST(0, v_bonus_seconds))::BIGINT,
            1,
            0,
            GREATEST(0, v_earner_net)::NUMERIC(18, 4),
            now()
        )
        ON CONFLICT (user_email, day_date) DO UPDATE SET
            time_spent_seconds = public.user_monetization_daily.time_spent_seconds + EXCLUDED.time_spent_seconds,
            clicks_count = LEAST(
                2147483647,
                public.user_monetization_daily.clicks_count::BIGINT + EXCLUDED.clicks_count::BIGINT
            )::INTEGER,
            amount_earned_ngn = public.user_monetization_daily.amount_earned_ngn + EXCLUDED.amount_earned_ngn,
            updated_at = now();
    END IF;

    -- ========================================================================
    -- PHASE 3: ASYNC MILESTONE NOTIFICATION PAYLOAD (Rec #28)
    -- ========================================================================
    IF NOT v_skip_progress
       AND NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_monetized_bool
       AND v_next_clicks >= 500
       AND (NOT v_is_monetized OR v_current_clicks < 500 OR v_next_clicks = 500) THEN
        v_notifications_to_emit := v_notifications_to_emit || jsonb_build_array(
            jsonb_build_object(
                'type', 'monetization_unlocked',
                'title', 'Monetization Unlocked! Welcome to ATW1',
                'message', 'Congratulations! You have reached 500 clicks and unlocked monetization (ATW1, ₦30,000 balance cap). Start earning on ads now, and remember to withdraw promptly.',
                'dedup_lookback_days', 7
            )
        );
    END IF;

    IF NOT v_skip_progress
       AND NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_level >= 2
       AND v_next_level > v_old_level THEN
        v_notifications_to_emit := v_notifications_to_emit || jsonb_build_array(
            jsonb_build_object(
                'type', 'atw_upgraded',
                'title', 'ATW Level Upgraded to ' || v_next_tier,
                'message', 'Congratulations! Your ATW level has increased to ' || v_next_tier ||
                ', raising your new balance cap to ₦' || trim(to_char(v_next_level * 30000, '999,999,990')) ||
                '. Please withdraw your earnings promptly so you don''t hit your limit.',
                'dedup_lookback_days', 180
            )
        );
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'code', 'CLAIMED',
        'new_balance', v_next_bal,
        'credited', v_earner_net,
        'net_credited', v_earner_net,
        'earner_net_amount', v_earner_net,
        'gross_credited', v_gross_credited,
        'platform_fee', v_platform_fee,
        'agent_commission_applied', TRUE,
        'agent_commission_amount', v_agent_commission,
        'agent_commission_rate', CASE WHEN v_agent_commission > 0 THEN v_agent_rate ELSE 0 END,
        'agent_email', CASE WHEN v_agent_commission > 0 THEN v_agent_email ELSE NULL END,
        'agent_commission_reference', v_comm_tx_ref,
        'agent_commission_sharded', v_agent_sharded,
        'raw_cpi', v_raw_cpi,
        'raw_earn_rate', v_earn_rate,
        'bonus_seconds', v_bonus_seconds,
        'attention_share', ROUND(v_attention_share, 4),
        'affiliate_credited', v_affiliate_credited,
        'ledger_entries_written', v_ledger_written,
        'is_exempt', v_is_exempt,
        'is_capped', v_is_capped,
        'holding_cap', v_holding_cap,
        'clicks', v_next_clicks,
        'atw_tier', v_next_tier,
        'atw_level', v_next_level,
        'prev_atw_tier', v_current_tier,
        'prev_monetized', v_is_monetized,
        'is_monetized', v_next_monetized_bool,
        'monetized', v_next_monetized_bool,
        'has_cancelled_monetization', v_has_cancelled,
        'attention_worth_score', v_attention_score,
        'monetization_notified', v_monetization_notified,
        'atw_notified', v_atw_notified,
        'notifications_to_emit', v_notifications_to_emit,
        'is_exhausted', v_is_exhausted,
        'from_completed_ads', v_from_completed_ads,
        'progress_skipped', v_skip_progress,
        'last_earned_at', now(),
        'earned_count', v_effective_earned_count + 1,
        'views_used', CASE WHEN v_skip_progress THEN GREATEST(1, COALESCE(v_existing_views, 1)) ELSE COALESCE(v_existing_views, 0) + 1 END,
        'today_views_used', CASE WHEN v_skip_progress THEN GREATEST(1, COALESCE(v_existing_today_views, 1)) ELSE COALESCE(v_existing_today_views, 0) + 1 END,
        'max_views', v_effective_cap,
        'effective_user_cap', v_effective_cap,
        'daily_user_cap', v_daily_user_cap,
        'min_spacing_ms', v_min_spacing_ms,
        'is_rollover', v_is_rollover,
        'broadening_stage', v_broadening_stage,
        'transaction_reference', v_tx_ref,
        'earning_metadata', v_earning_meta
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Campaign or account busy, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) TO service_role;

-- Repeat explicit service_role lockdown for re-declared SECURITY DEFINER functions (matches 20261229000000)
REVOKE ALL ON FUNCTION public.apply_advertiser_audience_event(UUID, UUID, SMALLINT, SMALLINT, SMALLINT, SMALLINT, INTEGER, TIMESTAMPTZ, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_advertiser_audience_summary(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_advertiser_audience_count(UUID, INT, INT, INT, INT, INT, INT, INT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.match_viewer_saved_audiences(UUID, UUID[]) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.apply_advertiser_audience_event(UUID, UUID, SMALLINT, SMALLINT, SMALLINT, SMALLINT, INTEGER, TIMESTAMPTZ, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_advertiser_audience_summary(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_advertiser_audience_count(UUID, INT, INT, INT, INT, INT, INT, INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.match_viewer_saved_audiences(UUID, UUID[]) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

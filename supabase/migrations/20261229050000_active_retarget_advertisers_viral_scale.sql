-- ==============================================================================
-- Migration: 20261229050000_active_retarget_advertisers_viral_scale.sql
-- Purpose (Viral-Scale 2-Tier Saved Audience Retargeting):
--   1. Create `public.active_retarget_advertisers` (1 row per advertiser with
--      >= 1 live, unpaused, uncompleted, non-moderated retargeting ad on
--      `public.addsactive`), protected by strict `service_role`-only RLS.
--   2. Create pure helper `public.paayh_active_retarget_advertiser_id(JSONB)`
--      and lightweight lifecycle-only triggers on `public.addsactive`:
--        - `trg_active_retarget_adv_ins`: AFTER INSERT (only when retarget_spec IS NOT NULL)
--        - `trg_active_retarget_adv_del`: AFTER DELETE (only when retarget_spec IS NOT NULL)
--        - `trg_active_retarget_adv_upd`: AFTER UPDATE OF
--            completed_at, is_paused, retarget_spec, admin_statement [, status]
--          (NEVER fires on views, clicks, impression_count, or other counters!)
--      Uses canonical ascending UUID lock order and race-free decrement->delete.
--   3. Idempotently backfill `public.active_retarget_advertisers` AFTER creating
--      the triggers in the same transaction so zero concurrent writes are lost.
--   4. Provide O(1) / bounded atomic RPCs (`service_role` only):
--        - `public.get_active_retarget_status(p_limit INT DEFAULT 200)` ->
--            fast-exit `hasActive = false`, direct list `<= 200`, or `capped = true`
--            signal to switch to viewer-first intersection (reads <= p_limit + 1 rows).
--        - `public.filter_active_retarget_advertisers(p_advertiser_ids UUID[])` ->
--            pure PK lookup intersecting viewer's <= 100 recent advertisers in O(K)
--            even with 100K+ active retargeting advertisers.
--        - `public.get_viewer_recent_advertiser_ids(p_viewer_id UUID, p_limit INT DEFAULT 100)` ->
--            uses `idx_advertiser_audience_viewer_recent` and excludes cleared advertisers.
--        - `public.get_active_retarget_advertiser_ids()` ->
--            updated to read from tiny `public.active_retarget_advertisers` (bounded LIMIT 5000).
--        - `public.reconcile_active_retarget_advertisers()` ->
--            maintenance self-heal helper (advisory-locked diff upsert/delete).
--
-- Note on timestamps: `20261229030000*` and `20261229040000*` are already used
-- locally by bookmark-pin audit fixes and ad geo distribution migrations.
-- Companion non-transactional concurrent index migration:
--   `20261229050100_advertiser_audience_engaged_include_last_seen.sql`
-- LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ------------------------------------------------------------------------------
-- 1. Compact active retargeting advertiser counter table (service_role only)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.active_retarget_advertisers (
  advertiser_id UUID PRIMARY KEY,
  active_ad_count INTEGER NOT NULL DEFAULT 0 CHECK (active_ad_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.active_retarget_advertisers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.active_retarget_advertisers FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.active_retarget_advertisers TO service_role;

-- ------------------------------------------------------------------------------
-- 2. Pure eligibility helper (matches live feed & moderation rules)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.paayh_active_retarget_advertiser_id(p_row JSONB)
RETURNS UUID
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_spec JSONB;
  v_adv TEXT;
  v_paused TEXT;
  v_stmt TEXT;
  v_status TEXT;
BEGIN
  IF p_row IS NULL THEN
    RETURN NULL;
  END IF;
  IF NULLIF(btrim(COALESCE(p_row->>'completed_at', '')), '') IS NOT NULL THEN
    RETURN NULL;
  END IF;
  v_paused := lower(btrim(COALESCE(p_row->>'is_paused', '')));
  IF v_paused IN ('true', 't', '1', 'yes') THEN
    RETURN NULL;
  END IF;
  v_stmt := upper(btrim(COALESCE(p_row->>'admin_statement', '')));
  IF v_stmt ~ '^(REJECTED|BLOCKED|CANCELLED|DEACTIVATED|BANNED):' THEN
    RETURN NULL;
  END IF;
  v_status := lower(btrim(COALESCE(p_row->>'status', '')));
  IF v_status IN ('cancelled', 'canceled', 'rejected', 'blocked', 'deactivated', 'banned') THEN
    RETURN NULL;
  END IF;
  v_spec := p_row->'retarget_spec';
  IF v_spec IS NULL OR jsonb_typeof(v_spec) <> 'object' THEN
    RETURN NULL;
  END IF;
  IF lower(btrim(COALESCE(v_spec->>'mode', ''))) = 'off' THEN
    RETURN NULL;
  END IF;
  v_adv := lower(btrim(COALESCE(v_spec->>'advertiserId', '')));
  IF v_adv ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN v_adv::UUID;
  END IF;
  RETURN NULL;
END;
$$;

-- ------------------------------------------------------------------------------
-- 3. Lightweight lifecycle-only trigger function (zero firing on views/clicks)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_sync_active_retarget_advertisers()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old_adv UUID := NULL;
  v_new_adv UUID := NULL;
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_next_cnt INTEGER;
  v_first_adv UUID;
  v_second_adv UUID;
  v_first_delta INTEGER;
  v_second_delta INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_old_adv := public.paayh_active_retarget_advertiser_id(to_jsonb(OLD));
  ELSIF TG_OP = 'INSERT' THEN
    v_new_adv := public.paayh_active_retarget_advertiser_id(to_jsonb(NEW));
  ELSE
    v_old_adv := public.paayh_active_retarget_advertiser_id(to_jsonb(OLD));
    v_new_adv := public.paayh_active_retarget_advertiser_id(to_jsonb(NEW));
  END IF;

  -- Fast no-op when effective active retarget advertiser did not change
  IF v_old_adv IS NOT DISTINCT FROM v_new_adv THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  -- Canonical ascending UUID lock order prevents AB/BA deadlocks if advertiserId ever changes
  IF v_old_adv IS NOT NULL AND v_new_adv IS NOT NULL THEN
    IF v_old_adv < v_new_adv THEN
      v_first_adv := v_old_adv;
      v_first_delta := -1;
      v_second_adv := v_new_adv;
      v_second_delta := 1;
    ELSE
      v_first_adv := v_new_adv;
      v_first_delta := 1;
      v_second_adv := v_old_adv;
      v_second_delta := -1;
    END IF;
  ELSIF v_old_adv IS NOT NULL THEN
    v_first_adv := v_old_adv;
    v_first_delta := -1;
    v_second_adv := NULL;
    v_second_delta := 0;
  ELSE
    v_first_adv := v_new_adv;
    v_first_delta := 1;
    v_second_adv := NULL;
    v_second_delta := 0;
  END IF;

  IF v_first_delta > 0 THEN
    INSERT INTO public.active_retarget_advertisers (advertiser_id, active_ad_count, updated_at)
    VALUES (v_first_adv, 1, v_now)
    ON CONFLICT (advertiser_id) DO UPDATE SET
      active_ad_count = public.active_retarget_advertisers.active_ad_count + 1,
      updated_at = v_now;
  ELSIF v_first_delta < 0 THEN
    UPDATE public.active_retarget_advertisers
    SET active_ad_count = GREATEST(0, active_ad_count - 1),
        updated_at = v_now
    WHERE advertiser_id = v_first_adv
    RETURNING active_ad_count INTO v_next_cnt;
    IF FOUND AND v_next_cnt <= 0 THEN
      DELETE FROM public.active_retarget_advertisers
      WHERE advertiser_id = v_first_adv
        AND active_ad_count <= 0;
    END IF;
  END IF;

  IF v_second_adv IS NOT NULL THEN
    IF v_second_delta > 0 THEN
      INSERT INTO public.active_retarget_advertisers (advertiser_id, active_ad_count, updated_at)
      VALUES (v_second_adv, 1, v_now)
      ON CONFLICT (advertiser_id) DO UPDATE SET
        active_ad_count = public.active_retarget_advertisers.active_ad_count + 1,
        updated_at = v_now;
    ELSIF v_second_delta < 0 THEN
      UPDATE public.active_retarget_advertisers
      SET active_ad_count = GREATEST(0, active_ad_count - 1),
          updated_at = v_now
      WHERE advertiser_id = v_second_adv
      RETURNING active_ad_count INTO v_next_cnt;
      IF FOUND AND v_next_cnt <= 0 THEN
        DELETE FROM public.active_retarget_advertisers
        WHERE advertiser_id = v_second_adv
          AND active_ad_count <= 0;
      END IF;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION public.trg_sync_active_retarget_advertisers() FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------------------------
-- 4. Attach triggers BEFORE backfill so zero concurrent writes are missed
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_update_cols TEXT := 'completed_at, is_paused, retarget_spec, admin_statement';
BEGIN
  IF to_regclass('public.addsactive') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'addsactive'
        AND column_name = 'status'
    ) THEN
      v_update_cols := v_update_cols || ', status';
    END IF;

    DROP TRIGGER IF EXISTS trg_active_retarget_adv_ins ON public.addsactive;
    CREATE TRIGGER trg_active_retarget_adv_ins
      AFTER INSERT ON public.addsactive
      FOR EACH ROW
      WHEN (NEW.retarget_spec IS NOT NULL)
      EXECUTE FUNCTION public.trg_sync_active_retarget_advertisers();

    DROP TRIGGER IF EXISTS trg_active_retarget_adv_del ON public.addsactive;
    CREATE TRIGGER trg_active_retarget_adv_del
      AFTER DELETE ON public.addsactive
      FOR EACH ROW
      WHEN (OLD.retarget_spec IS NOT NULL)
      EXECUTE FUNCTION public.trg_sync_active_retarget_advertisers();

    DROP TRIGGER IF EXISTS trg_active_retarget_adv_upd ON public.addsactive;
    EXECUTE format(
      'CREATE TRIGGER trg_active_retarget_adv_upd '
      'AFTER UPDATE OF %s ON public.addsactive '
      'FOR EACH ROW '
      'WHEN (OLD.retarget_spec IS NOT NULL OR NEW.retarget_spec IS NOT NULL) '
      'EXECUTE FUNCTION public.trg_sync_active_retarget_advertisers()',
      v_update_cols
    );
  END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. Idempotent backfill from live addsactive rows (uses partial retarget index)
-- ------------------------------------------------------------------------------
DELETE FROM public.active_retarget_advertisers;

DO $$
BEGIN
  IF to_regclass('public.addsactive') IS NOT NULL THEN
    INSERT INTO public.active_retarget_advertisers (advertiser_id, active_ad_count, updated_at)
    SELECT
      sub.adv_id,
      COUNT(*)::INTEGER,
      timezone('utc'::text, now())
    FROM (
      SELECT public.paayh_active_retarget_advertiser_id(to_jsonb(a)) AS adv_id
      FROM public.addsactive a
      WHERE a.completed_at IS NULL
        AND COALESCE(a.is_paused, FALSE) = FALSE
        AND a.retarget_spec IS NOT NULL
    ) sub
    WHERE sub.adv_id IS NOT NULL
    GROUP BY sub.adv_id;
  END IF;
END;
$$;

-- ------------------------------------------------------------------------------
-- 6. O(1) / Bounded atomic RPCs (service_role only)
-- ------------------------------------------------------------------------------

-- Returns bounded status (reads at most p_limit + 1 rows even with 1M+ active advertisers).
CREATE OR REPLACE FUNCTION public.get_active_retarget_status(
  p_limit INT DEFAULT 200
)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '1500ms'
AS $$
  WITH params AS (
    SELECT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000)) AS lim
  ),
  sample AS (
    SELECT a.advertiser_id
    FROM public.active_retarget_advertisers a, params p
    WHERE a.active_ad_count > 0
    ORDER BY a.advertiser_id ASC
    LIMIT (SELECT lim + 1 FROM params)
  ),
  agg AS (
    SELECT
      COUNT(*)::INT AS sample_cnt,
      COALESCE(array_agg(s.advertiser_id ORDER BY s.advertiser_id ASC), ARRAY[]::UUID[]) AS sample_ids
    FROM sample s
  )
  SELECT jsonb_build_object(
    'hasActive', (agg.sample_cnt > 0),
    'capped', (agg.sample_cnt > p.lim),
    'activeCount', agg.sample_cnt,
    'advertiserIds', CASE WHEN agg.sample_cnt > p.lim THEN '[]'::jsonb ELSE to_jsonb(agg.sample_ids) END
  )
  FROM agg, params p;
$$;

REVOKE ALL ON FUNCTION public.get_active_retarget_status(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_retarget_status(INT) TO service_role;

-- Pure PK intersection for viewer-first Tier 2 lookup (O(K), K <= 200).
CREATE OR REPLACE FUNCTION public.filter_active_retarget_advertisers(
  p_advertiser_ids UUID[]
)
RETURNS UUID[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '1500ms'
AS $$
  WITH target AS (
    SELECT DISTINCT u.adv_id AS advertiser_id
    FROM unnest(COALESCE(p_advertiser_ids, ARRAY[]::UUID[])) AS u(adv_id)
    WHERE u.adv_id IS NOT NULL
    LIMIT 200
  )
  SELECT COALESCE(array_agg(a.advertiser_id ORDER BY a.advertiser_id ASC), ARRAY[]::UUID[])
  FROM public.active_retarget_advertisers a
  JOIN target t ON t.advertiser_id = a.advertiser_id
  WHERE a.active_ad_count > 0;
$$;

REVOKE ALL ON FUNCTION public.filter_active_retarget_advertisers(UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.filter_active_retarget_advertisers(UUID[]) TO service_role;

-- Viewer-first recent interacted advertisers (uses idx_advertiser_audience_viewer_recent,
-- excludes cleared advertisers so pre-clear rows never pollute the top-100 window).
CREATE OR REPLACE FUNCTION public.get_viewer_recent_advertiser_ids(
  p_viewer_id UUID,
  p_limit INT DEFAULT 100
)
RETURNS UUID[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '1500ms'
AS $$
  WITH params AS (
    SELECT GREATEST(1, LEAST(COALESCE(p_limit, 100), 200)) AS lim
  ),
  recent AS (
    SELECT a.advertiser_id, a.last_seen_at
    FROM public.advertiser_audience a
    LEFT JOIN public.advertiser_audience_stats st ON st.advertiser_id = a.advertiser_id
    WHERE a.viewer_id = p_viewer_id
      AND (st.cleared_at IS NULL OR a.last_seen_at > st.cleared_at)
    ORDER BY a.last_seen_at DESC
    LIMIT (SELECT lim FROM params)
  )
  SELECT COALESCE(array_agg(r.advertiser_id ORDER BY r.last_seen_at DESC), ARRAY[]::UUID[])
  FROM recent r;
$$;

REVOKE ALL ON FUNCTION public.get_viewer_recent_advertiser_ids(UUID, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_viewer_recent_advertiser_ids(UUID, INT) TO service_role;

-- Update legacy RPC to read from compact `active_retarget_advertisers` table
-- (bounded LIMIT 5000 for OOM safety; feed hot path uses get_active_retarget_status).
CREATE OR REPLACE FUNCTION public.get_active_retarget_advertiser_ids()
RETURNS UUID[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '2000ms'
AS $$
  SELECT COALESCE(array_agg(s.advertiser_id ORDER BY s.advertiser_id ASC), ARRAY[]::UUID[])
  FROM (
    SELECT a.advertiser_id
    FROM public.active_retarget_advertisers a
    WHERE a.active_ad_count > 0
    ORDER BY a.advertiser_id ASC
    LIMIT 5000
  ) s;
$$;

REVOKE ALL ON FUNCTION public.get_active_retarget_advertiser_ids() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_retarget_advertiser_ids() TO service_role;

-- Advisory-locked self-healing reconciliation RPC for ops/maintenance.
CREATE OR REPLACE FUNCTION public.reconcile_active_retarget_advertisers()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '30s'
SET lock_timeout = '5s'
AS $$
DECLARE
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_upserted INT := 0;
  v_deleted INT := 0;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('reconcile_active_retarget_advs', 0)) THEN
    RETURN jsonb_build_object('success', false, 'code', 'BUSY');
  END IF;

  WITH actual AS (
    SELECT
      sub.adv_id AS advertiser_id,
      COUNT(*)::INTEGER AS active_ad_count
    FROM (
      SELECT public.paayh_active_retarget_advertiser_id(to_jsonb(a)) AS adv_id
      FROM public.addsactive a
      WHERE a.completed_at IS NULL
        AND COALESCE(a.is_paused, FALSE) = FALSE
        AND a.retarget_spec IS NOT NULL
    ) sub
    WHERE sub.adv_id IS NOT NULL
    GROUP BY sub.adv_id
  ),
  del AS (
    DELETE FROM public.active_retarget_advertisers cur
    WHERE NOT EXISTS (
      SELECT 1 FROM actual act WHERE act.advertiser_id = cur.advertiser_id
    )
    RETURNING cur.advertiser_id
  ),
  ups AS (
    INSERT INTO public.active_retarget_advertisers (advertiser_id, active_ad_count, updated_at)
    SELECT act.advertiser_id, act.active_ad_count, v_now
    FROM actual act
    ON CONFLICT (advertiser_id) DO UPDATE SET
      active_ad_count = EXCLUDED.active_ad_count,
      updated_at = v_now
    WHERE public.active_retarget_advertisers.active_ad_count IS DISTINCT FROM EXCLUDED.active_ad_count
    RETURNING advertiser_id
  )
  SELECT
    (SELECT COUNT(*)::INT FROM ups),
    (SELECT COUNT(*)::INT FROM del)
  INTO v_upserted, v_deleted;

  RETURN jsonb_build_object(
    'success', true,
    'upserted', v_upserted,
    'deleted', v_deleted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_active_retarget_advertisers() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_active_retarget_advertisers() TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

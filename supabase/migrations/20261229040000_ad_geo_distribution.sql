-- ==============================================================================
-- Migration: 20261229040000_ad_geo_distribution.sql
-- Purpose (500M+ Scale — Per-Ad Viewer & Click Location Distribution):
--   1. Instant metadata-only DDL (PostgreSQL 11+, zero table rewrite/scan):
--      Add `geo_views`, `geo_clicks`, `geo_region_views`, `geo_region_clicks`
--      JSONB NOT NULL DEFAULT '{}'::JSONB across ad lifecycle & insight tables.
--   2. Bounded JSONB helpers:
--      - `public.merge_geo_jsonb_add(base, delta, max_keys)` (additive flush merge)
--      - `public.merge_geo_jsonb_max(base, other, max_keys)` (monotonic archive merge)
--      Country maps use max_keys = 260 (lossless across all ~249 ISO-2 + XX codes).
--      Region maps use max_keys = 100 (top 99 CC-RR keys + '__OTHER__' tail bucket).
--   3. `public.flush_ad_geo_batch(p_rows JSONB)` (service_role only):
--      Canonical lock order `addsactive` -> `completed_ads` -> `addscompleted`
--      (`id ASC`), updates completed tables only when absent from `addsactive`,
--      aggregates duplicate ad_ids safely, drops orphans cleanly.
--   4. Update `public.archive_completed_ad(p_ad_id UUID)` preserving ALL
--      `20261229030000` + `20261229010000` (`reminder_sent_count`) invariants
--      while merging geo JSONB maps monotonically on conflict.
--
--   LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ------------------------------------------------------------------------------
-- 1. Metadata-only JSONB columns across ad lifecycle & insight tables
-- ------------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.adds
  ADD COLUMN IF NOT EXISTS geo_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_clicks JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_clicks JSONB NOT NULL DEFAULT '{}'::JSONB;

ALTER TABLE IF EXISTS public.addsactive
  ADD COLUMN IF NOT EXISTS geo_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_clicks JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_clicks JSONB NOT NULL DEFAULT '{}'::JSONB;

ALTER TABLE IF EXISTS public.completed_ads
  ADD COLUMN IF NOT EXISTS geo_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_clicks JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_clicks JSONB NOT NULL DEFAULT '{}'::JSONB;

ALTER TABLE IF EXISTS public.addscompleted
  ADD COLUMN IF NOT EXISTS geo_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_clicks JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_clicks JSONB NOT NULL DEFAULT '{}'::JSONB;

ALTER TABLE IF EXISTS public.successful_ads
  ADD COLUMN IF NOT EXISTS geo_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_clicks JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_clicks JSONB NOT NULL DEFAULT '{}'::JSONB;

ALTER TABLE IF EXISTS public.unsuccessful_ads
  ADD COLUMN IF NOT EXISTS geo_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_clicks JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_clicks JSONB NOT NULL DEFAULT '{}'::JSONB;

ALTER TABLE IF EXISTS public.archived_ads
  ADD COLUMN IF NOT EXISTS geo_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_clicks JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_views JSONB NOT NULL DEFAULT '{}'::JSONB,
  ADD COLUMN IF NOT EXISTS geo_region_clicks JSONB NOT NULL DEFAULT '{}'::JSONB;

-- ------------------------------------------------------------------------------
-- 2. Bounded additive JSONB merge (zero data loss; tail folds into '__OTHER__')
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.merge_geo_jsonb_add(
  p_base JSONB,
  p_delta JSONB,
  p_max_keys INT DEFAULT 260
)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
AS $$
  WITH safe_base AS (
    SELECT
      upper(trim(e.key)) AS k,
      CASE
        WHEN e.value ~ '^\d+$' AND (char_length(e.value) <= 18 OR (char_length(e.value) = 19 AND e.value <= '9223372036854775807'))
          THEN e.value::BIGINT
        ELSE 0::BIGINT
      END AS v
    FROM jsonb_each_text(
      CASE WHEN p_base IS NOT NULL AND jsonb_typeof(p_base) = 'object' THEN p_base ELSE '{}'::JSONB END
    ) AS e(key, value)
    WHERE trim(e.key) <> ''
      AND e.value ~ '^\d+$'
      AND (char_length(e.value) <= 18 OR (char_length(e.value) = 19 AND e.value <= '9223372036854775807'))
      AND ltrim(e.value, '0') <> ''
  ),
  safe_delta AS (
    SELECT
      upper(trim(e.key)) AS k,
      CASE
        WHEN e.value ~ '^\d+$' AND (char_length(e.value) <= 18 OR (char_length(e.value) = 19 AND e.value <= '9223372036854775807'))
          THEN e.value::BIGINT
        ELSE 0::BIGINT
      END AS v
    FROM jsonb_each_text(
      CASE WHEN p_delta IS NOT NULL AND jsonb_typeof(p_delta) = 'object' THEN p_delta ELSE '{}'::JSONB END
    ) AS e(key, value)
    WHERE trim(e.key) <> ''
      AND e.value ~ '^\d+$'
      AND (char_length(e.value) <= 18 OR (char_length(e.value) = 19 AND e.value <= '9223372036854775807'))
      AND ltrim(e.value, '0') <> ''
  ),
  summed AS (
    SELECT k, LEAST(SUM(v), 9223372036854775807::NUMERIC)::BIGINT AS v
    FROM (
      SELECT k, v FROM safe_base
      UNION ALL
      SELECT k, v FROM safe_delta
    ) u
    GROUP BY k
  ),
  totals AS (
    SELECT COUNT(*)::INT AS cnt FROM summed
  ),
  capped AS (
    SELECT
      CASE
        WHEN t.cnt <= GREATEST(2, COALESCE(p_max_keys, 260)) THEN s.k
        WHEN s.k = '__OTHER__' THEN '__OTHER__'
        WHEN ROW_NUMBER() OVER (
          ORDER BY (s.k = '__OTHER__') ASC, s.v DESC, s.k ASC
        ) <= GREATEST(1, COALESCE(p_max_keys, 260) - 1) THEN s.k
        ELSE '__OTHER__'
      END AS k,
      s.v
    FROM summed s
    CROSS JOIN totals t
  ),
  final_agg AS (
    SELECT k, LEAST(SUM(v), 9223372036854775807::NUMERIC)::BIGINT AS v
    FROM capped
    GROUP BY k
  )
  SELECT COALESCE(jsonb_object_agg(k, to_jsonb(v)), '{}'::JSONB)
  FROM final_agg;
$$;

-- ------------------------------------------------------------------------------
-- 3. Bounded monotonic max JSONB merge (used on archive conflict upsert)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.merge_geo_jsonb_max(
  p_base JSONB,
  p_other JSONB,
  p_max_keys INT DEFAULT 260
)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
AS $$
  WITH safe_base AS (
    SELECT
      upper(trim(e.key)) AS k,
      CASE
        WHEN e.value ~ '^\d+$' AND (char_length(e.value) <= 18 OR (char_length(e.value) = 19 AND e.value <= '9223372036854775807'))
          THEN e.value::BIGINT
        ELSE 0::BIGINT
      END AS v
    FROM jsonb_each_text(
      CASE WHEN p_base IS NOT NULL AND jsonb_typeof(p_base) = 'object' THEN p_base ELSE '{}'::JSONB END
    ) AS e(key, value)
    WHERE trim(e.key) <> ''
      AND e.value ~ '^\d+$'
      AND (char_length(e.value) <= 18 OR (char_length(e.value) = 19 AND e.value <= '9223372036854775807'))
      AND ltrim(e.value, '0') <> ''
  ),
  safe_other AS (
    SELECT
      upper(trim(e.key)) AS k,
      CASE
        WHEN e.value ~ '^\d+$' AND (char_length(e.value) <= 18 OR (char_length(e.value) = 19 AND e.value <= '9223372036854775807'))
          THEN e.value::BIGINT
        ELSE 0::BIGINT
      END AS v
    FROM jsonb_each_text(
      CASE WHEN p_other IS NOT NULL AND jsonb_typeof(p_other) = 'object' THEN p_other ELSE '{}'::JSONB END
    ) AS e(key, value)
    WHERE trim(e.key) <> ''
      AND e.value ~ '^\d+$'
      AND (char_length(e.value) <= 18 OR (char_length(e.value) = 19 AND e.value <= '9223372036854775807'))
      AND ltrim(e.value, '0') <> ''
  ),
  maxed AS (
    SELECT k, MAX(v)::BIGINT AS v
    FROM (
      SELECT k, v FROM safe_base
      UNION ALL
      SELECT k, v FROM safe_other
    ) u
    GROUP BY k
  ),
  totals AS (
    SELECT COUNT(*)::INT AS cnt FROM maxed
  ),
  capped AS (
    SELECT
      CASE
        WHEN t.cnt <= GREATEST(2, COALESCE(p_max_keys, 260)) THEN m.k
        WHEN m.k = '__OTHER__' THEN '__OTHER__'
        WHEN ROW_NUMBER() OVER (
          ORDER BY (m.k = '__OTHER__') ASC, m.v DESC, m.k ASC
        ) <= GREATEST(1, COALESCE(p_max_keys, 260) - 1) THEN m.k
        ELSE '__OTHER__'
      END AS k,
      m.v
    FROM maxed m
    CROSS JOIN totals t
  ),
  final_agg AS (
    SELECT k, LEAST(SUM(v), 9223372036854775807::NUMERIC)::BIGINT AS v
    FROM capped
    GROUP BY k
  )
  SELECT COALESCE(jsonb_object_agg(k, to_jsonb(v)), '{}'::JSONB)
  FROM final_agg;
$$;

-- ------------------------------------------------------------------------------
-- 3b. Idempotency ledger for exactly-once geo batch flushes (crash & timeout safe)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ad_geo_flush_batches (
  idem_id TEXT PRIMARY KEY,
  flushed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ad_geo_flush_batches_flushed_at -- ci:allow-blocking-index (new empty table)
  ON public.ad_geo_flush_batches (flushed_at);

ALTER TABLE public.ad_geo_flush_batches ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.ad_geo_flush_batches FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ad_geo_flush_batches TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Batch Flush RPC (canonical lock order, O(N) SQL aggregation, batch-level
--    idempotency, orphan-safe, deterministic 30d retention pruning)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.flush_ad_geo_batch(
  p_rows JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '8000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_ad_ids UUID[] := '{}'::UUID[];
  v_active_ids UUID[] := '{}'::UUID[];
  v_completed_ids UUID[] := '{}'::UUID[];
  v_legacy_ids UUID[] := '{}'::UUID[];
  v_flushed_ads INT := 0;
  v_raw_count INT := 0;
  v_accepted_count INT := 0;
  v_inserted_idem_count INT := 0;
  v_duplicate_rows INT := 0;
  v_agg_rows JSONB := '[]'::JSONB;
  v_agg_count INT := 0;
  v_dropped_orphans INT := 0;
BEGIN
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) = 0 THEN
    RETURN jsonb_build_object('success', true, 'flushed_ads', 0, 'dropped_orphans', 0, 'duplicate_rows', 0);
  END IF;

  -- Batch-level idempotency + O(N) set-based aggregation:
  -- Distinct idem_ids are inserted ONCE in canonical ASC order (1 row per flush batch
  -- of up to 500 ads, while staying backwards-compatible with legacy per-ad idem_ids).
  WITH raw_rows AS (
    SELECT
      r.ad_id,
      CASE
        WHEN NULLIF(trim(COALESCE(r.idem_id, '')), '') IS NULL THEN NULL
        WHEN char_length(trim(r.idem_id)) <= 200 THEN trim(r.idem_id)
        ELSE 'sha256:' || encode(sha256(convert_to(trim(r.idem_id), 'UTF8')), 'hex')
      END AS idem_id,
      COALESCE(r.views, '{}'::JSONB) AS views,
      COALESCE(r.clicks, '{}'::JSONB) AS clicks,
      COALESCE(r.region_views, '{}'::JSONB) AS region_views,
      COALESCE(r.region_clicks, '{}'::JSONB) AS region_clicks
    FROM jsonb_to_recordset(p_rows) AS r(
      ad_id UUID,
      idem_id TEXT,
      views JSONB,
      clicks JSONB,
      region_views JSONB,
      region_clicks JSONB
    )
    WHERE r.ad_id IS NOT NULL
  ),
  distinct_idems AS (
    SELECT DISTINCT idem_id
    FROM raw_rows
    WHERE idem_id IS NOT NULL
    ORDER BY idem_id ASC
  ),
  inserted_idems AS (
    INSERT INTO public.ad_geo_flush_batches (idem_id)
    SELECT idem_id
    FROM distinct_idems
    ON CONFLICT (idem_id) DO NOTHING
    RETURNING idem_id
  ),
  accepted_rows AS (
    SELECT rr.*
    FROM raw_rows rr
    LEFT JOIN inserted_idems ii ON ii.idem_id = rr.idem_id
    WHERE rr.idem_id IS NULL
       OR ii.idem_id IS NOT NULL
  ),
  entries AS (
    SELECT
      a.ad_id,
      f.kind,
      f.max_keys,
      upper(trim(e.key)) AS k,
      CASE
        WHEN e.value ~ '^\d+$' AND (char_length(e.value) <= 18 OR (char_length(e.value) = 19 AND e.value <= '9223372036854775807'))
          THEN e.value::BIGINT
        ELSE 0::BIGINT
      END AS v
    FROM accepted_rows a
    CROSS JOIN LATERAL (VALUES
      ('v',  a.views,         260),
      ('c',  a.clicks,        260),
      ('rv', a.region_views,  100),
      ('rc', a.region_clicks, 100)
    ) AS f(kind, payload, max_keys)
    CROSS JOIN LATERAL jsonb_each_text(
      CASE
        WHEN f.payload IS NOT NULL AND jsonb_typeof(f.payload) = 'object' THEN f.payload
        ELSE '{}'::JSONB
      END
    ) AS e(key, value)
    WHERE trim(e.key) <> ''
      AND e.value ~ '^\d+$'
      AND (char_length(e.value) <= 18 OR (char_length(e.value) = 19 AND e.value <= '9223372036854775807'))
      AND ltrim(e.value, '0') <> ''
  ),
  summed AS (
    SELECT ad_id, kind, max_keys, k, LEAST(SUM(v), 9223372036854775807::NUMERIC)::BIGINT AS v
    FROM entries
    GROUP BY ad_id, kind, max_keys, k
  ),
  ranked AS (
    SELECT
      ad_id,
      kind,
      max_keys,
      k,
      v,
      COUNT(*) OVER (PARTITION BY ad_id, kind) AS cnt,
      ROW_NUMBER() OVER (
        PARTITION BY ad_id, kind
        ORDER BY (k = '__OTHER__') ASC, v DESC, k ASC
      ) AS rn
    FROM summed
  ),
  capped AS (
    SELECT
      ad_id,
      kind,
      CASE
        WHEN cnt <= GREATEST(2, max_keys) THEN k
        WHEN k = '__OTHER__' THEN '__OTHER__'
        WHEN rn <= GREATEST(1, max_keys - 1) THEN k
        ELSE '__OTHER__'
      END AS k,
      LEAST(SUM(v), 9223372036854775807::NUMERIC)::BIGINT AS v
    FROM ranked
    GROUP BY 1, 2, 3
  ),
  per_kind AS (
    SELECT ad_id, kind, jsonb_object_agg(k, to_jsonb(v)) AS obj
    FROM capped
    GROUP BY ad_id, kind
  ),
  distinct_ads AS (
    SELECT DISTINCT ad_id
    FROM accepted_rows
  ),
  agg AS (
    SELECT
      d.ad_id,
      COALESCE(kv.obj,  '{}'::JSONB) AS views,
      COALESCE(kc.obj,  '{}'::JSONB) AS clicks,
      COALESCE(krv.obj, '{}'::JSONB) AS region_views,
      COALESCE(krc.obj, '{}'::JSONB) AS region_clicks
    FROM distinct_ads d
    LEFT JOIN per_kind kv  ON kv.ad_id  = d.ad_id AND kv.kind  = 'v'
    LEFT JOIN per_kind kc  ON kc.ad_id  = d.ad_id AND kc.kind  = 'c'
    LEFT JOIN per_kind krv ON krv.ad_id = d.ad_id AND krv.kind = 'rv'
    LEFT JOIN per_kind krc ON krc.ad_id = d.ad_id AND krc.kind = 'rc'
  )
  SELECT
    COALESCE((SELECT COUNT(*)::INT FROM raw_rows), 0),
    COALESCE((SELECT COUNT(*)::INT FROM accepted_rows), 0),
    COALESCE((SELECT COUNT(*)::INT FROM inserted_idems), 0),
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'ad_id', a.ad_id,
          'views', a.views,
          'clicks', a.clicks,
          'region_views', a.region_views,
          'region_clicks', a.region_clicks
        )
        ORDER BY a.ad_id ASC
      ),
      '[]'::JSONB
    ),
    COALESCE(array_agg(a.ad_id ORDER BY a.ad_id ASC), '{}'::UUID[]),
    COUNT(*)::INT
  INTO
    v_raw_count,
    v_accepted_count,
    v_inserted_idem_count,
    v_agg_rows,
    v_ad_ids,
    v_agg_count
  FROM agg a;

  v_duplicate_rows := GREATEST(0, v_raw_count - v_accepted_count);

  IF v_agg_count = 0 THEN
    RETURN jsonb_build_object('success', true, 'flushed_ads', 0, 'dropped_orphans', 0, 'duplicate_rows', v_duplicate_rows);
  END IF;

  -- Canonical lock order: addsactive -> completed_ads -> addscompleted (id ASC)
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

  IF to_regclass('public.addsactive') IS NOT NULL THEN
    WITH upd_active AS (
      UPDATE public.addsactive a
      SET
        geo_views = public.merge_geo_jsonb_add(a.geo_views, agg.views, 260),
        geo_clicks = public.merge_geo_jsonb_add(a.geo_clicks, agg.clicks, 260),
        geo_region_views = public.merge_geo_jsonb_add(a.geo_region_views, agg.region_views, 100),
        geo_region_clicks = public.merge_geo_jsonb_add(a.geo_region_clicks, agg.region_clicks, 100)
      FROM jsonb_to_recordset(v_agg_rows) AS agg(
        ad_id UUID,
        views JSONB,
        clicks JSONB,
        region_views JSONB,
        region_clicks JSONB
      )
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
      SET
        geo_views = public.merge_geo_jsonb_add(ca.geo_views, agg.views, 260),
        geo_clicks = public.merge_geo_jsonb_add(ca.geo_clicks, agg.clicks, 260),
        geo_region_views = public.merge_geo_jsonb_add(ca.geo_region_views, agg.region_views, 100),
        geo_region_clicks = public.merge_geo_jsonb_add(ca.geo_region_clicks, agg.region_clicks, 100)
      FROM jsonb_to_recordset(v_agg_rows) AS agg(
        ad_id UUID,
        views JSONB,
        clicks JSONB,
        region_views JSONB,
        region_clicks JSONB
      )
      WHERE ca.id = agg.ad_id
        AND NOT (agg.ad_id = ANY(COALESCE(v_active_ids, '{}'::UUID[])))
      RETURNING ca.id
    )
    SELECT COALESCE(array_agg(id ORDER BY id ASC), '{}'::UUID[])
    INTO v_completed_ids
    FROM upd_completed;
  END IF;

  IF to_regclass('public.addscompleted') IS NOT NULL THEN
    WITH upd_legacy AS (
      UPDATE public.addscompleted ac
      SET
        geo_views = public.merge_geo_jsonb_add(ac.geo_views, agg.views, 260),
        geo_clicks = public.merge_geo_jsonb_add(ac.geo_clicks, agg.clicks, 260),
        geo_region_views = public.merge_geo_jsonb_add(ac.geo_region_views, agg.region_views, 100),
        geo_region_clicks = public.merge_geo_jsonb_add(ac.geo_region_clicks, agg.region_clicks, 100)
      FROM jsonb_to_recordset(v_agg_rows) AS agg(
        ad_id UUID,
        views JSONB,
        clicks JSONB,
        region_views JSONB,
        region_clicks JSONB
      )
      WHERE ac.id = agg.ad_id
        AND NOT (agg.ad_id = ANY(COALESCE(v_active_ids, '{}'::UUID[])))
      RETURNING ac.id
    )
    SELECT COALESCE(array_agg(id ORDER BY id ASC), '{}'::UUID[])
    INTO v_legacy_ids
    FROM upd_legacy;
  END IF;

  SELECT COUNT(DISTINCT u.id)::INT
  INTO v_flushed_ads
  FROM unnest(
    COALESCE(v_active_ids, '{}'::UUID[]) ||
    COALESCE(v_completed_ids, '{}'::UUID[]) ||
    COALESCE(v_legacy_ids, '{}'::UUID[])
  ) AS u(id);

  v_dropped_orphans := GREATEST(0, v_agg_count - COALESCE(v_flushed_ads, 0));

  -- Deterministic bounded retention pruning (30 days >> 21d max orphan replay age >> 14d Redis TTL).
  -- Deletes at >= 2x the insert rate (min 20, max 1000) using SKIP LOCKED so pruning always keeps up
  -- with both batch-level and legacy 500-row rolling-deploy inserts without blocking concurrent workers.
  IF v_inserted_idem_count > 0 THEN
    BEGIN
      DELETE FROM public.ad_geo_flush_batches
      WHERE idem_id IN (
        SELECT b.idem_id
        FROM public.ad_geo_flush_batches b
        WHERE b.flushed_at < now() - interval '30 days'
        ORDER BY b.flushed_at ASC
        LIMIT LEAST(1000, GREATEST(20, v_inserted_idem_count * 2))
        FOR UPDATE SKIP LOCKED
      );
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'flushed_ads', COALESCE(v_flushed_ads, 0),
    'dropped_orphans', COALESCE(v_dropped_orphans, 0),
    'duplicate_rows', v_duplicate_rows
  );
EXCEPTION
  WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BUSY',
      'flushed_ads', 0,
      'dropped_orphans', 0,
      'error', 'Ad geo batch flush deferred due to lock contention.'
    );
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. Update archive_completed_ad (preserves ALL 20261229030000 +
--    reminder_sent_count invariants + merges geo JSONB maps monotonically)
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
            ELSIF v_col.column_name IN ('geo_views', 'geo_clicks', 'geo_region_views', 'geo_region_clicks') THEN
                v_select_expr := format('COALESCE(src.%I, ''{}''::JSONB)', v_col.src_column_name);
            ELSIF v_col.column_name IN (
                'boosted_amount', 'impression_count', 'mutual_impression_count',
                'mutual_adds_count', 'fraud_intercepted_count', 'bookmark_count',
                'reminder_sent_count',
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
            ELSIF v_col.column_name IN ('inquiry_bought_count', 'inquiry_talking_count', 'inquiry_not_yet_count', 'pending_pitch_count', 'pin_count') THEN
                v_update_expr := format('%I = GREATEST(0, COALESCE(EXCLUDED.%I, 0))', v_col.column_name, v_col.column_name);
            ELSIF v_col.column_name IN ('geo_views', 'geo_clicks') THEN
                v_update_expr := format('%I = public.merge_geo_jsonb_max(public.%I.%I, EXCLUDED.%I, 260)', v_col.column_name, v_target_table, v_col.column_name, v_col.column_name);
            ELSIF v_col.column_name IN ('geo_region_views', 'geo_region_clicks') THEN
                v_update_expr := format('%I = public.merge_geo_jsonb_max(public.%I.%I, EXCLUDED.%I, 100)', v_col.column_name, v_target_table, v_col.column_name, v_col.column_name);
            ELSIF v_col.column_name IN (
                'boosted_amount', 'bid_price',
                'impression_count', 'mutual_impression_count', 'mutual_adds_count',
                'fraud_intercepted_count', 'bookmark_count', 'reminder_sent_count',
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
-- 6. Strict service_role EXECUTE lockdown
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.archive_completed_ad(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.archive_completed_ad(UUID) TO service_role;
REVOKE ALL ON FUNCTION public.merge_geo_jsonb_add(JSONB, JSONB, INT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.merge_geo_jsonb_max(JSONB, JSONB, INT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.flush_ad_geo_batch(JSONB) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.merge_geo_jsonb_add(JSONB, JSONB, INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.merge_geo_jsonb_max(JSONB, JSONB, INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.flush_ad_geo_batch(JSONB) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

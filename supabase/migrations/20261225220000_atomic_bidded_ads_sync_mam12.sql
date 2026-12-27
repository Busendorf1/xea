-- ==============================================================================
-- Migration: 20261225220000_atomic_bidded_ads_sync_mam12.sql
-- Purpose (MAM #12 / P2 #3 — Atomic public.bidded_ads Sync):
--
--   Previously, Web `syncBiddedAdActivation` (`lib/ads/biddedAdsSync.ts`) and
--   Edge `syncBiddedAdActivationEdge` (`supabase/functions/_shared/categoryPool.ts`)
--   performed a non-atomic `DELETE FROM bidded_ads WHERE ad_id = $1` followed by
--   `INSERT INTO bidded_ads ...`. Because `public.bidded_ads` has no UNIQUE
--   constraint on `ad_id` (only `idx_bidded_ads_ad_id`), two concurrent boosts
--   could race to create duplicate rows, or a failed INSERT after DELETE could
--   silently drop a live paid bid from priority auction ranking.
--
--   This migration introduces `public.upsert_bidded_ad_atomic(...)`, which:
--     1. Acquires a per-ad transaction-scoped advisory lock (`pg_advisory_xact_lock`)
--        so concurrent syncs on the same `ad_id` serialize cleanly with zero dupes.
--     2. Validates `p_ad_id`, email, industry, and finite `NUMERIC(12,2)` bid price.
--     3. Deletes rows when `p_is_active = FALSE`, or atomically deduplicates extras,
--        updates the newest row in-place (preserving `created_at` & reducing index
--        churn), or inserts a single row if none exists.
--
--   Security & CI hygiene:
--     - SECURITY DEFINER + SET search_path = pg_catalog, public, pg_temp
--     - Header SET statement_timeout / SET lock_timeout (zero inner SET LOCAL)
--     - REVOKE ALL FROM PUBLIC, anon, authenticated; GRANT EXECUTE TO service_role
--     - Zero CREATE INDEX, zero ILIKE.
--
--   DEPLOY ORDER:
--     1. Apply this migration (20261225220000) strictly after 20261225210000.
--     2. Deploy Edge Functions (`campaigns-action`, `earn-payout`, `payment-webhook`,
--        and any function importing `_shared/categoryPool.ts`).
--     3. Deploy Web app.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

CREATE OR REPLACE FUNCTION public.upsert_bidded_ad_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_industry TEXT,
    p_bid_price NUMERIC,
    p_is_active BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_industry TEXT := lower(trim(COALESCE(p_industry, '')));
    v_is_active BOOLEAN := COALESCE(p_is_active, TRUE);
    v_bid_price NUMERIC(12,2);
    v_id public.bidded_ads.id%TYPE;
    v_action TEXT;
BEGIN
    IF p_ad_id IS NULL THEN
        RAISE EXCEPTION 'upsert_bidded_ad_atomic: p_ad_id is required'
            USING ERRCODE = '22004';
    END IF;

    -- Serialize concurrent syncs for the exact same ad_id within this transaction.
    PERFORM pg_advisory_xact_lock(hashtextextended('bidded_ads:' || p_ad_id::text, 0));

    IF NOT v_is_active THEN
        DELETE FROM public.bidded_ads WHERE ad_id = p_ad_id;
        RETURN jsonb_build_object(
            'success', true,
            'action', 'deleted',
            'ad_id', p_ad_id
        );
    END IF;

    IF v_email = '' THEN
        RAISE EXCEPTION 'upsert_bidded_ad_atomic: p_user_email is required'
            USING ERRCODE = '22023';
    END IF;

    IF v_industry = '' THEN
        RAISE EXCEPTION 'upsert_bidded_ad_atomic: p_industry is required'
            USING ERRCODE = '22023';
    END IF;

    IF p_bid_price IS NULL
       OR p_bid_price::text IN ('NaN', 'Infinity', '-Infinity')
       OR p_bid_price <= 0
       OR p_bid_price > 9999999999.99 THEN
        RAISE EXCEPTION 'upsert_bidded_ad_atomic: p_bid_price must be a finite value in (0, 9999999999.99]'
            USING ERRCODE = '22003';
    END IF;

    v_bid_price := ROUND(p_bid_price::numeric, 2);
    IF v_bid_price <= 0 THEN
        RAISE EXCEPTION 'upsert_bidded_ad_atomic: p_bid_price rounds to 0.00; must be at least 0.01'
            USING ERRCODE = '22003';
    END IF;

    -- Atomically deduplicate any legacy duplicate rows and update the newest survivor in-place.
    WITH ranked AS (
        SELECT
            id,
            ROW_NUMBER() OVER (ORDER BY created_at DESC NULLS LAST, id DESC) AS rn
        FROM public.bidded_ads
        WHERE ad_id = p_ad_id
    ),
    deleted_dups AS (
        DELETE FROM public.bidded_ads b
        USING ranked r
        WHERE b.id = r.id
          AND r.rn > 1
    ),
    updated AS (
        UPDATE public.bidded_ads b
        SET
            user_email = v_email,
            industry = v_industry,
            bid_price = v_bid_price,
            is_active = TRUE
        FROM ranked r
        WHERE b.id = r.id
          AND r.rn = 1
        RETURNING b.id
    )
    SELECT id INTO v_id FROM updated LIMIT 1;

    IF v_id IS NULL THEN
        INSERT INTO public.bidded_ads (
            ad_id,
            user_email,
            industry,
            bid_price,
            is_active
        )
        VALUES (
            p_ad_id,
            v_email,
            v_industry,
            v_bid_price,
            TRUE
        )
        RETURNING id INTO v_id;
        v_action := 'inserted';
    ELSE
        v_action := 'updated';
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'action', v_action,
        'id', v_id,
        'ad_id', p_ad_id,
        'user_email', v_email,
        'industry', v_industry,
        'bid_price', v_bid_price,
        'is_active', TRUE
    );
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_bidded_ad_atomic(UUID, TEXT, TEXT, NUMERIC, BOOLEAN)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_bidded_ad_atomic(UUID, TEXT, TEXT, NUMERIC, BOOLEAN)
    TO service_role;

-- Allowlist agent_commission_logs (+ _p shadow table) in ensure_monthly_partitions
-- so the opt-in monthly partition cutover runbook (Step 7 ongoing provisioning) works.
CREATE OR REPLACE FUNCTION public.ensure_monthly_partitions(
  p_parent_table TEXT,
  p_months_behind INTEGER DEFAULT 0,
  p_months_ahead INTEGER DEFAULT 3
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '25s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_allowed TEXT[] := ARRAY[
    'payments', 'payments_p',
    'ledger_entries', 'ledger_entries_p',
    'ad_impressions', 'ad_impressions_p',
    'webhook_events', 'webhook_events_p',
    'ad_8h_engagement_windows', 'ad_8h_engagement_windows_p',
    'ad_cta_clicks', 'ad_cta_clicks_p',
    'agent_commission_logs', 'agent_commission_logs_p'
  ];
  v_parent TEXT := lower(trim(COALESCE(p_parent_table, '')));
  v_relkind CHAR(1);
  v_partstrat CHAR(1);
  v_behind INTEGER := GREATEST(0, LEAST(12, COALESCE(p_months_behind, 0)));
  v_ahead INTEGER := GREATEST(1, LEAST(12, COALESCE(p_months_ahead, 3)));
  v_base_month TIMESTAMP := date_trunc('month', now() AT TIME ZONE 'UTC');
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_part_name TEXT;
  v_created INTEGER := 0;
  v_i INTEGER;
BEGIN
  IF NOT (v_parent = ANY(v_allowed)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'table_not_allowlisted');
  END IF;

  SELECT c.relkind, pt.partstrat
  INTO v_relkind, v_partstrat
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_partitioned_table pt ON pt.partrelid = c.oid
  WHERE n.nspname = 'public' AND c.relname = v_parent;

  IF v_relkind IS DISTINCT FROM 'p' THEN
    RETURN jsonb_build_object('success', true, 'skipped', true, 'reason', 'not_partitioned');
  END IF;

  IF v_partstrat IS DISTINCT FROM 'r' THEN
    RETURN jsonb_build_object('success', true, 'skipped', true, 'reason', 'not_range_partitioned');
  END IF;

  FOR v_i IN (-v_behind)..v_ahead LOOP
    v_start := (v_base_month + make_interval(months => v_i)) AT TIME ZONE 'UTC';
    v_end := (v_base_month + make_interval(months => v_i + 1)) AT TIME ZONE 'UTC';
    v_part_name := v_parent || '_m' || to_char(v_start AT TIME ZONE 'UTC', 'YYYYMM');
    IF to_regclass('public.' || v_part_name) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
        v_part_name,
        v_parent,
        v_start,
        v_end
      );
      v_created := v_created + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('success', true, 'table', v_parent, 'partitionsCreated', v_created);
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_monthly_partitions(TEXT, INTEGER, INTEGER)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_monthly_partitions(TEXT, INTEGER, INTEGER)
    TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

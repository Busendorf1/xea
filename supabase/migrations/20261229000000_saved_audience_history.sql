-- ==============================================================================
-- Migration: 20261229000000_saved_audience_history.sql
-- Purpose (500M+ Scale Saved Audience History & Retargeting):
--   1. Create `public.advertiser_audience` storing ONLY `advertiser_id UUID`,
--      `viewer_id UUID`, compact bitmasks (`flags`, `cta_mask`, `category_mask`),
--      `view_count`, and timestamps — ZERO email strings, ZERO copied UUID arrays.
--   2. Create `public.advertiser_audience_stats` (1 row per advertiser) and
--      16-shard `public.advertiser_audience_stats_shards` for lock-free O(1)
--      summary counts even on viral campaigns with millions of viewers.
--   3. Create 16-shard `public.ad_saved_audience_shards` to track distinct
--      saved-audience viewers enrolled in `mode = 'custom'` campaigns without
--      hot-row `UPDATE addsactive` locks.
--   4. Add nullable `retarget_spec JSONB` + `saved_audience_enrolled INTEGER DEFAULT 0`
--      across ad lifecycle & insight tables (metadata-only instant DDL).
--   5. Add strict RLS (`service_role` only), atomic RPCs, and lightweight
--      single-source-of-truth AFTER triggers covering both Web and Mobile Edge:
--        - `ad_impressions` (viewed + category + view_count + custom enrolled count)
--        - `ad_cta_clicks` (clicked_cta / polled / shared + cta_mask)
--        - `ad_bookmarks` (bookmarked / pinned)
--        - `ad_pitch_requests` (pitch_requested / pitched)
--        - `ad_inquiry_outcomes` (bought / talking / not_yet)
--
-- Companion concurrent index migration: 20261229000100_saved_audience_concurrent_indexes.sql
-- LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ------------------------------------------------------------------------------
-- 1. Core compact Saved Audience table (NO email, NO PII strings)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.advertiser_audience (
  advertiser_id UUID NOT NULL,
  viewer_id UUID NOT NULL,
  flags SMALLINT NOT NULL DEFAULT 0,
  cta_mask SMALLINT NOT NULL DEFAULT 0,
  category_mask SMALLINT NOT NULL DEFAULT 0,
  view_count INTEGER NOT NULL DEFAULT 0,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  last_engaged_at TIMESTAMPTZ,
  PRIMARY KEY (advertiser_id, viewer_id)
);

-- Safe for existing environments: backfill historical rows from earliest known timestamp instead of now()
DO $$
BEGIN
  IF to_regclass('public.advertiser_audience') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'advertiser_audience'
         AND column_name = 'first_seen_at'
     ) THEN
    ALTER TABLE public.advertiser_audience
      ADD COLUMN first_seen_at TIMESTAMPTZ;
    UPDATE public.advertiser_audience
      SET first_seen_at = COALESCE(
        LEAST(last_seen_at, last_engaged_at),
        last_seen_at,
        last_engaged_at,
        timezone('utc'::text, now())
      )
      WHERE first_seen_at IS NULL;
    ALTER TABLE public.advertiser_audience
      ALTER COLUMN first_seen_at SET DEFAULT timezone('utc'::text, now()),
      ALTER COLUMN first_seen_at SET NOT NULL;
  END IF;
END $$;

ALTER TABLE public.advertiser_audience ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.advertiser_audience FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.advertiser_audience TO service_role;

-- ------------------------------------------------------------------------------
-- 2. O(1) per-advertiser summary counts & 16-shard delta table
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.advertiser_audience_stats (
  advertiser_id UUID PRIMARY KEY,
  total_count BIGINT NOT NULL DEFAULT 0,
  viewed_count BIGINT NOT NULL DEFAULT 0,
  clicked_cta_count BIGINT NOT NULL DEFAULT 0,
  no_cta_click_count BIGINT NOT NULL DEFAULT 0,
  bookmarked_count BIGINT NOT NULL DEFAULT 0,
  pinned_count BIGINT NOT NULL DEFAULT 0,
  pitch_requested_count BIGINT NOT NULL DEFAULT 0,
  pitched_count BIGINT NOT NULL DEFAULT 0,
  inquiry_bought_count BIGINT NOT NULL DEFAULT 0,
  inquiry_talking_count BIGINT NOT NULL DEFAULT 0,
  inquiry_not_yet_count BIGINT NOT NULL DEFAULT 0,
  polled_count BIGINT NOT NULL DEFAULT 0,
  shared_count BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.advertiser_audience_stats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.advertiser_audience_stats FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.advertiser_audience_stats TO service_role;

CREATE TABLE IF NOT EXISTS public.advertiser_audience_stats_shards (
  advertiser_id UUID NOT NULL,
  shard_id SMALLINT NOT NULL CHECK (shard_id >= 0 AND shard_id < 16),
  total_delta INTEGER NOT NULL DEFAULT 0,
  viewed_delta INTEGER NOT NULL DEFAULT 0,
  clicked_cta_delta INTEGER NOT NULL DEFAULT 0,
  no_cta_click_delta INTEGER NOT NULL DEFAULT 0,
  bookmarked_delta INTEGER NOT NULL DEFAULT 0,
  pinned_delta INTEGER NOT NULL DEFAULT 0,
  pitch_requested_delta INTEGER NOT NULL DEFAULT 0,
  pitched_delta INTEGER NOT NULL DEFAULT 0,
  inquiry_bought_delta INTEGER NOT NULL DEFAULT 0,
  inquiry_talking_delta INTEGER NOT NULL DEFAULT 0,
  inquiry_not_yet_delta INTEGER NOT NULL DEFAULT 0,
  polled_delta INTEGER NOT NULL DEFAULT 0,
  shared_delta INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  PRIMARY KEY (advertiser_id, shard_id)
);

ALTER TABLE public.advertiser_audience_stats_shards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.advertiser_audience_stats_shards FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.advertiser_audience_stats_shards TO service_role;

-- ------------------------------------------------------------------------------
-- 3. 16-shard distinct saved-viewer enrollment counter for `mode = 'custom'`
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ad_saved_audience_shards (
  ad_id UUID NOT NULL,
  shard_id SMALLINT NOT NULL CHECK (shard_id >= 0 AND shard_id < 16),
  enrolled_delta INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  PRIMARY KEY (ad_id, shard_id)
);

ALTER TABLE public.ad_saved_audience_shards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ad_saved_audience_shards FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ad_saved_audience_shards TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Ad lifecycle & insight columns (constant defaults -> metadata-only DDL)
-- ------------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.adds
  ADD COLUMN IF NOT EXISTS retarget_spec JSONB,
  ADD COLUMN IF NOT EXISTS saved_audience_enrolled INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.addsactive
  ADD COLUMN IF NOT EXISTS retarget_spec JSONB,
  ADD COLUMN IF NOT EXISTS saved_audience_enrolled INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.completed_ads
  ADD COLUMN IF NOT EXISTS retarget_spec JSONB,
  ADD COLUMN IF NOT EXISTS saved_audience_enrolled INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.addscompleted
  ADD COLUMN IF NOT EXISTS retarget_spec JSONB,
  ADD COLUMN IF NOT EXISTS saved_audience_enrolled INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.successful_ads
  ADD COLUMN IF NOT EXISTS retarget_spec JSONB,
  ADD COLUMN IF NOT EXISTS saved_audience_enrolled INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.unsuccessful_ads
  ADD COLUMN IF NOT EXISTS retarget_spec JSONB,
  ADD COLUMN IF NOT EXISTS saved_audience_enrolled INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.archived_ads
  ADD COLUMN IF NOT EXISTS retarget_spec JSONB,
  ADD COLUMN IF NOT EXISTS saved_audience_enrolled INTEGER NOT NULL DEFAULT 0;

-- ------------------------------------------------------------------------------
-- 5. Pure bitmask helpers & ad owner lookup
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.paayh_ad_category_bit(p_ad_type TEXT)
RETURNS SMALLINT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT CASE lower(regexp_replace(regexp_replace(trim(COALESCE(p_ad_type, '')), '&', ' and ', 'g'), '[\s-]+', '_', 'g'))
    WHEN 'individual' THEN 1
    WHEN 'creators_and_artist' THEN 2
    WHEN 'creator' THEN 2
    WHEN 'creators' THEN 2
    WHEN 'creators_artist' THEN 2
    WHEN 'creators_and_artists' THEN 2
    WHEN 'creator_and_artist' THEN 2
    WHEN 'business' THEN 4
    WHEN 'product_sales' THEN 8
    WHEN 'product' THEN 8
    WHEN 'products' THEN 8
    WHEN 'product_sale' THEN 8
    WHEN 'government' THEN 16
    WHEN 'politics' THEN 32
    WHEN 'religion' THEN 32
    ELSE 0
  END::SMALLINT;
$$;

CREATE OR REPLACE FUNCTION public.paayh_cta_channel_bit(p_click_type TEXT)
RETURNS SMALLINT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT CASE lower(trim(COALESCE(p_click_type, '')))
    WHEN 'whatsapp' THEN 1
    WHEN 'phone' THEN 2
    WHEN 'website' THEN 4
    WHEN 'visit_website' THEN 4
    WHEN 'brand_visit' THEN 4
    WHEN 'email' THEN 8
    WHEN 'product_cta' THEN 16
    WHEN 'card' THEN 16
    WHEN 'buy' THEN 16
    WHEN 'buy_now' THEN 16
    WHEN 'shop' THEN 16
    WHEN 'order' THEN 16
    WHEN 'get' THEN 16
    WHEN 'add' THEN 16
    WHEN 'book' THEN 16
    WHEN 'comment' THEN 16
    WHEN 'learn_more' THEN 16
    WHEN 'sign_up' THEN 16
    WHEN 'download' THEN 16
    WHEN 'apply' THEN 16
    WHEN 'contact' THEN 16
    WHEN 'ios' THEN 32
    WHEN 'android' THEN 64
    WHEN 'watch_now' THEN 128
    WHEN 'action_watch_now' THEN 128
    WHEN 'poll' THEN 256
    WHEN 'poll_vote' THEN 256
    WHEN 'read_more' THEN 512
    WHEN 'share' THEN 1024
    ELSE 16
  END::SMALLINT;
$$;

DROP FUNCTION IF EXISTS public.paayh_saved_audience_row_matches(JSONB, SMALLINT, SMALLINT, SMALLINT, INTEGER, TIMESTAMPTZ, TIMESTAMPTZ);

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
  v_include INT := GREATEST(0, COALESCE((p_spec->>'includeMask')::INT, 0));
  v_any INT := GREATEST(0, COALESCE((p_spec->>'anyMask')::INT, 0));
  v_exclude INT := GREATEST(0, COALESCE((p_spec->>'excludeMask')::INT, 0));
  v_cta INT := GREATEST(0, COALESCE((p_spec->>'ctaMask')::INT, 0));
  v_cat INT := GREATEST(0, COALESCE((p_spec->>'categoryMask')::INT, 0));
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

DROP FUNCTION IF EXISTS public.resolve_ad_owner_info(UUID);

CREATE OR REPLACE FUNCTION public.resolve_ad_owner_info(
  p_ad_id UUID
)
RETURNS TABLE (
  advertiser_id UUID,
  ad_type TEXT,
  retarget_spec JSONB,
  created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_email TEXT;
  v_user_id UUID;
  v_type TEXT;
  v_spec JSONB;
  v_created_at TIMESTAMPTZ;
BEGIN
  IF p_ad_id IS NULL THEN
    RETURN;
  END IF;

  IF to_regclass('public.addsactive') IS NOT NULL THEN
    SELECT a.user_id, lower(trim(COALESCE(a.user_email, ''))), a.ad_type, a.retarget_spec, a.created_at
      INTO v_user_id, v_email, v_type, v_spec, v_created_at
    FROM public.addsactive a
    WHERE a.id = p_ad_id
    LIMIT 1;
  END IF;

  IF v_user_id IS NULL AND COALESCE(v_email, '') = '' AND to_regclass('public.completed_ads') IS NOT NULL THEN
    SELECT c.user_email, c.ad_type, c.retarget_spec, c.created_at
      INTO v_email, v_type, v_spec, v_created_at
    FROM public.completed_ads c
    WHERE c.id = p_ad_id
    LIMIT 1;
    v_email := lower(trim(COALESCE(v_email, '')));
  END IF;

  IF v_user_id IS NULL AND COALESCE(v_email, '') = '' AND to_regclass('public.addscompleted') IS NOT NULL THEN
    SELECT ac.user_email, ac.ad_type, ac.retarget_spec, ac.created_at
      INTO v_email, v_type, v_spec, v_created_at
    FROM public.addscompleted ac
    WHERE ac.id = p_ad_id
    LIMIT 1;
    v_email := lower(trim(COALESCE(v_email, '')));
  END IF;

  IF v_user_id IS NULL AND COALESCE(v_email, '') <> '' THEN
    SELECT u.id INTO v_user_id
    FROM public.users u
    WHERE u.email IS NOT NULL AND u.email <> '' AND lower(u.email) = v_email
    LIMIT 1;
  END IF;

  IF v_user_id IS NULL THEN
    RETURN;
  END IF;

  advertiser_id := v_user_id;
  ad_type := v_type;
  retarget_spec := v_spec;
  created_at := v_created_at;
  RETURN NEXT;
END;
$$;

-- ------------------------------------------------------------------------------
-- 6. Atomic single-row upsert + lock-free 16-shard stats delta calculation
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
  v_old_flags INT := 0;
  v_new_flags INT := 0;
  v_existed BOOLEAN := FALSE;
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

  -- Lock-free fast path (500M+ scale): on repeat views / repeat events that set no new
  -- flag or CTA bits, update timestamps & counters directly with zero FOR UPDATE lock
  -- and zero stats-shard write amplification.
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
      AND (COALESCE(a.flags, 0)::INT & v_add) = v_add
      AND (COALESCE(a.cta_mask, 0)::INT & v_cta) = v_cta;
    IF FOUND THEN
      RETURN;
    END IF;
  END IF;

  SELECT COALESCE(a.flags, 0)::INT
    INTO v_old_flags
  FROM public.advertiser_audience a
  WHERE a.advertiser_id = p_advertiser_id
    AND a.viewer_id = p_viewer_id
  FOR UPDATE;

  v_existed := FOUND;
  IF NOT v_existed THEN
    v_old_flags := 0;
  END IF;

  v_new_flags := (v_old_flags & (~v_clear)) | v_add;

  IF NOT v_existed THEN
    INSERT INTO public.advertiser_audience (
      advertiser_id, viewer_id, flags, cta_mask, category_mask,
      view_count, first_seen_at, last_seen_at, last_engaged_at
    ) VALUES (
      p_advertiser_id, p_viewer_id, v_new_flags::SMALLINT, v_cta::SMALLINT, v_cat::SMALLINT,
      v_vdelta, v_ts, v_ts, CASE WHEN p_is_engaged THEN v_ts ELSE NULL END
    )
    ON CONFLICT (advertiser_id, viewer_id) DO NOTHING;

    IF NOT FOUND THEN
      SELECT COALESCE(a.flags, 0)::INT
        INTO v_old_flags
      FROM public.advertiser_audience a
      WHERE a.advertiser_id = p_advertiser_id
        AND a.viewer_id = p_viewer_id
      FOR UPDATE;
      v_existed := TRUE;
      v_new_flags := (v_old_flags & (~v_clear)) | v_add;
    END IF;
  END IF;

  IF v_existed THEN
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

  v_d_total := CASE WHEN NOT v_existed THEN 1 ELSE 0 END;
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

  IF v_d_total = 0 AND v_d_viewed = 0 AND v_d_clicked = 0 AND v_d_no_cta = 0
     AND v_d_bm = 0 AND v_d_pin = 0 AND v_d_preq = 0 AND v_d_pitched = 0
     AND v_d_bought = 0 AND v_d_talking = 0 AND v_d_not_yet = 0
     AND v_d_polled = 0 AND v_d_shared = 0 THEN
    RETURN;
  END IF;

  v_shard := (hashtextextended(p_viewer_id::TEXT, 0) & 15)::SMALLINT;

  INSERT INTO public.advertiser_audience_stats_shards (
    advertiser_id, shard_id,
    total_delta, viewed_delta, clicked_cta_delta, no_cta_click_delta,
    bookmarked_delta, pinned_delta, pitch_requested_delta, pitched_delta,
    inquiry_bought_delta, inquiry_talking_delta, inquiry_not_yet_delta,
    polled_delta, shared_delta, updated_at
  ) VALUES (
    p_advertiser_id, v_shard,
    v_d_total, v_d_viewed, v_d_clicked, v_d_no_cta,
    v_d_bm, v_d_pin, v_d_preq, v_d_pitched,
    v_d_bought, v_d_talking, v_d_not_yet,
    v_d_polled, v_d_shared, timezone('utc'::text, now())
  )
  ON CONFLICT (advertiser_id, shard_id) DO UPDATE SET
    total_delta = public.advertiser_audience_stats_shards.total_delta + EXCLUDED.total_delta,
    viewed_delta = public.advertiser_audience_stats_shards.viewed_delta + EXCLUDED.viewed_delta,
    clicked_cta_delta = public.advertiser_audience_stats_shards.clicked_cta_delta + EXCLUDED.clicked_cta_delta,
    no_cta_click_delta = public.advertiser_audience_stats_shards.no_cta_click_delta + EXCLUDED.no_cta_click_delta,
    bookmarked_delta = public.advertiser_audience_stats_shards.bookmarked_delta + EXCLUDED.bookmarked_delta,
    pinned_delta = public.advertiser_audience_stats_shards.pinned_delta + EXCLUDED.pinned_delta,
    pitch_requested_delta = public.advertiser_audience_stats_shards.pitch_requested_delta + EXCLUDED.pitch_requested_delta,
    pitched_delta = public.advertiser_audience_stats_shards.pitched_delta + EXCLUDED.pitched_delta,
    inquiry_bought_delta = public.advertiser_audience_stats_shards.inquiry_bought_delta + EXCLUDED.inquiry_bought_delta,
    inquiry_talking_delta = public.advertiser_audience_stats_shards.inquiry_talking_delta + EXCLUDED.inquiry_talking_delta,
    inquiry_not_yet_delta = public.advertiser_audience_stats_shards.inquiry_not_yet_delta + EXCLUDED.inquiry_not_yet_delta,
    polled_delta = public.advertiser_audience_stats_shards.polled_delta + EXCLUDED.polled_delta,
    shared_delta = public.advertiser_audience_stats_shards.shared_delta + EXCLUDED.shared_delta,
    updated_at = timezone('utc'::text, now());
END;
$$;

-- ------------------------------------------------------------------------------
-- 7. Single-source-of-truth AFTER triggers (Web + Mobile Edge parity)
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

  -- Evaluate enrollment eligibility against PRIOR audience state before mutating it,
  -- then write ad_saved_audience_shards AFTER apply_advertiser_audience_event so lock order
  -- matches flush_advertiser_audience_stats_shards_batch (stats_shards -> ad_saved_audience_shards).
  IF (TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND COALESCE(OLD.view_count, 0) = 0))
     AND v_owner.retarget_spec IS NOT NULL
     AND COALESCE(v_owner.retarget_spec->>'mode', '') = 'custom' THEN
    SELECT * INTO v_existing_row
    FROM public.advertiser_audience a
    WHERE a.advertiser_id = v_owner.advertiser_id
      AND a.viewer_id = v_viewer_id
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

CREATE OR REPLACE FUNCTION public.trg_saved_aud_from_cta_click()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_viewer_id UUID := NEW.user_id;
  v_owner RECORD;
  v_click_type TEXT := lower(trim(COALESCE(NEW.click_type, '')));
  v_cta_bit SMALLINT;
  v_add_flags SMALLINT;
  v_cat SMALLINT;
BEGIN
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

  v_cta_bit := public.paayh_cta_channel_bit(v_click_type);
  v_cat := public.paayh_ad_category_bit(v_owner.ad_type);
  IF v_click_type = 'share' THEN
    v_add_flags := 1024::SMALLINT; -- SHARED (distinct from CLICKED_CTA)
  ELSIF v_click_type IN ('poll', 'poll_vote') THEN
    v_add_flags := (2 | 512)::SMALLINT; -- CLICKED_CTA | POLLED
  ELSE
    v_add_flags := 2::SMALLINT; -- CLICKED_CTA
  END IF;

  PERFORM public.apply_advertiser_audience_event(
    v_owner.advertiser_id,
    v_viewer_id,
    v_add_flags,
    0::SMALLINT,
    v_cta_bit,
    v_cat,
    0,
    COALESCE(NEW.last_clicked_at, timezone('utc'::text, now())),
    TRUE
  );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_saved_aud_from_bookmark()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_viewer_id UUID := NEW.user_id;
  v_owner RECORD;
  v_add_flags SMALLINT;
BEGIN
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

  v_add_flags := CASE
    WHEN NEW.pinned_at IS NOT NULL THEN (4 | 8)::SMALLINT
    ELSE 4::SMALLINT
  END;

  PERFORM public.apply_advertiser_audience_event(
    v_owner.advertiser_id,
    v_viewer_id,
    v_add_flags,
    0::SMALLINT,
    0::SMALLINT,
    public.paayh_ad_category_bit(v_owner.ad_type),
    0,
    COALESCE(NEW.pinned_at, NEW.created_at, timezone('utc'::text, now())),
    TRUE
  );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_saved_aud_from_pitch()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_viewer_id UUID;
  v_adv_id UUID;
  v_ad_type TEXT;
  v_add_flags SMALLINT;
BEGIN
  IF COALESCE(trim(NEW.buyer_email), '') = '' OR COALESCE(trim(NEW.advertiser_email), '') = '' THEN
    RETURN NEW;
  END IF;
  SELECT u.id INTO v_viewer_id
  FROM public.users u
  WHERE u.email IS NOT NULL AND u.email <> '' AND lower(u.email) = lower(trim(NEW.buyer_email))
  LIMIT 1;
  SELECT u.id INTO v_adv_id
  FROM public.users u
  WHERE u.email IS NOT NULL AND u.email <> '' AND lower(u.email) = lower(trim(NEW.advertiser_email))
  LIMIT 1;
  IF v_viewer_id IS NULL OR v_adv_id IS NULL OR v_adv_id = v_viewer_id THEN
    RETURN NEW;
  END IF;

  IF NEW.ad_id IS NOT NULL THEN
    SELECT r.ad_type INTO v_ad_type FROM public.resolve_ad_owner_info(NEW.ad_id) r LIMIT 1;
  END IF;

  v_add_flags := CASE
    WHEN NEW.status = 'pitched' THEN (16 | 32)::SMALLINT
    ELSE 16::SMALLINT
  END;

  PERFORM public.apply_advertiser_audience_event(
    v_adv_id,
    v_viewer_id,
    v_add_flags,
    0::SMALLINT,
    0::SMALLINT,
    public.paayh_ad_category_bit(v_ad_type),
    0,
    COALESCE(NEW.pitched_at, NEW.requested_at, timezone('utc'::text, now())),
    TRUE
  );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_saved_aud_from_inquiry()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_viewer_id UUID;
  v_owner RECORD;
  v_add_flags SMALLINT;
BEGIN
  IF COALESCE(trim(NEW.user_email), '') = '' THEN
    RETURN NEW;
  END IF;
  SELECT u.id INTO v_viewer_id
  FROM public.users u
  WHERE u.email IS NOT NULL AND u.email <> '' AND lower(u.email) = lower(trim(NEW.user_email))
  LIMIT 1;
  IF v_viewer_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_owner FROM public.resolve_ad_owner_info(NEW.ad_id) LIMIT 1;
  IF v_owner.advertiser_id IS NULL OR v_owner.advertiser_id = v_viewer_id THEN
    RETURN NEW;
  END IF;

  v_add_flags := CASE NEW.outcome
    WHEN 'bought_booked' THEN 64::SMALLINT
    WHEN 'talking' THEN 128::SMALLINT
    WHEN 'not_yet' THEN 256::SMALLINT
    ELSE 0::SMALLINT
  END;

  IF v_add_flags = 0 THEN
    RETURN NEW;
  END IF;

  PERFORM public.apply_advertiser_audience_event(
    v_owner.advertiser_id,
    v_viewer_id,
    v_add_flags,
    448::SMALLINT, -- clear old inquiry bits (64|128|256) so transitions never double-count
    0::SMALLINT,
    public.paayh_ad_category_bit(v_owner.ad_type),
    0,
    COALESCE(NEW.updated_at, NEW.created_at, timezone('utc'::text, now())),
    TRUE
  );
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.ad_impressions') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_saved_aud_imp_ins ON public.ad_impressions;
    CREATE TRIGGER trg_saved_aud_imp_ins
      AFTER INSERT ON public.ad_impressions
      FOR EACH ROW EXECUTE FUNCTION public.trg_saved_aud_from_impression();

    DROP TRIGGER IF EXISTS trg_saved_aud_imp_upd ON public.ad_impressions;
    CREATE TRIGGER trg_saved_aud_imp_upd
      AFTER UPDATE OF view_count ON public.ad_impressions
      FOR EACH ROW
      WHEN (COALESCE(NEW.view_count, 0) > COALESCE(OLD.view_count, 0))
      EXECUTE FUNCTION public.trg_saved_aud_from_impression();
  END IF;

  IF to_regclass('public.ad_cta_clicks') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_saved_aud_cta_ins ON public.ad_cta_clicks;
    CREATE TRIGGER trg_saved_aud_cta_ins
      AFTER INSERT ON public.ad_cta_clicks
      FOR EACH ROW EXECUTE FUNCTION public.trg_saved_aud_from_cta_click();

    DROP TRIGGER IF EXISTS trg_saved_aud_cta_upd ON public.ad_cta_clicks;
    CREATE TRIGGER trg_saved_aud_cta_upd
      AFTER UPDATE OF click_count ON public.ad_cta_clicks
      FOR EACH ROW
      WHEN (COALESCE(NEW.click_count, 0) > COALESCE(OLD.click_count, 0))
      EXECUTE FUNCTION public.trg_saved_aud_from_cta_click();
  END IF;

  IF to_regclass('public.ad_bookmarks') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_saved_aud_bm_ins ON public.ad_bookmarks;
    CREATE TRIGGER trg_saved_aud_bm_ins
      AFTER INSERT ON public.ad_bookmarks
      FOR EACH ROW EXECUTE FUNCTION public.trg_saved_aud_from_bookmark();

    DROP TRIGGER IF EXISTS trg_saved_aud_bm_pin_upd ON public.ad_bookmarks;
    CREATE TRIGGER trg_saved_aud_bm_pin_upd
      AFTER UPDATE OF pinned_at ON public.ad_bookmarks
      FOR EACH ROW
      WHEN (NEW.pinned_at IS NOT NULL AND OLD.pinned_at IS NULL)
      EXECUTE FUNCTION public.trg_saved_aud_from_bookmark();
  END IF;

  IF to_regclass('public.ad_pitch_requests') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_saved_aud_pitch_ins ON public.ad_pitch_requests;
    CREATE TRIGGER trg_saved_aud_pitch_ins
      AFTER INSERT ON public.ad_pitch_requests
      FOR EACH ROW EXECUTE FUNCTION public.trg_saved_aud_from_pitch();

    DROP TRIGGER IF EXISTS trg_saved_aud_pitch_upd ON public.ad_pitch_requests;
    CREATE TRIGGER trg_saved_aud_pitch_upd
      AFTER UPDATE OF status ON public.ad_pitch_requests
      FOR EACH ROW
      WHEN (NEW.status = 'pitched' AND COALESCE(OLD.status, '') <> 'pitched')
      EXECUTE FUNCTION public.trg_saved_aud_from_pitch();
  END IF;

  IF to_regclass('public.ad_inquiry_outcomes') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_saved_aud_inq_ins ON public.ad_inquiry_outcomes;
    CREATE TRIGGER trg_saved_aud_inq_ins
      AFTER INSERT ON public.ad_inquiry_outcomes
      FOR EACH ROW EXECUTE FUNCTION public.trg_saved_aud_from_inquiry();

    DROP TRIGGER IF EXISTS trg_saved_aud_inq_upd ON public.ad_inquiry_outcomes;
    CREATE TRIGGER trg_saved_aud_inq_upd
      AFTER UPDATE OF outcome ON public.ad_inquiry_outcomes
      FOR EACH ROW
      WHEN (NEW.outcome IS DISTINCT FROM OLD.outcome)
      EXECUTE FUNCTION public.trg_saved_aud_from_inquiry();
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 8. O(1) Read APIs & Bounded Filter Count RPC (strictly numbers only, zero PII)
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
    FROM public.advertiser_audience_stats_shards
    WHERE advertiser_id = p_advertiser_id
  )
  SELECT jsonb_build_object(
    'totalCount', GREATEST(0, COALESCE((SELECT total_count FROM base), 0) + (SELECT total_delta FROM deltas)),
    'viewedCount', GREATEST(0, COALESCE((SELECT viewed_count FROM base), 0) + (SELECT viewed_delta FROM deltas)),
    'clickedCtaCount', GREATEST(0, COALESCE((SELECT clicked_cta_count FROM base), 0) + (SELECT clicked_cta_delta FROM deltas)),
    'noCtaClickCount', GREATEST(0, COALESCE((SELECT no_cta_click_count FROM base), 0) + (SELECT no_cta_click_delta FROM deltas)),
    'bookmarkedCount', GREATEST(0, COALESCE((SELECT bookmarked_count FROM base), 0) + (SELECT bookmarked_delta FROM deltas)),
    'pinnedCount', GREATEST(0, COALESCE((SELECT pinned_count FROM base), 0) + (SELECT pinned_delta FROM deltas)),
    'pitchRequestedCount', GREATEST(0, COALESCE((SELECT pitch_requested_count FROM base), 0) + (SELECT pitch_requested_delta FROM deltas)),
    'pitchedCount', GREATEST(0, COALESCE((SELECT pitched_count FROM base), 0) + (SELECT pitched_delta FROM deltas)),
    'inquiryBoughtCount', GREATEST(0, COALESCE((SELECT inquiry_bought_count FROM base), 0) + (SELECT inquiry_bought_delta FROM deltas)),
    'inquiryTalkingCount', GREATEST(0, COALESCE((SELECT inquiry_talking_count FROM base), 0) + (SELECT inquiry_talking_delta FROM deltas)),
    'inquiryNotYetCount', GREATEST(0, COALESCE((SELECT inquiry_not_yet_count FROM base), 0) + (SELECT inquiry_not_yet_delta FROM deltas)),
    'polledCount', GREATEST(0, COALESCE((SELECT polled_count FROM base), 0) + (SELECT polled_delta FROM deltas)),
    'sharedCount', GREATEST(0, COALESCE((SELECT shared_count FROM base), 0) + (SELECT shared_delta FROM deltas))
  );
$$;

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
  v_cutoff TIMESTAMPTZ;
  v_scanned BIGINT := 0;
  v_count BIGINT := 0;
  v_use_engaged_idx BOOLEAN := FALSE;
BEGIN
  IF p_advertiser_id IS NULL THEN
    RETURN jsonb_build_object('count', 0, 'isEstimate', false, 'capped', false);
  END IF;

  -- O(1) summary fast-path for all single-variable all-time filters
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
      RETURN jsonb_build_object('count', GREATEST(0, v_fast), 'isEstimate', false, 'capped', false);
    END IF;
  END IF;

  v_cutoff := CASE WHEN v_recency IS NOT NULL THEN timezone('utc'::text, now()) - make_interval(days => v_recency) ELSE NULL END;
  v_use_engaged_idx := ((v_inc & 2046) <> 0) OR (v_any > 0 AND (v_any & 1) = 0) OR (v_cta <> 0);

  -- Bounded scanned-row Index-Only Scan (<= 250k+1 rows scanned BEFORE bitwise filters).
  -- Prevents selective multi-variable filters on multi-million-row advertisers from scanning
  -- the whole partition and hitting statement_timeout.
  IF v_use_engaged_idx THEN
    WITH scanned AS MATERIALIZED (
      SELECT a.flags, a.cta_mask, a.category_mask, a.view_count
      FROM public.advertiser_audience a
      WHERE a.advertiser_id = p_advertiser_id
        AND (a.flags::INT & 2046) <> 0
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
      'capped', true
    );
  END IF;
  RETURN jsonb_build_object('count', GREATEST(0, v_count), 'isEstimate', false, 'capped', false);
END;
$$;

-- ------------------------------------------------------------------------------
-- 9. Feed Reverse Lookup & Custom Enrolled Counts (1 RTT Index-Only Scan)
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.match_viewer_saved_audiences(UUID, UUID[]);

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
  WHERE a.viewer_id = p_viewer_id;
$$;

CREATE OR REPLACE FUNCTION public.get_saved_audience_enrolled_counts(
  p_ad_ids UUID[]
)
RETURNS TABLE (
  ad_id UUID,
  enrolled_count BIGINT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '1500ms'
AS $$
  WITH target_ids AS (
    SELECT DISTINCT u.a_id AS ad_id
    FROM unnest(COALESCE(p_ad_ids, '{}'::UUID[])) AS u(a_id)
    WHERE u.a_id IS NOT NULL
    LIMIT 200
  ),
  deltas AS (
    SELECT s.ad_id, COALESCE(SUM(s.enrolled_delta), 0)::BIGINT AS delta
    FROM public.ad_saved_audience_shards s
    JOIN target_ids t ON t.ad_id = s.ad_id
    GROUP BY s.ad_id
  )
  SELECT
    t.ad_id,
    GREATEST(0, COALESCE(a.saved_audience_enrolled, 0)::BIGINT + COALESCE(d.delta, 0))::BIGINT AS enrolled_count
  FROM target_ids t
  LEFT JOIN public.addsactive a ON a.id = t.ad_id
  LEFT JOIN deltas d ON d.ad_id = t.ad_id;
$$;

-- ------------------------------------------------------------------------------
-- 10. Batch Flush Cron RPC (canonical lock order, handles BUSY gracefully)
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
  -- Serialize concurrent flush callers non-blockingly so newly inserted
  -- advertiser_audience_stats rows never race ON CONFLICT DO NOTHING and drop deltas.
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
        polled_count, shared_count, updated_at
      )
      SELECT
        agg.advertiser_id,
        GREATEST(0, agg.total_d), GREATEST(0, agg.viewed_d), GREATEST(0, agg.clicked_d), GREATEST(0, agg.no_cta_d),
        GREATEST(0, agg.bm_d), GREATEST(0, agg.pin_d), GREATEST(0, agg.preq_d), GREATEST(0, agg.pitched_d),
        GREATEST(0, agg.bought_d), GREATEST(0, agg.talking_d), GREATEST(0, agg.not_yet_d),
        GREATEST(0, agg.polled_d), GREATEST(0, agg.shared_d), timezone('utc'::text, now())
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
  WHEN lock_not_available THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BUSY',
      'error', 'Saved audience shard flush deferred due to lock contention.'
    );
END;
$$;

-- ------------------------------------------------------------------------------
-- 11. GDPR / Account Deactivation Cleanup Helper (bounded batches)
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
    RETURNING a.advertiser_id, a.flags
  ),
  dec_agg AS (
    SELECT
      d.advertiser_id,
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
    GROUP BY d.advertiser_id
  ),
  emit_dec AS (
    INSERT INTO public.advertiser_audience_stats_shards (
      advertiser_id, shard_id,
      total_delta, viewed_delta, clicked_cta_delta, no_cta_click_delta,
      bookmarked_delta, pinned_delta, pitch_requested_delta, pitched_delta,
      inquiry_bought_delta, inquiry_talking_delta, inquiry_not_yet_delta,
      polled_delta, shared_delta, updated_at
    )
    SELECT
      da.advertiser_id,
      (hashtextextended(p_user_id::TEXT, 0) & 15)::SMALLINT,
      -da.total_c, -da.viewed_c, -da.clicked_c, -da.no_cta_c,
      -da.bm_c, -da.pin_c, -da.preq_c, -da.pitched_c,
      -da.bought_c, -da.talking_c, -da.not_yet_c,
      -da.polled_c, -da.shared_c, timezone('utc'::text, now())
    FROM dec_agg da
    ON CONFLICT (advertiser_id, shard_id) DO UPDATE SET
      total_delta = public.advertiser_audience_stats_shards.total_delta + EXCLUDED.total_delta,
      viewed_delta = public.advertiser_audience_stats_shards.viewed_delta + EXCLUDED.viewed_delta,
      clicked_cta_delta = public.advertiser_audience_stats_shards.clicked_cta_delta + EXCLUDED.clicked_cta_delta,
      no_cta_click_delta = public.advertiser_audience_stats_shards.no_cta_click_delta + EXCLUDED.no_cta_click_delta,
      bookmarked_delta = public.advertiser_audience_stats_shards.bookmarked_delta + EXCLUDED.bookmarked_delta,
      pinned_delta = public.advertiser_audience_stats_shards.pinned_delta + EXCLUDED.pinned_delta,
      pitch_requested_delta = public.advertiser_audience_stats_shards.pitch_requested_delta + EXCLUDED.pitch_requested_delta,
      pitched_delta = public.advertiser_audience_stats_shards.pitched_delta + EXCLUDED.pitched_delta,
      inquiry_bought_delta = public.advertiser_audience_stats_shards.inquiry_bought_delta + EXCLUDED.inquiry_bought_delta,
      inquiry_talking_delta = public.advertiser_audience_stats_shards.inquiry_talking_delta + EXCLUDED.inquiry_talking_delta,
      inquiry_not_yet_delta = public.advertiser_audience_stats_shards.inquiry_not_yet_delta + EXCLUDED.inquiry_not_yet_delta,
      polled_delta = public.advertiser_audience_stats_shards.polled_delta + EXCLUDED.polled_delta,
      shared_delta = public.advertiser_audience_stats_shards.shared_delta + EXCLUDED.shared_delta,
      updated_at = timezone('utc'::text, now())
    RETURNING 1
  )
  SELECT COALESCE((SELECT SUM(total_c) FROM dec_agg), 0)::INT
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

-- ------------------------------------------------------------------------------
-- 12. Strict service_role EXECUTE lockdown on all new functions
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.paayh_ad_category_bit(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.paayh_cta_channel_bit(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.paayh_saved_audience_row_matches(JSONB, SMALLINT, SMALLINT, SMALLINT, INTEGER, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.resolve_ad_owner_info(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_advertiser_audience_event(UUID, UUID, SMALLINT, SMALLINT, SMALLINT, SMALLINT, INTEGER, TIMESTAMPTZ, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_saved_aud_from_impression() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_saved_aud_from_cta_click() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_saved_aud_from_bookmark() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_saved_aud_from_pitch() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trg_saved_aud_from_inquiry() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_advertiser_audience_summary(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_advertiser_audience_count(UUID, INT, INT, INT, INT, INT, INT, INT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.match_viewer_saved_audiences(UUID, UUID[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_saved_audience_enrolled_counts(UUID[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.flush_advertiser_audience_stats_shards_batch(INT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.delete_advertiser_audience_for_user(UUID, INT) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.paayh_ad_category_bit(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.paayh_cta_channel_bit(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.paayh_saved_audience_row_matches(JSONB, SMALLINT, SMALLINT, SMALLINT, INTEGER, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_ad_owner_info(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.apply_advertiser_audience_event(UUID, UUID, SMALLINT, SMALLINT, SMALLINT, SMALLINT, INTEGER, TIMESTAMPTZ, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_advertiser_audience_summary(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_advertiser_audience_count(UUID, INT, INT, INT, INT, INT, INT, INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.match_viewer_saved_audiences(UUID, UUID[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_saved_audience_enrolled_counts(UUID[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.flush_advertiser_audience_stats_shards_batch(INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.delete_advertiser_audience_for_user(UUID, INT) TO service_role;

COMMIT;

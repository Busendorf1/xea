-- ============================================================================
-- Migration: 20261223140000_fix_get_user_feed_rpc_rec26.sql
-- Purpose:
--   Recommendation #26: Fix public.get_user_feed() RPC:
--   1. Preserve backward-compatible defaults while accepting optional
--      service_role-supplied viewer location hints (p_user_country,
--      p_user_state, p_user_location) and reading blind-index columns
--      (users.country_hash, state_hash, location_hash) from
--      20261220020000_hash_user_location.sql. Never compares loc_v1_... hashes
--      or enc:v1:/enc:v2: ciphertext directly against plaintext ad geo targets.
--   2. Replace slow unindexable regexp_replace(...) + LIKE predicates on hot
--      country/geo columns with indexable exact equality, immutable
--      tokenization helpers (normalize_country_tokens, normalize_ad_pool_category),
--      and GIN-indexed mutual_targets @> ARRAY[v_email_lower]::TEXT[].
--   3. Align ranking with Rec #12 per-category bidding policy and
--      lib/feed/categoryPoolKeys.ts + lib/feed/feedRankerAndInterleaver.ts:
--        - Normalize ad_type via IMMUTABLE public.normalize_ad_pool_category()
--        - Bound candidate pools PER CATEGORY (main/standard/rollover) +
--          dedicated cross-country mutual_pool so high Individual bids never
--          starve Politics or other categories.
--        - Rank bids highest strictly WITHIN their own category (3:1 bidded-
--          to-floor anti-starvation interleaving per category) and order
--          cross-category round-robin by relevance then category-neutral
--          effective price (removing global +120 bidded score bias).
--        - Exclude is_admin_post = true from the bidded tier.
--   4. Replace the correlated O(candidates x enrolled) cohort_reserved scalar
--      subquery with a single bounded pre-aggregated CTE + LEFT JOIN
--      (cohort_candidates -> cohort_stats -> cohort_reserved).
--   5. Deduplicate active bidded_ads rows via bounded active_bids CTE
--      (DISTINCT ON (ad_id)).
--   6. Harden function attributes & permissions:
--        - Drop superseded overloads cleanly to prevent PostgREST ambiguity.
--        - SET search_path = public, pg_temp
--        - SET statement_timeout = '5s'
--        - SET lock_timeout = '2s'
--        - REVOKE ALL FROM PUBLIC, anon, authenticated; GRANT TO service_role.
--   7. Align mutual-target viewer handling (bypass geo/daily-cap/cohort lock,
--      cap at 1 view) and Rec #15 ad_impressions compatibility (feed caps
--      continue using view_count / today_view_count / last_viewed_at, while
--      safely guarding date parsing and status checks).
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. IMMUTABLE helper: canonical ad pool category matching
--    lib/feed/categoryPoolKeys.ts -> normalizeAdPoolCategory()
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.normalize_ad_pool_category(
  p_raw_ad_type TEXT,
  p_is_admin_post BOOLEAN DEFAULT FALSE
)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cleaned TEXT;
BEGIN
  IF COALESCE(p_is_admin_post, false) THEN
    RETURN 'platform';
  END IF;

  v_cleaned := LOWER(BTRIM(COALESCE(p_raw_ad_type, '')));
  IF v_cleaned = '' THEN
    RETURN 'general';
  END IF;

  v_cleaned := replace(v_cleaned, '&', ' and ');
  v_cleaned := translate(v_cleaned, ' -' || chr(9) || chr(10) || chr(13), '_____');
  WHILE position('__' IN v_cleaned) > 0 LOOP
    v_cleaned := replace(v_cleaned, '__', '_');
  END LOOP;
  v_cleaned := BTRIM(v_cleaned, '_');

  IF v_cleaned = '' THEN
    RETURN 'general';
  END IF;
  IF v_cleaned = 'religion' THEN
    RETURN 'politics';
  END IF;
  IF v_cleaned = 'admin_broadcast' THEN
    RETURN 'platform';
  END IF;
  IF v_cleaned IN ('individual', 'creators_and_artist', 'business', 'product_sales', 'government', 'politics') THEN
    RETURN v_cleaned;
  END IF;
  IF v_cleaned IN ('creator', 'creators', 'creators_artist', 'creators_and_artists', 'creator_and_artist') THEN
    RETURN 'creators_and_artist';
  END IF;
  IF v_cleaned IN ('product', 'products', 'product_sale') THEN
    RETURN 'product_sales';
  END IF;

  RETURN 'general';
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. IMMUTABLE helper: parse single/CSV/JSON-array country targeting string
--    without regexp_replace or LIKE (safe against malformed JSON strings).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.normalize_country_tokens(p_raw TEXT)
RETURNS TEXT[]
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    ARRAY(
      SELECT DISTINCT
        CASE
          WHEN tok IN ('nigeria', 'federal republic of nigeria', 'ng', 'nga', 'ngn') THEN 'nigeria'
          ELSE tok
        END
      FROM (
        SELECT BTRIM(LOWER(part)) AS tok
        FROM unnest(
          string_to_array(
            translate(COALESCE(p_raw, ''), '[]"{}', ',,,,,'),
            ','
          )
        ) AS part
      ) s
      WHERE tok <> ''
        AND tok NOT IN ('all', 'any', 'both', 'global', 'everyone', 'worldwide', 'none', 'placeholder', 'null', 'undefined', 'n/a', '*')
        AND LEFT(tok, 11) <> 'placeholder'
    ),
    ARRAY[]::TEXT[]
  );
$$;

-- ----------------------------------------------------------------------------
-- 2b. STABLE helper: parse ISO/RFC3339 timestamp text without raising 22007/22008
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.safe_parse_timestamptz(p_raw TEXT)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_raw IS NULL OR BTRIM(p_raw) = '' THEN
    RETURN NULL;
  END IF;
  RETURN BTRIM(p_raw)::TIMESTAMPTZ;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Drop superseded overloads cleanly to eliminate ambiguity in PostgREST
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_user_feed(TEXT);
DROP FUNCTION IF EXISTS public.get_user_feed(TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.get_user_feed(TEXT, INTEGER, INTEGER);
DROP FUNCTION IF EXISTS public.get_user_feed(TEXT, INTEGER, INTEGER, TEXT, TEXT, TEXT);

-- ----------------------------------------------------------------------------
-- 4. Canonical public.get_user_feed() RPC
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_user_feed(
  p_user_email TEXT,
  p_limit INTEGER DEFAULT 100,
  p_offset INTEGER DEFAULT 0,
  p_user_country TEXT DEFAULT NULL,
  p_user_state TEXT DEFAULT NULL,
  p_user_location TEXT DEFAULT NULL
)
RETURNS TABLE (
  id TEXT,
  user_email TEXT,
  ad_media TEXT,
  ad_media_type TEXT,
  ad_content TEXT,
  ad_type TEXT,
  product_name TEXT,
  product_price DOUBLE PRECISION,
  product_cta_type TEXT,
  product_cta_link TEXT,
  action_phone TEXT,
  action_whatsapp TEXT,
  action_email TEXT,
  action_website TEXT,
  action_ios TEXT,
  action_android TEXT,
  action_watch_now TEXT,
  ad_action_buttons JSONB,
  cost_per_impression DOUBLE PRECISION,
  bid_price DOUBLE PRECISION,
  is_bidded BOOLEAN,
  is_boosted BOOLEAN,
  boosted_amount DOUBLE PRECISION,
  boosted_at TIMESTAMPTZ,
  display_mutual_button BOOLEAN,
  mutual_targets JSONB,
  mutual_adds_count INTEGER,
  interest JSONB,
  industry JSONB,
  behavior JSONB,
  lifestyle JSONB,
  personality JSONB,
  country TEXT,
  state TEXT,
  province TEXT,
  gender TEXT,
  employment_status TEXT,
  age_range JSONB,
  targeting_all BOOLEAN,
  is_paused BOOLEAN,
  is_admin_post BOOLEAN,
  user_frequency_cap INTEGER,
  campaign_days INTEGER,
  impressions INTEGER,
  impression_count INTEGER,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ,
  approved_at TIMESTAMPTZ,
  scheduled_start_at TIMESTAMPTZ,
  scheduled_end_at TIMESTAMPTZ,
  is_rollover BOOLEAN,
  rollover_started_at TIMESTAMPTZ,
  broadening_stage INTEGER,
  rollover_balance DOUBLE PRECISION,
  daily_impression_cap INTEGER,
  daily_impression_count INTEGER,
  last_reset_date DATE,
  is_ai_content BOOLEAN,
  relevance_score DOUBLE PRECISION,
  viewer_view_count INTEGER,
  effective_user_cap INTEGER
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_email_lower TEXT := LOWER(BTRIM(COALESCE(p_user_email, '')));
  v_now TIMESTAMPTZ := clock_timestamp();
  v_today DATE := (clock_timestamp() AT TIME ZONE 'UTC')::DATE;
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 200);
  v_offset INTEGER := GREATEST(COALESCE(p_offset, 0), 0);

  v_db_country TEXT := NULL;
  v_db_state TEXT := NULL;
  v_db_location TEXT := NULL;
  v_country_hash TEXT := NULL;
  v_state_hash TEXT := NULL;
  v_location_hash TEXT := NULL;
  v_has_hash_secret BOOLEAN := (length(COALESCE(BTRIM(current_setting('app.location_hash_secret', true)), '')) >= 16);

  v_caller_country_raw TEXT := NULLIF(BTRIM(COALESCE(p_user_country, '')), '');
  v_caller_state_raw TEXT := NULLIF(BTRIM(COALESCE(p_user_state, '')), '');
  v_caller_loc_raw TEXT := NULLIF(BTRIM(COALESCE(p_user_location, '')), '');

  v_country_lower TEXT := '';
  v_state_norm TEXT := '';
  v_loc_norm TEXT := '';
  v_gender_lower TEXT := '';
  v_emp_lower TEXT := '';
  v_dob_text TEXT := NULL;
  v_user_age INTEGER := NULL;
  v_ad_status TEXT := 'active';
  v_u_interest TEXT[] := ARRAY[]::TEXT[];
  v_u_industry TEXT[] := ARRAY[]::TEXT[];
  v_u_behavior TEXT[] := ARRAY[]::TEXT[];
  v_u_lifestyle TEXT[] := ARRAY[]::TEXT[];
  v_u_personality TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF v_email_lower = '' THEN
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE LOWER(du.email) = v_email_lower) THEN
    RETURN;
  END IF;

  SELECT
    u.country,
    u.state,
    u.location,
    u.country_hash,
    u.state_hash,
    u.location_hash,
    LOWER(BTRIM(COALESCE(u.gender, ''))),
    LOWER(BTRIM(COALESCE(NULLIF(BTRIM(u.employment_status), ''), u.employment, ''))),
    NULLIF(BTRIM(u.dob::TEXT), ''),
    LOWER(BTRIM(COALESCE(u.ad_account_status, 'active'))),
    public.normalize_targeting_tokens(to_jsonb(u.interest)),
    public.normalize_targeting_tokens(to_jsonb(u.industry)),
    public.normalize_targeting_tokens(to_jsonb(u.behavior)),
    public.normalize_targeting_tokens(to_jsonb(u.lifestyle)),
    public.normalize_targeting_tokens(to_jsonb(u.personality))
  INTO
    v_db_country,
    v_db_state,
    v_db_location,
    v_country_hash,
    v_state_hash,
    v_location_hash,
    v_gender_lower,
    v_emp_lower,
    v_dob_text,
    v_ad_status,
    v_u_interest,
    v_u_industry,
    v_u_behavior,
    v_u_lifestyle,
    v_u_personality
  FROM public.users u
  WHERE LOWER(u.email) = v_email_lower
  LIMIT 1;

  IF NOT FOUND OR v_ad_status IN ('deactivated', 'perm_banned') THEN
    RETURN;
  END IF;

  -- Calendar-safe DOB parsing (immune to impossible dates like 2020-02-31 / 2023-02-29)
  IF v_dob_text IS NOT NULL
     AND v_dob_text ~ '^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])'
     AND LEFT(v_dob_text, 10) <> '1970-01-01'
     AND UPPER(v_dob_text) <> 'PLACEHOLDER' THEN
    BEGIN
      v_user_age := EXTRACT(YEAR FROM age(v_now::DATE, LEFT(v_dob_text, 10)::DATE))::INTEGER;
    EXCEPTION WHEN OTHERS THEN
      v_user_age := NULL;
    END;
  END IF;

  -- Blind-index location-hash resolution (20261220020000_hash_user_location.sql):
  --   1. Extract any loc_v1_<64-hex> hash from hash columns, legacy plaintext cols, or caller hints.
  --   2. Never treat loc_v1_... hashes or enc:v1:/enc:v2: ciphertext as plaintext geo tokens.
  --   3. Normalize plaintext country/state/location using normalize_location_for_hash / normalize_geo_token.
  --   4. If both DB hash and app.location_hash_secret GUC are present, verify caller-supplied plaintext hints.
  IF v_country_hash IS NULL OR v_country_hash !~ '^loc_v1_[0-9a-f]{64}$' THEN
    IF BTRIM(COALESCE(v_db_country, '')) ~ '^loc_v1_[0-9a-f]{64}$' THEN
      v_country_hash := BTRIM(v_db_country);
    ELSIF v_caller_country_raw ~ '^loc_v1_[0-9a-f]{64}$' THEN
      v_country_hash := v_caller_country_raw;
    ELSE
      v_country_hash := NULL;
    END IF;
  END IF;

  IF v_state_hash IS NULL OR v_state_hash !~ '^loc_v1_[0-9a-f]{64}$' THEN
    IF BTRIM(COALESCE(v_db_state, '')) ~ '^loc_v1_[0-9a-f]{64}$' THEN
      v_state_hash := BTRIM(v_db_state);
    ELSIF v_caller_state_raw ~ '^loc_v1_[0-9a-f]{64}$' THEN
      v_state_hash := v_caller_state_raw;
    ELSE
      v_state_hash := NULL;
    END IF;
  END IF;

  IF v_location_hash IS NULL OR v_location_hash !~ '^loc_v1_[0-9a-f]{64}$' THEN
    IF BTRIM(COALESCE(v_db_location, '')) ~ '^loc_v1_[0-9a-f]{64}$' THEN
      v_location_hash := BTRIM(v_db_location);
    ELSIF v_caller_loc_raw ~ '^loc_v1_[0-9a-f]{64}$' THEN
      v_location_hash := v_caller_loc_raw;
    ELSE
      v_location_hash := NULL;
    END IF;
  END IF;

  IF v_db_country IS NOT NULL
     AND BTRIM(v_db_country) !~ '^loc_v1_[0-9a-f]{64}$'
     AND BTRIM(v_db_country) !~ '^enc:v[12]:' THEN
    v_country_lower := public.normalize_location_for_hash(v_db_country, 'country');
  END IF;

  IF v_country_lower = ''
     AND v_caller_country_raw IS NOT NULL
     AND v_caller_country_raw !~ '^loc_v1_[0-9a-f]{64}$'
     AND v_caller_country_raw !~ '^enc:v[12]:' THEN
    IF v_country_hash IS NULL
       OR NOT v_has_hash_secret
       OR public.matches_hashed_geo(v_country_hash, v_caller_country_raw, 'country') THEN
      v_country_lower := public.normalize_location_for_hash(v_caller_country_raw, 'country');
    END IF;
  END IF;

  IF v_db_state IS NOT NULL
     AND BTRIM(v_db_state) !~ '^loc_v1_[0-9a-f]{64}$'
     AND BTRIM(v_db_state) !~ '^enc:v[12]:' THEN
    v_state_norm := public.normalize_location_for_hash(v_db_state, 'state');
  END IF;

  IF v_state_norm = ''
     AND v_caller_state_raw IS NOT NULL
     AND v_caller_state_raw !~ '^loc_v1_[0-9a-f]{64}$'
     AND v_caller_state_raw !~ '^enc:v[12]:' THEN
    IF v_state_hash IS NULL
       OR NOT v_has_hash_secret
       OR public.matches_hashed_geo(v_state_hash, v_caller_state_raw, 'state') THEN
      v_state_norm := public.normalize_location_for_hash(v_caller_state_raw, 'state');
    END IF;
  END IF;

  IF v_db_location IS NOT NULL
     AND BTRIM(v_db_location) !~ '^loc_v1_[0-9a-f]{64}$'
     AND BTRIM(v_db_location) !~ '^enc:v[12]:' THEN
    v_loc_norm := public.normalize_location_for_hash(v_db_location, 'location');
  END IF;

  IF v_loc_norm = ''
     AND v_caller_loc_raw IS NOT NULL
     AND v_caller_loc_raw !~ '^loc_v1_[0-9a-f]{64}$'
     AND v_caller_loc_raw !~ '^enc:v[12]:' THEN
    IF v_location_hash IS NULL
       OR NOT v_has_hash_secret
       OR public.matches_hashed_geo(v_location_hash, v_caller_loc_raw, 'location') THEN
      v_loc_norm := public.normalize_location_for_hash(v_caller_loc_raw, 'location');
    END IF;
  END IF;

  IF v_country_lower = '' AND v_country_hash IS NULL THEN
    RETURN;
  END IF;

  -- Resolve hashed-only viewer country ONCE against distinct active country tokens
  -- (~50-195 countries max) instead of running HMAC per ad row in eligible_country_ads.
  IF v_country_lower = '' AND v_country_hash IS NOT NULL AND v_has_hash_secret THEN
    SELECT d.ct
    INTO v_country_lower
    FROM (
      SELECT DISTINCT tok AS ct
      FROM public.addsactive a
      CROSS JOIN LATERAL unnest(public.normalize_country_tokens(a.country)) AS tok
      WHERE a.completed_at IS NULL
        AND COALESCE(a.is_paused, false) = false
        AND a.country IS NOT NULL
        AND BTRIM(a.country) <> ''
    ) d
    WHERE public.matches_hashed_geo(v_country_hash, d.ct, 'country')
    LIMIT 1;
    v_country_lower := COALESCE(v_country_lower, '');
  END IF;

  RETURN QUERY
  WITH eligible_country_ads AS (
    SELECT
      a.*,
      public.normalize_ad_pool_category(a.ad_type::TEXT, a.is_admin_post) AS norm_category,
      (
        COALESCE(a.is_admin_post, false) = false
        AND (
          COALESCE(a.is_bidded, false) = true
          OR COALESCE(a.bid_price::DOUBLE PRECISION, 0) > COALESCE(a.cost_per_impression::DOUBLE PRECISION, 0)
        )
      ) AS prelim_is_bidded
    FROM public.addsactive a
    WHERE a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      AND (a.scheduled_start_at IS NULL OR a.scheduled_start_at <= v_now)
      AND (
        COALESCE(a.targeting_all, false) = true
        OR COALESCE(a.is_admin_post, false) = true
        OR a.country IS NULL
        OR BTRIM(a.country) = ''
        OR LOWER(BTRIM(a.country)) IN ('all', 'any', 'global', 'everyone', 'worldwide', 'placeholder')
        OR (
          v_country_lower <> ''
          AND (
            LOWER(BTRIM(a.country)) = v_country_lower
            OR (
              v_country_lower = 'nigeria'
              AND LOWER(BTRIM(a.country)) IN ('ng', 'nga', 'ngn', 'federal republic of nigeria')
            )
            OR (
              (position(',' IN a.country) > 0 OR LEFT(BTRIM(a.country), 1) IN ('[', '{', '"'))
              AND (
                v_country_lower = ANY(public.normalize_country_tokens(a.country))
                OR cardinality(public.normalize_country_tokens(a.country)) = 0
              )
            )
          )
        )
        OR (
          v_country_lower = ''
          AND (position(',' IN a.country) > 0 OR LEFT(BTRIM(a.country), 1) IN ('[', '{', '"'))
          AND cardinality(public.normalize_country_tokens(a.country)) = 0
        )
      )
  ),
  -- Per-category bounded slices guarantee high bids in one category (e.g. Individual)
  -- never evict/starve Politics or other categories before ranking.
  main_pool_ranked AS (
    SELECT
      ec.*,
      ROW_NUMBER() OVER (
        PARTITION BY ec.norm_category
        ORDER BY
          CASE WHEN ec.prelim_is_bidded THEN 0 ELSE 1 END ASC,
          COALESCE(ec.bid_price, 0) DESC,
          ec.cost_per_impression DESC,
          ec.created_at DESC
      ) AS cat_rn
    FROM eligible_country_ads ec
  ),
  main_pool AS (
    SELECT
      m.id, m.user_email, m.ad_media, m.ad_media_type, m.ad_content, m.ad_type,
      m.product_name, m.product_price, m.product_cta_type, m.product_cta_link,
      m.action_phone, m.action_whatsapp, m.action_email, m.action_website,
      m.action_ios, m.action_android, m.action_watch_now, m.ad_action_buttons,
      m.cost_per_impression, m.bid_price, m.is_bidded, m.is_boosted, m.boosted_amount,
      m.boosted_at, m.display_mutual_button, m.mutual_targets, m.mutual_adds_count,
      m.interest, m.industry, m.behavior, m.lifestyle, m.personality,
      m.country, m.state, m.province, m.gender, m.employment_status, m.age_range,
      m.targeting_all, m.is_paused, m.is_admin_post, m.user_frequency_cap,
      m.campaign_days, m.impressions, m.impression_count, m.completed_at,
      m.created_at, m.approved_at, m.scheduled_start_at, m.scheduled_end_at,
      m.is_rollover, m.rollover_started_at, m.broadening_stage, m.rollover_balance,
      m.daily_impression_cap, m.daily_impression_count, m.last_reset_date,
      m.is_ai_content, m.norm_category
    FROM main_pool_ranked m
    WHERE m.cat_rn <= 80
  ),
  standard_pool_ranked AS (
    SELECT
      ec.*,
      ROW_NUMBER() OVER (
        PARTITION BY ec.norm_category
        ORDER BY ec.cost_per_impression DESC, ec.created_at DESC
      ) AS cat_rn
    FROM eligible_country_ads ec
    WHERE ec.prelim_is_bidded = false
  ),
  standard_pool AS (
    SELECT
      s.id, s.user_email, s.ad_media, s.ad_media_type, s.ad_content, s.ad_type,
      s.product_name, s.product_price, s.product_cta_type, s.product_cta_link,
      s.action_phone, s.action_whatsapp, s.action_email, s.action_website,
      s.action_ios, s.action_android, s.action_watch_now, s.ad_action_buttons,
      s.cost_per_impression, s.bid_price, s.is_bidded, s.is_boosted, s.boosted_amount,
      s.boosted_at, s.display_mutual_button, s.mutual_targets, s.mutual_adds_count,
      s.interest, s.industry, s.behavior, s.lifestyle, s.personality,
      s.country, s.state, s.province, s.gender, s.employment_status, s.age_range,
      s.targeting_all, s.is_paused, s.is_admin_post, s.user_frequency_cap,
      s.campaign_days, s.impressions, s.impression_count, s.completed_at,
      s.created_at, s.approved_at, s.scheduled_start_at, s.scheduled_end_at,
      s.is_rollover, s.rollover_started_at, s.broadening_stage, s.rollover_balance,
      s.daily_impression_cap, s.daily_impression_count, s.last_reset_date,
      s.is_ai_content, s.norm_category
    FROM standard_pool_ranked s
    WHERE s.cat_rn <= 40
  ),
  rollover_pool_ranked AS (
    SELECT
      ec.*,
      ROW_NUMBER() OVER (
        PARTITION BY ec.norm_category
        ORDER BY COALESCE(ec.bid_price, 0) DESC, ec.cost_per_impression DESC, ec.created_at DESC
      ) AS cat_rn
    FROM eligible_country_ads ec
    WHERE COALESCE(ec.is_rollover, false) = true OR COALESCE(ec.broadening_stage, 0) >= 1
  ),
  rollover_pool AS (
    SELECT
      r.id, r.user_email, r.ad_media, r.ad_media_type, r.ad_content, r.ad_type,
      r.product_name, r.product_price, r.product_cta_type, r.product_cta_link,
      r.action_phone, r.action_whatsapp, r.action_email, r.action_website,
      r.action_ios, r.action_android, r.action_watch_now, r.ad_action_buttons,
      r.cost_per_impression, r.bid_price, r.is_bidded, r.is_boosted, r.boosted_amount,
      r.boosted_at, r.display_mutual_button, r.mutual_targets, r.mutual_adds_count,
      r.interest, r.industry, r.behavior, r.lifestyle, r.personality,
      r.country, r.state, r.province, r.gender, r.employment_status, r.age_range,
      r.targeting_all, r.is_paused, r.is_admin_post, r.user_frequency_cap,
      r.campaign_days, r.impressions, r.impression_count, r.completed_at,
      r.created_at, r.approved_at, r.scheduled_start_at, r.scheduled_end_at,
      r.is_rollover, r.rollover_started_at, r.broadening_stage, r.rollover_balance,
      r.daily_impression_cap, r.daily_impression_count, r.last_reset_date,
      r.is_ai_content, r.norm_category
    FROM rollover_pool_ranked r
    WHERE r.cat_rn <= 25
  ),
  -- Live bidded_ads sync-lag rescue pool (uses idx_bidded_ads_active_bid_desc)
  -- Ensures active high bids in public.bidded_ads enter candidate ranking even if
  -- addsactive.is_bidded/bid_price temporarily lags behind.
  top_active_bids AS (
    SELECT ba.ad_id, COALESCE(ba.bid_price::DOUBLE PRECISION, 0) AS ba_bid_price
    FROM public.bidded_ads ba
    WHERE ba.is_active = true
    ORDER BY ba.bid_price DESC NULLS LAST
    LIMIT 200
  ),
  bid_sync_pool_ranked AS (
    SELECT
      ec.*,
      ROW_NUMBER() OVER (
        PARTITION BY ec.norm_category
        ORDER BY tab.ba_bid_price DESC, ec.created_at DESC
      ) AS cat_rn
    FROM top_active_bids tab
    INNER JOIN eligible_country_ads ec ON ec.id = tab.ad_id
    WHERE COALESCE(ec.is_admin_post, false) = false
  ),
  bid_sync_pool AS (
    SELECT
      b.id, b.user_email, b.ad_media, b.ad_media_type, b.ad_content, b.ad_type,
      b.product_name, b.product_price, b.product_cta_type, b.product_cta_link,
      b.action_phone, b.action_whatsapp, b.action_email, b.action_website,
      b.action_ios, b.action_android, b.action_watch_now, b.ad_action_buttons,
      b.cost_per_impression, b.bid_price, b.is_bidded, b.is_boosted, b.boosted_amount,
      b.boosted_at, b.display_mutual_button, b.mutual_targets, b.mutual_adds_count,
      b.interest, b.industry, b.behavior, b.lifestyle, b.personality,
      b.country, b.state, b.province, b.gender, b.employment_status, b.age_range,
      b.targeting_all, b.is_paused, b.is_admin_post, b.user_frequency_cap,
      b.campaign_days, b.impressions, b.impression_count, b.completed_at,
      b.created_at, b.approved_at, b.scheduled_start_at, b.scheduled_end_at,
      b.is_rollover, b.rollover_started_at, b.broadening_stage, b.rollover_balance,
      b.daily_impression_cap, b.daily_impression_count, b.last_reset_date,
      b.is_ai_content, b.norm_category
    FROM bid_sync_pool_ranked b
    WHERE b.cat_rn <= 40
  ),
  -- Cross-country active ads explicitly targeting this viewer via mutual_targets
  -- (accelerated by GIN index idx_addsactive_mutual_targets_gin)
  mutual_pool AS (
    SELECT
      a.id, a.user_email, a.ad_media, a.ad_media_type, a.ad_content, a.ad_type,
      a.product_name, a.product_price, a.product_cta_type, a.product_cta_link,
      a.action_phone, a.action_whatsapp, a.action_email, a.action_website,
      a.action_ios, a.action_android, a.action_watch_now, a.ad_action_buttons,
      a.cost_per_impression, a.bid_price, a.is_bidded, a.is_boosted, a.boosted_amount,
      a.boosted_at, a.display_mutual_button, a.mutual_targets, a.mutual_adds_count,
      a.interest, a.industry, a.behavior, a.lifestyle, a.personality,
      a.country, a.state, a.province, a.gender, a.employment_status, a.age_range,
      a.targeting_all, a.is_paused, a.is_admin_post, a.user_frequency_cap,
      a.campaign_days, a.impressions, a.impression_count, a.completed_at,
      a.created_at, a.approved_at, a.scheduled_start_at, a.scheduled_end_at,
      a.is_rollover, a.rollover_started_at, a.broadening_stage, a.rollover_balance,
      a.daily_impression_cap, a.daily_impression_count, a.last_reset_date,
      a.is_ai_content,
      public.normalize_ad_pool_category(a.ad_type::TEXT, a.is_admin_post) AS norm_category
    FROM public.addsactive a
    WHERE a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      AND (a.scheduled_start_at IS NULL OR a.scheduled_start_at <= v_now)
      AND a.mutual_targets @> ARRAY[v_email_lower]::TEXT[]
    ORDER BY a.created_at DESC
    LIMIT 25
  ),
  country_pool AS (
    SELECT DISTINCT ON (u_pool.id) u_pool.*
    FROM (
      SELECT * FROM main_pool
      UNION ALL
      SELECT * FROM standard_pool
      UNION ALL
      SELECT * FROM rollover_pool
      UNION ALL
      SELECT * FROM bid_sync_pool
      UNION ALL
      SELECT * FROM mutual_pool
    ) u_pool
  ),
  candidate_ids AS (
    SELECT cp.id FROM country_pool cp
  ),
  -- Deduplicated, candidate-bounded active bids lookup (avoids row multiplication)
  active_bids AS (
    SELECT DISTINCT ON (ba.ad_id)
      ba.ad_id,
      COALESCE(ba.bid_price::DOUBLE PRECISION, 0) AS ba_bid_price
    FROM public.bidded_ads ba
    INNER JOIN candidate_ids cid ON cid.id = ba.ad_id
    WHERE ba.is_active = true
    ORDER BY ba.ad_id, ba.bid_price DESC NULLS LAST
  ),
  evaluated AS (
    SELECT
      a.*,
      COALESCE(a.mutual_targets @> ARRAY[v_email_lower]::TEXT[], false) AS is_mutual_viewer,
      rs.is_scheduled_future,
      rs.is_expired_platform,
      rs.is_rollover AS calc_is_rollover,
      GREATEST(COALESCE(a.broadening_stage, 0), rs.broadening_stage::INTEGER) AS eff_stage,
      rs.effective_user_cap AS eff_cap,
      GREATEST(1, COALESCE(a.campaign_days, 1)) AS safe_days,
      GREATEST(3600000.0, EXTRACT(EPOCH FROM (rs.effective_end_at - rs.effective_start_at)) * 1000.0) AS duration_ms,
      GREATEST(0.0, EXTRACT(EPOCH FROM (v_now - rs.effective_start_at)) * 1000.0) AS elapsed_ms,
      rs.duration_ratio,
      rs.impression_ratio,
      COALESCE(ai.view_count, 0)::INTEGER AS cur_views,
      CASE
        WHEN ai.last_viewed_at IS NOT NULL AND (ai.last_viewed_at AT TIME ZONE 'UTC')::DATE = v_today
        THEN COALESCE(ai.today_view_count, 0)::INTEGER
        ELSE 0
      END AS cur_today_views,
      ai.last_viewed_at AS cur_last_viewed_at,
      public.normalize_targeting_tokens(to_jsonb(a.state)) || public.normalize_targeting_tokens(to_jsonb(a.province)) AS ad_states,
      public.normalize_targeting_tokens(to_jsonb(a.gender)) AS ad_genders,
      public.normalize_targeting_tokens(to_jsonb(a.employment_status)) AS ad_emps,
      public.normalize_targeting_tokens(to_jsonb(a.interest)) AS ad_interest,
      public.normalize_targeting_tokens(to_jsonb(a.industry)) AS ad_industry,
      public.normalize_targeting_tokens(to_jsonb(a.behavior)) AS ad_behavior,
      public.normalize_targeting_tokens(to_jsonb(a.lifestyle)) AS ad_lifestyle,
      public.normalize_targeting_tokens(to_jsonb(a.personality)) AS ad_personality,
      to_jsonb(a.age_range) AS ad_age_json,
      COALESCE(ab.ba_bid_price, 0)::DOUBLE PRECISION AS ba_bid_price,
      GREATEST(
        COALESCE(a.bid_price::DOUBLE PRECISION, 0),
        COALESCE(ab.ba_bid_price, 0),
        COALESCE(a.cost_per_impression::DOUBLE PRECISION, 0)
      ) AS auction_bid
    FROM country_pool a
    LEFT JOIN active_bids ab ON ab.ad_id = a.id
    LEFT JOIN public.ad_impressions ai ON ai.ad_id = a.id AND LOWER(ai.user_email) = v_email_lower
    CROSS JOIN LATERAL public.get_campaign_rollover_state(
      a.created_at::TIMESTAMPTZ,
      a.approved_at::TIMESTAMPTZ,
      a.scheduled_start_at::TIMESTAMPTZ,
      a.scheduled_end_at::TIMESTAMPTZ,
      COALESCE(a.campaign_days, 1)::INT,
      COALESCE(a.impressions, 0)::INT,
      COALESCE(a.impression_count, 0)::INT,
      COALESCE(a.cost_per_impression, 0)::NUMERIC,
      COALESCE(a.is_admin_post, FALSE)::BOOLEAN,
      COALESCE(a.user_frequency_cap, 1)::INT,
      v_now
    ) rs
    WHERE rs.is_scheduled_future = false
      AND rs.is_expired_platform = false
      AND (COALESCE(a.is_admin_post, false) = true OR LOWER(COALESCE(a.user_email, '')) <> v_email_lower)
      AND NOT EXISTS (
        SELECT 1 FROM public.deactivated_users du
        WHERE LOWER(du.email) = LOWER(a.user_email)
      )
      -- Rec #7 parity: suppress non-admin ads from banned/suspended/temp_blocked advertisers
      AND (
        COALESCE(a.is_admin_post, false) = true
        OR NOT EXISTS (
          SELECT 1 FROM public.users adv
          WHERE LOWER(adv.email) = LOWER(a.user_email)
            AND (
              LOWER(BTRIM(COALESCE(adv.ad_account_status, 'active'))) IN ('deactivated', 'perm_banned', 'suspended', 'temp_blocked')
              OR (
                LOWER(BTRIM(COALESCE(adv.ad_account_status, 'active'))) = 'temp_banned'
                AND COALESCE(
                  public.safe_parse_timestamptz(to_jsonb(adv)->>'ad_ban_until') > v_now,
                  TRUE
                )
              )
            )
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.blocked_ads ba_blk
        WHERE LOWER(ba_blk.reporter_email) = v_email_lower AND ba_blk.ad_id::TEXT = a.id::TEXT
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.blocked_advertisers bv_blk
        WHERE LOWER(bv_blk.reporter_email) = v_email_lower AND LOWER(bv_blk.advertiser_email) = LOWER(a.user_email)
      )
      AND (
        COALESCE(a.mutual_targets @> ARRAY[v_email_lower]::TEXT[], false) = true
        OR COALESCE(a.daily_impression_cap, 0) <= 0
        OR a.last_reset_date IS NULL
        OR a.last_reset_date < v_today
        OR COALESCE(a.daily_impression_count, 0) < (COALESCE(a.daily_impression_cap, 0) + COALESCE(a.rollover_balance, 0))
      )
  ),
  pacing_eval AS (
    SELECT
      e.*,
      GREATEST(1, CEIL(COALESCE(e.user_frequency_cap, 1)::DOUBLE PRECISION / e.safe_days::DOUBLE PRECISION))::INTEGER AS base_daily_cap,
      GREATEST(1, CEIL((e.duration_ms - LEAST(e.elapsed_ms, e.duration_ms * 0.95)) / 86400000.0))::INTEGER AS remaining_days
    FROM evaluated e
  ),
  pacing_daily AS (
    SELECT
      p.*,
      CASE
        WHEN p.eff_stage >= 2 THEN GREATEST(p.base_daily_cap + 1, CEIL(p.eff_cap::DOUBLE PRECISION / GREATEST(1, p.remaining_days)::DOUBLE PRECISION)::INTEGER)
        WHEN p.eff_stage = 1 THEN GREATEST(p.base_daily_cap, CEIL(p.eff_cap::DOUBLE PRECISION / GREATEST(1, p.remaining_days)::DOUBLE PRECISION)::INTEGER)
        ELSE p.base_daily_cap
      END AS eff_daily_cap
    FROM pacing_eval p
  ),
  pacing_bounds AS (
    SELECT
      p.*,
      CASE
        WHEN p.eff_cap <= 1 THEN p.duration_ms * 2.0
        WHEN p.eff_daily_cap > 12 THEN GREATEST(300000.0, FLOOR(86400000.0 / GREATEST(1, p.eff_daily_cap)))
        ELSE GREATEST(7200000.0, LEAST(86400000.0, FLOOR(86400000.0 / GREATEST(1, p.eff_daily_cap))))
      END AS eff_spacing_ms,
      (
        (CASE WHEN COALESCE(p.is_boosted, false) OR COALESCE(p.boosted_amount, 0) > 0 THEN 1.25 ELSE 1.0 END)
        * (
          CASE
            WHEN p.eff_stage >= 2 THEN 1.45
            WHEN p.eff_stage = 1 THEN 1.22
            ELSE 1.0 + GREATEST(0.0, LEAST(1.5, p.duration_ratio::DOUBLE PRECISION) - p.impression_ratio::DOUBLE PRECISION) * 0.35
          END
        )
      )::DOUBLE PRECISION AS eff_urgency,
      GREATEST(0, COALESCE(p.impressions, 0) - COALESCE(p.impression_count, 0))::INTEGER AS remaining_budget
    FROM pacing_daily p
  ),
  -- Non-correlated pre-aggregated cohort reservation calculation:
  -- single bounded pass over ad_impressions for fresh multi-view candidates only.
  cohort_candidates AS (
    SELECT
      pb.id,
      pb.eff_cap,
      CASE
        WHEN pb.eff_stage >= 2 THEN v_now - make_interval(secs => GREATEST(21600.0, pb.eff_spacing_ms / 1000.0))
        WHEN pb.eff_stage = 1 THEN v_now - make_interval(secs => GREATEST(86400.0, (pb.eff_spacing_ms * 2.0) / 1000.0))
        ELSE NULL
      END AS stale_cutoff_at
    FROM pacing_bounds pb
    WHERE COALESCE(pb.is_admin_post, false) = false
      AND pb.is_mutual_viewer = false
      AND pb.eff_cap > 1
      AND pb.cur_views = 0
  ),
  cohort_stats AS (
    SELECT
      ri.ad_id,
      COALESCE(SUM(cc.eff_cap - ri.view_count), 0)::INTEGER AS active_reserved_slots
    FROM cohort_candidates cc
    INNER JOIN public.ad_impressions ri
      ON ri.ad_id = cc.id
     AND ri.view_count > 0
     AND ri.view_count < cc.eff_cap
     AND (cc.stale_cutoff_at IS NULL OR ri.last_viewed_at >= cc.stale_cutoff_at)
    WHERE NOT EXISTS (
      SELECT 1 FROM public.deactivated_users du
      WHERE LOWER(du.email) = LOWER(ri.user_email)
    )
    GROUP BY ri.ad_id
  ),
  cohort_reserved AS (
    SELECT
      pb.*,
      COALESCE(cs.active_reserved_slots, 0)::INTEGER AS active_reserved_slots
    FROM pacing_bounds pb
    LEFT JOIN cohort_stats cs ON cs.ad_id = pb.id
  ),
  matched AS (
    SELECT
      e.*,
      (
        e.is_mutual_viewer = true
        OR COALESCE(e.targeting_all, false) = true
        OR COALESCE(e.is_admin_post, false) = true
        OR e.eff_stage >= 2
        OR cardinality(e.ad_states) = 0
        OR (v_state_norm = '' AND v_loc_norm = '' AND v_state_hash IS NULL AND v_location_hash IS NULL)
        OR (
          (v_state_norm <> '' OR v_loc_norm <> '')
          AND EXISTS (
            SELECT 1
            FROM unnest(e.ad_states) AS raw_st
            CROSS JOIN LATERAL (SELECT public.normalize_location_for_hash(raw_st, 'state') AS st_norm) tok
            WHERE tok.st_norm <> ''
              AND (
                (v_state_norm <> '' AND (v_state_norm = tok.st_norm OR position(tok.st_norm IN v_state_norm) > 0 OR position(v_state_norm IN tok.st_norm) > 0))
                OR (v_loc_norm <> '' AND (v_loc_norm = tok.st_norm OR position(tok.st_norm IN v_loc_norm) > 0 OR position(v_loc_norm IN tok.st_norm) > 0))
              )
          )
        )
        OR (
          v_state_norm = '' AND v_loc_norm = ''
          AND v_has_hash_secret
          AND (v_state_hash IS NOT NULL OR v_location_hash IS NOT NULL)
          AND EXISTS (
            SELECT 1
            FROM unnest(e.ad_states) AS raw_st
            WHERE (v_state_hash IS NOT NULL AND public.matches_hashed_geo(v_state_hash, raw_st, 'state'))
               OR (v_location_hash IS NOT NULL AND public.matches_hashed_geo(v_location_hash, raw_st, 'location'))
          )
        )
      ) AS geo_state_ok,
      (
        e.is_mutual_viewer = true
        OR COALESCE(e.targeting_all, false) = true
        OR COALESCE(e.is_admin_post, false) = true
        OR e.eff_stage >= 2
        OR cardinality(e.ad_genders) = 0
        OR v_gender_lower = ''
        OR v_gender_lower = ANY(e.ad_genders)
      ) AS gender_ok,
      (
        e.is_mutual_viewer = true
        OR COALESCE(e.targeting_all, false) = true
        OR COALESCE(e.is_admin_post, false) = true
        OR e.eff_stage >= 2
        OR cardinality(e.ad_emps) = 0
        OR v_emp_lower = ''
        OR v_emp_lower = ANY(e.ad_emps)
      ) AS emp_ok,
      (
        e.is_mutual_viewer = true
        OR COALESCE(e.targeting_all, false) = true
        OR COALESCE(e.is_admin_post, false) = true
        OR e.eff_stage >= 2
        OR v_user_age IS NULL
        OR e.ad_age_json IS NULL
        OR jsonb_typeof(e.ad_age_json) <> 'array'
        OR jsonb_array_length(e.ad_age_json) < 2
        OR NOT ((e.ad_age_json ->> 0) ~ '^\d+$' AND (e.ad_age_json ->> 1) ~ '^\d+$')
        OR v_user_age BETWEEN LEAST((e.ad_age_json ->> 0)::INTEGER, (e.ad_age_json ->> 1)::INTEGER)
                           AND GREATEST((e.ad_age_json ->> 0)::INTEGER, (e.ad_age_json ->> 1)::INTEGER)
      ) AS age_ok,
      (
        CASE WHEN e.is_mutual_viewer THEN 10 ELSE 0 END +
        CASE WHEN cardinality(e.ad_interest) > 0 AND e.ad_interest && v_u_interest THEN 3 ELSE 0 END +
        CASE WHEN cardinality(e.ad_industry) > 0 AND e.ad_industry && v_u_industry THEN 3 ELSE 0 END +
        CASE WHEN cardinality(e.ad_behavior) > 0 AND e.ad_behavior && v_u_behavior THEN 2 ELSE 0 END +
        CASE WHEN cardinality(e.ad_lifestyle) > 0 AND e.ad_lifestyle && v_u_lifestyle THEN 2 ELSE 0 END +
        CASE WHEN cardinality(e.ad_personality) > 0 AND e.ad_personality && v_u_personality THEN 2 ELSE 0 END
      ) AS psych_score,
      (
        cardinality(e.ad_interest) = 0
        AND cardinality(e.ad_industry) = 0
        AND cardinality(e.ad_behavior) = 0
        AND cardinality(e.ad_lifestyle) = 0
        AND cardinality(e.ad_personality) = 0
      ) AS psych_wildcard
    FROM cohort_reserved e
    WHERE
      (
        (e.is_mutual_viewer = true AND e.cur_views < 1)
        OR (
          e.is_mutual_viewer = false
          AND (COALESCE(e.is_admin_post, false) = true OR e.cur_views < e.eff_cap)
          AND (COALESCE(e.is_admin_post, false) = true OR e.cur_today_views < e.eff_daily_cap)
          AND (
            COALESCE(e.is_admin_post, false) = true
            OR e.cur_views = 0
            OR e.cur_last_viewed_at IS NULL
            OR EXTRACT(EPOCH FROM (v_now - e.cur_last_viewed_at)) * 1000.0 >= e.eff_spacing_ms
          )
          AND (
            COALESCE(e.is_admin_post, false) = true
            OR e.eff_cap <= 1
            OR e.cur_views > 0
            OR GREATEST(0, e.remaining_budget - LEAST(e.remaining_budget, e.active_reserved_slots)) >= e.eff_cap
            OR (e.eff_stage >= 2 AND GREATEST(0, e.remaining_budget - LEAST(e.remaining_budget, e.active_reserved_slots)) > 0)
            OR (
              (COALESCE(e.impressions, 0) < e.eff_cap OR LEAST(e.remaining_budget, e.active_reserved_slots) = 0)
              AND GREATEST(0, e.remaining_budget - LEAST(e.remaining_budget, e.active_reserved_slots)) > 0
            )
          )
        )
      )
  ),
  scored AS (
    SELECT
      m.*,
      -- Category-neutral relevance score (NO global bidded boost so bids never
      -- outrank higher-value floor ads from other categories).
      (
        (CASE WHEN m.cur_views > 0 THEN 500.0 ELSE 0.0 END)
        + (CASE WHEN m.psych_wildcard OR m.psych_score > 0 OR m.eff_stage >= 1 THEN 250.0 ELSE 0.0 END)
        + (m.psych_score * 15.0)
        + (CASE WHEN COALESCE(m.is_boosted, false) THEN 80.0 ELSE 0.0 END)
        + ((m.eff_urgency - 1.0) * 60.0)
        + (CASE WHEN m.created_at >= (v_now - interval '24 hours') THEN 35.0 ELSE 0.0 END)
      )::DOUBLE PRECISION AS raw_score,
      -- Rec #12: admin/platform posts are NEVER part of the bidded tier.
      (
        COALESCE(m.is_admin_post, false) = false
        AND (
          COALESCE(m.is_bidded, false) = true
          OR GREATEST(COALESCE(m.bid_price::DOUBLE PRECISION, 0), m.ba_bid_price) > COALESCE(m.cost_per_impression::DOUBLE PRECISION, 0)
        )
      ) AS is_bidded_tier
    FROM matched m
    WHERE m.geo_state_ok AND m.gender_ok AND m.emp_ok AND m.age_ok
  ),
  fair_spaced AS (
    SELECT
      s.*,
      (s.cur_views > 0) AS is_retarget_priority,
      ROW_NUMBER() OVER (
        PARTITION BY (s.cur_views > 0), s.norm_category, LOWER(COALESCE(s.user_email, ''))
        ORDER BY
          CASE WHEN s.is_bidded_tier THEN s.auction_bid ELSE 0 END DESC,
          s.raw_score DESC,
          s.created_at DESC
      ) AS advertiser_slot_idx
    FROM scored s
  ),
  cat_tier_ranked AS (
    SELECT
      f.*,
      ROW_NUMBER() OVER (
        PARTITION BY f.is_retarget_priority, f.norm_category, f.is_bidded_tier
        ORDER BY
          f.advertiser_slot_idx ASC,
          CASE WHEN f.is_bidded_tier THEN f.auction_bid ELSE 0 END DESC,
          f.raw_score DESC,
          f.created_at DESC
      ) AS cat_tier_pos
    FROM fair_spaced f
  ),
  cat_interleaved AS (
    SELECT
      c.*,
      CASE
        WHEN c.is_bidded_tier THEN c.cat_tier_pos + ((c.cat_tier_pos - 1) / 3)
        ELSE c.cat_tier_pos * 4
      END AS cat_slot_pos
    FROM cat_tier_ranked c
  ),
  final_ranked AS (
    SELECT
      ci.*,
      ROW_NUMBER() OVER (
        PARTITION BY ci.is_retarget_priority, ci.norm_category
        ORDER BY
          ci.cat_slot_pos ASC,
          ci.advertiser_slot_idx ASC,
          CASE WHEN ci.is_bidded_tier THEN ci.auction_bid ELSE 0 END DESC,
          ci.raw_score DESC,
          ci.created_at DESC
      ) AS cat_round_pos,
      MAX(ci.psych_score) OVER (
        PARTITION BY ci.is_retarget_priority, ci.norm_category
      ) AS cat_max_psych_score,
      MAX(ci.auction_bid) OVER (
        PARTITION BY ci.is_retarget_priority, ci.norm_category
      ) AS cat_max_effective_price,
      MAX(ci.created_at) OVER (
        PARTITION BY ci.is_retarget_priority, ci.norm_category
      ) AS cat_latest_created_at
    FROM cat_interleaved ci
  )
  SELECT
    f.id::TEXT,
    f.user_email::TEXT,
    f.ad_media::TEXT,
    f.ad_media_type::TEXT,
    f.ad_content::TEXT,
    f.ad_type::TEXT,
    f.product_name::TEXT,
    f.product_price::DOUBLE PRECISION,
    f.product_cta_type::TEXT,
    f.product_cta_link::TEXT,
    f.action_phone::TEXT,
    f.action_whatsapp::TEXT,
    f.action_email::TEXT,
    f.action_website::TEXT,
    f.action_ios::TEXT,
    f.action_android::TEXT,
    f.action_watch_now::TEXT,
    to_jsonb(f.ad_action_buttons),
    COALESCE(f.cost_per_impression, 0)::DOUBLE PRECISION,
    GREATEST(COALESCE(f.bid_price::DOUBLE PRECISION, 0), f.ba_bid_price)::DOUBLE PRECISION,
    f.is_bidded_tier,
    COALESCE(f.is_boosted, false),
    COALESCE(f.boosted_amount, 0)::DOUBLE PRECISION,
    f.boosted_at::TIMESTAMPTZ,
    COALESCE(f.display_mutual_button, true),
    to_jsonb(f.mutual_targets),
    COALESCE(f.mutual_adds_count, 0)::INTEGER,
    to_jsonb(f.interest),
    to_jsonb(f.industry),
    to_jsonb(f.behavior),
    to_jsonb(f.lifestyle),
    to_jsonb(f.personality),
    f.country::TEXT,
    f.state::TEXT,
    f.province::TEXT,
    f.gender::TEXT,
    f.employment_status::TEXT,
    to_jsonb(f.age_range),
    COALESCE(f.targeting_all, false),
    COALESCE(f.is_paused, false),
    COALESCE(f.is_admin_post, false),
    COALESCE(f.user_frequency_cap, 1)::INTEGER,
    COALESCE(f.campaign_days, 1)::INTEGER,
    COALESCE(f.impressions, 0)::INTEGER,
    COALESCE(f.impression_count, 0)::INTEGER,
    f.completed_at::TIMESTAMPTZ,
    f.created_at::TIMESTAMPTZ,
    f.approved_at::TIMESTAMPTZ,
    f.scheduled_start_at::TIMESTAMPTZ,
    f.scheduled_end_at::TIMESTAMPTZ,
    COALESCE(f.calc_is_rollover, f.is_rollover, false),
    f.rollover_started_at::TIMESTAMPTZ,
    f.eff_stage::INTEGER,
    COALESCE(f.rollover_balance, 0)::DOUBLE PRECISION,
    f.daily_impression_cap::INTEGER,
    COALESCE(f.daily_impression_count, 0)::INTEGER,
    f.last_reset_date::DATE,
    COALESCE(f.is_ai_content, false),
    f.raw_score,
    f.cur_views,
    f.eff_cap
  FROM final_ranked f
  ORDER BY
    CASE WHEN f.is_retarget_priority THEN 0 ELSE 1 END ASC,
    f.cat_round_pos ASC,
    f.cat_max_psych_score DESC,
    f.cat_max_effective_price DESC,
    f.cat_latest_created_at DESC,
    f.norm_category ASC,
    f.cat_slot_pos ASC,
    f.created_at DESC
  LIMIT v_limit
  OFFSET v_offset;
END;
$$;

REVOKE ALL ON FUNCTION public.normalize_ad_pool_category(TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.normalize_ad_pool_category(TEXT, BOOLEAN) TO service_role;

REVOKE ALL ON FUNCTION public.normalize_country_tokens(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.normalize_country_tokens(TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.safe_parse_timestamptz(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.safe_parse_timestamptz(TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.get_user_feed(TEXT, INTEGER, INTEGER, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_user_feed(TEXT, INTEGER, INTEGER, TEXT, TEXT, TEXT) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';

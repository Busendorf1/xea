-- ============================================================================
-- Migration: 20261220020000_hash_user_location.sql
-- Purpose: Keyed HMAC-SHA256 blind indexing for user location columns
--          (public.users.country, state, location) so a database-only
--          compromise does NOT expose raw user location data, while keeping
--          location usable for exact geo targeting, B-Tree indexing, and
--          NG/USD billing-region detection.
--
-- Why HMAC-SHA256 (NOT plain SHA-256):
--   Countries (~195), Nigerian states (~37), and LGAs/cities (~774) form a
--   tiny domain. Plain SHA-256 digests can be reversed in milliseconds with a
--   dictionary/rainbow table from a DB dump. Keyed HMAC-SHA256 using a
--   server-only LOCATION_HASH_SECRET (kept in app env / secret manager /
--   Supabase Vault — NEVER stored inside DB tables) prevents reversal on a
--   DB-only compromise.
--
-- Scope & compatibility:
--   - public.users stores country, state, location (NO lat/lng/lga/city cols;
--     GPS coordinates passed to recalibrate-location are discarded in-memory).
--   - public.addsactive, public.adds, public.news, public.highlights store
--     advertiser targeting criteria (public campaign config, NOT user PII).
--   - Byte-for-byte compatible with:
--       * lib/security/locationHash.ts (Node.js)
--       * supabase/functions/_shared/locationHash.ts (Deno WebCrypto)
--   - Non-breaking dual-write rollout: plaintext columns are NOT dropped or
--     scrubbed by default. Backfill in batches using
--     public.backfill_user_location_hashes(...).
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Blind-index columns on public.users
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS country_hash TEXT,
  ADD COLUMN IF NOT EXISTS state_hash TEXT,
  ADD COLUMN IF NOT EXISTS location_hash TEXT,
  ADD COLUMN IF NOT EXISTS location_hash_version SMALLINT DEFAULT 1,
  ADD COLUMN IF NOT EXISTS location_precision TEXT DEFAULT 'region';

-- 2. B-Tree indexes for fast exact equality targeting & region lookups
CREATE INDEX IF NOT EXISTS idx_users_country_hash
  ON public.users (country_hash)
  WHERE country_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_state_hash
  ON public.users (state_hash)
  WHERE state_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_location_hash
  ON public.users (location_hash)
  WHERE location_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_country_state_hash
  ON public.users (country_hash, state_hash)
  WHERE country_hash IS NOT NULL;

-- 3. Deterministic location normalizer matching Node/Edge verbatim
--    Note: PostgreSQL POSIX regex uses \y for word boundaries (not \b).
CREATE OR REPLACE FUNCTION public.normalize_location_for_hash(
  p_value TEXT,
  p_scope TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_raw TEXT;
BEGIN
  IF p_value IS NULL THEN
    RETURN '';
  END IF;

  v_raw := regexp_replace(lower(btrim(p_value)), '\s+', ' ', 'g');

  IF v_raw = ''
     OR v_raw IN ('placeholder', 'null', 'undefined', 'n/a', 'none')
     OR v_raw LIKE 'placeholder%' THEN
    RETURN '';
  END IF;

  IF p_scope = 'country' THEN
    IF v_raw IN ('nigeria', 'federal republic of nigeria', 'ng', 'nga', 'ngn') THEN
      RETURN 'nigeria';
    END IF;
    RETURN v_raw;
  END IF;

  IF v_raw = 'fct'
     OR v_raw = 'abuja'
     OR position('abuja' IN v_raw) > 0
     OR position('federal capital territory' IN v_raw) > 0
     OR v_raw ~ '\yfct\y' THEN
    RETURN 'fct';
  END IF;

  RETURN btrim(
    regexp_replace(
      regexp_replace(
        v_raw,
        '\y(state|province|region|territory|lga|county|district)\y',
        '',
        'g'
      ),
      '[^a-z0-9]',
      '',
      'g'
    )
  );
END;
$$;

-- 4. Keyed HMAC-SHA256 v1 blind index (`loc_v1_<64-hex>`)
--    Secret is supplied via p_secret OR session/DB GUC `app.location_hash_secret`.
--    Never hardcodes a secret; returns NULL if no secret or empty input.
CREATE OR REPLACE FUNCTION public.compute_location_hash_v1(
  p_value TEXT,
  p_scope TEXT,
  p_secret TEXT DEFAULT NULL
)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_trimmed TEXT;
  v_norm TEXT;
  v_secret TEXT;
  v_payload TEXT;
BEGIN
  IF p_value IS NULL OR p_scope NOT IN ('country', 'state', 'location') THEN
    RETURN NULL;
  END IF;

  v_trimmed := btrim(p_value);
  IF v_trimmed ~ '^loc_v1_[0-9a-f]{64}$' THEN
    RETURN v_trimmed;
  END IF;

  v_norm := public.normalize_location_for_hash(v_trimmed, p_scope);
  IF v_norm = '' THEN
    RETURN NULL;
  END IF;

  v_secret := COALESCE(
    NULLIF(btrim(p_secret), ''),
    NULLIF(btrim(current_setting('app.location_hash_secret', true)), '')
  );

  IF v_secret IS NULL OR length(v_secret) < 16 THEN
    RETURN NULL;
  END IF;

  v_payload := 'loc:v1:' || p_scope || ':' || v_norm;
  RETURN 'loc_v1_' || encode(
    hmac(convert_to(v_payload, 'UTF8'), convert_to(v_secret, 'UTF8'), 'sha256'),
    'hex'
  );
END;
$$;

-- 5. Helper for RPC / SQL targeting cutover: compares stored hash to target token
CREATE OR REPLACE FUNCTION public.matches_hashed_geo(
  p_user_hash TEXT,
  p_target TEXT,
  p_scope TEXT,
  p_secret TEXT DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_expected TEXT;
BEGIN
  IF p_user_hash IS NULL OR p_user_hash !~ '^loc_v1_[0-9a-f]{64}$' THEN
    RETURN FALSE;
  END IF;

  v_expected := public.compute_location_hash_v1(p_target, p_scope, p_secret);
  IF v_expected IS NULL THEN
    RETURN FALSE;
  END IF;

  RETURN p_user_hash = v_expected;
END;
$$;

-- 6. Safe batched backfill RPC (service_role only)
--    Usage (run repeatedly until remaining_estimate = 0):
--      SELECT public.backfill_user_location_hashes(
--        p_secret := '<LOCATION_HASH_SECRET>',
--        p_scrub_plaintext := FALSE,
--        p_batch_limit := 5000
--      );
--
--    Optional plaintext scrub (ONLY after verifying app + Edge dual-read cutover
--    and setting billing_currency / server-side country handling):
--      SELECT public.backfill_user_location_hashes(
--        p_secret := '<LOCATION_HASH_SECRET>',
--        p_scrub_plaintext := TRUE,
--        p_batch_limit := 5000
--      );
CREATE OR REPLACE FUNCTION public.backfill_user_location_hashes(
  p_secret TEXT DEFAULT NULL,
  p_scrub_plaintext BOOLEAN DEFAULT FALSE,
  p_batch_limit INT DEFAULT 5000
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_secret TEXT;
  v_limit INT;
  v_processed INT := 0;
  v_country_hashed INT := 0;
  v_state_hashed INT := 0;
  v_location_hashed INT := 0;
  v_remaining BIGINT := 0;
BEGIN
  v_secret := COALESCE(
    NULLIF(btrim(p_secret), ''),
    NULLIF(btrim(current_setting('app.location_hash_secret', true)), '')
  );

  IF v_secret IS NULL OR length(v_secret) < 16 THEN
    RAISE EXCEPTION 'LOCATION_HASH_SECRET (>= 16 chars) must be passed via p_secret or app.location_hash_secret setting';
  END IF;

  v_limit := GREATEST(1, LEAST(COALESCE(p_batch_limit, 5000), 50000));

  WITH batch AS (
    SELECT u.id
    FROM public.users u
    WHERE (
      (u.country_hash IS NULL AND public.normalize_location_for_hash(u.country, 'country') <> '')
      OR (u.state_hash IS NULL AND public.normalize_location_for_hash(u.state, 'state') <> '')
      OR (u.location_hash IS NULL AND public.normalize_location_for_hash(u.location, 'location') <> '')
      OR (
        COALESCE(p_scrub_plaintext, FALSE)
        AND (
          (u.country IS NOT NULL AND u.country_hash IS NOT NULL)
          OR (u.state IS NOT NULL AND u.state_hash IS NOT NULL)
          OR (u.location IS NOT NULL AND u.location_hash IS NOT NULL)
        )
      )
    )
    ORDER BY u.id
    LIMIT v_limit
  ),
  computed AS (
    SELECT
      u.id,
      COALESCE(u.country_hash, public.compute_location_hash_v1(u.country, 'country', v_secret)) AS next_country_hash,
      COALESCE(u.state_hash, public.compute_location_hash_v1(u.state, 'state', v_secret)) AS next_state_hash,
      COALESCE(u.location_hash, public.compute_location_hash_v1(u.location, 'location', v_secret)) AS next_location_hash,
      (u.country_hash IS NULL AND public.normalize_location_for_hash(u.country, 'country') <> '') AS did_country,
      (u.state_hash IS NULL AND public.normalize_location_for_hash(u.state, 'state') <> '') AS did_state,
      (u.location_hash IS NULL AND public.normalize_location_for_hash(u.location, 'location') <> '') AS did_location
    FROM public.users u
    INNER JOIN batch b ON b.id = u.id
  ),
  updated AS (
    UPDATE public.users u
    SET
      country_hash = c.next_country_hash,
      state_hash = c.next_state_hash,
      location_hash = c.next_location_hash,
      location_hash_version = 1,
      country = CASE
        WHEN COALESCE(p_scrub_plaintext, FALSE) AND c.next_country_hash IS NOT NULL THEN NULL
        ELSE u.country
      END,
      state = CASE
        WHEN COALESCE(p_scrub_plaintext, FALSE) AND c.next_state_hash IS NOT NULL THEN NULL
        ELSE u.state
      END,
      location = CASE
        WHEN COALESCE(p_scrub_plaintext, FALSE) AND c.next_location_hash IS NOT NULL THEN NULL
        ELSE u.location
      END
    FROM computed c
    WHERE u.id = c.id
    RETURNING c.did_country, c.did_state, c.did_location
  )
  SELECT
    COUNT(*),
    COUNT(*) FILTER (WHERE did_country),
    COUNT(*) FILTER (WHERE did_state),
    COUNT(*) FILTER (WHERE did_location)
  INTO v_processed, v_country_hashed, v_state_hashed, v_location_hashed
  FROM updated;

  SELECT COUNT(*)
  INTO v_remaining
  FROM public.users u
  WHERE (
    (u.country_hash IS NULL AND public.normalize_location_for_hash(u.country, 'country') <> '')
    OR (u.state_hash IS NULL AND public.normalize_location_for_hash(u.state, 'state') <> '')
    OR (u.location_hash IS NULL AND public.normalize_location_for_hash(u.location, 'location') <> '')
    OR (
      COALESCE(p_scrub_plaintext, FALSE)
      AND (
        (u.country IS NOT NULL AND u.country_hash IS NOT NULL)
        OR (u.state IS NOT NULL AND u.state_hash IS NOT NULL)
        OR (u.location IS NOT NULL AND u.location_hash IS NOT NULL)
      )
    )
  );

  RETURN jsonb_build_object(
    'processed', v_processed,
    'country_hashed', v_country_hashed,
    'state_hashed', v_state_hashed,
    'location_hashed', v_location_hashed,
    'scrubbed_plaintext', COALESCE(p_scrub_plaintext, FALSE),
    'remaining_estimate', v_remaining
  );
END;
$$;

-- 7. Lock down EXECUTE permissions: service_role only for hash/backfill helpers
REVOKE ALL ON FUNCTION public.compute_location_hash_v1(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.matches_hashed_geo(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.backfill_user_location_hashes(TEXT, BOOLEAN, INT) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.compute_location_hash_v1(TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.matches_hashed_geo(TEXT, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.backfill_user_location_hashes(TEXT, BOOLEAN, INT) TO service_role;

-- Note: claim_ad_earning_atomic does NOT match on user location and remains
-- unchanged. get_user_feed / capacityQueryHelpers continue functioning during
-- dual-write rollout; after setting app.location_hash_secret and completing
-- backfill, switch geo filters to compare country_hash/state_hash/location_hash
-- via public.matches_hashed_geo(...) or pre-hashed app tokens.

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- Migration: 20261226080100_fix_update_user_profile_uniqueness_p011.sql
-- Purpose (P0-11):
--   Hardens `public.update_user_profile` (preserving its exact 21-parameter
--   PostgREST signature and RETURNS void contract from 20261110200800):
--     1. Enforces `SET search_path = public` on SECURITY DEFINER.
--     2. Checks case-insensitive username uniqueness using
--        `lower(trim(username)) = lower(trim(p_username))` matching the partial
--        unique index `uq_users_lower_trim_username`.
--     3. Removes the broken `WHERE phone = p_phone` check against randomized
--        AES-256-GCM ciphertext (`enc:v2:` / `enc:v1:`), which always evaluated
--        to FALSE. Phone uniqueness is enforced by app-level
--        `getPhoneBlindHashCandidates` lookups plus the `uq_users_phone_hash`
--        unique partial index on `public.users(phone_hash)`.
--     4. Catches `unique_violation` (SQLSTATE 23505) and re-raises a clean
--        23505 error with explicit `CONSTRAINT` distinguishing
--        `uq_users_lower_trim_username` / `unique_username` vs
--        `uq_users_phone_hash` so Web and Edge return HTTP 409.
--     5. Uses `lower(email)` to match canonical `idx_users_lower_email`
--        (`ON public.users (lower(email))` created in 010_fix_user_provisioning_and_casing).
--
-- Scope note:
--   Does NOT modify the 15-day cooldown logic (tracked separately) and does NOT
--   create or drop indexes (handled in 20261226080000).
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

CREATE OR REPLACE FUNCTION public.update_user_profile(
  p_email text,
  p_username text DEFAULT NULL,
  p_dob text DEFAULT NULL,
  p_country text DEFAULT NULL,
  p_state text DEFAULT NULL,
  p_location text DEFAULT NULL,
  p_phone text DEFAULT NULL,
  p_passphrase text DEFAULT NULL,
  p_industry text[] DEFAULT NULL,
  p_interest text[] DEFAULT NULL,
  p_behavior text[] DEFAULT NULL,
  p_lifestyle text[] DEFAULT NULL,
  p_personality text[] DEFAULT NULL,
  p_gender text DEFAULT NULL,
  p_employment text DEFAULT NULL,
  p_intl_travel boolean DEFAULT NULL,
  p_local_travel boolean DEFAULT NULL,
  p_profile_image text DEFAULT NULL,
  p_bio text DEFAULT NULL,
  p_business_name text DEFAULT NULL,
  p_has_updated_profile boolean DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_normalized_email text := lower(trim(p_email));
  v_normalized_username text := NULLIF(lower(trim(p_username)), '');
  v_existing record;
  v_constraint text;
  v_detail text;
  v_message text;
BEGIN
  IF v_normalized_email IS NULL OR v_normalized_email = '' THEN
    RAISE EXCEPTION 'Email is required.'
      USING ERRCODE = '22023';
  END IF;

  SELECT "lastUpdated", has_updated_profile INTO v_existing
  FROM public.users
  WHERE lower(email) = v_normalized_email;

  -- 15-Day Rate Limit Enforcement: Block updating demographics if within 15 days of last update
  IF v_existing.has_updated_profile = TRUE AND v_existing."lastUpdated" IS NOT NULL THEN
    IF (NOW() - v_existing."lastUpdated") < INTERVAL '15 days' THEN
      -- If demographic or core targeting fields are being updated, enforce 15-day limit
      IF p_dob IS NOT NULL OR p_country IS NOT NULL OR p_state IS NOT NULL OR p_location IS NOT NULL
         OR p_gender IS NOT NULL OR p_employment IS NOT NULL OR p_industry IS NOT NULL OR p_interest IS NOT NULL THEN
        RAISE EXCEPTION 'You can only update your profile once every 15 days.';
      END IF;
    END IF;
  END IF;

  -- Phone uniqueness is intentionally NOT checked via `WHERE phone = p_phone`:
  -- `phone` stores randomized AES-256-GCM ciphertext (`enc:v2:` / `enc:v1:`),
  -- so equality on ciphertext is always FALSE. Phone uniqueness is enforced by
  -- app-level `getPhoneBlindHashCandidates` blind-index lookup AND the
  -- `uq_users_phone_hash` unique partial index on `public.users(phone_hash)`.

  -- Case-insensitive username uniqueness check aligned with uq_users_lower_trim_username
  IF v_normalized_username IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
      FROM public.users
      WHERE username IS NOT NULL
        AND trim(username) <> ''
        AND lower(trim(username)) = v_normalized_username
        AND lower(email) <> v_normalized_email
    ) THEN
      RAISE EXCEPTION 'This username is already taken. Please choose another.'
        USING ERRCODE = '23505',
              CONSTRAINT = 'uq_users_lower_trim_username',
              DETAIL = 'constraint=uq_users_lower_trim_username';
    END IF;
  END IF;

  -- Wrap only the UPDATE so the pre-check RAISE above is not self-caught
  BEGIN
    UPDATE public.users SET
      username = COALESCE(v_normalized_username, username),
      dob = COALESCE(NULLIF(trim(p_dob), '')::date, dob),
      country = COALESCE(p_country, country),
      state = COALESCE(p_state, state),
      location = COALESCE(p_location, location),
      phone = COALESCE(p_phone, phone),
      passphrase = COALESCE(p_passphrase, passphrase),
      industry = COALESCE(p_industry, industry),
      interest = COALESCE(p_interest, interest),
      behavior = COALESCE(p_behavior, behavior),
      lifestyle = COALESCE(p_lifestyle, lifestyle),
      personality = COALESCE(p_personality, personality),
      gender = COALESCE(p_gender, gender),
      employment = COALESCE(p_employment, employment),
      intl_travel = COALESCE(p_intl_travel, intl_travel),
      local_travel = COALESCE(p_local_travel, local_travel),
      "profileImage" = COALESCE(p_profile_image, "profileImage"),
      bio = COALESCE(p_bio, bio),
      business_name = COALESCE(p_business_name, business_name),
      has_updated_profile = TRUE,
      "lastUpdated" = NOW()
    WHERE lower(email) = v_normalized_email;
  EXCEPTION
    WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS
        v_constraint = CONSTRAINT_NAME,
        v_detail = PG_EXCEPTION_DETAIL,
        v_message = MESSAGE_TEXT;

      IF v_constraint = 'uq_users_phone_hash'
         OR lower(COALESCE(v_message, '')) LIKE '%"uq_users_phone_hash"%'
         OR lower(COALESCE(v_detail, '')) LIKE 'key (phone_hash)=%' THEN
        RAISE EXCEPTION 'This phone number is already registered to another account.'
          USING ERRCODE = '23505',
                CONSTRAINT = 'uq_users_phone_hash',
                DETAIL = 'constraint=uq_users_phone_hash';
      ELSIF v_constraint IN ('uq_users_lower_trim_username', 'unique_username')
            OR lower(COALESCE(v_message, '')) LIKE '%"uq_users_lower_trim_username"%'
            OR lower(COALESCE(v_message, '')) LIKE '%"unique_username"%'
            OR lower(COALESCE(v_detail, '')) LIKE 'key (lower(btrim(username)))=%'
            OR lower(COALESCE(v_detail, '')) LIKE 'key (lower(trim(username)))=%'
            OR lower(COALESCE(v_detail, '')) LIKE 'key (username)=%' THEN
        RAISE EXCEPTION 'This username is already taken. Please choose another.'
          USING ERRCODE = '23505',
                CONSTRAINT = COALESCE(NULLIF(v_constraint, ''), 'uq_users_lower_trim_username'),
                DETAIL = 'constraint=' || COALESCE(NULLIF(v_constraint, ''), 'uq_users_lower_trim_username');
      ELSE
        RAISE;
      END IF;
  END;
END;
$$;

REVOKE ALL ON FUNCTION public.update_user_profile(
  text, text, text, text, text, text, text, text,
  text[], text[], text[], text[], text[],
  text, text, boolean, boolean, text, text, text, boolean
) FROM anon, authenticated, PUBLIC;

GRANT EXECUTE ON FUNCTION public.update_user_profile(
  text, text, text, text, text, text, text, text,
  text[], text[], text[], text[], text[],
  text, text, boolean, boolean, text, text, text, boolean
) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

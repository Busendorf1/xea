-- ==============================================================================
-- Migration: 20261227170000_profile_and_session_lifecycle_step8.sql
-- Purpose (Holistic System Audit — Step 8A):
--   1. public.update_user_profile (preserves exact 21-arg PostgREST signature):
--        - SET search_path = public, pg_temp + function-header timeouts
--        - Include p_behavior, p_lifestyle, p_personality, p_intl_travel,
--          p_local_travel in the 15-day demographic cooldown check
--        - Only enforce cooldown / reset "lastUpdated" = NOW() on actual
--          demographic/targeting changes (or initial setup), preserving the
--          30-day currency-tier lock on bio/business_name/avatar/username edits
--        - Allow clearing bio / business_name explicitly to '' while NULL leaves
--          the existing value untouched
--        - Preserve lower(email) index lookup, uq_users_lower_trim_username check,
--          nested EXCEPTION WHEN unique_violation 23505 handling, and
--          service_role-only grants
--   2. public.upsert_user_session_atomic (preserves exact 12-arg signature):
--        - SET search_path = public, pg_temp + function-header timeouts
--        - NEVER reset 24-hour hard expires_at when p_session_epoch advances on
--          a token refresh (only p_force_new = true starts a fresh login session!)
--        - Prevent permanent lockout of null-epoch callers by historical revoked
--          rows older than the active session max age (v_max_age)
--   3. public.end_current_user_session_atomic (preserves exact 3-arg signature):
--        - SET search_path = public, pg_temp + function-header timeouts
--        - Closes ALL active device rows when p_device_id IS NULL (global logout)
--          and only the matching device row when p_device_id IS NOT NULL
--   4. public.check_username_available:
--        - Case-insensitive O(log N) lookup aligned with partial expression index
--          uq_users_lower_trim_username (zero LIKE/ILIKE wildcard bugs)
--
--   LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ------------------------------------------------------------------------------
-- 1. public.update_user_profile (exact 21-parameter signature preserved)
-- ------------------------------------------------------------------------------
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
SET search_path = public, pg_temp
SET lock_timeout = '3s'
SET statement_timeout = '10s'
AS $$
DECLARE
  v_normalized_email text := lower(trim(p_email));
  v_normalized_username text := NULLIF(lower(trim(p_username)), '');
  v_existing record;
  v_parsed_dob date := NULLIF(trim(p_dob), '')::date;
  v_demographic_changed boolean := FALSE;
  v_constraint text;
  v_detail text;
  v_message text;
BEGIN
  IF v_normalized_email IS NULL OR v_normalized_email = '' THEN
    RAISE EXCEPTION 'Email is required.'
      USING ERRCODE = '22023';
  END IF;

  SELECT
    "lastUpdated",
    has_updated_profile,
    dob,
    country,
    state,
    location,
    gender,
    employment,
    industry,
    interest,
    behavior,
    lifestyle,
    personality,
    intl_travel,
    local_travel
  INTO v_existing
  FROM public.users
  WHERE lower(email) = v_normalized_email
  FOR UPDATE;

  -- Detect genuine demographic / targeting / travel flag changes (including all 5 targeting arrays + travel booleans)
  -- Normalize empty-string required demographics to NULL and compare targeting arrays as sorted distinct lowercase sets
  IF FOUND THEN
    v_demographic_changed :=
      (v_parsed_dob IS NOT NULL AND EXTRACT(YEAR FROM v_parsed_dob) IS DISTINCT FROM EXTRACT(YEAR FROM v_existing.dob))
      OR (NULLIF(trim(p_country), '') IS NOT NULL AND lower(trim(p_country)) IS DISTINCT FROM lower(trim(COALESCE(v_existing.country, ''))))
      OR (NULLIF(trim(p_state), '') IS NOT NULL AND lower(trim(p_state)) IS DISTINCT FROM lower(trim(COALESCE(v_existing.state, ''))))
      OR (NULLIF(trim(p_location), '') IS NOT NULL AND lower(trim(p_location)) IS DISTINCT FROM lower(trim(COALESCE(v_existing.location, ''))))
      OR (NULLIF(trim(p_gender), '') IS NOT NULL AND lower(trim(p_gender)) IS DISTINCT FROM lower(trim(COALESCE(v_existing.gender, ''))))
      OR (NULLIF(trim(p_employment), '') IS NOT NULL AND lower(trim(p_employment)) IS DISTINCT FROM lower(trim(COALESCE(v_existing.employment, ''))))
      OR (p_industry IS NOT NULL AND
          COALESCE((SELECT array_agg(DISTINCT lower(trim(x)) ORDER BY lower(trim(x))) FROM unnest(p_industry) AS x WHERE trim(COALESCE(x, '')) <> ''), ARRAY[]::text[])
          IS DISTINCT FROM
          COALESCE((SELECT array_agg(DISTINCT lower(trim(x)) ORDER BY lower(trim(x))) FROM unnest(COALESCE(v_existing.industry, ARRAY[]::text[])) AS x WHERE trim(COALESCE(x, '')) <> ''), ARRAY[]::text[]))
      OR (p_interest IS NOT NULL AND
          COALESCE((SELECT array_agg(DISTINCT lower(trim(x)) ORDER BY lower(trim(x))) FROM unnest(p_interest) AS x WHERE trim(COALESCE(x, '')) <> ''), ARRAY[]::text[])
          IS DISTINCT FROM
          COALESCE((SELECT array_agg(DISTINCT lower(trim(x)) ORDER BY lower(trim(x))) FROM unnest(COALESCE(v_existing.interest, ARRAY[]::text[])) AS x WHERE trim(COALESCE(x, '')) <> ''), ARRAY[]::text[]))
      OR (p_behavior IS NOT NULL AND
          COALESCE((SELECT array_agg(DISTINCT lower(trim(x)) ORDER BY lower(trim(x))) FROM unnest(p_behavior) AS x WHERE trim(COALESCE(x, '')) <> ''), ARRAY[]::text[])
          IS DISTINCT FROM
          COALESCE((SELECT array_agg(DISTINCT lower(trim(x)) ORDER BY lower(trim(x))) FROM unnest(COALESCE(v_existing.behavior, ARRAY[]::text[])) AS x WHERE trim(COALESCE(x, '')) <> ''), ARRAY[]::text[]))
      OR (p_lifestyle IS NOT NULL AND
          COALESCE((SELECT array_agg(DISTINCT lower(trim(x)) ORDER BY lower(trim(x))) FROM unnest(p_lifestyle) AS x WHERE trim(COALESCE(x, '')) <> ''), ARRAY[]::text[])
          IS DISTINCT FROM
          COALESCE((SELECT array_agg(DISTINCT lower(trim(x)) ORDER BY lower(trim(x))) FROM unnest(COALESCE(v_existing.lifestyle, ARRAY[]::text[])) AS x WHERE trim(COALESCE(x, '')) <> ''), ARRAY[]::text[]))
      OR (p_personality IS NOT NULL AND
          COALESCE((SELECT array_agg(DISTINCT lower(trim(x)) ORDER BY lower(trim(x))) FROM unnest(p_personality) AS x WHERE trim(COALESCE(x, '')) <> ''), ARRAY[]::text[])
          IS DISTINCT FROM
          COALESCE((SELECT array_agg(DISTINCT lower(trim(x)) ORDER BY lower(trim(x))) FROM unnest(COALESCE(v_existing.personality, ARRAY[]::text[])) AS x WHERE trim(COALESCE(x, '')) <> ''), ARRAY[]::text[]))
      OR (p_intl_travel IS NOT NULL AND p_intl_travel IS DISTINCT FROM COALESCE(v_existing.intl_travel, FALSE))
      OR (p_local_travel IS NOT NULL AND p_local_travel IS DISTINCT FROM COALESCE(v_existing.local_travel, FALSE));

    -- 15-Day Rate Limit Enforcement: block demographic/targeting/travel updates within 15 days of last demographic update
    IF COALESCE(v_existing.has_updated_profile, FALSE) = TRUE
       AND v_existing."lastUpdated" IS NOT NULL
       AND (NOW() - v_existing."lastUpdated") < INTERVAL '15 days'
       AND v_demographic_changed THEN
      RAISE EXCEPTION 'You can only update your profile once every 15 days.';
    END IF;
  END IF;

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
      dob = COALESCE(v_parsed_dob, dob),
      country = COALESCE(NULLIF(trim(p_country), ''), country),
      state = COALESCE(NULLIF(trim(p_state), ''), state),
      location = COALESCE(NULLIF(trim(p_location), ''), location),
      phone = COALESCE(p_phone, phone),
      passphrase = COALESCE(p_passphrase, passphrase),
      industry = COALESCE(p_industry, industry),
      interest = COALESCE(p_interest, interest),
      behavior = COALESCE(p_behavior, behavior),
      lifestyle = COALESCE(p_lifestyle, lifestyle),
      personality = COALESCE(p_personality, personality),
      gender = COALESCE(NULLIF(trim(p_gender), ''), gender),
      employment = COALESCE(NULLIF(trim(p_employment), ''), employment),
      intl_travel = COALESCE(p_intl_travel, intl_travel),
      local_travel = COALESCE(p_local_travel, local_travel),
      "profileImage" = COALESCE(p_profile_image, "profileImage"),
      -- NULL omits change; explicit '' clears bio / business_name cleanly
      bio = CASE WHEN p_bio IS NULL THEN bio ELSE p_bio END,
      business_name = CASE WHEN p_business_name IS NULL THEN business_name ELSE p_business_name END,
      has_updated_profile = CASE
        WHEN COALESCE(p_has_updated_profile, FALSE) = TRUE THEN TRUE
        ELSE COALESCE(has_updated_profile, FALSE)
      END,
      -- Only advance "lastUpdated" when completing initial profile setup or on real demographic/targeting edits
      -- so non-demographic edits (bio, business_name, username, avatar) never reset the 30-day currency-tier lock
      "lastUpdated" = CASE
        WHEN (COALESCE(v_existing.has_updated_profile, FALSE) = FALSE AND COALESCE(p_has_updated_profile, FALSE) = TRUE)
             OR v_demographic_changed
          THEN NOW()
        ELSE "lastUpdated"
      END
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

-- ------------------------------------------------------------------------------
-- 2. public.upsert_user_session_atomic (exact 12-arg signature preserved)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.upsert_user_session_atomic(
  p_email TEXT,
  p_device_id TEXT,
  p_device_name TEXT DEFAULT 'Unknown device',
  p_os TEXT DEFAULT 'Unknown OS',
  p_client_type TEXT DEFAULT 'web',
  p_approx_location TEXT DEFAULT NULL,
  p_user_agent_summary TEXT DEFAULT NULL,
  p_reactivate BOOLEAN DEFAULT false,
  p_session_epoch BIGINT DEFAULT NULL,
  p_max_age_seconds INTEGER DEFAULT 86400,
  p_idle_timeout_seconds INTEGER DEFAULT NULL,
  p_force_new BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_email, '')));
  v_device_id TEXT := trim(COALESCE(p_device_id, ''));
  v_client_type TEXT := CASE lower(trim(COALESCE(p_client_type, 'web')))
    WHEN 'ios' THEN 'ios'
    WHEN 'android' THEN 'android'
    ELSE 'web'
  END;
  v_max_age INTEGER := GREATEST(60, LEAST(86400, COALESCE(p_max_age_seconds, 86400)));
  v_idle INTEGER := CASE
    WHEN p_idle_timeout_seconds IS NOT NULL AND p_idle_timeout_seconds > 0
      THEN GREATEST(60, LEAST(86400, p_idle_timeout_seconds))
    ELSE NULL
  END;
  v_active public.user_sessions%ROWTYPE;
  v_latest_revoked public.user_sessions%ROWTYPE;
  v_new public.user_sessions%ROWTYPE;
  v_epoch_ts TIMESTAMPTZ := CASE
    WHEN p_session_epoch IS NOT NULL AND p_session_epoch > 0
      THEN to_timestamp(p_session_epoch / 1000.0)
    ELSE NULL
  END;
BEGIN
  IF v_email = '' OR v_device_id = '' THEN
    RETURN jsonb_build_object('success', false, 'revoked', false, 'error', 'Missing email or device_id');
  END IF;

  SELECT * INTO v_active
  FROM public.user_sessions
  WHERE user_email = v_email
    AND device_id = v_device_id
    AND revoked_at IS NULL
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    -- ONLY an explicit new login session (p_force_new = true) rotates the row and resets 24h expires_at.
    -- Routine JWT token refreshes advance p_session_epoch but MUST preserve the original hard expires_at.
    IF p_force_new THEN
      UPDATE public.user_sessions
      SET revoked_at = now(),
          end_reason = COALESCE(end_reason, 'signout')
      WHERE id = v_active.id;
    ELSE
      -- Enforce hard 24-hour absolute session expiry
      IF (v_active.expires_at IS NOT NULL AND now() >= v_active.expires_at)
        OR now() >= (v_active.created_at + make_interval(secs => v_max_age))
      THEN
        UPDATE public.user_sessions
        SET revoked_at = now(),
            end_reason = 'expired_24h'
        WHERE id = v_active.id;

        IF NOT p_reactivate THEN
          RETURN jsonb_build_object(
            'success', true,
            'revoked', true,
            'reason', 'expired_24h',
            'sessionId', v_active.id,
            'revokedAt', now()
          );
        END IF;
      -- Enforce optional inactivity timeout (1 hour for web)
      ELSIF v_idle IS NOT NULL AND v_active.last_active_at < (now() - make_interval(secs => v_idle)) THEN
        UPDATE public.user_sessions
        SET revoked_at = now(),
            end_reason = 'inactive_1h'
        WHERE id = v_active.id;

        IF NOT p_reactivate THEN
          RETURN jsonb_build_object(
            'success', true,
            'revoked', true,
            'reason', 'inactive_1h',
            'sessionId', v_active.id,
            'revokedAt', now()
          );
        END IF;
      ELSE
        UPDATE public.user_sessions
        SET
          device_name = LEFT(COALESCE(NULLIF(trim(p_device_name), ''), device_name), 80),
          os = LEFT(COALESCE(NULLIF(trim(p_os), ''), os), 40),
          client_type = v_client_type,
          approx_location = COALESCE(NULLIF(LEFT(trim(COALESCE(p_approx_location, '')), 80), ''), approx_location),
          user_agent_summary = COALESCE(NULLIF(LEFT(trim(COALESCE(p_user_agent_summary, '')), 120), ''), user_agent_summary),
          session_epoch = CASE
            WHEN p_session_epoch IS NOT NULL AND (session_epoch IS NULL OR p_session_epoch > session_epoch)
              THEN p_session_epoch
            ELSE session_epoch
          END,
          expires_at = COALESCE(expires_at, created_at + make_interval(secs => v_max_age)),
          last_active_at = now()
        WHERE id = v_active.id
        RETURNING * INTO v_active;

        RETURN jsonb_build_object(
          'success', true,
          'revoked', false,
          'sessionId', v_active.id,
          'createdAt', v_active.created_at,
          'lastActiveAt', v_active.last_active_at,
          'expiresAt', v_active.expires_at
        );
      END IF;
    END IF;
  ELSE
    -- Block stale tokens whose previous session on this device was revoked/expired after the token's login time.
    -- For null-epoch callers, only enforce revocations within the active max session window (v_max_age) so
    -- historical revoked rows never permanently lock out subsequent sessions that omit p_session_epoch.
    IF NOT p_reactivate AND NOT p_force_new THEN
      SELECT * INTO v_latest_revoked
      FROM public.user_sessions
      WHERE user_email = v_email
        AND device_id = v_device_id
        AND revoked_at IS NOT NULL
      ORDER BY revoked_at DESC
      LIMIT 1;

      IF FOUND AND (
        (v_epoch_ts IS NOT NULL AND v_latest_revoked.revoked_at >= v_epoch_ts - interval '2 seconds')
        OR (v_epoch_ts IS NULL AND v_latest_revoked.revoked_at >= now() - make_interval(secs => v_max_age))
      ) THEN
        RETURN jsonb_build_object(
          'success', true,
          'revoked', true,
          'reason', COALESCE(v_latest_revoked.end_reason, 'revoked'),
          'sessionId', v_latest_revoked.id,
          'revokedAt', v_latest_revoked.revoked_at
        );
      END IF;
    END IF;
  END IF;

  INSERT INTO public.user_sessions (
    user_email,
    device_id,
    device_name,
    os,
    client_type,
    approx_location,
    user_agent_summary,
    created_at,
    last_active_at,
    expires_at,
    session_epoch,
    revoked_at,
    end_reason
  )
  VALUES (
    v_email,
    v_device_id,
    LEFT(COALESCE(NULLIF(trim(p_device_name), ''), 'Unknown device'), 80),
    LEFT(COALESCE(NULLIF(trim(p_os), ''), 'Unknown OS'), 40),
    v_client_type,
    NULLIF(LEFT(trim(COALESCE(p_approx_location, '')), 80), ''),
    NULLIF(LEFT(trim(COALESCE(p_user_agent_summary, '')), 120), ''),
    now(),
    now(),
    now() + make_interval(secs => v_max_age),
    p_session_epoch,
    NULL,
    NULL
  )
  RETURNING * INTO v_new;

  RETURN jsonb_build_object(
    'success', true,
    'revoked', false,
    'isNew', true,
    'sessionId', v_new.id,
    'createdAt', v_new.created_at,
    'lastActiveAt', v_new.last_active_at,
    'expiresAt', v_new.expires_at
  );
END;
$$;

-- ------------------------------------------------------------------------------
-- 3. public.end_current_user_session_atomic (exact 3-arg signature preserved)
--    Passing p_device_id = NULL closes ALL active device rows (global sign-out).
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.end_current_user_session_atomic(
  p_email TEXT,
  p_device_id TEXT DEFAULT NULL,
  p_end_reason TEXT DEFAULT 'signout'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_email, '')));
  v_dev TEXT := NULLIF(trim(COALESCE(p_device_id, '')), '');
  v_reason TEXT := CASE lower(trim(COALESCE(p_end_reason, 'signout')))
    WHEN 'expired_24h' THEN 'expired_24h'
    WHEN 'inactive_1h' THEN 'inactive_1h'
    WHEN 'revoked' THEN 'revoked'
    ELSE 'signout'
  END;
  v_count INTEGER := 0;
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Missing email');
  END IF;

  IF v_dev IS NOT NULL THEN
    UPDATE public.user_sessions
    SET revoked_at = now(), end_reason = v_reason
    WHERE user_email = v_email AND device_id = v_dev AND revoked_at IS NULL;
  ELSE
    UPDATE public.user_sessions
    SET revoked_at = now(), end_reason = v_reason
    WHERE user_email = v_email AND revoked_at IS NULL;
  END IF;
  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN jsonb_build_object('success', true, 'endedCount', v_count);
END;
$$;

-- ------------------------------------------------------------------------------
-- 4. public.check_username_available (case-insensitive index lookup, zero LIKE)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_username_available(
  p_username TEXT,
  p_exclude_email TEXT DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '2000ms'
SET lock_timeout = '1000ms'
AS $$
DECLARE
  v_uname TEXT := lower(trim(regexp_replace(COALESCE(p_username, ''), '^@+', '')));
  v_exclude TEXT := NULLIF(lower(trim(COALESCE(p_exclude_email, ''))), '');
BEGIN
  IF v_uname = '' THEN
    RETURN FALSE;
  END IF;

  RETURN NOT EXISTS (
    SELECT 1
    FROM public.users
    WHERE username IS NOT NULL
      AND trim(username) <> ''
      AND lower(trim(username)) = v_uname
      AND (v_exclude IS NULL OR lower(email) <> v_exclude)
  );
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

REVOKE ALL ON FUNCTION public.upsert_user_session_atomic(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BIGINT, INTEGER, INTEGER, BOOLEAN
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_user_session_atomic(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BIGINT, INTEGER, INTEGER, BOOLEAN
) TO service_role;

REVOKE ALL ON FUNCTION public.end_current_user_session_atomic(TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.end_current_user_session_atomic(TEXT, TEXT, TEXT)
  TO service_role;

REVOKE ALL ON FUNCTION public.check_username_available(TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_username_available(TEXT, TEXT)
  TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

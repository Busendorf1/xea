-- Per-login sessions (sign-out -> sign-in creates a brand-new session row),
-- 24-hour absolute session expiry, and 1-hour web inactivity enforcement.
-- Additive, idempotent, 500M-scale safe, strict RLS (service_role only).

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'user_sessions'
  ) THEN
    -- 1. Allow multiple historical rows per (user_email, device_id); keep at most ONE active row per device.
    DROP INDEX IF EXISTS public.uq_user_sessions_email_device; -- ci:allow-blocking-index (small/new table; cannot run CONCURRENTLY inside DO/transaction)

    CREATE UNIQUE INDEX IF NOT EXISTS uq_user_sessions_active_email_device -- ci:allow-blocking-index (small/new table)
      ON public.user_sessions (user_email, device_id)
      WHERE revoked_at IS NULL;

    ALTER TABLE public.user_sessions
      ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS end_reason TEXT,
      ADD COLUMN IF NOT EXISTS session_epoch BIGINT;

    UPDATE public.user_sessions
    SET expires_at = created_at + interval '24 hours'
    WHERE expires_at IS NULL;

    ALTER TABLE public.user_sessions
      ALTER COLUMN expires_at SET DEFAULT (now() + interval '24 hours');

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conname = 'chk_user_sessions_end_reason'
    ) THEN
      ALTER TABLE public.user_sessions
        ADD CONSTRAINT chk_user_sessions_end_reason
        CHECK (end_reason IS NULL OR end_reason IN ('signout', 'expired_24h', 'inactive_1h', 'revoked'));
    END IF;
  END IF;
END $$;

-- 2. Replace old 8-arg RPC with extended lifecycle-aware RPC (defaults keep 8-arg PostgREST calls working).
DROP FUNCTION IF EXISTS public.upsert_user_session_atomic(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN);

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
SET search_path = public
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
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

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
    -- A brand-new sign-in closes any prior open session row and creates a fresh row.
    IF p_force_new
      OR (p_session_epoch IS NOT NULL AND v_active.session_epoch IS NOT NULL AND p_session_epoch > v_active.session_epoch)
    THEN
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
            'sessionId', v_active.id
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
            'sessionId', v_active.id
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
          session_epoch = COALESCE(session_epoch, p_session_epoch),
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
    IF NOT p_reactivate AND NOT p_force_new THEN
      SELECT * INTO v_latest_revoked
      FROM public.user_sessions
      WHERE user_email = v_email
        AND device_id = v_device_id
        AND revoked_at IS NOT NULL
      ORDER BY revoked_at DESC
      LIMIT 1;

      IF FOUND AND (
        v_epoch_ts IS NULL
        OR v_latest_revoked.revoked_at >= v_epoch_ts - interval '2 seconds'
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

-- 3. Extend revoke RPC to store end_reason
DROP FUNCTION IF EXISTS public.revoke_user_session_atomic(TEXT, UUID, TEXT, BOOLEAN);

CREATE OR REPLACE FUNCTION public.revoke_user_session_atomic(
  p_email TEXT,
  p_session_id UUID DEFAULT NULL,
  p_current_device_id TEXT DEFAULT NULL,
  p_revoke_all_others BOOLEAN DEFAULT false,
  p_end_reason TEXT DEFAULT 'revoked'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_email, '')));
  v_current_dev TEXT := NULLIF(trim(COALESCE(p_current_device_id, '')), '');
  v_reason TEXT := CASE lower(trim(COALESCE(p_end_reason, 'revoked')))
    WHEN 'signout' THEN 'signout'
    WHEN 'expired_24h' THEN 'expired_24h'
    WHEN 'inactive_1h' THEN 'inactive_1h'
    ELSE 'revoked'
  END;
  v_revoked_devices TEXT[] := ARRAY[]::TEXT[];
  v_revoked_count INTEGER := 0;
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF v_email = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Missing email');
  END IF;

  IF p_revoke_all_others THEN
    IF v_current_dev IS NULL THEN
      WITH updated AS (
        UPDATE public.user_sessions
        SET revoked_at = now(), end_reason = v_reason
        WHERE user_email = v_email AND revoked_at IS NULL
        RETURNING device_id
      )
      SELECT COALESCE(array_agg(device_id), ARRAY[]::TEXT[]), COUNT(*)::INTEGER
        INTO v_revoked_devices, v_revoked_count
      FROM updated;
    ELSE
      WITH updated AS (
        UPDATE public.user_sessions
        SET revoked_at = now(), end_reason = v_reason
        WHERE user_email = v_email AND revoked_at IS NULL AND device_id <> v_current_dev
        RETURNING device_id
      )
      SELECT COALESCE(array_agg(device_id), ARRAY[]::TEXT[]), COUNT(*)::INTEGER
        INTO v_revoked_devices, v_revoked_count
      FROM updated;
    END IF;
  ELSIF p_session_id IS NOT NULL THEN
    WITH updated AS (
      UPDATE public.user_sessions
      SET revoked_at = now(), end_reason = v_reason
      WHERE id = p_session_id AND user_email = v_email AND revoked_at IS NULL
      RETURNING device_id
    )
    SELECT COALESCE(array_agg(device_id), ARRAY[]::TEXT[]), COUNT(*)::INTEGER
      INTO v_revoked_devices, v_revoked_count
    FROM updated;
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Specify sessionId or revokeAllOthers');
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'revokedCount', COALESCE(v_revoked_count, 0),
    'revokedDeviceIds', to_jsonb(COALESCE(v_revoked_devices, ARRAY[]::TEXT[]))
  );
END;
$$;

-- 4. Close the active session for the current device on sign-out / expiry / idle timeout
CREATE OR REPLACE FUNCTION public.end_current_user_session_atomic(
  p_email TEXT,
  p_device_id TEXT DEFAULT NULL,
  p_end_reason TEXT DEFAULT 'signout'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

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

REVOKE ALL ON FUNCTION public.upsert_user_session_atomic(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BIGINT, INTEGER, INTEGER, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.revoke_user_session_atomic(TEXT, UUID, TEXT, BOOLEAN, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.end_current_user_session_atomic(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.upsert_user_session_atomic(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BIGINT, INTEGER, INTEGER, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.revoke_user_session_atomic(TEXT, UUID, TEXT, BOOLEAN, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.end_current_user_session_atomic(TEXT, TEXT, TEXT) TO service_role;

COMMIT;

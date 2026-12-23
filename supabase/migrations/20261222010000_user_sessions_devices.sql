-- Bank-grade Active Devices & Sessions tracking (`public.user_sessions`).
-- Stores opaque SHA-256 device ID hashes (never raw device fingerprints or raw IP addresses),
-- friendly device/OS labels, approximate city/country, last active timestamps, and per-device revocation.

BEGIN;

CREATE TABLE IF NOT EXISTS public.user_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_email TEXT NOT NULL,
  device_id TEXT NOT NULL,
  device_name TEXT NOT NULL DEFAULT 'Unknown device',
  os TEXT NOT NULL DEFAULT 'Unknown OS',
  client_type TEXT NOT NULL DEFAULT 'web' CHECK (client_type IN ('web', 'ios', 'android')),
  approx_location TEXT,
  user_agent_summary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_sessions_email_device -- ci:allow-blocking-index (new empty table)
  ON public.user_sessions (user_email, device_id);

CREATE INDEX IF NOT EXISTS idx_user_sessions_active_email -- ci:allow-blocking-index (new empty table)
  ON public.user_sessions (user_email, last_active_at DESC)
  WHERE revoked_at IS NULL;

ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_sessions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.user_sessions TO service_role;

CREATE OR REPLACE FUNCTION public.upsert_user_session_atomic(
  p_email TEXT,
  p_device_id TEXT,
  p_device_name TEXT DEFAULT 'Unknown device',
  p_os TEXT DEFAULT 'Unknown OS',
  p_client_type TEXT DEFAULT 'web',
  p_approx_location TEXT DEFAULT NULL,
  p_user_agent_summary TEXT DEFAULT NULL,
  p_reactivate BOOLEAN DEFAULT false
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
  v_row public.user_sessions%ROWTYPE;
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF v_email = '' OR v_device_id = '' THEN
    RETURN jsonb_build_object('success', false, 'revoked', false, 'error', 'Missing email or device_id');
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
    revoked_at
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
    NULL
  )
  ON CONFLICT (user_email, device_id) DO UPDATE
  SET
    device_name = EXCLUDED.device_name,
    os = EXCLUDED.os,
    client_type = EXCLUDED.client_type,
    approx_location = COALESCE(EXCLUDED.approx_location, public.user_sessions.approx_location),
    user_agent_summary = COALESCE(EXCLUDED.user_agent_summary, public.user_sessions.user_agent_summary),
    last_active_at = CASE
      WHEN public.user_sessions.revoked_at IS NULL OR p_reactivate THEN now()
      ELSE public.user_sessions.last_active_at
    END,
    revoked_at = CASE
      WHEN p_reactivate THEN NULL
      ELSE public.user_sessions.revoked_at
    END
  RETURNING * INTO v_row;

  IF v_row.revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', true,
      'revoked', true,
      'sessionId', v_row.id,
      'revokedAt', v_row.revoked_at
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'revoked', false,
    'sessionId', v_row.id,
    'lastActiveAt', v_row.last_active_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.revoke_user_session_atomic(
  p_email TEXT,
  p_session_id UUID DEFAULT NULL,
  p_current_device_id TEXT DEFAULT NULL,
  p_revoke_all_others BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_email, '')));
  v_current_dev TEXT := NULLIF(trim(COALESCE(p_current_device_id, '')), '');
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
        SET revoked_at = now()
        WHERE user_email = v_email
          AND revoked_at IS NULL
        RETURNING device_id
      )
      SELECT COALESCE(array_agg(device_id), ARRAY[]::TEXT[]), COUNT(*)::INTEGER
        INTO v_revoked_devices, v_revoked_count
      FROM updated;
    ELSE
      WITH updated AS (
        UPDATE public.user_sessions
        SET revoked_at = now()
        WHERE user_email = v_email
          AND revoked_at IS NULL
          AND device_id <> v_current_dev
        RETURNING device_id
      )
      SELECT COALESCE(array_agg(device_id), ARRAY[]::TEXT[]), COUNT(*)::INTEGER
        INTO v_revoked_devices, v_revoked_count
      FROM updated;
    END IF;
  ELSIF p_session_id IS NOT NULL THEN
    WITH updated AS (
      UPDATE public.user_sessions
      SET revoked_at = now()
      WHERE id = p_session_id
        AND user_email = v_email
        AND revoked_at IS NULL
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

REVOKE ALL ON FUNCTION public.upsert_user_session_atomic(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.revoke_user_session_atomic(TEXT, UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.upsert_user_session_atomic(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.revoke_user_session_atomic(TEXT, UUID, TEXT, BOOLEAN) TO service_role;

COMMIT;

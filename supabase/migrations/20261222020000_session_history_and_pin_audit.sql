-- Session History, Duration Heartbeats & Wallet PIN Security Audit Trail
-- Additive, idempotent, 500M-scale safe, strict RLS (service_role only).
-- Never stores raw PINs, PIN hashes, or raw IP addresses.

BEGIN;

-- 1. Optional duration & click telemetry columns on public.user_sessions
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'user_sessions'
  ) THEN
    ALTER TABLE public.user_sessions
      ADD COLUMN IF NOT EXISTS session_duration_seconds BIGINT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS session_clicks_count INTEGER NOT NULL DEFAULT 0;
  END IF;
END $$;

-- 2. Immutable user security audit log (PIN create/change/reset, logins, revocations)
CREATE TABLE IF NOT EXISTS public.user_security_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_email TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (
    event_type IN ('login', 'logout', 'pin_created', 'pin_changed', 'pin_reset', 'session_revoked')
  ),
  device_id_hash TEXT,
  device_name TEXT,
  approx_location TEXT,
  client_type TEXT CHECK (client_type IS NULL OR client_type IN ('web', 'ios', 'android')),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_security_events_email_created -- ci:allow-blocking-index (new empty table)
  ON public.user_security_events (user_email, created_at DESC);

ALTER TABLE public.user_security_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_security_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.user_security_events TO service_role;

-- 3. Atomic bounded heartbeat updater for active session time spent & clicks
CREATE OR REPLACE FUNCTION public.increment_user_session_duration_atomic(
  p_email TEXT,
  p_device_id TEXT,
  p_seconds_delta INTEGER DEFAULT 0,
  p_clicks_delta INTEGER DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_email, '')));
  v_dev TEXT := trim(COALESCE(p_device_id, ''));
  v_sec INTEGER := GREATEST(0, LEAST(300, COALESCE(p_seconds_delta, 0)));
  v_clk INTEGER := GREATEST(0, LEAST(50, COALESCE(p_clicks_delta, 0)));
  v_total_sec BIGINT := 0;
  v_total_clk INTEGER := 0;
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF v_email = '' OR v_dev = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Missing email or device_id');
  END IF;

  UPDATE public.user_sessions
  SET
    session_duration_seconds = COALESCE(session_duration_seconds, 0) + v_sec,
    session_clicks_count = COALESCE(session_clicks_count, 0) + v_clk,
    last_active_at = now()
  WHERE user_email = v_email
    AND device_id = v_dev
    AND revoked_at IS NULL
  RETURNING session_duration_seconds, session_clicks_count
    INTO v_total_sec, v_total_clk;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'updated', false);
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'updated', true,
    'sessionDurationSeconds', COALESCE(v_total_sec, 0),
    'sessionClicksCount', COALESCE(v_total_clk, 0)
  );
END;
$$;

-- 4. Atomic security event recorder (never logs secrets or raw IPs)
CREATE OR REPLACE FUNCTION public.record_user_security_event_atomic(
  p_email TEXT,
  p_event_type TEXT,
  p_device_id_hash TEXT DEFAULT NULL,
  p_device_name TEXT DEFAULT NULL,
  p_approx_location TEXT DEFAULT NULL,
  p_client_type TEXT DEFAULT NULL,
  p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_email, '')));
  v_event TEXT := lower(trim(COALESCE(p_event_type, '')));
  v_client TEXT := CASE lower(trim(COALESCE(p_client_type, '')))
    WHEN 'web' THEN 'web'
    WHEN 'ios' THEN 'ios'
    WHEN 'android' THEN 'android'
    ELSE NULL
  END;
  v_id UUID;
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF v_email = '' OR v_event NOT IN ('login', 'logout', 'pin_created', 'pin_changed', 'pin_reset', 'session_revoked') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid security event');
  END IF;

  INSERT INTO public.user_security_events (
    user_email,
    event_type,
    device_id_hash,
    device_name,
    approx_location,
    client_type,
    metadata
  )
  VALUES (
    v_email,
    v_event,
    NULLIF(LEFT(trim(COALESCE(p_device_id_hash, '')), 128), ''),
    NULLIF(LEFT(trim(COALESCE(p_device_name, '')), 80), ''),
    NULLIF(LEFT(trim(COALESCE(p_approx_location, '')), 80), ''),
    v_client,
    COALESCE(p_metadata, '{}'::jsonb)
  )
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('success', true, 'id', v_id);
END;
$$;

REVOKE ALL ON FUNCTION public.increment_user_session_duration_atomic(TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_user_security_event_atomic(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.increment_user_session_duration_atomic(TEXT, TEXT, INTEGER, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_user_security_event_atomic(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) TO service_role;

COMMIT;

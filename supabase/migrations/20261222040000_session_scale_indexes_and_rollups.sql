-- 500M-Scale Session History Indexes, Bounded Retention Purge & Daily Monetization Rollups
-- Additive, idempotent, strict RLS (service_role only).

BEGIN;

-- 1. Full-history covering index (includes signed-out & expired sessions ordered by last_active_at DESC)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'user_sessions'
  ) THEN
    CREATE INDEX IF NOT EXISTS idx_user_sessions_email_last_active_all -- ci:allow-blocking-index (new/small table)
      ON public.user_sessions (user_email, last_active_at DESC);

    CREATE INDEX IF NOT EXISTS idx_user_sessions_revoked_purge -- ci:allow-blocking-index (new/small table)
      ON public.user_sessions (revoked_at)
      WHERE revoked_at IS NOT NULL;
  END IF;
END $$;

-- 2. Partial composite index for fast PIN history pagination (no scanning notifications table)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'user_security_events'
  ) THEN
    CREATE INDEX IF NOT EXISTS idx_user_security_events_pin_email_created -- ci:allow-blocking-index (new/small table)
      ON public.user_security_events (user_email, created_at DESC)
      WHERE event_type IN ('pin_created', 'pin_changed', 'pin_reset');
  END IF;
END $$;

-- 3. Pre-aggregated per-user daily monetization rollup table (eliminates raw 5,000-row scans on ALL/1Y ranges)
CREATE TABLE IF NOT EXISTS public.user_monetization_daily (
  user_email TEXT NOT NULL,
  day_date DATE NOT NULL,
  time_spent_seconds BIGINT NOT NULL DEFAULT 0,
  clicks_count INTEGER NOT NULL DEFAULT 0,
  cta_clicks_count INTEGER NOT NULL DEFAULT 0,
  amount_earned_ngn NUMERIC(18, 4) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_email, day_date)
);

CREATE INDEX IF NOT EXISTS idx_user_monetization_daily_email_day -- ci:allow-blocking-index (new empty table)
  ON public.user_monetization_daily (user_email, day_date DESC);

ALTER TABLE public.user_monetization_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_monetization_daily FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.user_monetization_daily TO service_role;

-- 4. Atomic daily rollup incrementer (safe for Redis-buffered batch flushes)
CREATE OR REPLACE FUNCTION public.increment_user_monetization_daily_atomic(
  p_email TEXT,
  p_day_date DATE,
  p_time_seconds INTEGER DEFAULT 0,
  p_clicks INTEGER DEFAULT 0,
  p_cta_clicks INTEGER DEFAULT 0,
  p_amount_ngn NUMERIC DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_email, '')));
  v_day DATE := COALESCE(p_day_date, (now() AT TIME ZONE 'UTC')::date);
  v_sec INTEGER := GREATEST(0, COALESCE(p_time_seconds, 0));
  v_clk INTEGER := GREATEST(0, COALESCE(p_clicks, 0));
  v_cta INTEGER := GREATEST(0, COALESCE(p_cta_clicks, 0));
  v_amt NUMERIC(18, 4) := GREATEST(0, COALESCE(p_amount_ngn, 0));
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF v_email = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Missing email');
  END IF;

  INSERT INTO public.user_monetization_daily (
    user_email, day_date, time_spent_seconds, clicks_count, cta_clicks_count, amount_earned_ngn, updated_at
  )
  VALUES (v_email, v_day, v_sec, v_clk, v_cta, v_amt, now())
  ON CONFLICT (user_email, day_date) DO UPDATE
  SET
    time_spent_seconds = public.user_monetization_daily.time_spent_seconds + v_sec,
    clicks_count = public.user_monetization_daily.clicks_count + v_clk,
    cta_clicks_count = public.user_monetization_daily.cta_clicks_count + v_cta,
    amount_earned_ngn = public.user_monetization_daily.amount_earned_ngn + v_amt,
    updated_at = now();

  RETURN jsonb_build_object('success', true);
END;
$$;

-- 5. Bounded retention purge RPC (call from cron in small batches so vacuum never stalls at 500M rows)
CREATE OR REPLACE FUNCTION public.prune_expired_session_data_batch(
  p_retention_days INTEGER DEFAULT 90,
  p_batch_limit INTEGER DEFAULT 5000
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_days INTEGER := GREATEST(30, LEAST(365, COALESCE(p_retention_days, 90)));
  v_limit INTEGER := GREATEST(100, LEAST(25000, COALESCE(p_batch_limit, 5000)));
  v_cutoff TIMESTAMPTZ := now() - make_interval(days => v_days);
  v_sessions_deleted INTEGER := 0;
  v_events_deleted INTEGER := 0;
BEGIN
  SET LOCAL statement_timeout = '5000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'user_sessions'
  ) THEN
    WITH victims AS (
      SELECT ctid FROM public.user_sessions
      WHERE revoked_at IS NOT NULL AND revoked_at < v_cutoff
      LIMIT v_limit
    )
    DELETE FROM public.user_sessions s
    USING victims v
    WHERE s.ctid = v.ctid;
    GET DIAGNOSTICS v_sessions_deleted = ROW_COUNT;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'user_security_events'
  ) THEN
    WITH victims AS (
      SELECT ctid FROM public.user_security_events
      WHERE created_at < v_cutoff
      LIMIT v_limit
    )
    DELETE FROM public.user_security_events e
    USING victims v
    WHERE e.ctid = v.ctid;
    GET DIAGNOSTICS v_events_deleted = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'sessionsDeleted', v_sessions_deleted,
    'eventsDeleted', v_events_deleted,
    'cutoff', v_cutoff
  );
END;
$$;

REVOKE ALL ON FUNCTION public.increment_user_monetization_daily_atomic(TEXT, DATE, INTEGER, INTEGER, INTEGER, NUMERIC) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prune_expired_session_data_batch(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_user_monetization_daily_atomic(TEXT, DATE, INTEGER, INTEGER, INTEGER, NUMERIC) TO service_role;
GRANT EXECUTE ON FUNCTION public.prune_expired_session_data_batch(INTEGER, INTEGER) TO service_role;

COMMIT;

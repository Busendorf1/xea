-- ============================================================================
-- Migration: 20261221010000_c01_security_definer_lockdown_and_tables.sql
-- Purpose:
--   1. C-01: Pin `SET search_path = pg_catalog, public` and revoke PUBLIC/anon/
--      authenticated EXECUTE on `get_admin_platform_fee_summary()` and
--      `claim_payout_outbox_batch(...)`. Explicitly lock down `admin_roles`,
--      `payout_approval_requests`, `platform_fee_ledger`, and `payout_outbox`
--      to `service_role`. Pin `search_path` on trigger functions
--      `prevent_admin_audit_mutation()` and `prevent_ledger_mutation()`.
--   2. One-way ledger pseudonymisation guard inside `prevent_ledger_mutation()`
--      so permanent account erasure can pseudonymise email columns ONLY
--      (via transaction-local GUC `paayh.allow_ledger_pseudonymise = 'on'`),
--      while strictly blocking DELETE or edits to financial/hash/ref columns.
--   3. Sweep any remaining `SECURITY DEFINER` functions in `public` missing
--      `search_path` or explicit EXECUTE lockdown (preserving intentional
--      public read on `get_public_member_count()`).
--   4. TRM: Create `public.user_consent_logs` (RLS enabled, service_role only)
--      for persisted Terms/Privacy consent audits.
--   5. Global Multi-Device Sign-Out: Add `public.users.sessions_revoked_at`
--      and atomic `public.revoke_user_sessions_atomic(TEXT)` RPC.
--   6. SCL: Replace single-row `platform_member_counter` signup lock with a
--      64-shard `public.platform_member_counter_shards` table + overflow-safe
--      `hashtextextended(..., 0)` trigger routing and O(1) sum RPC.
--
-- Idempotent & transaction-safe.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. C-01: Explicit Table Lockdown on RBAC, Approvals, Fees & Outbox Tables
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_tbl TEXT;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY[
    'admin_roles',
    'payout_approval_requests',
    'platform_fee_ledger',
    'payout_outbox'
  ] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_tbl);
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', v_tbl);
      EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', v_tbl);
    END IF;
  END LOOP;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. C-01: Harden `get_admin_platform_fee_summary()`
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_admin_platform_fee_summary()
RETURNS JSONB
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
  SELECT jsonb_build_object(
    'totalFeeNgn', COALESCE(SUM(fee_amount_ngn), 0),
    'totalTransactions', COUNT(*),
    'todayFeeNgn', COALESCE(SUM(fee_amount_ngn) FILTER (WHERE created_at >= date_trunc('day', NOW())), 0),
    'todayTransactions', COUNT(*) FILTER (WHERE created_at >= date_trunc('day', NOW())),
    'last30dFeeNgn', COALESCE(SUM(fee_amount_ngn) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days'), 0),
    'last30dTransactions', COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days'),
    'totalFeeUsdNative', COALESCE(SUM(fee_amount_local) FILTER (WHERE currency = 'USD'), 0),
    'byType', jsonb_build_object(
      'withdrawal', COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'withdrawal'), 0),
      'p2p_transfer', COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'p2p_transfer'), 0),
      'ad_payment', COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'ad_payment'), 0),
      'highlight', COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'highlight'), 0),
      'boost', COALESCE(SUM(fee_amount_ngn) FILTER (WHERE fee_type = 'boost'), 0)
    )
  )
  FROM public.platform_fee_ledger;
$$;

REVOKE ALL ON FUNCTION public.get_admin_platform_fee_summary() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_platform_fee_summary() TO service_role;

-- ----------------------------------------------------------------------------
-- 3. C-01: Harden `claim_payout_outbox_batch(...)`
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_payout_outbox_batch(
  p_worker_id TEXT,
  p_batch_size INT DEFAULT 25,
  p_lease_seconds INT DEFAULT 60,
  p_shard_id SMALLINT DEFAULT NULL
)
RETURNS SETOF public.payout_outbox
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
  WITH claimable AS (
    SELECT id
    FROM public.payout_outbox
    WHERE (
      (status = 'queued' AND next_retry_at <= NOW())
      OR (status = 'leased' AND lease_until IS NOT NULL AND lease_until <= NOW())
    )
    AND attempt_count < max_attempts
    AND (p_shard_id IS NULL OR shard_id = p_shard_id)
    ORDER BY next_retry_at ASC, id ASC
    LIMIT LEAST(GREATEST(p_batch_size, 1), 100)
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.payout_outbox o
  SET
    status = 'leased',
    lease_owner = p_worker_id,
    lease_until = NOW() + make_interval(secs => GREATEST(p_lease_seconds, 15)),
    attempt_count = o.attempt_count + 1,
    updated_at = NOW()
  FROM claimable c
  WHERE o.id = c.id
  RETURNING o.*;
$$;

REVOKE ALL ON FUNCTION public.claim_payout_outbox_batch(TEXT, INT, INT, SMALLINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_payout_outbox_batch(TEXT, INT, INT, SMALLINT) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. C-01: Pin `search_path` on Trigger Functions + One-Way Erasure Guard
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_admin_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'admin_audit_logs is append-only and cannot be modified or deleted.';
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_admin_audit_mutation() FROM PUBLIC, anon, authenticated;

-- Permits ONLY one-way email pseudonymisation (`deleted_(hmac|anon)_<64-hex>`)
-- on immutable ledger tables when invoked inside `deactivate_user_atomic`
-- with transaction-local `paayh.allow_ledger_pseudonymise = 'on'`.
-- DELETE and any change to amounts, references, hashes, op_types, timestamps,
-- or un-pseudonymisation back to a real email remain strictly prohibited.
CREATE OR REPLACE FUNCTION public.prevent_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_allow_pseudo BOOLEAN := (current_setting('paayh.allow_ledger_pseudonymise', true) = 'on');
  v_pseudo_re CONSTANT TEXT := '^deleted_(hmac|anon)_[0-9a-f]{64}$';
  v_old_json JSONB;
  v_new_json JSONB;
  v_old_email TEXT;
  v_new_email TEXT;
  v_old_sender TEXT;
  v_new_sender TEXT;
  v_old_recip TEXT;
  v_new_recip TEXT;
BEGIN
  IF TG_OP = 'UPDATE' AND v_allow_pseudo THEN
    v_old_json := to_jsonb(OLD);
    v_new_json := to_jsonb(NEW);

    IF TG_TABLE_NAME IN ('wallet_atomic_ops', 'ledger_hmac_seals')
       AND (v_new_json - 'user_email') IS NOT DISTINCT FROM (v_old_json - 'user_email') THEN
      v_old_email := COALESCE(v_old_json->>'user_email', '');
      v_new_email := COALESCE(v_new_json->>'user_email', '');
      IF v_old_email <> '' AND v_old_email !~ v_pseudo_re AND v_new_email ~ v_pseudo_re THEN
        RETURN NEW;
      END IF;
    ELSIF TG_TABLE_NAME = 'ledger_entries'
       AND (v_new_json - ARRAY['sender_email', 'recipient_email'])
           IS NOT DISTINCT FROM (v_old_json - ARRAY['sender_email', 'recipient_email']) THEN
      v_old_sender := COALESCE(v_old_json->>'sender_email', '');
      v_new_sender := COALESCE(v_new_json->>'sender_email', '');
      v_old_recip := COALESCE(v_old_json->>'recipient_email', '');
      v_new_recip := COALESCE(v_new_json->>'recipient_email', '');

      IF (
        (v_new_sender IS DISTINCT FROM v_old_sender AND v_old_sender !~ v_pseudo_re AND v_new_sender ~ v_pseudo_re)
        OR (v_new_recip IS DISTINCT FROM v_old_recip AND v_old_recip !~ v_pseudo_re AND v_new_recip ~ v_pseudo_re)
      )
      AND (v_new_sender = v_old_sender OR (v_old_sender !~ v_pseudo_re AND v_new_sender ~ v_pseudo_re))
      AND (v_new_recip = v_old_recip OR (v_old_recip !~ v_pseudo_re AND v_new_recip ~ v_pseudo_re)) THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;

  RAISE EXCEPTION 'Table % is append-only: % is strictly prohibited for ledger integrity.',
    TG_TABLE_NAME, TG_OP
    USING ERRCODE = '55000';
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_ledger_mutation() FROM PUBLIC, anon, authenticated;

-- Attach immutable trigger on `wallet_atomic_ops`, `ledger_entries`, `ledger_hmac_seals` if missing
DO $$
DECLARE
  v_tbl TEXT;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY['wallet_atomic_ops', 'ledger_entries', 'ledger_hmac_seals'] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_%I_immutable ON public.%I', v_tbl, v_tbl);
      EXECUTE format(
        'CREATE TRIGGER trg_%I_immutable BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.prevent_ledger_mutation()',
        v_tbl,
        v_tbl
      );
    END IF;
  END LOOP;
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. C-01: Defense-in-Depth Sweep of All `public` SECURITY DEFINER Functions
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_fn RECORD;
BEGIN
  FOR v_fn IN
    SELECT
      p.oid,
      p.proname,
      p.oid::regprocedure AS sig,
      p.proconfig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef = TRUE
  LOOP
    -- Pin search_path on any SECURITY DEFINER function missing it
    IF v_fn.proconfig IS NULL
       OR NOT EXISTS (
         SELECT 1 FROM unnest(v_fn.proconfig) cfg
         WHERE cfg LIKE 'search_path=%'
       ) THEN
      EXECUTE format(
        'ALTER FUNCTION %s SET search_path = pg_catalog, public, extensions',
        v_fn.sig
      );
    END IF;

    -- Keep intentional public read RPC open only for `get_public_member_count`
    IF v_fn.proname <> 'get_public_member_count' THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated',
        v_fn.sig
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %s TO service_role',
        v_fn.sig
      );
    END IF;
  END LOOP;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. TRM: Persisted Terms & Privacy Consent Audit Log (`user_consent_logs`)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_consent_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_email TEXT NOT NULL,
  policy_type TEXT NOT NULL CHECK (policy_type IN (
    'terms',
    'privacy',
    'cookies',
    'advertiser_guidelines',
    'account_deletion',
    'marketing',
    'age_attestation',
    'bundle'
  )),
  policy_version TEXT NOT NULL,
  accepted BOOLEAN NOT NULL DEFAULT TRUE,
  source TEXT NOT NULL DEFAULT 'web',
  ip_hash TEXT,
  ua_hash TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_user_consent_logs_email_created -- ci:allow-blocking-index (new empty table)
  ON public.user_consent_logs (user_email, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_consent_logs_policy_version -- ci:allow-blocking-index (new empty table)
  ON public.user_consent_logs (policy_type, policy_version, created_at DESC);

ALTER TABLE public.user_consent_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_consent_logs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.user_consent_logs TO service_role;

-- ----------------------------------------------------------------------------
-- 7. Global Multi-Device Sign-Out (`public.users.sessions_revoked_at`)
-- ----------------------------------------------------------------------------
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS sessions_revoked_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION public.revoke_user_sessions_atomic(p_email TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_email, '')));
  v_revoked_at TIMESTAMPTZ := clock_timestamp();
  v_updated INT := 0;
BEGIN
  SET LOCAL lock_timeout = '3s';
  SET LOCAL statement_timeout = '10s';

  IF v_email = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_EMAIL', 'error', 'Invalid email address');
  END IF;

  UPDATE public.users
  SET sessions_revoked_at = v_revoked_at
  WHERE lower(email) = v_email;

  GET DIAGNOSTICS v_updated = ROW_COUNT;

  RETURN jsonb_build_object(
    'success', true,
    'updated', v_updated > 0,
    'sessions_revoked_at', v_revoked_at,
    'sessions_revoked_at_ms', FLOOR(EXTRACT(EPOCH FROM v_revoked_at) * 1000)::BIGINT
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.revoke_user_sessions_atomic(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revoke_user_sessions_atomic(TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 8. SCL: 64-Way Sharded `platform_member_counter` (Eliminates Signup Hot Row)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.platform_member_counter_shards (
  shard_id SMALLINT PRIMARY KEY CHECK (shard_id BETWEEN 0 AND 63),
  member_count BIGINT NOT NULL DEFAULT 0 CHECK (member_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.platform_member_counter_shards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_member_counter_shards FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.platform_member_counter_shards TO service_role;

-- Pre-create all 64 shards and seed shard 0 from existing counter/users once
INSERT INTO public.platform_member_counter_shards (shard_id, member_count, updated_at)
SELECT g.shard_id, 0::BIGINT, timezone('utc'::text, now())
FROM generate_series(0, 63) AS g(shard_id)
ON CONFLICT (shard_id) DO NOTHING;

DO $$
DECLARE
  v_existing_sum BIGINT := 0;
  v_seed BIGINT := 0;
BEGIN
  SELECT COALESCE(SUM(member_count), 0) INTO v_existing_sum
  FROM public.platform_member_counter_shards;

  IF v_existing_sum = 0 THEN
    IF to_regclass('public.platform_member_counter') IS NOT NULL THEN
      SELECT COALESCE(member_count, 0) INTO v_seed
      FROM public.platform_member_counter
      WHERE id = 1;
    END IF;

    IF COALESCE(v_seed, 0) = 0 THEN
      SELECT COUNT(*)::BIGINT INTO v_seed FROM public.users;
    END IF;

    UPDATE public.platform_member_counter_shards
    SET member_count = GREATEST(0, COALESCE(v_seed, 0)),
        updated_at = timezone('utc'::text, now())
    WHERE shard_id = 0;
  END IF;
END;
$$;

-- Trigger distributes concurrent signups across 64 rows via overflow-safe 64-bit hash
CREATE OR REPLACE FUNCTION public.maintain_platform_member_counter()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_shard SMALLINT;
  v_decremented INT := 0;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_shard := ((hashtextextended(COALESCE(NEW.id::TEXT, NEW.email, ''), 0) & 9223372036854775807) % 64)::SMALLINT;
    INSERT INTO public.platform_member_counter_shards (shard_id, member_count, updated_at)
    VALUES (v_shard, 1, timezone('utc'::text, now()))
    ON CONFLICT (shard_id) DO UPDATE
    SET
      member_count = public.platform_member_counter_shards.member_count + 1,
      updated_at = timezone('utc'::text, now());
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    v_shard := ((hashtextextended(COALESCE(OLD.id::TEXT, OLD.email, ''), 0) & 9223372036854775807) % 64)::SMALLINT;
    UPDATE public.platform_member_counter_shards
    SET
      member_count = member_count - 1,
      updated_at = timezone('utc'::text, now())
    WHERE shard_id = v_shard AND member_count > 0;

    GET DIAGNOSTICS v_decremented = ROW_COUNT;

    -- Fallback for legacy rows seeded into shard 0 or another positive shard
    IF v_decremented = 0 THEN
      UPDATE public.platform_member_counter_shards
      SET
        member_count = member_count - 1,
        updated_at = timezone('utc'::text, now())
      WHERE shard_id = (
        SELECT shard_id
        FROM public.platform_member_counter_shards
        WHERE member_count > 0
        ORDER BY CASE WHEN shard_id = 0 THEN 0 ELSE 1 END, shard_id ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      );
    END IF;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.maintain_platform_member_counter() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.maintain_platform_member_counter() TO service_role;

DROP TRIGGER IF EXISTS trg_users_maintain_member_counter ON public.users;
CREATE TRIGGER trg_users_maintain_member_counter
  AFTER INSERT OR DELETE ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.maintain_platform_member_counter();

-- Safe periodic rollup into legacy summary row `platform_member_counter(id=1)`
CREATE OR REPLACE FUNCTION public.rollup_platform_member_counter()
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_total BIGINT := 0;
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
BEGIN
  SET LOCAL lock_timeout = '3s';
  SET LOCAL statement_timeout = '10s';

  SELECT GREATEST(0, COALESCE(SUM(member_count), 0))::BIGINT
  INTO v_total
  FROM public.platform_member_counter_shards;

  IF to_regclass('public.platform_member_counter') IS NOT NULL THEN
    INSERT INTO public.platform_member_counter (id, member_count, updated_at)
    VALUES (1, v_total, v_now)
    ON CONFLICT (id) DO UPDATE
    SET member_count = EXCLUDED.member_count,
        updated_at = EXCLUDED.updated_at;
  END IF;

  RETURN v_total;
END;
$$;

REVOKE ALL ON FUNCTION public.rollup_platform_member_counter() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rollup_platform_member_counter() TO service_role;

-- Public O(1) read sums the 64 tiny shard rows (1 buffer page, zero hot write contention)
CREATE OR REPLACE FUNCTION public.get_public_member_count()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_count BIGINT := 0;
  v_updated TIMESTAMPTZ := timezone('utc'::text, now());
BEGIN
  SELECT
    GREATEST(0, COALESCE(SUM(member_count), 0))::BIGINT,
    COALESCE(MAX(updated_at), timezone('utc'::text, now()))
  INTO v_count, v_updated
  FROM public.platform_member_counter_shards;

  RETURN jsonb_build_object(
    'member_count', GREATEST(0, COALESCE(v_count, 0)),
    'updated_at', v_updated
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_member_count() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_member_count() TO service_role, anon, authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';

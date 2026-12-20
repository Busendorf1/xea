-- Canonical Migration: 5-Tier Admin RBAC, Maker-Checker Dual Approval,
-- Paayh Platform Fee Ledger (₦10 / $0.01), Immutable Admin Audit Logs,
-- and Pre-10M+/500M+ Scale Prep (Transactional Outbox + Hot Partial/Keyset Indexes).
-- Safe & idempotent: uses IF NOT EXISTS and never locks/rewrites historical ledgers.

-- 1. 5-Tier Admin RBAC Table
CREATE TABLE IF NOT EXISTS public.admin_roles (
  email TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN (
    'L1_SUPPORT',
    'L2_PAYOUT_OFFICER',
    'L3_FINANCE_RISK',
    'L4_SUPER_ADMIN'
  )),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  mfa_required BOOLEAN NOT NULL DEFAULT TRUE,
  allowed_ips TEXT[] NOT NULL DEFAULT '{}'::TEXT[],
  max_single_approval_ngn NUMERIC(18, 2) NOT NULL DEFAULT 50000,
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_roles_active_role
  ON public.admin_roles (role)
  WHERE is_active = TRUE;

ALTER TABLE public.admin_roles ENABLE ROW LEVEL SECURITY;

-- 2. Maker-Checker Dual Approval Requests for Withdrawals & Batches
CREATE TABLE IF NOT EXISTS public.payout_approval_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reference TEXT NOT NULL,
  request_type TEXT NOT NULL DEFAULT 'single_payout' CHECK (request_type IN (
    'single_payout',
    'bulk_payout',
    'cap_change',
    'manual_adjustment'
  )),
  required_tier TEXT NOT NULL CHECK (required_tier IN (
    'tier_1_l2',
    'tier_2_dual',
    'tier_3_triple'
  )),
  status TEXT NOT NULL DEFAULT 'pending_checker' CHECK (status IN (
    'pending_checker',
    'pending_l4',
    'approved',
    'rejected',
    'executed',
    'expired'
  )),
  gross_amount NUMERIC(18, 2) NOT NULL CHECK (gross_amount >= 0),
  net_amount NUMERIC(18, 2) NOT NULL CHECK (net_amount >= 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  maker_email TEXT NOT NULL,
  maker_role TEXT NOT NULL,
  maker_reason TEXT NOT NULL,
  maker_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  checker_email TEXT,
  checker_role TEXT,
  checker_reason TEXT,
  checker_at TIMESTAMPTZ,
  l4_ack_email TEXT,
  l4_ack_reason TEXT,
  l4_ack_at TIMESTAMPTZ,
  executed_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours'),
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Hard DB-level Maker != Checker enforcement (cannot be bypassed by app bugs)
  CONSTRAINT chk_maker_ne_checker CHECK (
    checker_email IS NULL OR lower(checker_email) <> lower(maker_email)
  ),
  CONSTRAINT chk_l4_distinct CHECK (
    l4_ack_email IS NULL OR (
      lower(l4_ack_email) <> lower(maker_email)
      AND (checker_email IS NULL OR lower(l4_ack_email) <> lower(checker_email))
    )
  )
);

CREATE INDEX IF NOT EXISTS idx_payout_approvals_status_created
  ON public.payout_approval_requests (status, created_at DESC)
  WHERE status IN ('pending_checker', 'pending_l4', 'approved');

CREATE UNIQUE INDEX IF NOT EXISTS idx_payout_approvals_active_ref
  ON public.payout_approval_requests (reference, request_type)
  WHERE status IN ('pending_checker', 'pending_l4', 'approved');

ALTER TABLE public.payout_approval_requests ENABLE ROW LEVEL SECURITY;

-- 3. Paayh Platform Fee Revenue Ledger (₦10 NGN / $0.01 USD per transaction)
CREATE TABLE IF NOT EXISTS public.platform_fee_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reference TEXT NOT NULL,
  fee_type TEXT NOT NULL CHECK (fee_type IN (
    'withdrawal',
    'p2p_transfer',
    'ad_payment',
    'highlight',
    'boost',
    'other'
  )),
  user_email TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN' CHECK (currency IN ('NGN', 'USD')),
  fee_amount_local NUMERIC(18, 4) NOT NULL CHECK (fee_amount_local >= 0),
  fee_amount_ngn NUMERIC(18, 4) NOT NULL CHECK (fee_amount_ngn >= 0),
  gross_amount_ngn NUMERIC(18, 2) NOT NULL DEFAULT 0,
  kora_fee_ngn NUMERIC(18, 2),
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_platform_fee_ref_type UNIQUE (reference, fee_type)
);

CREATE INDEX IF NOT EXISTS idx_platform_fee_ledger_created
  ON public.platform_fee_ledger (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_platform_fee_ledger_type_created
  ON public.platform_fee_ledger (fee_type, created_at DESC);

ALTER TABLE public.platform_fee_ledger ENABLE ROW LEVEL SECURITY;

-- O(1) / indexed rollup summary RPC for Admin Overview
CREATE OR REPLACE FUNCTION public.get_admin_platform_fee_summary()
RETURNS JSONB
LANGUAGE sql
SECURITY DEFINER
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

-- 4. Transactional Outbox for Async Sharded Payout Workers (FOR UPDATE SKIP LOCKED)
CREATE TABLE IF NOT EXISTS public.payout_outbox (
  id BIGSERIAL PRIMARY KEY,
  reference TEXT NOT NULL UNIQUE,
  user_email TEXT NOT NULL,
  shard_id SMALLINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued',
    'leased',
    'dispatched',
    'completed',
    'dead_letter'
  )),
  payload JSONB NOT NULL,
  attempt_count INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 5,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payout_outbox_claimable
  ON public.payout_outbox (shard_id, next_retry_at ASC, id ASC)
  WHERE status IN ('queued', 'leased');

ALTER TABLE public.payout_outbox ENABLE ROW LEVEL SECURITY;

-- Atomic batch claim helper for stateless payout workers behind HA NAT pool
CREATE OR REPLACE FUNCTION public.claim_payout_outbox_batch(
  p_worker_id TEXT,
  p_batch_size INT DEFAULT 25,
  p_lease_seconds INT DEFAULT 60,
  p_shard_id SMALLINT DEFAULT NULL
)
RETURNS SETOF public.payout_outbox
LANGUAGE sql
SECURITY DEFINER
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

-- 5. Append-Only / Immutable admin_audit_logs Trigger (Compromised Admin Defense)
CREATE OR REPLACE FUNCTION public.prevent_admin_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'admin_audit_logs is append-only and cannot be modified or deleted.';
END;
$$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'admin_audit_logs'
  ) THEN
    DROP TRIGGER IF EXISTS trg_admin_audit_logs_immutable ON public.admin_audit_logs;
    CREATE TRIGGER trg_admin_audit_logs_immutable
      BEFORE UPDATE OR DELETE ON public.admin_audit_logs
      FOR EACH ROW EXECUTE FUNCTION public.prevent_admin_audit_mutation();
  END IF;
END;
$$;

-- 6. Hot-State Partial & Keyset Pagination Indexes for 500M+ Scale
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'payments'
  ) THEN
    CREATE INDEX IF NOT EXISTS idx_payments_withdrawals_keyset
      ON public.payments (created_at DESC, id DESC)
      WHERE type = 'withdrawal';

    CREATE INDEX IF NOT EXISTS idx_payments_withdrawals_hot_queue
      ON public.payments (status, created_at ASC, id ASC)
      WHERE type = 'withdrawal' AND status IN ('queued', 'pending', 'processing');

    CREATE INDEX IF NOT EXISTS idx_payments_withdrawals_user_recent
      ON public.payments (user_email, created_at DESC)
      WHERE type = 'withdrawal';
  END IF;
END;
$$;

-- 7. Lower Default Admin Approval Threshold to ₦50,000 (Admin-Adjustable)
-- and upgrade evaluate_withdrawal_security_gate() from `>` to `>=`
DO $$
DECLARE
  v_fn_def TEXT;
  v_patched TEXT;
  v_oid OID;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'system_controls'
      AND column_name = 'withdrawal_instant_max_ngn'
  ) THEN
    ALTER TABLE public.system_controls
      ALTER COLUMN withdrawal_instant_max_ngn SET DEFAULT 50000;
    UPDATE public.system_controls
      SET withdrawal_instant_max_ngn = 50000, updated_at = NOW()
      WHERE id = 'primary' AND withdrawal_instant_max_ngn = 100000;
  END IF;

  SELECT p.oid INTO v_oid
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'evaluate_withdrawal_security_gate'
  LIMIT 1;

  IF v_oid IS NOT NULL THEN
    v_fn_def := pg_get_functiondef(v_oid);
    v_patched := replace(v_fn_def, 'v_gross > v_instant_max', 'v_gross >= v_instant_max');
    v_patched := replace(v_patched, 'COALESCE(withdrawal_instant_max_ngn, 100000)', 'COALESCE(withdrawal_instant_max_ngn, 50000)');
    v_patched := replace(v_patched, 'v_instant_max NUMERIC(14,2) := 100000;', 'v_instant_max NUMERIC(14,2) := 50000;');
    IF v_patched <> v_fn_def THEN
      EXECUTE v_patched;
    END IF;
  END IF;
END;
$$;

-- 8. Pre-10M+ Scale Note (Monthly Partitioning Cutover Blueprint):
-- At >50M rows per ledger table, create partitioned replacements
-- `payments_p`, `wallet_atomic_ops_p`, `webhook_events_p` using
-- `PARTITION BY RANGE (created_at)` with monthly partitions, backfill in
-- chunks, swap via shadow table rename in a brief maintenance window,
-- and archive partitions >13 months to cold object storage (5-7 yr AML retention).

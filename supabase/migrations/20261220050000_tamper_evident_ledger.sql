-- ==============================================================================
-- Migration: Tamper-Evident Append-Only Ledger Protection
--   1. Blocks UPDATE / DELETE on public.wallet_atomic_ops and public.ledger_entries
--      via BEFORE UPDATE OR DELETE triggers.
--   2. Adds append-only public.ledger_hmac_seals table storing server-side
--      HMAC-SHA-256 chained seals computed with a secret kept outside Postgres
--      (Render / Edge env only), catching even direct DB edits before Kora pays out.
--
-- Safe & idempotent: uses IF NOT EXISTS and DROP TRIGGER IF EXISTS.
-- Does NOT modify historical rows or encrypt numeric columns.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.prevent_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only: % is strictly prohibited for ledger integrity.',
    TG_TABLE_NAME, TG_OP
    USING ERRCODE = '55000';
END;
$$;

-- 1. Enforce append-only immutability on wallet_atomic_ops
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'wallet_atomic_ops'
  ) THEN
    DROP TRIGGER IF EXISTS trg_wallet_atomic_ops_immutable ON public.wallet_atomic_ops;
    CREATE TRIGGER trg_wallet_atomic_ops_immutable
      BEFORE UPDATE OR DELETE ON public.wallet_atomic_ops
      FOR EACH ROW EXECUTE FUNCTION public.prevent_ledger_mutation();
  END IF;
END;
$$;

-- 2. Enforce append-only immutability on ledger_entries
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'ledger_entries'
  ) THEN
    DROP TRIGGER IF EXISTS trg_ledger_entries_immutable ON public.ledger_entries;
    CREATE TRIGGER trg_ledger_entries_immutable
      BEFORE UPDATE OR DELETE ON public.ledger_entries
      FOR EACH ROW EXECUTE FUNCTION public.prevent_ledger_mutation();
  END IF;
END;
$$;

-- 3. Server-Side Chained HMAC Seal Table (secret lives ONLY on Render / Edge)
CREATE TABLE IF NOT EXISTS public.ledger_hmac_seals (
  id BIGSERIAL PRIMARY KEY,
  reference TEXT NOT NULL UNIQUE,
  user_email TEXT NOT NULL,
  op_type TEXT NOT NULL DEFAULT 'withdrawal' CHECK (op_type IN ('withdrawal', 'p2p_transfer', 'refund')),
  gross_amount_kobo BIGINT NOT NULL CHECK (gross_amount_kobo >= 0),
  net_amount_kobo BIGINT NOT NULL CHECK (net_amount_kobo >= 0),
  total_fee_kobo BIGINT NOT NULL CHECK (total_fee_kobo >= 0),
  bank_code TEXT NOT NULL DEFAULT '',
  account_last4 TEXT NOT NULL DEFAULT '',
  prev_hash TEXT NOT NULL,
  row_hash TEXT NOT NULL,
  seal_version TEXT NOT NULL DEFAULT 'v1',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_hmac_seals_created_id
  ON public.ledger_hmac_seals (id DESC);

CREATE INDEX IF NOT EXISTS idx_ledger_hmac_seals_user_email
  ON public.ledger_hmac_seals (LOWER(user_email), created_at DESC);

ALTER TABLE public.ledger_hmac_seals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ledger_hmac_seals FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ledger_hmac_seals TO service_role;

DROP TRIGGER IF EXISTS trg_ledger_hmac_seals_immutable ON public.ledger_hmac_seals;
CREATE TRIGGER trg_ledger_hmac_seals_immutable
  BEFORE UPDATE OR DELETE ON public.ledger_hmac_seals
  FOR EACH ROW EXECUTE FUNCTION public.prevent_ledger_mutation();

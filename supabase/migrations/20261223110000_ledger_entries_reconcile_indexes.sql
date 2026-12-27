-- ============================================================================
-- Migration: 20261223110000_ledger_entries_reconcile_indexes.sql
-- Purpose:
--   Non-blocking supporting indexes for reconciled `public.ledger_entries`
--   columns (`sender_email`, `recipient_email`, `reference`, `account_id`).
--
-- Note: Intentionally NOT wrapped in BEGIN;/COMMIT; so
--       `CREATE INDEX CONCURRENTLY` executes without blocking writes.
--       Safe & idempotent via `IF NOT EXISTS`.
-- ============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ledger_entries_reference
    ON public.ledger_entries (reference);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ledger_entries_sender_email_created
    ON public.ledger_entries (LOWER(sender_email), created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ledger_entries_recipient_email_created
    ON public.ledger_entries (LOWER(recipient_email), created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ledger_entries_account_created
    ON public.ledger_entries (account_id, created_at DESC);

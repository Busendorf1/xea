-- ==============================================================================
-- Migration: 20261228140100_help_center_concurrent_indexes.sql
-- Purpose: Standalone non-transactional CONCURRENTLY indexes for
--          public.help_tickets (split from 20261228140000 to satisfy CI
--          zero-lock migration rules).
--
-- IMPORTANT:
--   - Intentionally NO BEGIN;, NO COMMIT;, and NO DO $$ block because
--     PostgreSQL forbids CREATE INDEX CONCURRENTLY inside a transaction block.
--   - Run each statement ONE AT A TIME against production during low traffic.
--   - If any build is interrupted, run DROP INDEX CONCURRENTLY IF EXISTS <name>;
--     before retrying that single statement.
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_user_email_exact_created_id
  ON public.help_tickets (user_email, created_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_user_email_exact_status_created_id
  ON public.help_tickets (user_email, status, created_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_user_email_created_id
  ON public.help_tickets (LOWER(user_email), created_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_status_created_id
  ON public.help_tickets (status, created_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_created_id
  ON public.help_tickets (created_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_category_status_created
  ON public.help_tickets (category, status, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_priority_active
  ON public.help_tickets (priority, created_at DESC)
  WHERE status NOT IN ('resolved', 'closed');

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_open_queue
  ON public.help_tickets (status)
  WHERE status NOT IN ('resolved', 'closed');

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_closed_resolved_at
  ON public.help_tickets (resolved_at ASC)
  WHERE status = 'closed' AND resolved_at IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_user_idempotency
  ON public.help_tickets (LOWER(user_email), idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_reference_code
  ON public.help_tickets (reference_code)
  WHERE reference_code IS NOT NULL;

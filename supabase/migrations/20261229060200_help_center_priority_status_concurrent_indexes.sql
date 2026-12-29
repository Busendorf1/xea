-- ==============================================================================
-- Migration: 20261229060200_help_center_priority_status_concurrent_indexes.sql
-- Purpose: Standalone non-transactional CONCURRENTLY indexes supporting
--          admin Help Center priority filters (including "Urgent" quick queue
--          with status=all or a specific status) at 500M+ rows without locking
--          public.help_tickets.
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_priority_created_id
  ON public.help_tickets (priority, created_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_priority_status_created_id
  ON public.help_tickets (priority, status, created_at DESC, id DESC);

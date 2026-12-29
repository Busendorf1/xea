-- ==============================================================================
-- Migration: 20261229060100_help_center_assignee_concurrent_index.sql
-- Purpose: Standalone non-transactional CONCURRENTLY indexes supporting
--          admin Help Center assignee queues ("Assigned to Me" / "Unassigned")
--          without locking public.help_tickets. Matches exact PostgREST column
--          predicates (.eq("assigned_admin_email", ...) & .is(..., null)).
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_assigned_admin_created_id
  ON public.help_tickets (assigned_admin_email, created_at DESC, id DESC)
  WHERE assigned_admin_email IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_unassigned_created_id
  ON public.help_tickets (created_at DESC, id DESC)
  WHERE assigned_admin_email IS NULL;

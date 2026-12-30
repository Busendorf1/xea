-- ==============================================================================
-- Migration: 20261229160000_admin_audit_logs_add_target_type.sql
-- Purpose:
--   Ensure `public.admin_audit_logs.target_type` exists in production.
--   Production was originally created without `target_type`, so subsequent
--   `CREATE TABLE IF NOT EXISTS` migrations (003, 006) were no-ops, causing
--   PostgREST PGRST204 errors in `adminGuard.ts` / `adminAudit.ts` and failures
--   in audit-logging RPCs that insert `target_type`.
--
--   LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

ALTER TABLE public.admin_audit_logs
  ADD COLUMN IF NOT EXISTS target_type TEXT;

NOTIFY pgrst, 'reload schema';

COMMIT;

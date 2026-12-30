-- Single-statement concurrent index for the Postgres device-revocation fallback query
-- in lib/security/deviceSessions.ts:
--   WHERE user_email = $1 AND device_id = $2 AND revoked_at IS NOT NULL
--   ORDER BY revoked_at DESC LIMIT 1
--
-- NO BEGIN/COMMIT wrapper (PostgreSQL forbids CREATE INDEX CONCURRENTLY in a transaction block).
-- Run directly as a single statement in Supabase SQL Editor or via psql.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_user_sessions_revoked_email_device_at
  ON public.user_sessions (user_email, device_id, revoked_at DESC)
  WHERE revoked_at IS NOT NULL;

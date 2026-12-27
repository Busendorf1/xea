-- ============================================================================
-- MIGRATION: Durable Emergency Read-Only Lockdown on `public.system_controls`
-- Recommendation #3: Prevent Redis restart/failover/eviction from silently
-- lifting an active emergency read-only lockdown.
-- Safe & idempotent: uses ADD COLUMN IF NOT EXISTS and ON CONFLICT DO NOTHING.
-- ============================================================================

BEGIN;

ALTER TABLE public.system_controls
    ADD COLUMN IF NOT EXISTS readonly_lockdown BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.system_controls
    ADD COLUMN IF NOT EXISTS readonly_lockdown_updated_at TIMESTAMPTZ;

ALTER TABLE public.system_controls
    ADD COLUMN IF NOT EXISTS readonly_lockdown_by TEXT;

ALTER TABLE public.system_controls
    ADD COLUMN IF NOT EXISTS readonly_lockdown_reason TEXT;

INSERT INTO public.system_controls (id, transfers_paused, withdrawals_paused, readonly_lockdown, reason)
VALUES ('primary', FALSE, FALSE, FALSE, 'Initial default controls')
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.system_controls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.system_controls FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.system_controls TO service_role;

COMMIT;

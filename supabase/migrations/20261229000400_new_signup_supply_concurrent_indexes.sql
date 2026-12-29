-- ==============================================================================
-- Migration: 20261229000400_new_signup_supply_concurrent_indexes.sql
-- Purpose:
--   Non-blocking concurrent indexes for background new-signup supply refresh
--   RPCs (`count_recent_new_signups`, `count_eligible_new_signups_for_ad`, and
--   proactive `addsactive` scan in `refreshDirtyNewSignupSupplyCache`).
--
--   Must run outside a transaction block (CREATE INDEX CONCURRENTLY).
--   LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

-- Global newest active sign-ups (matches count_recent_new_signups global path
-- and unrestricted count_eligible_new_signups_for_ad recent_pool scan).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_created_at_desc
  ON public.users (created_at DESC)
  WHERE COALESCE(ad_account_status, '') <> 'deactivated';

-- Country-scoped newest active sign-ups (prevents walking millions of recent
-- global users when a smaller country has few/no sign-ups in the 14d window).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_country_created_at_desc
  ON public.users (lower(btrim(COALESCE(country, ''))), created_at DESC)
  WHERE COALESCE(ad_account_status, '') <> 'deactivated';

-- Tiny partial index for proactive background sweep of active ads configured
-- with allow_new_signups = TRUE AND allow_smart_broadening = FALSE.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_new_signup_only
  ON public.addsactive (id)
  WHERE allow_new_signups = TRUE
    AND allow_smart_broadening = FALSE
    AND completed_at IS NULL
    AND COALESCE(is_paused, FALSE) = FALSE;

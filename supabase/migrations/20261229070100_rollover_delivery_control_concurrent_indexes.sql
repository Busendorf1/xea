-- ==============================================================================
-- Migration: 20261229070100_rollover_delivery_control_concurrent_indexes.sql
-- Purpose:
--   Non-blocking concurrent partial indexes for 500M+ scale Admin active-ad views:
--     1. Rollover active ads (Stage 2)
--     2. Stage 1 smart-broadening active ads
--     3. New sign-ups only active ads (ordered by created_at DESC for Admin UI;
--        complements idx_addsactive_new_signup_only ordered by id for cron sweep)
--     4. Extended active ads (extension_days_used > 0)
--     5. Paused active ads
--
--   NOTE: Rollover keyset scan (`idx_addsactive_rollover_candidates_keyset`) and
--   daily cap reset (`idx_addsactive_daily_cap_reset_partial`) already exist from
--   20261114000000_rollover_scale_and_correctness.sql and are NOT duplicated here
--   to avoid wasted write IOPS & RAM at 500M+ rows.
--
--   Must run outside a transaction block (CREATE INDEX CONCURRENTLY).
--   LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

-- 1. Admin active-ads filter: active rollover campaigns (Stage 2)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_rollover_active
  ON public.addsactive (created_at DESC, id)
  WHERE completed_at IS NULL
    AND (is_paused IS NULL OR is_paused = FALSE)
    AND is_rollover = TRUE;

-- 2. Admin active-ads filter: Stage 1 smart-broadening campaigns
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_stage1_active
  ON public.addsactive (created_at DESC, id)
  WHERE completed_at IS NULL
    AND (is_paused IS NULL OR is_paused = FALSE)
    AND (is_rollover IS NULL OR is_rollover = FALSE)
    AND broadening_stage = 1;

-- 3. Admin active-ads filter: new sign-ups only campaigns
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_new_signups_only_created
  ON public.addsactive (created_at DESC, id)
  WHERE completed_at IS NULL
    AND (is_paused IS NULL OR is_paused = FALSE)
    AND allow_new_signups = TRUE
    AND allow_smart_broadening = FALSE;

-- 4. Admin active-ads filter: extended campaigns (extension_days_used > 0)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_extended_active
  ON public.addsactive (created_at DESC, id)
  WHERE completed_at IS NULL
    AND extension_days_used > 0;

-- 5. Admin active-ads filter: paused campaigns
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_paused_active
  ON public.addsactive (created_at DESC, id)
  WHERE completed_at IS NULL
    AND is_paused = TRUE;

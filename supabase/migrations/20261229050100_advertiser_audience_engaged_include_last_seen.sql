-- ==============================================================================
-- Migration: 20261229050100_advertiser_audience_engaged_include_last_seen.sql
-- Purpose:   Restore pure Index-Only Scans for cleared advertisers running
--            multi-variable engaged combo counts in `get_advertiser_audience_count`,
--            which checks `a.last_engaged_at > v_cleared_at AND a.last_seen_at > v_cleared_at`.
--            Creates the replacement covering index CONCURRENTLY first so live
--            queries never lose index coverage, then drops the superseded narrower
--            index CONCURRENTLY.
--            Must stay outside BEGIN/COMMIT for CONCURRENTLY operations.
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_advertiser_audience_adv_engaged_v2
  ON public.advertiser_audience (advertiser_id, last_engaged_at DESC)
  INCLUDE (flags, cta_mask, category_mask, view_count, last_seen_at)
  WHERE (flags::INT & 2046) <> 0;

DROP INDEX CONCURRENTLY IF EXISTS public.idx_advertiser_audience_adv_engaged;

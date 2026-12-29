-- ==============================================================================
-- Migration: 20261229000100_saved_audience_concurrent_indexes.sql
-- Purpose:   Covering & partial indexes for 500M+ scale Saved Audience lookups:
--            - Viewer reverse lookup (Index-Only Scan across multiple advertisers)
--            - Advertiser recency & multi-variable filter scans (Index-Only Scan)
--            - Tiny partial engaged-only index (fast CTA/bookmark/pin/pitch/inquiry counts)
--            - Tiny partial addsactive index for cross-country retarget ad retrieval
--            Must stay outside BEGIN/COMMIT for CREATE INDEX CONCURRENTLY.
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_advertiser_audience_viewer_lookup
  ON public.advertiser_audience (viewer_id, advertiser_id)
  INCLUDE (flags, cta_mask, category_mask, view_count, last_seen_at, last_engaged_at, first_seen_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_advertiser_audience_viewer_recent
  ON public.advertiser_audience (viewer_id, last_seen_at DESC)
  INCLUDE (advertiser_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_advertiser_audience_adv_recency
  ON public.advertiser_audience (advertiser_id, last_seen_at DESC)
  INCLUDE (flags, cta_mask, category_mask, view_count);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_advertiser_audience_adv_engaged
  ON public.advertiser_audience (advertiser_id, last_engaged_at DESC)
  INCLUDE (flags, cta_mask, category_mask, view_count)
  WHERE (flags::INT & 2046) <> 0;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_retarget_adv
  ON public.addsactive ((retarget_spec->>'advertiserId'))
  WHERE retarget_spec IS NOT NULL AND completed_at IS NULL;

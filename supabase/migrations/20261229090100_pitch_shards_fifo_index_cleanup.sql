-- ==============================================================================
-- Migration: 20261229090100_pitch_shards_fifo_index_cleanup.sql
-- Purpose:   Remove unused partial index on `public.ad_pitch_shards` to eliminate
--            write amplification, and add the FIFO index used by
--            `flush_ad_pitch_shards_batch`. Must stay outside BEGIN/COMMIT for
--            CONCURRENTLY operations.
-- ==============================================================================

-- Unused: flush_ad_pitch_shards_batch now drains FIFO by (updated_at ASC, ad_id ASC)
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_pitch_shards_nonzero;

-- FIFO index for fair oldest-first batch draining in flush_ad_pitch_shards_batch
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_pitch_shards_updated_ad
  ON public.ad_pitch_shards (updated_at ASC, ad_id ASC);

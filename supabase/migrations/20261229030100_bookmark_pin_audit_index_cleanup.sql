-- ==============================================================================
-- Migration: 20261229030100_bookmark_pin_audit_index_cleanup.sql
-- Purpose:   Remove dead/unused bookmark-pin indexes to eliminate write
--            amplification, and add the FIFO index used by
--            `flush_ad_pin_shards_batch`. Must stay outside BEGIN/COMMIT for
--            CONCURRENTLY operations.
-- ==============================================================================

-- Unused: no query filters `WHERE pin_delta <> 0`
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_pin_shards_nonzero;

-- Unused: all bookmark RPCs filter by user_email, not user_id
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_bookmarks_user_id_pinned;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_bookmarks_user_id_unpinned_created;

-- FIFO index for fair oldest-first batch draining in flush_ad_pin_shards_batch
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_pin_shards_updated_ad
  ON public.ad_pin_shards (updated_at ASC, ad_id ASC);

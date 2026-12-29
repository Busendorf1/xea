-- ==============================================================================
-- Migration: 20261228150100_bookmark_pin_concurrent_indexes.sql
-- Purpose:   Partial B-tree indexes for O(1) pinned-bookmark lookups (<= 3 rows
--            per user) without table locks. Must stay outside BEGIN/COMMIT for
--            CREATE INDEX CONCURRENTLY.
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_bookmarks_user_pinned
  ON public.ad_bookmarks (user_email, pinned_at DESC, ad_id DESC)
  WHERE pinned_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_bookmarks_user_id_pinned
  ON public.ad_bookmarks (user_id, pinned_at DESC, ad_id DESC)
  WHERE pinned_at IS NOT NULL AND user_id IS NOT NULL;

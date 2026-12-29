-- ==============================================================================
-- Migration: 20261228150300_bookmark_pin_scale_indexes.sql
-- Purpose:   Partial B-tree indexes for Branch 2 (unpinned bookmarks) of
--            get_user_bookmarks_page_atomic without table locks. Must stay outside
--            BEGIN/COMMIT for CREATE INDEX CONCURRENTLY.
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_bookmarks_user_unpinned_created
  ON public.ad_bookmarks (user_email, created_at DESC, ad_id DESC)
  WHERE pinned_at IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_bookmarks_user_id_unpinned_created
  ON public.ad_bookmarks (user_id, created_at DESC, ad_id DESC)
  WHERE pinned_at IS NULL AND user_id IS NOT NULL;

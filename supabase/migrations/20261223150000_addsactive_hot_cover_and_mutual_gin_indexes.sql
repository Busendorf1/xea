-- ============================================================================
-- Migration: 20261223150000_addsactive_hot_cover_and_mutual_gin_indexes.sql
-- Purpose:
--   Recommendation #26:
--   1. Add GIN index on public.addsactive.mutual_targets (TEXT[], array_ops)
--      to accelerate cross-country mutual ad lookups (`mutual_targets @> ARRAY[...]`)
--      in get_user_feed, feedCandidateResolver.ts, and Edge feedAds.ts.
--   2. Restore PostgreSQL Heap-Only Tuple (HOT) updates on public.addsactive
--      by replacing idx_addsactive_active_bm_msg_cover (which included the
--      frequently mutated columns last_bookmark_message_at, impressions, and
--      impression_count, plus last_bookmark_message_at in its partial WHERE)
--      with the narrow HOT-friendly index idx_addsactive_active_bm_msg_hot.
--   3. Zero downtime: create replacement index CONCURRENTLY FIRST, then
--      DROP INDEX CONCURRENTLY IF EXISTS public.idx_addsactive_active_bm_msg_cover.
--
-- Note: Intentionally NOT wrapped in BEGIN;/COMMIT; and contains no DO block
--       so PostgreSQL executes CREATE/DROP INDEX CONCURRENTLY safely without
--       blocking concurrent writes on public.addsactive.
-- ============================================================================

-- 1. GIN index on TEXT[] column public.addsactive.mutual_targets (default array_ops)
--    Supports @> / && operators used by PostgREST .contains("mutual_targets", [...])
--    and get_user_feed's mutual_pool CTE. Partial predicate matches completed_at IS NULL
--    without referencing is_paused so pause/unpause stays HOT-friendly as well.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_mutual_targets_gin
  ON public.addsactive USING GIN (mutual_targets)
  WHERE completed_at IS NULL;

-- 2. HOT-friendly replacement for idx_addsactive_active_bm_msg_cover:
--    Deliberately omits last_bookmark_message_at, impressions, and impression_count
--    from index keys, INCLUDE (...), and the partial WHERE predicate so updates
--    to impression counters and bookmark message timestamps remain HOT-eligible.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_active_bm_msg_hot
  ON public.addsactive (id)
  WHERE completed_at IS NULL
    AND COALESCE(is_paused, false) = false;

-- 3. Drop legacy HOT-blocking covering index ONLY AFTER replacement is valid.
DROP INDEX CONCURRENTLY IF EXISTS public.idx_addsactive_active_bm_msg_cover;

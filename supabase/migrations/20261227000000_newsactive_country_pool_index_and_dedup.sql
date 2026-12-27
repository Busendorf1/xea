-- ==============================================================================
-- Migration: newsactive country-leading highlight pool index & duplicate cleanup
-- ------------------------------------------------------------------------------
-- IMPORTANT (Postgres ERROR: 25001):
--   CREATE INDEX CONCURRENTLY and DROP INDEX CONCURRENTLY CANNOT run inside a
--   transaction block. This file intentionally has NO BEGIN; / COMMIT;.
--   Run each statement SEPARATELY against remote Postgres via:
--
--   1) npx supabase db query --remote --yes "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_newsactive_country_type_bidded_bid ON public.newsactive (country, highlight_type, is_bidded DESC, bid_price DESC NULLS LAST, created_at DESC) WHERE is_paused IS NULL OR is_paused = false;"
--   2) npx supabase db query --remote --yes "DROP INDEX CONCURRENTLY IF EXISTS public.idx_newsactive_lower_email;"
--   3) npx supabase db query --remote --yes "DROP INDEX CONCURRENTLY IF EXISTS public.idx_newsactive_lower_user_email;"
--
-- Verified index definitions in repo migrations before dropping:
--   - idx_newsactive_lower_email:       ON public.newsactive (lower(user_email))         (20261109120100) — exact duplicate of idx_newsactive_lower_user_email
--   - idx_newsactive_lower_user_email:  ON public.newsactive (lower(user_email))         (20261106210000, 20261114170000) — leftmost-prefix covered by idx_newsactive_lower_user_created
--   - idx_newsactive_lower_user_created: ON public.newsactive (lower(user_email), created_at DESC) (20261206190000) — KEPT
--   - idx_newsactive_user_email_created: ON public.newsactive (user_email, created_at DESC)        (20261203000000) — KEPT (exact-case btree, not redundant with lower())
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_newsactive_country_type_bidded_bid
  ON public.newsactive (country, highlight_type, is_bidded DESC, bid_price DESC NULLS LAST, created_at DESC)
  WHERE is_paused IS NULL OR is_paused = false;

DROP INDEX CONCURRENTLY IF EXISTS public.idx_newsactive_lower_email;

DROP INDEX CONCURRENTLY IF EXISTS public.idx_newsactive_lower_user_email;

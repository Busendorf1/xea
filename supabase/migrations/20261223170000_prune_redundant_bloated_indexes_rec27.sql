-- ==============================================================================
-- Migration: 20261223170000_prune_redundant_bloated_indexes_rec27.sql
-- Purpose (Recommendation #27):
--   Drop confirmed exact duplicate, prefix-shadowed, constant-key, and bloated
--   gin_trgm_ops indexes on public.users, public.payments, public.ad_impressions,
--   and public.addsactive to reduce write amplification, WAL churn, and index
--   maintenance bloat at 500M+ scale.
--
-- Note: Intentionally NOT wrapped in BEGIN;/COMMIT; and contains NO DO block
--       so PostgreSQL executes every DROP INDEX CONCURRENTLY safely without
--       blocking concurrent reads or writes on hot tables.
--
-- Protected indexes strictly preserved (NOT dropped):
--   - All PRIMARY KEY and UNIQUE constraint indexes
--   - Rec #4:  idx_payments_transfers_reconcile_cursor
--   - Rec #5:  All public.ledger_entries indexes
--   - Rec #26: idx_addsactive_mutual_targets_gin, idx_addsactive_active_bm_msg_hot
--   - Active GIN array indexes: idx_users_mutuals_gin, idx_users_interest_gin,
--     idx_users_industry_gin
--   - Active query-path indexes on users/payments/ad_impressions/addsactive
--     (including idx_users_dormant_sweep_partial, idx_users_dormant_active_sweep,
--     idx_users_email_lower, idx_users_lower_email, idx_users_lower_username,
--     idx_users_lower_username_pattern, idx_addsactive_bid_feed_active,
--     idx_addsactive_country_exact_active, idx_addsactive_country_lower_auction,
--     idx_ad_impressions_user_ad_btree, idx_ad_impressions_ad_id_user_email_exact)
--
-- Dropped indexes and rationale (26 total):
--   public.users (11):
--     1. idx_users_lower_email_raw        — exact duplicate of idx_users_lower_email (lower(email))
--     2. idx_users_username_lower_exact   — redundant partial copy of idx_users_lower_username (lower(username))
--     3. idx_users_referred_by            — full-table (lower(referred_by)) shadowed by partial idx_users_lower_referred_by (WHERE referred_by IS NOT NULL)
--     4. idx_users_is_agent               — constant-key partial (is_agent) WHERE is_agent = true dominated by idx_users_is_agent_created_at
--     5. idx_users_country_hash           — exact left-prefix of idx_users_country_state_hash (country_hash, state_hash) WHERE country_hash IS NOT NULL
--     6. idx_users_lower_country          — unused single-column index (0 non-index refs; capacity uses idx_users_active_country_gender, feed uses idx_users_country_lower_active)
--     7. idx_users_lower_gender           — unused low-cardinality single-column index (0 non-index refs)
--     8. idx_users_username_trgm          — bloated gin_trgm_ops with 0 substring search callers (prefix covered by idx_users_lower_username_pattern)
--     9. idx_users_referral_code_trgm     — bloated gin_trgm_ops with 0 substring search callers (exact covered by idx_users_referral_code / idx_users_lower_referral_code)
--    10. idx_users_country_trgm           — bloated gin_trgm_ops on low-cardinality country column with 0 substring search callers
--    11. idx_users_state_trgm             — bloated gin_trgm_ops on users.state with 0 substring search callers
--
--   public.payments (6):
--    12. idx_payments_lower_user_email            — exact left-prefix of idx_payments_user_created_id_desc (lower(user_email), created_at DESC, id DESC)
--    13. idx_payments_user_email_created          — exact left-prefix of idx_payments_user_created_id_desc (lower(user_email), created_at DESC, id DESC)
--    14. idx_payments_user_email_created_btree    — exact left-prefix of idx_payments_user_email_created_id (user_email, created_at DESC, id DESC)
--    15. idx_payments_status_type                 — exact left-prefix of idx_payments_status_type_amount (status, type, amount)
--    16. idx_payments_withdrawal_queue            — redundant with idx_payments_withdrawal_status_created (status, created_at DESC) WHERE type = 'withdrawal' and idx_payments_withdrawals_hot_queue
--    17. idx_payments_transfers_reconcile_window  — superseded by Rec #4 idx_payments_transfers_reconcile_cursor (created_at ASC, id ASC) INCLUDE (type, amount)
--
--   public.ad_impressions (5):
--    18. idx_ad_impressions_ad_last_viewed  — exact left-prefix of idx_ad_impressions_ad_last_viewed_cover (ad_id, last_viewed_at DESC) INCLUDE (view_count)
--    19. idx_ad_impressions_ad_user         — exact left-prefix of idx_ad_impressions_ad_user_lower (ad_id, lower(user_email)) INCLUDE (view_count, today_view_count, last_viewed_at); note: 003 created it first as (ad_id, lower(user_email)), making 20261110210000's IF NOT EXISTS (lower(trim(user_email))) a no-op on chronologically migrated DBs (verify via pg_indexes before running on any non-standard DB)
--    20. idx_ad_impressions_user_ad         — exact left-prefix of idx_ad_impressions_lower_user_ad (LOWER(user_email), ad_id, last_viewed_at DESC)
--    21. idx_ad_impressions_lower_email     — exact left-prefix of idx_ad_impressions_lower_user_ad / idx_ad_impressions_lower_user_last_viewed_desc / idx_ad_impressions_lower_user_cover
--    22. idx_ad_impressions_ad_focus        — redundant HOT-blocking index superseded by idx_ad_impressions_ad_earned_desc and idx_ad_impressions_ad_focus_desc
--
--   public.addsactive (4):
--    23. idx_addsactive_country_trgm        — bloated gin_trgm_ops with 0 substring search callers (feed uses exact country.in on idx_addsactive_country_exact_active and LOWER(BTRIM(country)) on idx_addsactive_country_lower_auction)
--    24. idx_addsactive_user_email          — exact left-prefix of idx_addsactive_lower_user_created (lower(user_email), created_at DESC)
--    25. idx_addsactive_completed_at        — constant-NULL partial index (completed_at) WHERE completed_at IS NULL superseded by active partial indexes
--    26. idx_addsactive_rollover_keyset     — near-duplicate of idx_addsactive_rollover_candidates_keyset (id ASC) for active non-rollover, non-admin rows
-- ==============================================================================

-- 1. public.users
DROP INDEX CONCURRENTLY IF EXISTS public.idx_users_lower_email_raw;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_users_username_lower_exact;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_users_referred_by;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_users_is_agent;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_users_country_hash;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_users_lower_country;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_users_lower_gender;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_users_username_trgm;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_users_referral_code_trgm;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_users_country_trgm;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_users_state_trgm;

-- 2. public.payments
DROP INDEX CONCURRENTLY IF EXISTS public.idx_payments_lower_user_email;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_payments_user_email_created;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_payments_user_email_created_btree;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_payments_status_type;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_payments_withdrawal_queue;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_payments_transfers_reconcile_window;

-- 3. public.ad_impressions
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_impressions_ad_last_viewed;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_impressions_ad_user;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_impressions_user_ad;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_impressions_lower_email;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_impressions_ad_focus;

-- 4. public.addsactive
DROP INDEX CONCURRENTLY IF EXISTS public.idx_addsactive_country_trgm;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_addsactive_user_email;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_addsactive_completed_at;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_addsactive_rollover_keyset;

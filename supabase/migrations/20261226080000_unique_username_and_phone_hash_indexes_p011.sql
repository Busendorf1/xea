-- ==============================================================================
-- Migration: 20261226080000_unique_username_and_phone_hash_indexes_p011.sql
-- Purpose (P0-11):
--   Enforce database-level uniqueness on normalized usernames and phone blind
--   hashes across public.users at 500M+ scale without blocking concurrent writes:
--     1. uq_users_lower_trim_username: UNIQUE partial B-tree index on
--        lower(trim(username)) (closes case-sensitivity gap in legacy
--        `unique_username` which allowed both "Alice" and "alice").
--     2. uq_users_phone_hash: UNIQUE partial B-tree index on phone_hash
--        (replaces non-unique `idx_users_phone_hash` for race-safe phone
--        uniqueness alongside app-level getPhoneBlindHashCandidates checks).
--
-- Verified live production DB state prior to creation:
--   - Existing indexes on public.users:
--       * unique_username (UNIQUE on (username) — case-sensitive)
--       * idx_users_lower_username (non-unique on (lower(username)))
--       * idx_users_lower_username_pattern (lower(username) text_pattern_ops)
--       * idx_users_phone_hash (non-unique on (phone_hash))
--   - Live duplicate check returned 0 rows for both lower(trim(username)) and
--     phone_hash.
--
-- IMPORTANT EXECUTION NOTES:
--   - This file is intentionally non-transactional (no transaction block and no
--     procedural block) so PostgreSQL executes CREATE UNIQUE INDEX CONCURRENTLY
--     without blocking reads/writes on public.users.
--   - In the Supabase SQL Editor, execute ONE statement at a time if the editor
--     wraps multi-statement submissions in an implicit transaction.
--   - Do NOT drop legacy `unique_username` or `idx_users_phone_hash` until you
--     verify both new indexes are valid (`indisvalid = true`):
--       SELECT indexrelid::regclass AS index_name, indisvalid, indisready
--       FROM pg_index
--       WHERE indexrelid IN (
--         to_regclass('public.uq_users_lower_trim_username'),
--         to_regclass('public.uq_users_phone_hash')
--       );
--   - Optional zero-downtime cleanup AFTER verifying indisvalid = true:
--       DROP INDEX CONCURRENTLY IF EXISTS public.unique_username;
--       DROP INDEX CONCURRENTLY IF EXISTS public.idx_users_lower_username;
--       DROP INDEX CONCURRENTLY IF EXISTS public.idx_users_phone_hash;
-- ==============================================================================

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_users_lower_trim_username
  ON public.users (lower(trim(username)))
  WHERE username IS NOT NULL AND trim(username) <> '';

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_users_phone_hash
  ON public.users (phone_hash)
  WHERE phone_hash IS NOT NULL
    AND trim(phone_hash) <> ''
    AND phone_hash NOT LIKE 'PLACEHOLDER%';

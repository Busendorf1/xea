# Database Migrations

SQL migrations for the Paayh PostgreSQL database managed via Supabase CLI.

## Naming & Ordering

- Legacy bootstrap migrations (`001_*` – `015_*`) represent the initial schema setup.
- All ongoing schema changes use strictly unique UTC timestamped filenames:

  ```text
  YYYYMMDDHHMMSS_short_description.sql
  ```

- Historical pre-consolidation files live in `./archive/`.

## Known Legacy Duplicate Prefixes (Do Not Rename)

The following three prefixes already exist in production migration history and are intentionally preserved as-is so deployed `schema_migrations` records are never broken. When bootstrapping a fresh DR database, reconcile applied order explicitly or verify idempotency across each pair:

| Prefix | Files | Resolution Note |
| --- | --- | --- |
| `003` | `003_admin_scale_and_audit.sql`, `003_atomic_earn_and_webhook_protection.sql` | Legacy bootstrap pair; preserve filenames to match historical deploys. |
| `008` | `008_feed_targeting_and_performance.sql`, `008_sync_transfers_to_payments_statement.sql` | Legacy bootstrap pair; preserve filenames to match historical deploys. |
| `20261220020000` | `20261220020000_hash_user_location.sql`, `20261220020000_withdrawal_security_gate_and_caps.sql` | Disjoint tables/RPCs; preserve filenames if already applied in prod. For fresh DR replays, apply sequentially via `psql` or assign unique timestamps before first push to a clean environment. |

All migrations added from `20261221010000` onward MUST use strictly unique `YYYYMMDDHHMMSS_` prefixes (enforced in CI).

## Authoring Guidelines

1. **Idempotency**: Use `IF NOT EXISTS`, `CREATE OR REPLACE FUNCTION`, and guarded `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` statements where appropriate.
2. **Row-Level Security & `SECURITY DEFINER` Hygiene**: Enable RLS on every newly created public table and restrict access cleanly (`service_role` only unless intentionally public). Every `SECURITY DEFINER` function MUST pin `SET search_path = pg_catalog, public` (or `pg_catalog, public, extensions`) and execute `REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon, authenticated; GRANT EXECUTE ... TO service_role;`.
3. **500M+ Scale Readiness**:
   - Place `CREATE INDEX CONCURRENTLY IF NOT EXISTS` statements in standalone non-transactional migration files (no `BEGIN;` / `COMMIT;` or `DO $$` wrappers).
   - Add new `CHECK` / `FOREIGN KEY` constraints on large existing tables using `NOT VALID` followed by `VALIDATE CONSTRAINT`.
   - Set `SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '10s';` and use 64-bit `hashtextextended(..., 0)` advisory locks on hot financial RPCs.
   - Avoid SQL `ILIKE` and hardcoded personal email addresses inside RPCs; use normalized exact equality, prefix ranges, GIN indexes, and database role/flag columns.
4. **No Secrets or PII in Docs**: Never document cryptographic salts, hashing key formats, or internal Redis keys in migration documentation.

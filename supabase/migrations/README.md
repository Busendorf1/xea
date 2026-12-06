# Database Migrations

SQL migrations for the Paayh PostgreSQL database managed via Supabase CLI.

## Naming & Ordering

- Legacy bootstrap migrations (`001_*` – `015_*`) represent the initial schema setup.
- All ongoing schema changes use UTC timestamped filenames:

  ```text
  YYYYMMDDHHMMSS_short_description.sql
  ```

- Historical pre-consolidation files live in `./archive/`.

## Authoring Guidelines

1. **Idempotency**: Use `IF NOT EXISTS`, `CREATE OR REPLACE FUNCTION`, and guarded `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` statements where appropriate.
2. **Row-Level Security**: Enable RLS on every newly created public table and restrict access cleanly (for example, `service_role` only or explicit authenticated policies as required).
3. **500M+ Scale Readiness**: Add targeted B-tree/composite indexes for all user-facing and advertiser-facing filters; avoid unindexed full-table scans or inline loops on hot paths.
4. **No Secrets or PII in Docs**: Never document cryptographic salts, hashing key formats, or internal Redis keys in migration documentation.

# Recommendation #30 — `TEXT email` → `UUID user_id` Zero-Downtime Migration Runbook

> **Migration Status Banner**
> - **Phase 1 (Additive schema, triggers, temp backfill indexes):** Live (`20261223210000`, `20261223220000`).
> - **Phase 2 (Online backfill & audit):** Live — 5/7 hot tables at `0` nulls / `0` mismatches; `ad_bookmarks` (1 null/orphan) and `ad_impressions` (1 null/orphan) await reconciliation.
> - **Phase 3.1–3.3 (Resolvers, permanent query indexes, Web & Edge dual-write/read cutover):** Complete locally — deploy [`20261225010000_phase3_user_id_query_indexes.sql`](../migrations/20261225010000_phase3_user_id_query_indexes.sql) + Phase 3 app code before enforcing Phase 4 `NOT NULL`.
> - **Phase 4 (Safe orphan-aware constraints & temp index cleanup):** Ready locally — [`20261225030000_phase4_user_id_constraints_safe.sql`](../migrations/20261225030000_phase4_user_id_constraints_safe.sql) (skips tables with NULL/orphan rows cleanly via `RAISE NOTICE`; re-run after orphan cleanup) and [`20261225040000_phase4_drop_temp_backfill_indexes.sql`](../migrations/20261225040000_phase4_drop_temp_backfill_indexes.sql) (run only after `20261225010000` is live & audit shows 0 unexpected nulls). *(Prefix note: `20261225020000` is occupied by Rec #3 `fix_archive_completed_ad_dynamic_cols_rec3.sql`.)*
> - **Do NOT drop any `TEXT user_email` column** until 30–90 days after Phase 3 deploys cleanly with zero `user_email` query usage.

This runbook governs the phased, non-destructive migration from `TEXT user_email` keys/joins to `UUID user_id` (matching `public.users.id`) across XEA's hot PostgreSQL tables.

> **Safety Contract**
> - Phase 1 is **strictly additive**: zero column drops, zero renames, zero `NOT NULL` table rewrites, zero blocking foreign key locks, and zero changes to existing Web, Edge Function, or Mobile queries.
> - Dual-write triggers attach `BEFORE INSERT OR UPDATE OF user_email` only, preserving **100% of Rec #26 HOT update eligibility** on high-churn counter/status columns (`impression_count`, `view_count`, `last_viewed_at`, `hit_count`, `click_count`, `read`).
> - Financial tables (`payments`, `ledger_entries`) retain full auditability throughout every phase.

---

## Table-by-Table Inventory

| Table | Role | Existing Key / Email Column | Existing `user_id`? | Primary Key / Unique Key | Backfill Cursor Format | Notes & Phase Scope |
|---|---|---|---|---|---|---|
| `public.ad_impressions` | Hot OLTP + analytics | `user_email TEXT NOT NULL` | No | `id BIGSERIAL` (`UNIQUE (user_email, ad_id)` or `(ad_id, user_email)`) | JSON `{"e":"<email>","a":"<ad_id>"}` | **Phase 1–4 target.** Future `HASH (user_id)` re-partitioning in `monthly_partition_cutover.sql` after Phase 3/4. |
| `public.payments` | Hot financial (incl. withdrawals) | `user_email TEXT NOT NULL` | No | `id UUID PRIMARY KEY` | Raw UUID string | **Phase 1–4 target.** Also holds `type = 'withdrawal'` rows (no standalone `withdrawals` table). |
| `public.addsactive` | Hot active ads | `user_email TEXT` (also legacy `email TEXT`) | **Yes** (`UUID`, nullable in `clean-backup.sql`) | `id UUID PRIMARY KEY` | Raw UUID string | **Phase 1–4 target.** Check legacy `email IS NOT NULL AND user_email IS NULL` rows in Phase 0. |
| `public.ad_bookmarks` | Hot bookmarks | `user_email TEXT NOT NULL` | No | `id UUID PRIMARY KEY`, `UNIQUE (user_email, ad_id)` | Raw UUID string | **Phase 1–4 target.** |
| `public.ad_cta_clicks` | Hot CTA analytics | `user_email TEXT NOT NULL` (non-nullable; no anonymous rows) | No | `id BIGSERIAL PRIMARY KEY`, `UNIQUE (ad_id, user_email, click_type)` | Raw BIGINT string | **Phase 1–4 target.** `record_ad_cta_click_atomic` ignores empty emails. |
| `public.ad_8h_engagement_windows` | Hot quota/dedup | `user_email TEXT NOT NULL` | No | Composite PK `(user_email, ad_id, channel)` (no `id` column) | JSON `{"e":"<email>","a":"<ad_id>","c":"<channel>"}` | **Phase 1–4 target.** Ephemeral (48h normal / 95d `bm:%` dedup). |
| `public.notifications` | Hot inbox | `user_email TEXT NOT NULL` | No | `id UUID PRIMARY KEY` | Raw UUID string | **Phase 1–4 target.** |
| `public.ledger_entries` | Immutable double-entry ledger | `sender_email TEXT`, `recipient_email TEXT` | Already has `account_id UUID`, `counterparty_account_id UUID` | `id UUID PRIMARY KEY`, `UNIQUE (reference)` | N/A (immutable) | **Out of Phase 1.** Reconciled in Rec #5 (`20261223100000`). Protected by `trg_ledger_entries_immutable` — never backfill via `UPDATE`. (`ledger_accounts` already has `user_id UUID NULL`.) |
| `public.withdrawals` | N/A | N/A | N/A | N/A | N/A | **Does not exist** as a standalone table in migrations. Withdrawals are stored in `public.payments` with `type = 'withdrawal'` and summarized in `public.users.withdrawal`. |
| `public.completed_ads` / `public.addscompleted` | Cold archived ads | `user_email TEXT` | **Yes** (`LIKE public.addsactive`) | `id UUID` | Optional post-Phase 2 | Inherits nullable `user_id UUID` from `addsactive`. Backfill offline if needed for historical advertiser reports. |
| `public.newsactive` / `public.news` | Highlights | `user_email TEXT` | **Yes** (`clean-backup.sql`) | `id UUID PRIMARY KEY` | Optional post-Phase 2 | Lower write volume; follow same dual-write pattern when ready. |
| `public.affiliate_yield_shards` | 64-way yield shards (Rec #28) | `affiliate_email TEXT NOT NULL` | No | PK `(affiliate_email, shard_id)` | Future Phase 3/4 | Currently keyed by `affiliate_email TEXT`. Requires updating `credit_affiliate_platform_share_atomic` & flush RPCs before changing PK. |
| ClickHouse (`ad_impressions_v2`, `ad_cta_clicks`, `payments_archive`) | Cold analytics & 7-yr AML archive | `user_hash String` (never raw email) | Anonymized hash | `ORDER BY` leads with `user_hash` / `event_date` | N/A | See `scripts/clickhouse/001_analytics_and_archive_schema.sql`. Never break `user_hash` continuity for 7-yr AML lookups — dual-tag or document hash version if changing derivation. |

### Auth Resolution State (Verified)
- **Web (`lib/auth/bearerAndAdminVerifier.ts`)**: `resolveAuthenticatedEmailCore(...)` verifies Auth0 RS256 JWTs / opaque tokens / cookies and returns normalized lowercase `email` only.
- **Supabase Edge (`supabase/functions/_shared/auth.ts`)**: `getVerifiedUserEmail(...)` verifies Auth0 RS256 JWTs / opaque tokens and returns normalized lowercase `email` only.
- Neither layer resolves or caches `public.users.id` UUID yet. **Do not** cut over read paths until Phase 3 adds cached `email -> user_id` resolution (with Auth0/Redis L2 caching) safely.

---

## Phase 0 — Live Schema Preflight (Read-Only)

Run these checks on the live primary (or read replica for counts) **before** deploying Phase 1:

```sql
-- 1. Verify public.users.id is UUID and email is TEXT
SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS col_type, a.attnotnull
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname = 'users'
  AND a.attname IN ('id', 'email')
  AND a.attnum > 0
  AND NOT a.attisdropped;

-- Expected: id | uuid | true, email | text | true

-- 2. Verify case-insensitive email index & uniqueness (MUST be UNIQUE before Phase 2!)
SELECT indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename = 'users'
  AND indexdef ILIKE '%email%';

-- Confirm zero duplicate LOWER(email) rows:
SELECT LOWER(email) AS clean_email, COUNT(*) AS cnt
FROM public.users
WHERE email IS NOT NULL AND email <> ''
GROUP BY LOWER(email)
HAVING COUNT(*) > 1
LIMIT 20;

-- Confirm canonical lowercase email index exists on (lower(email)) (NOT only lower(trim(email)))
-- and note: idx_users_email_lower_btree & idx_users_email_exact were dropped in 20261213140000,
-- and idx_users_lower_email_raw was dropped in 20261223170000.
-- Our trigger/backfill/audit SQL explicitly includes `u.email IS NOT NULL AND u.email <> ''`
-- so PostgreSQL can prove and use partial `idx_users_lower_email` (WHERE email IS NOT NULL AND email != '').

-- 2b. Verify any pre-existing user_id column on the 7 hot tables (e.g. addsactive.user_id) is UUID
SELECT c.relname AS table_name, a.attname, format_type(a.atttypid, a.atttypmod) AS col_type, a.attnotnull
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN (
    'ad_impressions', 'payments', 'addsactive', 'ad_bookmarks',
    'ad_cta_clicks', 'ad_8h_engagement_windows', 'notifications'
  )
  AND a.attname IN ('user_id', 'user_email')
  AND a.attnum > 0
  AND NOT a.attisdropped
ORDER BY c.relname, a.attname;

-- 3. Check exact columns/PKs/dead-tuple baseline on the 7 hot tables
SELECT
  c.relname AS table_name,
  pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size,
  GREATEST(c.reltuples::bigint, 0) AS est_rows,
  s.n_dead_tup,
  s.last_autovacuum
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
WHERE n.nspname = 'public'
  AND c.relname IN (
    'ad_impressions',
    'payments',
    'addsactive',
    'ad_bookmarks',
    'ad_cta_clicks',
    'ad_8h_engagement_windows',
    'notifications'
  )
ORDER BY pg_total_relation_size(c.oid) DESC;

-- 4. Inspect legacy addsactive rows where email IS NOT NULL but user_email IS NULL
SELECT COUNT(*) AS legacy_email_only_rows
FROM public.addsactive
WHERE email IS NOT NULL AND user_email IS NULL;
```

Inspect `\d+ public.ad_impressions` to confirm whether `ad_impressions` currently uses `id BIGSERIAL PRIMARY KEY` or `(user_email, ad_id)` PRIMARY KEY, and verify `ad_id` is non-null.

---

## Phase 1 — Deploy Additive Schema, Dual-Write Triggers & Backfill Indexes

Apply in order (CI/CD or `supabase db push`):

1. `supabase/migrations/20261223210000_user_id_uuid_dual_write_phase1_rec30.sql`
   - Adds nullable `user_id UUID` (metadata-only instant DDL; no-op on `addsactive` if already present).
   - Creates `public.sync_row_user_id_from_email()` (`SECURITY DEFINER`, `SET search_path = public, pg_temp`, `SET lock_timeout = '2s'`, `service_role` only).
   - Attaches `trg_sync_user_id_from_email` strictly `BEFORE INSERT OR UPDATE OF user_email` on all 7 hot tables.
   - Creates `public.backfill_hot_table_user_ids_batch(p_table_name, p_batch_size, p_max_batches, p_last_cursor)`.
   - Creates `public.audit_user_id_backfill_status()`.
2. `supabase/migrations/20261223220000_user_id_uuid_backfill_indexes_rec30.sql`
   - Non-transactional (`CREATE INDEX CONCURRENTLY IF NOT EXISTS`) minimal partial indexes strictly `WHERE user_id IS NULL AND user_email IS NOT NULL` (plus `AND ad_id IS NOT NULL` on `ad_impressions`).

### Post-Deploy Smoke Check (Phase 1)
```sql
-- Verify all 7 triggers exist and fire ONLY on INSERT or UPDATE OF user_email
SELECT event_object_table, trigger_name, action_timing, event_manipulation
FROM information_schema.triggers
WHERE trigger_schema = 'public'
  AND trigger_name = 'trg_sync_user_id_from_email'
ORDER BY event_object_table, event_manipulation;

-- Confirm zero invalid concurrent indexes
SELECT indexrelid::regclass AS index_name, indisvalid
FROM pg_index
WHERE NOT indisvalid
  AND indexrelid::regclass::text LIKE '%user_id_null_backfill%';
```

Also verify via `pg_stat_user_tables` after normal traffic that `n_tup_hot_upd` ratio on `addsactive` and `ad_impressions` remains unchanged.

> **Note on `INSERT ... ON CONFLICT DO UPDATE`**: Standalone `UPDATE` statements on non-`user_email` columns (counters, timestamps, flags) completely bypass `trg_sync_user_id_from_email` and remain 100% HOT-eligible. On `INSERT ... ON CONFLICT DO UPDATE`, PostgreSQL still invokes `BEFORE INSERT` on the speculative tuple before detecting a conflict (an O(1) `idx_users_lower_email` probe), then executes the `DO UPDATE` clause without firing `BEFORE UPDATE OF user_email`.

---

## Phase 2 — Online Batched Backfill & Orphan Reconciliation

Run `backfill_hot_table_user_ids_batch(...)` sequentially **one table at a time** (smallest → largest: `addsactive`, `ad_bookmarks`, `ad_8h_engagement_windows`, `ad_cta_clicks`, `notifications`, `payments`, `ad_impressions`) from an operator worker script using `service_role`:

```sql
-- Initial call
SELECT public.backfill_hot_table_user_ids_batch('payments', 2000, 10, NULL);

-- Subsequent call (pass `next_cursor` returned by previous response)
SELECT public.backfill_hot_table_user_ids_batch(
  'payments',
  2000,
  10,
  '<next_cursor_from_previous_call>'
);
```

### Operational Throttling Rules
- Pause `200ms–1000ms` between calls if replica lag > 1s, primary CPU > 70%, or `n_dead_tup` exceeds 20% of table rows.
- Because the backfill updates **only `user_id`** (not `user_email`), `trg_sync_user_id_from_email` does **not** fire during backfill.
- Each batch uses `WITH batch AS MATERIALIZED (... FOR UPDATE OF t SKIP LOCKED)` and advances `next_cursor` from the scanned `batch` CTE (not `upd`), so orphan/deleted emails and blank/whitespace `user_email` rows are **skipped cleanly** with zero infinite loops.
- **Confirmation sweep for `SKIP LOCKED`**: Because `SKIP LOCKED` may skip rows held by concurrent transactions in a forward pass, always run a follow-up sweep from `p_last_cursor = NULL` after `has_more = false` whenever `remaining_resolvable_hint > 0` until a full pass yields `updated = 0` (and confirm via `audit_user_id_backfill_status()`).
- Monitor autovacuum progress and bloat:
  ```sql
  SELECT relname, n_live_tup, n_dead_tup, n_mod_since_analyze, last_autovacuum
  FROM pg_stat_user_tables
  WHERE schemaname = 'public'
    AND relname IN (
      'ad_impressions', 'payments', 'addsactive', 'ad_bookmarks',
      'ad_cta_clicks', 'ad_8h_engagement_windows', 'notifications'
    )
  ORDER BY n_dead_tup DESC;
  ```

### Audit & Parity Verification
Run on a **read replica** (or off-peak window for 50M+ row tables due to `statement_timeout = '30s'`):
```sql
SELECT jsonb_pretty(public.audit_user_id_backfill_status());
```
Expected targets before Phase 3:
- `mismatch_rows = 0` on every table.
- `null_user_id_rows = orphan_email_rows` (i.e., 100% of resolvable rows populated).

For tables > 50M rows where `audit_user_id_backfill_status()` approaches 30s, run targeted replica checks bounded by `id` / `created_at` ranges.

### Handling Orphan / Deleted Emails
Rows where `user_id IS NULL AND user_email IS NOT NULL` after backfill typically fall into three buckets:
1. **Deactivated/deleted accounts**: cross-check `public.deactivated_users` (tombstone table). Decide whether to keep `user_id NULL` for historical anonymity (preferred under NDPA/GDPR) or assign a dedicated deterministic sentinel UUID row in an internal system table.
2. **Platform/system rows** (e.g., `platform@paayh.com`): provision a non-login system account row or allowlist `system` UUID in Phase 4 `CHECK` constraint (`user_id IS NOT NULL OR user_email = 'platform@paayh.com'`).
3. **Legacy `addsactive` rows** where `email IS NOT NULL AND user_email IS NULL`: backfill `user_email` / `user_id` explicitly after confirming owner identity.

---

## Phase 3 — Dual-Read & Dual-Write Application Cutover

Do **not** begin Phase 3 until Phase 2 reports `mismatch_rows = 0` and 100% resolvable coverage.

1. **Identity resolution layer (Web, Edge, Mobile)**:
   - Extend `lib/auth/bearerAndAdminVerifier.ts` and `supabase/functions/_shared/auth.ts` to attach `userId: string` alongside `email: string` (cached in Redis L2 `auth:user_id:<email>` + bounded L1 LRU).
   - Keep `email` populated on all Auth/Redis keys until all active mobile app versions (`xea-mobile`) support `user_id` — **never invalidate or rename live Redis keys mid-flight**.
2. **Write paths (explicit dual-write)**:
   - Update INSERT/RPC call sites (`claim_ad_earning_atomic`, `record_ad_impression`, `record_ad_cta_click_atomic`, `consume_ad_8h_window_quota`, `toggle_ad_bookmark_atomic`, payments/notifications writers) to pass `p_user_id` alongside `p_user_email`.
   - Note: `trg_sync_user_id_from_email` automatically trusts a caller-supplied non-null `user_id` with zero extra `public.users` lookup.
3. **New `user_id` query indexes (`CONCURRENTLY`)**:
   - Create final query-path indexes on `user_id` (replacing `LOWER(user_email)` reads once cut over), e.g.:
     - `idx_ad_impressions_user_id_ad_id`
     - `idx_payments_user_id_created_id_desc`
     - `idx_notifications_user_id_created_id_desc`
     - `idx_ad_bookmarks_user_id_created`
     - `idx_ad_cta_clicks_user_id_last`
     - `idx_ad_8h_windows_user_id_ad_channel`
     - `idx_addsactive_user_id_created`
4. **Read paths & RPC cutover**:
   - Gradually switch `get_user_feed`, statement queries, notifications, bookmarks, and analytics behind feature flags from `LOWER(user_email) = ...` to `user_id = ...`.
   - Keep shadow comparison metrics verifying identical row counts/sums before removing the fallback flag.
5. **`ad_impressions` `HASH (user_id)` re-partitioning handoff (Rec #29 → Rec #30)**:
   - Coordinate with `supabase/maintenance/monthly_partition_cutover.sql` Section F.
   - Partition `public.ad_impressions_p` by **`HASH (user_id)`** (64 shards) **instead of** `HASH (user_email)` **only after** `ad_impressions.user_id` is 100% populated, `NOT NULL` (Phase 4), and `UNIQUE (user_id, ad_id)` is live.
   - **Never** partition `ad_impressions` by mutable `last_viewed_at`.
6. **Follow-on tables**:
   - Plan equivalent dual-write cutover for `public.affiliate_yield_shards` (Rec #28) once `claim_ad_earning_atomic` callers carry `user_id`.

---

## Phase 4 — Constraint Hardening & Cleanup (Zero Long `ACCESS EXCLUSIVE` Locks)

Execute **only after** Phase 3 traffic is 100% on `user_id` and orphans are resolved/policy-exempted:

```sql
-- 1. Enforce NOT NULL safely WITHOUT a blocking table rewrite/scan lock!
--    Use CHECK ... NOT VALID (instant metadata lock) -> VALIDATE CONSTRAINT (SHARE UPDATE EXCLUSIVE — allows reads & writes!).
ALTER TABLE public.payments
  ADD CONSTRAINT chk_payments_user_id_not_null
  CHECK (user_id IS NOT NULL) NOT VALID;

ALTER TABLE public.payments
  VALIDATE CONSTRAINT chk_payments_user_id_not_null;

-- (Postgres 12+: once VALIDATE succeeds, `SET NOT NULL` skips the full table scan
--  in a sub-millisecond metadata-only lock when the validated CHECK exists!
--  Always guard with a short lock_timeout.)
BEGIN;
  SET LOCAL lock_timeout = '2s';
  ALTER TABLE public.payments ALTER COLUMN user_id SET NOT NULL;
  ALTER TABLE public.payments DROP CONSTRAINT chk_payments_user_id_not_null;
COMMIT;

-- 2. Add Foreign Key safely with NOT VALID -> VALIDATE CONSTRAINT
--    (Only where orphan/deleted users do NOT need hard-delete cascade surprises;
--     consider ON DELETE SET NULL or keeping soft-deactivation tombstones!)
ALTER TABLE public.payments
  ADD CONSTRAINT fk_payments_user_id
  FOREIGN KEY (user_id) REFERENCES public.users(id)
  NOT VALID;

ALTER TABLE public.payments
  VALIDATE CONSTRAINT fk_payments_user_id;

-- 3. Drop temporary Phase 1 partial backfill indexes CONCURRENTLY
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_impressions_user_id_null_backfill;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_payments_user_id_null_backfill;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_addsactive_user_id_null_backfill;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_bookmarks_user_id_null_backfill;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_cta_clicks_user_id_null_backfill;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_8h_windows_user_id_null_backfill;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_notifications_user_id_null_backfill;
```

4. **Long-tail deprecation of `TEXT user_email` joins & columns**:
   - After 30–90 days of zero queries referencing `user_email` (verify via `pg_stat_statements`), drop redundant `LOWER(user_email)` indexes `CONCURRENTLY` first.
   - Keep `user_email` on `payments` / audit tables if required for AML snapshots, or remove only in a separate explicitly approved deprecation migration.
   - Remove `trg_sync_user_id_from_email` only after all writers supply `user_id` directly.

---

## Rollback & Safety Matrix

| Phase | Failure Scenario | Immediate Rollback Action | Data Loss / Lock Risk |
|---|---|---|---|
| **Phase 1** (`20261223210000` + `20261223220000`) | Trigger latency or unexpected issue on inserts | `DROP TRIGGER IF EXISTS trg_sync_user_id_from_email ON public.<table>;` (repeat for affected tables). Leave nullable `user_id` column in place. | **Zero** data loss; sub-ms metadata lock. |
| **Phase 1** (Concurrent index failure) | `CREATE INDEX CONCURRENTLY` leaves an `indisvalid = false` index | `DROP INDEX CONCURRENTLY IF EXISTS public.<invalid_index_name>;` then re-run `20261223220000`. | **Zero** downtime or table lock. |
| **Phase 2** (Online backfill) | Elevated replication lag, CPU spike, or dead-tuple bloat | Stop the operator backfill loop immediately (last `next_cursor` is safe to resume later). Run `VACUUM (ANALYZE)` if needed. | **Zero** corruption; rows remain readable via `user_email`. |
| **Phase 3** (Dual-read / dual-write) | Query mismatch, missing `user_id` on edge writer, or latency regression | Flip read feature flag back to `user_email` path immediately. Keep `trg_sync_user_id_from_email` active so dual-write stays warm. | **Zero** data loss; instant flag toggle. |
| **Phase 4** (`NOT VALID` / `VALIDATE`) | `VALIDATE CONSTRAINT` finds unexpected NULL or orphan row | `ALTER TABLE public.<table> DROP CONSTRAINT chk_.../fk_...;` — fix remaining rows via backfill/orphan policy and re-add `NOT VALID`. | **Zero** write blocking (`NOT VALID` / `VALIDATE` do not hold long `ACCESS EXCLUSIVE`). |
| **Phase 4** (`ad_impressions` `HASH (user_id)` swap) | Post-swap regression | Swap `ad_impressions` ↔ `ad_impressions_legacy` inside short `BEGIN; SET LOCAL lock_timeout = '3s'; ... COMMIT;` (see `monthly_partition_cutover.sql`). | Minimal (seconds-level cutover delta). |

import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const MIG_PHASE3_INDEXES = "supabase/migrations/20261225010000_phase3_user_id_query_indexes.sql";
const MIG_PHASE4_CONSTRAINTS =
  "supabase/migrations/20261225030000_phase4_user_id_constraints_safe.sql";
const MIG_PHASE4_DROP_TEMP_INDEXES =
  "supabase/migrations/20261225040000_phase4_drop_temp_backfill_indexes.sql";
const RUNBOOK = "supabase/maintenance/user_id_uuid_migration_runbook.md";

const HOT_TABLES = [
  "payments",
  "addsactive",
  "notifications",
  "ad_cta_clicks",
  "ad_8h_engagement_windows",
  "ad_bookmarks",
  "ad_impressions",
] as const;

const TEMP_BACKFILL_INDEXES = [
  "idx_ad_impressions_user_id_null_backfill",
  "idx_payments_user_id_null_backfill",
  "idx_addsactive_user_id_null_backfill",
  "idx_ad_bookmarks_user_id_null_backfill",
  "idx_ad_cta_clicks_user_id_null_backfill",
  "idx_ad_8h_windows_user_id_null_backfill",
  "idx_notifications_user_id_null_backfill",
] as const;

const PERMANENT_PHASE3_INDEXES = [
  "idx_ad_impressions_user_id_ad_id",
  "idx_ad_impressions_user_id_last_viewed_desc",
  "idx_payments_user_id_created_id_desc",
  "idx_notifications_user_id_created_id_desc",
  "idx_ad_bookmarks_user_id_created",
  "idx_ad_cta_clicks_user_id_last",
  "idx_ad_8h_windows_user_id_ad_channel",
  "idx_addsactive_user_id_created",
] as const;

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

describe("Recommendation #30 Phase 4: Safe orphan-aware constraints & temp index cleanup", () => {
  it("20261225030000 uses zero-downtime NOT VALID -> VALIDATE -> metadata-only SET NOT NULL without destructive DDL", () => {
    const raw = readRepo(MIG_PHASE4_CONSTRAINTS);
    const stripped = stripSqlComments(raw);

    // Zero destructive column drops, table drops, truncates, or ILIKE
    expect(stripped).not.toMatch(/\bDROP\s+COLUMN\b/i);
    expect(stripped).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(stripped).not.toMatch(/\bTRUNCATE\b/i);
    expect(stripped).not.toMatch(/\bRENAME\s+COLUMN\b/i);
    expect(stripped).not.toMatch(/\bILIKE\b/i);

    // Zero CREATE/DROP INDEX CONCURRENTLY inside DO $$ / transaction
    expect(stripped).not.toMatch(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i);
    expect(stripped).not.toMatch(/\bCONCURRENTLY\b/i);

    // Safe timeouts applied to every separate transaction block (5 phases: A1, A2, B1, B2, C)
    const beginCount = (stripped.match(/^\s*BEGIN\s*;/gim) || []).length;
    const commitCount = (stripped.match(/^\s*COMMIT\s*;/gim) || []).length;
    const lockTimeoutCount = (stripped.match(/SET LOCAL lock_timeout = '2s';/g) || []).length;
    const stmtTimeoutCount = (stripped.match(/SET LOCAL statement_timeout = '30s';/g) || []).length;
    expect(beginCount).toBe(5);
    expect(commitCount).toBe(5);
    expect(lockTimeoutCount).toBe(5);
    expect(stmtTimeoutCount).toBe(5);

    // 3-step NOT NULL hardening pattern
    expect(stripped).toContain("CHECK (user_id IS NOT NULL) NOT VALID");
    expect(stripped).toContain("ALTER TABLE public.%I VALIDATE CONSTRAINT %I");
    expect(stripped).toContain("ALTER TABLE public.%I ALTER COLUMN user_id SET NOT NULL");
    expect(stripped).toContain("ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I");

    // Foreign key uses ON DELETE NO ACTION NOT VALID (never ON DELETE SET NULL)
    expect(stripped).toContain(
      "FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE NO ACTION NOT VALID"
    );
    expect(stripped).not.toMatch(/\bON\s+DELETE\s+SET\s+NULL\b/i);
    expect(stripped).not.toMatch(/\bON\s+DELETE\s+CASCADE\b/i);

    // Lock-safety ordering: ADD CHECK -> COMMIT -> VALIDATE CHECK -> COMMIT ->
    // ADD FK -> COMMIT -> VALIDATE FK -> COMMIT -> SET NOT NULL + DROP CONSTRAINT -> COMMIT
    const addCheckIdx = stripped.indexOf("CHECK (user_id IS NOT NULL) NOT VALID");
    const firstCommitIdx = stripped.indexOf("COMMIT;", addCheckIdx);
    const validateCheckIdx = stripped.indexOf("VALIDATE CONSTRAINT %I", firstCommitIdx);
    const secondCommitIdx = stripped.indexOf("COMMIT;", validateCheckIdx);
    const addFkIdx = stripped.indexOf(
      "FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE NO ACTION NOT VALID"
    );
    const thirdCommitIdx = stripped.indexOf("COMMIT;", addFkIdx);
    const validateFkIdx = stripped.indexOf("VALIDATE CONSTRAINT %I", thirdCommitIdx);
    const fourthCommitIdx = stripped.indexOf("COMMIT;", validateFkIdx);
    const setNotNullIdx = stripped.indexOf("ALTER COLUMN user_id SET NOT NULL");
    const dropTempCheckIdx = stripped.indexOf("DROP CONSTRAINT IF EXISTS");
    expect(addCheckIdx).toBeGreaterThan(-1);
    expect(firstCommitIdx).toBeGreaterThan(addCheckIdx);
    expect(validateCheckIdx).toBeGreaterThan(firstCommitIdx);
    expect(secondCommitIdx).toBeGreaterThan(validateCheckIdx);
    expect(addFkIdx).toBeGreaterThan(secondCommitIdx);
    expect(thirdCommitIdx).toBeGreaterThan(addFkIdx);
    expect(validateFkIdx).toBeGreaterThan(thirdCommitIdx);
    expect(fourthCommitIdx).toBeGreaterThan(validateFkIdx);
    expect(setNotNullIdx).toBeGreaterThan(fourthCommitIdx);
    expect(dropTempCheckIdx).toBeGreaterThan(setNotNullIdx);

    // Pre-check scans complete BEFORE ADD CONSTRAINT loops acquire ACCESS EXCLUSIVE / SHARE ROW EXCLUSIVE
    expect(stripped).toContain("v_clean_tables TEXT[] := ARRAY[]::TEXT[];");
    expect(stripped).toContain("v_fk_tables TEXT[] := ARRAY[]::TEXT[];");
    const nullCheckIdx = stripped.indexOf("SELECT EXISTS (SELECT 1 FROM public.%I WHERE user_id IS NULL)");
    expect(nullCheckIdx).toBeGreaterThan(-1);
    expect(nullCheckIdx).toBeLessThan(addCheckIdx);
    const orphanCheckIdx = stripped.indexOf("SELECT 1 FROM public.users u WHERE u.id = t.user_id");
    expect(orphanCheckIdx).toBeGreaterThan(-1);
    expect(orphanCheckIdx).toBeLessThan(addFkIdx);

    // Documents Phase 3 prereq, accurate PG lock levels, soft-deactivation rationale, and keeping user_email
    expect(raw).toContain("deactivated_users");
    expect(raw).toContain("Deploy ALL Phase 3 Web + Edge code BEFORE");
    expect(raw).toContain("Do NOT drop any `TEXT user_email` column");
    expect(raw).toContain("brief `ACCESS EXCLUSIVE`");
    expect(raw).toContain("brief `SHARE ROW EXCLUSIVE`");
  });

  it("20261225030000 is 100% idempotent, orphan-safe with RAISE NOTICE, and covers all 7 hot tables", () => {
    const stripped = stripSqlComments(readRepo(MIG_PHASE4_CONSTRAINTS));

    // Covers all 7 hot tables in every phase (A1, A2, B1, B2, C)
    for (const tbl of HOT_TABLES) {
      const occurrences = stripped.split(`'${tbl}'`).length - 1;
      expect(occurrences, `Table ${tbl} should appear in Phases A1, A2, B1, B2, and C`).toBe(5);
    }

    // Guards against missing table, missing column, already NOT NULL, and existing pg_constraint rows (contype + def)
    expect(stripped).toContain("to_regclass('public.' || v_tbl)");
    expect(stripped).toContain("to_regclass('public.users') IS NULL");
    expect(stripped).toContain("FROM pg_attribute a");
    expect(stripped).toContain("a.attname = 'user_id'");
    expect(stripped).toContain("a.attnotnull");
    expect(stripped).toContain("FROM pg_constraint c");
    expect(stripped).toContain("c.convalidated");
    expect(stripped).toContain("v_con_type <> 'c'");
    expect(stripped).toContain("v_con_type <> 'f'");
    expect(stripped).toContain("pg_get_constraintdef(c.oid)");
    // Must capture FOUND before EXECUTE ... INTO overwrites it in Phase B2
    expect(stripped).toContain("v_fk_exists := FOUND;");
    expect(stripped).toContain("IF NOT v_fk_exists THEN");
    expect(stripped).toContain("IF COALESCE(v_fk_validated, FALSE) THEN");

    // Orphan-safe skip checks (never throws on ad_bookmarks / ad_impressions orphan rows or unvalidated constraints)
    expect(stripped).toContain("SELECT EXISTS (SELECT 1 FROM public.%I WHERE user_id IS NULL)");
    expect(stripped).toContain("WHERE t.user_id IS NOT NULL");
    expect(stripped).toContain("SELECT 1 FROM public.users u WHERE u.id = t.user_id");
    expect(stripped).toMatch(/RAISE\s+NOTICE\s+'Phase 4 \[CHECK\]: SKIPPING NOT NULL/i);
    expect(stripped).toMatch(/RAISE\s+NOTICE\s+'Phase 4 \[CHECK VALIDATE\]: SKIPPING % on public\.%/i);
    expect(stripped).toMatch(/RAISE\s+NOTICE\s+'Phase 4 \[FK\]: SKIPPING % on public\.%/i);
    expect(stripped).toMatch(/RAISE\s+NOTICE\s+'Phase 4 \[FK VALIDATE\]: SKIPPING % on public\.%/i);
    expect(stripped).not.toMatch(/\bRAISE\s+EXCEPTION\b/i);

    // Every generated constraint name stays well under PostgreSQL's 63-byte identifier limit
    for (const tbl of HOT_TABLES) {
      expect(`chk_${tbl}_user_id_not_null`.length).toBeLessThanOrEqual(63);
      expect(`fk_${tbl}_user_id`.length).toBeLessThanOrEqual(63);
    }
  });

  it("20261225040000 is strictly non-transactional and drops only the 7 temporary backfill indexes CONCURRENTLY", () => {
    const raw = readRepo(MIG_PHASE4_DROP_TEMP_INDEXES);
    const stripped = stripSqlComments(raw);

    // Strictly non-transactional (no BEGIN, COMMIT, ROLLBACK, DO $$)
    expect(stripped).not.toMatch(/\bBEGIN\b/i);
    expect(stripped).not.toMatch(/\bCOMMIT\b/i);
    expect(stripped).not.toMatch(/\bROLLBACK\b/i);
    expect(stripped).not.toMatch(/\bDO\s+\$\$/i);
    expect(stripped).not.toMatch(/\bDROP\s+COLUMN\b/i);
    expect(stripped).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(stripped).not.toMatch(/\bCREATE\s+/i);

    // Extract every executable SQL statement
    const statements = stripped
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);

    expect(statements).toHaveLength(TEMP_BACKFILL_INDEXES.length);

    for (const stmt of statements) {
      expect(stmt).toMatch(
        /^DROP INDEX CONCURRENTLY IF EXISTS public\.idx_[a-z0-9_]+_user_id_null_backfill$/
      );
    }

    for (const idx of TEMP_BACKFILL_INDEXES) {
      expect(statements).toContain(`DROP INDEX CONCURRENTLY IF EXISTS public.${idx}`);
    }

    // Never drops any permanent Phase 3 query index from 20261225010000
    const phase3Sql = stripSqlComments(readRepo(MIG_PHASE3_INDEXES));
    for (const permIdx of PERMANENT_PHASE3_INDEXES) {
      expect(phase3Sql).toContain(permIdx);
      expect(stripped).not.toContain(permIdx);
    }

    // Header documents prereqs & Supabase SQL Editor 1-statement-per-Run rule
    expect(raw).toContain("20261225010000");
    expect(raw).toContain("audit_user_id_backfill_status()");
    expect(raw).toContain("1 statement per Run");
  });

  it("runbook status banner links all Phase 3/4 migrations and migration prefixes have no collisions", () => {
    const runbook = readRepo(RUNBOOK);
    expect(runbook).toContain("20261225010000_phase3_user_id_query_indexes.sql");
    expect(runbook).toContain("20261225030000_phase4_user_id_constraints_safe.sql");
    expect(runbook).toContain("20261225040000_phase4_drop_temp_backfill_indexes.sql");
    expect(runbook).toContain("Do NOT drop any `TEXT user_email` column");

    // Verify zero duplicate prefixes >= 20261221 in supabase/migrations
    const migDir = path.join(REPO_ROOT, "supabase/migrations");
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
    const seen = new Map<string, string>();
    for (const file of files) {
      if (file < "20261221") continue;
      const prefix = file.split("_")[0];
      expect(
        seen.has(prefix),
        `Duplicate migration prefix ${prefix}: ${seen.get(prefix)} & ${file}`
      ).toBe(false);
      seen.set(prefix, file);
    }
  });
});

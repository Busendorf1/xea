import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const MIG_PHASE1 = "supabase/migrations/20261223210000_user_id_uuid_dual_write_phase1_rec30.sql";
const MIG_INDEXES = "supabase/migrations/20261223220000_user_id_uuid_backfill_indexes_rec30.sql";
const RUNBOOK = "supabase/maintenance/user_id_uuid_migration_runbook.md";

const HOT_TABLES = [
  "ad_impressions",
  "payments",
  "addsactive",
  "ad_bookmarks",
  "ad_cta_clicks",
  "ad_8h_engagement_windows",
  "notifications",
] as const;

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractFunctionBlock(sql: string, fnSignatureStart: string): string {
  const start = sql.indexOf(fnSignatureStart);
  expect(start, `Missing function start: ${fnSignatureStart}`).toBeGreaterThanOrEqual(0);
  const end = sql.indexOf("$$;", start);
  expect(end, `Missing function terminator $$; for: ${fnSignatureStart}`).toBeGreaterThan(start);
  return sql.slice(start, end + 3);
}

describe("Recommendation #30: Non-destructive TEXT email -> UUID user_id Phase 1 migration", () => {
  it("20261223210000 performs strictly additive nullable UUID column DDL (zero destructive alters)", () => {
    const stripped = stripSqlComments(readRepo(MIG_PHASE1));

    // Zero destructive schema changes anywhere in Phase 1
    expect(stripped).not.toMatch(/\bDROP\s+COLUMN\b/i);
    expect(stripped).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(stripped).not.toMatch(/\bTRUNCATE\b/i);
    expect(stripped).not.toMatch(/\bRENAME\s+COLUMN\b/i);
    expect(stripped).not.toMatch(/\bALTER\s+COLUMN\b[\s\S]{0,60}\bSET\s+NOT\s+NULL\b/i);
    expect(stripped).not.toMatch(/\bADD\s+COLUMN\b[^;]*\bNOT\s+NULL\b/i);
    expect(stripped).not.toMatch(/\bADD\s+COLUMN\b[^;]*\bDEFAULT\b/i);
    expect(stripped).not.toMatch(/\bFOREIGN\s+KEY\b/i);
    expect(stripped).not.toMatch(/\bILIKE\b/i);

    // Metadata-only instant DDL guarded with to_regclass
    expect(stripped).toContain("ADD COLUMN IF NOT EXISTS user_id UUID;");
    expect(stripped).toContain("to_regclass('public.' || v_tbl) IS NOT NULL");

    // All 7 hot tables covered
    for (const tbl of HOT_TABLES) {
      expect(stripped, `Missing hot table ${tbl}`).toContain(`'${tbl}'`);
    }

    // Does NOT modify immutable ledger_entries or hot read/earn RPCs
    expect(stripped).not.toMatch(/\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.claim_ad_earning_atomic\b/i);
    expect(stripped).not.toMatch(/\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.get_user_feed\b/i);
    expect(stripped).not.toMatch(/\bALTER\s+TABLE\b[^;]*ledger_entries/i);
  });

  it("20261223210000 dual-write trigger preserves HOT updates and never raises on orphan emails", () => {
    const stripped = stripSqlComments(readRepo(MIG_PHASE1));
    const fnBlock = extractFunctionBlock(
      stripped,
      "CREATE OR REPLACE FUNCTION public.sync_row_user_id_from_email()",
    );

    expect(fnBlock).toContain("RETURNS TRIGGER");
    expect(fnBlock).toContain("SECURITY DEFINER");
    expect(fnBlock).toContain("SET search_path = public, pg_temp");
    expect(fnBlock).toContain("SET lock_timeout = '2s'");

    // Never clobbers caller-supplied non-null user_id on INSERT
    expect(fnBlock).toMatch(/IF\s+TG_OP\s*=\s*'INSERT'\s+THEN[\s\S]*IF\s+NEW\.user_id\s+IS\s+NOT\s+NULL\s+THEN[\s\S]*RETURN\s+NEW;/i);
    // Skips lookup on UPDATE when user_email did not change, and respects caller-supplied new user_id
    expect(fnBlock).toContain("NEW.user_email IS NOT DISTINCT FROM OLD.user_email");
    expect(fnBlock).toContain("NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id");

    // O(1) indexed LOWER(email) lookup matching partial idx_users_lower_email predicate, never raises on missing user
    expect(fnBlock).toContain("NULLIF(LOWER(BTRIM(COALESCE(NEW.user_email, ''))), '')");
    expect(fnBlock).toContain("FROM public.users u");
    expect(fnBlock).toContain("WHERE u.email IS NOT NULL");
    expect(fnBlock).toContain("AND u.email <> ''");
    expect(fnBlock).toContain("AND LOWER(u.email) = v_email");
    expect(fnBlock).toContain("ORDER BY u.id ASC");
    expect(fnBlock).toContain("LIMIT 1");
    expect(fnBlock).toContain("NEW.user_id := v_resolved_id;");
    expect(fnBlock).not.toMatch(/\bRAISE\s+EXCEPTION\b/i);

    // Trigger attaches ONLY on BEFORE INSERT OR UPDATE OF user_email (preserves Rec #26 HOT updates)
    expect(stripped).toContain(
      "BEFORE INSERT OR UPDATE OF user_email ON public.%I FOR EACH ROW EXECUTE FUNCTION public.sync_row_user_id_from_email();",
    );
    expect(stripped).not.toMatch(
      /CREATE\s+TRIGGER\s+trg_sync_user_id_from_email\s+BEFORE\s+INSERT\s+OR\s+UPDATE\s+ON\b/i,
    );

    // Trigger name sorts alphabetically after trg_normalize_email_lower
    expect("trg_sync_user_id_from_email" > "trg_normalize_email_lower").toBe(true);

    // Security grants locked down
    expect(stripped).toContain(
      "REVOKE ALL ON FUNCTION public.sync_row_user_id_from_email() FROM PUBLIC, anon, authenticated;",
    );
    expect(stripped).toContain(
      "GRANT EXECUTE ON FUNCTION public.sync_row_user_id_from_email() TO service_role;",
    );
  });

  it("20261223210000 backfill_hot_table_user_ids_batch is allowlisted, SQL-injection-free, SKIP LOCKED, and orphan-loop-safe", () => {
    const stripped = stripSqlComments(readRepo(MIG_PHASE1));
    const fnBlock = extractFunctionBlock(
      stripped,
      "CREATE OR REPLACE FUNCTION public.backfill_hot_table_user_ids_batch(",
    );

    // Hardened function settings
    expect(fnBlock).toContain("SECURITY DEFINER");
    expect(fnBlock).toContain("SET search_path = public, pg_temp");
    expect(fnBlock).toContain("SET statement_timeout = '25s'");
    expect(fnBlock).toContain("SET lock_timeout = '2s'");

    // ZERO dynamic EXECUTE inside backfill RPC (strict static SQL per allowlisted table)
    expect(fnBlock).not.toMatch(/\bEXECUTE\b/i);

    // Strict allowlist check covering all 7 hot tables
    expect(fnBlock).toContain("IF v_table NOT IN (");
    for (const tbl of HOT_TABLES) {
      expect(fnBlock).toContain(`'${tbl}'`);
      expect(fnBlock).toContain(`FROM public.${tbl} t`);
      expect(fnBlock).toContain(`UPDATE public.${tbl} target`);
    }

    // Bounded batch size, max batches, and wall-clock deadline (< 25s statement_timeout)
    expect(fnBlock).toContain("LEAST(GREATEST(COALESCE(p_batch_size, 2000), 1), 10000)");
    expect(fnBlock).toContain("LEAST(GREATEST(COALESCE(p_max_batches, 10), 1), 50)");
    expect(fnBlock).toContain("clock_timestamp() + INTERVAL '20 seconds'");
    expect(fnBlock).toContain("IF clock_timestamp() >= v_deadline THEN");

    // SKIP LOCKED on target table only + materialized batch + deterministic LATERAL index lookup
    // matching partial idx_users_lower_email predicate and skipping blank/whitespace emails
    const materializedBatchCount = (fnBlock.match(/WITH batch AS MATERIALIZED \(/g) || []).length;
    expect(materializedBatchCount).toBe(HOT_TABLES.length);
    const skipLockedCount = (fnBlock.match(/FOR UPDATE OF t SKIP LOCKED/g) || []).length;
    expect(skipLockedCount).toBe(HOT_TABLES.length);
    const lateralJoinCount = (fnBlock.match(/INNER JOIN LATERAL \(/g) || []).length;
    expect(lateralJoinCount).toBe(HOT_TABLES.length);
    const partialPredicateCount = (fnBlock.match(/u\.email IS NOT NULL\s+AND u\.email <> ''/g) || []).length;
    expect(partialPredicateCount).toBe(HOT_TABLES.length);
    const blankSkipCount = (fnBlock.match(/WHERE NULLIF\(BTRIM\(b\.user_email\), ''\) IS NOT NULL/g) || []).length;
    expect(blankSkipCount).toBe(HOT_TABLES.length);

    // Strict JSON cursor type validation for composite-key tables
    expect(fnBlock).toContain("jsonb_typeof(v_cursor_json) IS DISTINCT FROM 'object'");
    expect(fnBlock).toContain("jsonb_typeof(v_cursor_json->'e') IS DISTINCT FROM 'string'");
    expect(fnBlock).toContain("jsonb_typeof(v_cursor_json->'a') IS DISTINCT FROM 'string'");
    expect(fnBlock).toContain("jsonb_typeof(v_cursor_json->'c') IS DISTINCT FROM 'string'");

    // Never uses MAX(uuid) which does not exist in PostgreSQL
    expect(fnBlock).not.toMatch(/\bMAX\s*\(\s*b\.id\s*\)/i);

    // Cursor advances from scanned `batch` CTE (not `upd`) -> zero infinite loop on orphan emails
    expect(fnBlock).toContain("v_cursor := v_batch_last_cursor;");
    expect(fnBlock).toContain("FROM batch b");

    // All expected response keys returned
    for (const key of [
      "'table'",
      "'updated'",
      "'remaining_resolvable_hint'",
      "'next_cursor'",
      "'stopped_early'",
      "'has_more'",
    ]) {
      expect(fnBlock).toContain(key);
    }

    // Composite keyset support for ad_impressions and ad_8h_engagement_windows (no id assumption)
    expect(fnBlock).toContain("(t.user_email, t.ad_id) > (v_cursor_email, v_cursor_uuid)");
    expect(fnBlock).toContain(
      "(t.user_email, t.ad_id, t.channel) > (v_cursor_email, v_cursor_uuid, v_cursor_channel)",
    );

    // Service-role-only grants
    expect(stripped).toContain(
      "REVOKE ALL ON FUNCTION public.backfill_hot_table_user_ids_batch(TEXT, INT, INT, TEXT) FROM PUBLIC, anon, authenticated;",
    );
    expect(stripped).toContain(
      "GRANT EXECUTE ON FUNCTION public.backfill_hot_table_user_ids_batch(TEXT, INT, INT, TEXT) TO service_role;",
    );
  });

  it("20261223210000 audit_user_id_backfill_status is read-only and service_role-only", () => {
    const stripped = stripSqlComments(readRepo(MIG_PHASE1));
    const fnBlock = extractFunctionBlock(
      stripped,
      "CREATE OR REPLACE FUNCTION public.audit_user_id_backfill_status()",
    );

    expect(fnBlock).toContain("SECURITY DEFINER");
    expect(fnBlock).toContain("SET search_path = public, pg_temp");
    expect(fnBlock).toContain("SET statement_timeout = '30s'");
    expect(fnBlock).toContain("SET lock_timeout = '2s'");
    expect(fnBlock).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/i);

    // 1:1 deduplicated lookup + partial idx_users_lower_email predicate + blank email consistency
    expect(fnBlock).toContain("DISTINCT ON (LOWER(u.email))");
    expect(fnBlock).toContain("WHERE u.email IS NOT NULL");
    expect(fnBlock).toContain("AND u.email <> ''''");
    expect(fnBlock).toContain("NULLIF(BTRIM(t.user_email), '''') IS NOT NULL");
    expect(fnBlock).toContain("NULLIF(LOWER(BTRIM(t.user_email)), '''')");

    for (const key of [
      "'total_rows'",
      "'null_user_id_rows'",
      "'orphan_email_rows'",
      "'mismatch_rows'",
    ]) {
      expect(fnBlock).toContain(key);
    }

    expect(stripped).toContain(
      "REVOKE ALL ON FUNCTION public.audit_user_id_backfill_status() FROM PUBLIC, anon, authenticated;",
    );
    expect(stripped).toContain(
      "GRANT EXECUTE ON FUNCTION public.audit_user_id_backfill_status() TO service_role;",
    );
  });

  it("20261223220000 creates partial CONCURRENTLY indexes with zero BEGIN/COMMIT/DO blocks", () => {
    const raw = readRepo(MIG_INDEXES);
    const stripped = stripSqlComments(raw);

    // Non-transactional requirement for CREATE INDEX CONCURRENTLY
    expect(stripped).not.toMatch(/\bBEGIN\s*;/i);
    expect(stripped).not.toMatch(/\bCOMMIT\s*;/i);
    expect(stripped).not.toMatch(/\bDO\s+\$\$/i);

    const createStatements = stripped.match(/CREATE\s+(?:UNIQUE\s+)?INDEX[\s\S]*?;/gi) || [];
    expect(createStatements).toHaveLength(HOT_TABLES.length);

    for (const stmt of createStatements) {
      expect(stmt).toMatch(/^CREATE INDEX CONCURRENTLY IF NOT EXISTS\b/i);
      expect(stmt).toContain("WHERE user_id IS NULL AND user_email IS NOT NULL");
    }

    // ad_impressions partial index matches composite keyset query predicate
    expect(stripped).toContain("ON public.ad_impressions (user_email, ad_id)");
    expect(stripped).toContain("WHERE user_id IS NULL AND user_email IS NOT NULL AND ad_id IS NOT NULL");
    expect(stripped).toContain("ON public.ad_8h_engagement_windows (user_email, ad_id, channel)");
  });

  it("user_id_uuid_migration_runbook.md documents Phases 0-4, inventory, orphan handling, NOT VALID/VALIDATE, HASH(user_id) handoff, and rollback matrix", () => {
    const md = readRepo(RUNBOOK);

    for (const section of [
      "Phase 0",
      "Phase 1",
      "Phase 2",
      "Phase 3",
      "Phase 4",
      "Rollback & Safety Matrix",
    ]) {
      expect(md).toContain(section);
    }

    for (const tbl of [
      ...HOT_TABLES,
      "ledger_entries",
      "withdrawals",
      "completed_ads",
      "newsactive",
      "affiliate_yield_shards",
      "user_hash",
    ]) {
      expect(md, `Runbook inventory missing ${tbl}`).toContain(tbl);
    }

    // Critical zero-downtime constraints
    expect(md).toContain("NOT VALID");
    expect(md).toContain("VALIDATE CONSTRAINT");
    expect(md).toContain("HASH (user_id)");
    expect(md).toContain("monthly_partition_cutover.sql");
    expect(md).toContain("deactivated_users");
    expect(md).toContain("DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_impressions_user_id_null_backfill");
    expect(md).toContain("DROP INDEX CONCURRENTLY IF EXISTS public.idx_payments_user_id_null_backfill");
    expect(md).toContain("DROP INDEX CONCURRENTLY IF EXISTS public.idx_notifications_user_id_null_backfill");
    expect(md).toContain("bearerAndAdminVerifier.ts");
    expect(md).toContain("supabase/functions/_shared/auth.ts");
    expect(md).toContain("Confirmation sweep");
    expect(md).toContain("INSERT ... ON CONFLICT DO UPDATE");
    expect(md).toContain("SET LOCAL lock_timeout = '2s';");
  });
});

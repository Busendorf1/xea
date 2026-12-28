import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const root = process.cwd();
const migDir = path.join(root, "supabase/migrations");
const migFile = "20261225110000_prune_duplicate_ad_impressions_indexes_rec17.sql";
const migPath = path.join(migDir, migFile);

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function collectAdImpressionsIndexHistory() {
  const files = fs
    .readdirSync(migDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const creates: Array<{ file: string; name: string }> = [];
  const drops: Array<{ file: string; name: string }> = [];

  const createRe =
    /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([a-z0-9_]+)\s+ON\s+(?:public\.)?ad_impressions\b/gi;
  const dropRe =
    /DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(?:public\.)?([a-z0-9_]*ad_impressions[a-z0-9_]*)\b/gi;

  for (const file of files) {
    const raw = fs.readFileSync(path.join(migDir, file), "utf8");
    const stripped = stripSqlComments(raw);

    let m: RegExpExecArray | null;
    while ((m = createRe.exec(stripped)) !== null) {
      creates.push({ file, name: m[1].toLowerCase() });
    }
    while ((m = dropRe.exec(stripped)) !== null) {
      drops.push({ file, name: m[1].toLowerCase() });
    }
  }

  return { creates, drops };
}

describe("Recommendation #17 — Audit & Prune Duplicate/Unused ad_impressions Indexes", () => {
  const rawSql = fs.readFileSync(migPath, "utf8");
  const sql = stripSqlComments(rawSql);

  it("is strictly ordered after Rec #16 (20261225100000) and has a unique migration prefix", () => {
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
    const prefix = migFile.split("_")[0];
    expect(prefix > "20261225100000").toBe(true);
    const matches = files.filter((f) => f.split("_")[0] === prefix);
    expect(matches).toEqual([migFile]);
  });

  it("satisfies CI migration lint rules (no BEGIN/COMMIT/DO $$/ILIKE/SECURITY DEFINER/blocking CREATE INDEX)", () => {
    expect(sql.trim().length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/\bBEGIN\b/i);
    expect(sql).not.toMatch(/\bCOMMIT\b/i);
    expect(sql).not.toMatch(/\bDO\s*\$\$/i);
    expect(sql).not.toMatch(/\bILIKE\b/i);
    expect(sql).not.toMatch(/SECURITY\s+DEFINER/i);
    // Match .github/workflows/ci.yml unstripped regex too
    expect(rawSql).not.toMatch(
      /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!CONCURRENTLY|IF\s+NOT\s+EXISTS\s+CONCURRENTLY)/i
    );
  });

  it("uses ONLY DROP INDEX CONCURRENTLY IF EXISTS targeting public.ad_impressions indexes", () => {
    const statements = sql
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);

    expect(statements.length).toBe(1);
    for (const stmt of statements) {
      expect(stmt).toMatch(
        /^DROP INDEX CONCURRENTLY IF EXISTS public\.idx_ad_impressions_[a-z0-9_]+$/
      );
    }
    expect(statements[0]).toBe(
      "DROP INDEX CONCURRENTLY IF EXISTS public.idx_ad_impressions_lower_user_last_viewed_desc"
    );
  });

  it("never drops any PK, UNIQUE arbiter, partial index, Rec #30 UUID index, or active query-path index", () => {
    const protectedIndexes = [
      // Non-unique exact-match indexes (protected by xeaScale / Rec #27 / Rec #29)
      "idx_ad_impressions_user_ad_btree",
      "idx_ad_impressions_ad_id_user_email_exact",
      // Hot feed / earn / analytics / account-deletion indexes
      "idx_ad_impressions_user_email",
      "idx_ad_impressions_ad_user_lower",
      "idx_ad_impressions_user_last_viewed_desc",
      "idx_ad_impressions_lower_user_ad",
      "idx_ad_impressions_ad_focus_desc",
      "idx_ad_impressions_ad_earned_desc",
      "idx_ad_impressions_lower_user_cover",
      "idx_ad_impressions_ad_last_viewed_cover",
      "idx_ad_impressions_ad_active_retarget",
      "idx_ad_impressions_last_viewed_at",
      // Rec #30 Phase 3 permanent UUID query indexes
      "idx_ad_impressions_user_id_ad_id",
      "idx_ad_impressions_user_id_last_viewed_desc",
    ];

    for (const idx of protectedIndexes) {
      expect(sql).not.toContain(`public.${idx}`);
    }
    expect(sql).not.toMatch(/_pkey\b/i);
    expect(sql).not.toMatch(/\buq_/i);
    expect(sql).not.toMatch(/DROP\s+CONSTRAINT/i);
    expect(sql).not.toMatch(/ad_daily_stats/i);
  });

  it("reconciles exact cross-migration ad_impressions index inventory and proves the dropped index is superseded", () => {
    const { creates, drops } = collectAdImpressionsIndexHistory();

    // Exact cross-migration inventory: 26 CREATE INDEX statements (incl. 20261226090000 unique index), 23 distinct names
    expect(creates).toHaveLength(26);
    const distinctCreated = new Set(creates.map((c) => c.name));
    expect(distinctCreated.size).toBe(23);

    // Total drops including Rec #17 = 9 (8 prior + 1 new)
    expect(drops).toHaveLength(9);
    const dropsBeforeRec17 = new Set(
      drops.filter((d) => d.file < migFile).map((d) => d.name)
    );
    const dropsInRec17 = drops.filter((d) => d.file === migFile).map((d) => d.name);

    expect(dropsBeforeRec17.size).toBe(8);
    expect(dropsInRec17).toEqual(["idx_ad_impressions_lower_user_last_viewed_desc"]);

    // Verify dropped index actually existed before Rec #17 and was not already dropped
    expect(distinctCreated.has("idx_ad_impressions_lower_user_last_viewed_desc")).toBe(true);
    expect(dropsBeforeRec17.has("idx_ad_impressions_lower_user_last_viewed_desc")).toBe(false);

    // Verify surviving count drops from 16 -> 15 and superseding indexes all survive
    const survivingBefore = [...distinctCreated].filter((n) => !dropsBeforeRec17.has(n));
    const allDropped = new Set(drops.map((d) => d.name));
    const survivingAfter = [...distinctCreated].filter((n) => !allDropped.has(n));

    expect(survivingBefore).toHaveLength(16);
    expect(survivingAfter).toHaveLength(15);
    expect(survivingAfter).toContain("idx_ad_impressions_lower_user_cover");
    expect(survivingAfter).toContain("idx_ad_impressions_lower_user_ad");
    expect(survivingAfter).toContain("idx_ad_impressions_user_last_viewed_desc");
    expect(survivingAfter).toContain("idx_ad_impressions_user_id_last_viewed_desc");
  });

  it("includes commented read-only pg_stat_user_indexes, pg_index/indisunique, and post-drop verification SQL referencing deactivate_user_atomic", () => {
    expect(rawSql).toContain("pg_stat_user_indexes");
    expect(rawSql).toContain("idx_scan");
    expect(rawSql).toContain("indisunique");
    expect(rawSql).toContain("pg_constraint");
    expect(rawSql).toContain("indisvalid");
    expect(rawSql).toContain("target_still_present");
    expect(rawSql).toContain("view_count > 0");
    expect(rawSql).toContain("deactivate_user_atomic");
    expect(rawSql).not.toContain("permanently_deactivate_user");
  });

  it("reconciles legacy supabase/migrations/archive/ ad_impressions index drift and confirms zero active callers of the dropped index", () => {
    const archiveDir = path.join(migDir, "archive");
    const archiveCreates: Array<{ file: string; name: string; unique: boolean }> = [];
    const createRe =
      /CREATE\s+(UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?([a-z0-9_]+)\s+ON\s+(?:public\.)?ad_impressions\b/gi;

    for (const file of fs.readdirSync(archiveDir).filter((f) => f.endsWith(".sql")).sort()) {
      const stripped = stripSqlComments(fs.readFileSync(path.join(archiveDir, file), "utf8"));
      let m: RegExpExecArray | null;
      while ((m = createRe.exec(stripped)) !== null) {
        archiveCreates.push({ file, name: m[2].toLowerCase(), unique: Boolean(m[1]) });
      }
    }

    expect(archiveCreates).toHaveLength(11);
    expect(new Set(archiveCreates.map((c) => c.name)).size).toBe(7);
    expect(
      archiveCreates.some((c) => c.name === "idx_ad_impressions_user_ad" && c.unique)
    ).toBe(true);
    expect(
      archiveCreates.some((c) => c.name === "idx_ad_impressions_user_ad_pacing" && c.unique)
    ).toBe(true);

    // Ensure the migration documents archive-only drift and deactivate_user_atomic dependency
    const deactivateSql = fs.readFileSync(
      path.join(migDir, "20261221020000_permanent_deactivation_hmac_and_biz_hardening.sql"),
      "utf8"
    );
    expect(deactivateSql).toContain("CREATE OR REPLACE FUNCTION public.deactivate_user_atomic");
    expect(deactivateSql).toContain("lower(trim(user_email)) = $1");
    expect(rawSql).toContain("idx_ad_impressions_user_ad_pacing");
    expect(rawSql).toContain("idx_ad_impressions_ad_rating_lookup");
    expect(rawSql).toContain("idx_ad_impressions_ad_id_email");
    expect(rawSql).toContain("idx_ad_impressions_email");

    // Verify db-migration.yml rules on Rec #17 migration
    const bareIndexLines = rawSql.split(/\r?\n/).filter(
      (l) =>
        /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(l) &&
        !/CONCURRENTLY/i.test(l) &&
        !/ci:allow-blocking-index/i.test(l)
    );
    expect(bareIndexLines).toEqual([]);

    // Confirm no active TS/Edge code references idx_ad_impressions_lower_user_last_viewed_desc
    const codeDirs = ["app", "lib", "components", "supabase/functions"];
    const hits: string[] = [];
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".next", "__tests__"].includes(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (/\.(ts|tsx|js|jsx|mjs)$/.test(ent.name)) {
          const text = fs.readFileSync(full, "utf8");
          if (text.includes("idx_ad_impressions_lower_user_last_viewed_desc")) {
            hits.push(full);
          }
        }
      }
    };
    codeDirs.forEach((d) => walk(path.join(root, d)));
    expect(hits).toEqual([]);
  });
});

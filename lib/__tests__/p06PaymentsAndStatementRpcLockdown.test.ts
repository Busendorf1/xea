import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const MIGRATIONS_DIR = path.join(ROOT, "supabase/migrations");
const MIGRATION_FILE = "20261226060000_lockdown_payments_and_statement_rpc_p06.sql";

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".next" || entry.name === "__tests__") {
        continue;
      }
      collectSourceFiles(full, out);
    } else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("P0-6: Legacy get_user_statement IDOR RPC & public.payments lockdown", () => {
  it("migration 20261226060000 is properly ordered, transactional, and enforces timeouts", () => {
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    expect(files).toContain(MIGRATION_FILE);
    const prevIdx = files.indexOf("20261225220000_atomic_bidded_ads_sync_mam12.sql");
    const currIdx = files.indexOf(MIGRATION_FILE);
    expect(prevIdx).toBeGreaterThanOrEqual(0);
    expect(currIdx).toBeGreaterThan(prevIdx);

    const raw = fs.readFileSync(path.join(MIGRATIONS_DIR, MIGRATION_FILE), "utf8");
    const sql = stripSqlComments(raw);

    expect(sql).toMatch(/^\s*BEGIN;/m);
    expect(sql).toMatch(/COMMIT;\s*$/m);
    expect(sql).toMatch(/SET\s+LOCAL\s+lock_timeout\s*=\s*'5s'/i);
    expect(sql).toMatch(/SET\s+LOCAL\s+statement_timeout\s*=\s*'15s'/i);
    expect(sql).toMatch(/NOTIFY\s+pgrst,\s*'reload schema'/i);
    expect(sql).not.toMatch(/\bILIKE\b/i);
    expect(sql).not.toMatch(/^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/im);
  });

  it("locks down public.payments privileges and consolidates to a single canonical service_role policy", () => {
    const sql = stripSqlComments(
      fs.readFileSync(path.join(MIGRATIONS_DIR, MIGRATION_FILE), "utf8")
    );

    expect(sql).toMatch(/to_regclass\('public\.payments'\)\s+IS\s+NOT\s+NULL/i);
    expect(sql).toMatch(/ALTER\s+TABLE\s+public\.payments\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
    expect(sql).toMatch(/ALTER\s+TABLE\s+public\.payments\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i);
    expect(sql).toMatch(
      /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.payments\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i
    );
    expect(sql).toMatch(/GRANT\s+ALL\s+ON\s+TABLE\s+public\.payments\s+TO\s+service_role/i);

    // Drops legacy permissive and overlapping service_role policies
    expect(sql).toMatch(
      /DROP\s+POLICY\s+IF\s+EXISTS\s+"Users can view their own payments"\s+ON\s+public\.payments/i
    );
    expect(sql).toMatch(
      /DROP\s+POLICY\s+IF\s+EXISTS\s+"Service role only for payment mutations"\s+ON\s+public\.payments/i
    );
    expect(sql).toMatch(
      /DROP\s+POLICY\s+IF\s+EXISTS\s+service_role_full_access\s+ON\s+public\.payments/i
    );

    // Safety-net sweep over pg_policies with NULL-safe COALESCE guard
    expect(sql).toMatch(/FROM\s+pg_policies/i);
    expect(sql).toMatch(/AND\s+NOT\s+COALESCE\(/i);
    expect(sql).toMatch(/array_length\(roles,\s*1\)\s*=\s*1\s+AND\s+roles\[1\]\s*=\s*'service_role'/i);

    // Single canonical policy recreated idempotently
    expect(sql).toMatch(
      /DROP\s+POLICY\s+IF\s+EXISTS\s+xea_service_role_all_payments\s+ON\s+public\.payments/i
    );
    expect(sql).toMatch(
      /CREATE\s+POLICY\s+xea_service_role_all_payments\s+ON\s+public\.payments\s+FOR\s+ALL\s+TO\s+service_role\s+USING\s*\(true\)\s+WITH\s+CHECK\s*\(true\)/i
    );

    // Must never grant privileges back to anon/authenticated/PUBLIC
    expect(sql).not.toMatch(/GRANT\s+[^;]+\bTO\s+(?:[^;]*\b)?(anon|authenticated|PUBLIC)\b/i);
  });

  it("revokes PUBLIC/anon/authenticated EXECUTE on ALL pg_proc overloads of public.get_user_statement", () => {
    const sql = stripSqlComments(
      fs.readFileSync(path.join(MIGRATIONS_DIR, MIGRATION_FILE), "utf8")
    );

    expect(sql).toMatch(/FROM\s+pg_proc\s+p/i);
    expect(sql).toMatch(/JOIN\s+pg_namespace\s+n\s+ON\s+n\.oid\s*=\s*p\.pronamespace/i);
    expect(sql).toMatch(/n\.nspname\s*=\s*'public'/i);
    expect(sql).toMatch(/p\.proname\s*=\s*'get_user_statement'/i);
    expect(sql).toMatch(/p\.prokind\s*=\s*'f'/i);
    expect(sql).toMatch(/pg_get_function_identity_arguments\(p\.oid\)/i);
    expect(sql).toMatch(/SET\s+search_path\s*=\s*pg_catalog,\s*public,\s*pg_temp/i);
    expect(sql).toMatch(/'search_path=pg_catalog,\s*public,\s*pg_temp'/i);
    expect(sql).toMatch(
      /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.%I\(%s\)\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i
    );
    expect(sql).toMatch(
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.%I\(%s\)\s+TO\s+service_role/i
    );
    expect(sql).not.toMatch(/DROP\s+FUNCTION/i);
  });

  it("has zero runtime references to get_user_statement in Web or Edge Functions", () => {
    const dirs = [
      path.join(ROOT, "app"),
      path.join(ROOT, "lib"),
      path.join(ROOT, "components"),
      path.join(ROOT, "supabase/functions"),
    ];
    const hits: string[] = [];
    for (const dir of dirs) {
      for (const file of collectSourceFiles(dir)) {
        const content = fs.readFileSync(file, "utf8");
        if (content.includes("get_user_statement")) {
          hits.push(path.relative(ROOT, file));
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it("has zero direct payments table queries in client components", () => {
    const dirs = [
      path.join(ROOT, "app"),
      path.join(ROOT, "components"),
      path.join(ROOT, "lib"),
    ];
    const hits: string[] = [];
    for (const dir of dirs) {
      for (const file of collectSourceFiles(dir)) {
        const content = fs.readFileSync(file, "utf8");
        const isComponentDir = file.includes(`${path.sep}components${path.sep}`);
        const isUseClient = /^\s*["']use client["']/m.test(content);
        if ((isComponentDir || isUseClient) && /\.from\(\s*["']payments["']\s*\)/.test(content)) {
          hits.push(path.relative(ROOT, file));
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it("aggregates boost payments safely server-side in Web and Edge campaign listing handlers", () => {
    const webCampaigns = fs.readFileSync(path.join(ROOT, "app/api/campaigns/route.ts"), "utf8");
    const edgeCampaigns = fs.readFileSync(
      path.join(ROOT, "supabase/functions/campaigns-action/manageBoostAndList.ts"),
      "utf8"
    );

    for (const src of [webCampaigns, edgeCampaigns]) {
      expect(src).toMatch(/JSON\.parse\(p\.metadata\)/);
      expect(src).toMatch(/\.trim\(\)/);
      expect(src).toMatch(/Number\.isFinite\(payAmt\)\s*\|\|\s*payAmt\s*<=\s*0/);
      expect(src).toMatch(/Date\.parse\(prev\.boosted_at\)/);
    }
  });
});

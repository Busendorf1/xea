import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const root = process.cwd();
const readRepoFile = (relPath: string) =>
  fs.readFileSync(path.join(root, relPath), "utf8");

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractFunctionBlock(sql: string, fnName: string): string {
  const re = new RegExp(
    `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${fnName}\\s*\\([\\s\\S]*?\\$\\$;`,
    "i"
  );
  const match = sql.match(re);
  if (!match) {
    throw new Error(`Function public.${fnName} not found`);
  }
  return match[0];
}

function extractReturnedJsonKeys(fnBlock: string): string[] {
  const matches = [...fnBlock.matchAll(/RETURN\s+jsonb_build_object\s*\(([\s\S]*?)\)\s*;/gi)];
  if (matches.length === 0) {
    throw new Error("Final RETURN jsonb_build_object(...) not found");
  }
  const lastMatch = matches[matches.length - 1];
  const keys: string[] = [];
  const keyRe = /'([a-z0-9_]+)'\s*,/gi;
  let m: RegExpExecArray | null;
  while ((m = keyRe.exec(lastMatch[1])) !== null) {
    keys.push(m[1]);
  }
  return keys;
}

describe("Recommendation #8 (P0 #8) — Remove hardcoded emails from increment_user_click_progress", () => {
  const migrationsDir = path.join(root, "supabase/migrations");
  const migrationName =
    "20261225060000_remove_hardcoded_emails_increment_click_progress_rec8.sql";
  const sqlRaw = readRepoFile(`supabase/migrations/${migrationName}`);
  const sql = stripSqlComments(sqlRaw);
  const fnBlock = extractFunctionBlock(sql, "increment_user_click_progress");

  const priorSqlRaw = readRepoFile(
    "supabase/migrations/20261205020000_500m_scale_agent_earn_monetization_hardening.sql"
  );
  const priorFnBlock = extractFunctionBlock(
    stripSqlComments(priorSqlRaw),
    "increment_user_click_progress"
  );

  it("is strictly ordered after 20261225050000 and is not overridden by any later migration", () => {
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    expect(migrationName > "20261225050000_add_clicks_share_and_fix_batch_rpc_rec6.sql").toBe(
      true
    );
    expect(files).toContain(migrationName);

    const ALLOWED_FOLLOWUP_MIGRATIONS = new Set([
      "20261227120000_preserve_monetized_no_in_click_progress_step3.sql",
    ]);
    const laterOverrides = files.filter((f) => {
      if (f <= migrationName || ALLOWED_FOLLOWUP_MIGRATIONS.has(f)) return false;
      const content = stripSqlComments(
        fs.readFileSync(path.join(migrationsDir, f), "utf8")
      );
      return (
        /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.increment_user_click_progress\s*\(/i.test(
          content
        ) ||
        /ALTER\s+FUNCTION\s+public\.increment_user_click_progress\s*\(/i.test(
          content
        )
      );
    });
    expect(laterOverrides).toEqual([]);
    for (const allowed of ALLOWED_FOLLOWUP_MIGRATIONS) {
      const followupSql = fs.readFileSync(path.join(migrationsDir, allowed), "utf8");
      expect(followupSql).not.toMatch(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    }
  });

  it("is transaction-safe and uses zero CONCURRENTLY statements", () => {
    expect(sql).toMatch(/^\s*BEGIN;/m);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SET LOCAL statement_timeout = '30s';");
    expect(sql).toMatch(/COMMIT;\s*$/m);
    expect(sql).not.toMatch(/\bCONCURRENTLY\b/i);
  });

  it("contains zero hardcoded personal or operator email literals anywhere in the migration", () => {
    expect(sqlRaw.toLowerCase()).not.toContain("nonsom");
    expect(sqlRaw.toLowerCase()).not.toContain("@gmail.com");
    expect(sqlRaw.toLowerCase()).not.toContain("@yahoo.com");
    expect(sqlRaw.toLowerCase()).not.toContain("@hotmail.com");
    expect(sqlRaw.toLowerCase()).not.toContain("@outlook.com");
    expect(sqlRaw.toLowerCase()).not.toContain("admin@paayh.com");
    expect(sqlRaw.toLowerCase()).not.toContain("support@paayh.com");
    // Ensure no literal email address appears at all (even in comments)
    expect(sqlRaw).not.toMatch(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  });

  it("uses DB-driven affiliate, career, user role/is_admin, admin_roles, and platform_affiliates exemption checks", () => {
    expect(fnBlock).toMatch(/COALESCE\s*\(\s*u\.is_affiliate\s*,\s*FALSE\s*\)/i);
    expect(fnBlock).toMatch(/COALESCE\s*\(\s*u\.is_career\s*,\s*FALSE\s*\)/i);
    expect(fnBlock).toMatch(/to_jsonb\s*\(\s*u\s*\)\s*->>\s*'is_admin'/i);
    // Avoid unsafe ::boolean cast that would throw on malformed string values
    expect(fnBlock).not.toMatch(/to_jsonb\s*\(\s*u\s*\)\s*->>\s*'is_admin'\s*\)\s*::\s*boolean/i);
    // Keep public.users lookup sargable on normalized email column
    expect(fnBlock).toMatch(/WHERE\s+u\.email\s*=\s*v_email_lower/i);
    expect(fnBlock).not.toMatch(/WHERE\s+lower\s*\(\s*(?:trim\s*\(\s*)?u\.email/i);
    expect(fnBlock).toMatch(
      /to_jsonb\s*\(\s*u\s*\)\s*->>\s*'role'[\s\S]*IN\s*\(\s*'admin'\s*,\s*'super_admin'\s*\)/i
    );
    expect(fnBlock).toMatch(
      /FROM\s+public\.admin_roles\s+ar[\s\S]*lower\s*\(\s*trim\s*\(\s*ar\.email\s*\)\s*\)\s*=\s*v_email_lower[\s\S]*ar\.is_active\s*=\s*TRUE/i
    );
    expect(fnBlock).toMatch(
      /FROM\s+public\.platform_affiliates\s+pa[\s\S]*lower\s*\(\s*trim\s*\(\s*pa\.email\s*\)\s*\)\s*=\s*v_email_lower[\s\S]*pa\.is_active\s*=\s*TRUE/i
    );
    expect(fnBlock).not.toMatch(/v_email_lower\s+IN\s*\(/i);
    expect(fnBlock).not.toMatch(/v_email\s+IN\s*\(/i);
  });

  it("preserves exact signature, return JSONB shape, inactivity reset, cancellation, threshold, and notification semantics", () => {
    expect(fnBlock).toMatch(
      /public\.increment_user_click_progress\s*\(\s*p_email\s+TEXT\s*,\s*p_count\s+INT\s+DEFAULT\s+1\s*\)\s*RETURNS\s+JSONB/i
    );
    expect(fnBlock).toMatch(/IF\s+v_email_lower\s*=\s*''\s+THEN/i);
    expect(fnBlock).toMatch(/IF\s+NOT\s+FOUND\s+THEN/i);
    expect(fnBlock).toMatch(/FOR\s+UPDATE;/i);
    expect(fnBlock).toMatch(/v_days_diff\s*>=\s*30/i);
    expect(fnBlock).toMatch(/v_has_cancelled\s+AND\s+NOT\s+v_is_exempt/i);
    expect(fnBlock).toMatch(/v_is_exempt\s+OR\s+v_current_clicks\s*>=\s*500/i);
    expect(fnBlock).toMatch(/WHEN\s+v_is_exempt\s+THEN\s+'Unlimited'/i);
    expect(fnBlock).toMatch(/public\.compute_atw_level\s*\(/i);
    expect(fnBlock).toMatch(/to_regclass\s*\(\s*'public\.notifications'\s*\)\s+IS\s+NOT\s+NULL/i);
    expect(fnBlock).toMatch(/INTERVAL\s+'7\s+days'/i);
    expect(fnBlock).toMatch(/INTERVAL\s+'180\s+days'/i);
    expect(fnBlock).toMatch(/COALESCE\s*\(\s*u\.monetization_clicks\s*,\s*0\s*\)/i);
    expect(fnBlock).toMatch(/COALESCE\s*\(\s*u\.has_cancelled_monetization\s*,\s*FALSE\s*\)/i);
    expect(fnBlock).toMatch(/COALESCE\s*\(\s*u\.attention_worth_score\s*,\s*0\.1000\s*\)/i);
    expect(fnBlock).toMatch(/COALESCE\s*\(\s*u\.atw_tier\s*,\s*'ATW1'\s*\)/i);

    // Ensure SELECT ... INTO variable count matches the 10 selected columns
    const intoMatch = fnBlock.match(/INTO\s+([\s\S]*?)\s+FROM\s+public\.users\s+u/i);
    expect(intoMatch).not.toBeNull();
    const intoVars = intoMatch![1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(intoVars).toEqual([
      "v_user_id",
      "v_prev_clicks",
      "v_was_monetized",
      "v_has_cancelled",
      "v_is_affiliate",
      "v_is_career",
      "v_is_db_admin",
      "v_attention_score",
      "v_prev_tier",
      "v_last_active",
    ]);

    const priorKeys = extractReturnedJsonKeys(priorFnBlock);
    const nextKeys = extractReturnedJsonKeys(fnBlock);
    expect(nextKeys).toEqual(priorKeys);
    expect(nextKeys).toEqual([
      "success",
      "prev_clicks",
      "new_click_count",
      "prev_monetized",
      "is_now_monetized",
      "has_cancelled",
      "is_exempt",
      "prev_atw_tier",
      "atw_tier",
      "attention_worth_score",
      "monetization_notified",
      "atw_notified",
      "was_reset",
    ]);
  });

  it("hardens SECURITY DEFINER search_path, timeouts, and service_role-only EXECUTE grants", () => {
    expect(fnBlock).toMatch(/SECURITY\s+DEFINER/i);
    expect(fnBlock).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
    expect(fnBlock).toMatch(/SET\s+statement_timeout\s*=\s*'10s'/i);
    expect(fnBlock).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
    expect(sql).toMatch(
      /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.increment_user_click_progress\s*\(\s*TEXT\s*,\s*INT\s*\)\s+FROM\s+PUBLIC,\s*anon,\s*authenticated;/i
    );
    expect(sql).toMatch(
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.increment_user_click_progress\s*\(\s*TEXT\s*,\s*INT\s*\)\s+TO\s+service_role;/i
    );
  });

  it("locks down both referenced DB config tables (admin_roles and platform_affiliates) with RLS and service_role-only privileges", () => {
    expect(sql).toMatch(/ARRAY\s*\[\s*'admin_roles'\s*,\s*'platform_affiliates'\s*\]/i);
    expect(sql).toMatch(/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
    expect(sql).toMatch(/REVOKE\s+ALL\s+ON\s+TABLE[\s\S]*FROM\s+PUBLIC,\s*anon,\s*authenticated/i);
    expect(sql).toMatch(/GRANT\s+ALL\s+ON\s+TABLE[\s\S]*TO\s+service_role/i);

    const adminRolesLockdown = stripSqlComments(
      readRepoFile("supabase/migrations/20261221010000_c01_security_definer_lockdown_and_tables.sql")
    );
    expect(adminRolesLockdown).toContain("'admin_roles'");
    expect(adminRolesLockdown).toMatch(/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
    expect(adminRolesLockdown).toMatch(/REVOKE\s+ALL\s+ON\s+TABLE[\s\S]*FROM\s+PUBLIC,\s*anon,\s*authenticated/i);

    const affiliatesLockdown = stripSqlComments(
      readRepoFile("supabase/migrations/20261119150000_500m_free_tier_20pct_affiliate_and_blocking.sql")
    );
    expect(affiliatesLockdown).toMatch(/ALTER\s+TABLE\s+public\.platform_affiliates\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
    expect(affiliatesLockdown).toMatch(
      /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.platform_affiliates\s+FROM\s+PUBLIC,\s*anon,\s*authenticated;/i
    );
    expect(affiliatesLockdown).toMatch(
      /GRANT\s+ALL\s+ON\s+TABLE\s+public\.platform_affiliates\s+TO\s+service_role;/i
    );
  });

  it("keeps lib/adminHelper.ts free of hardcoded personal or fallback admin emails", async () => {
    const adminHelper = await import("../adminHelper");
    expect(adminHelper.DEFAULT_ADMIN_EMAILS).toEqual([]);
    expect(adminHelper.PRECONFIGURED_SPECIAL_ROLES).toEqual({});
  });
});

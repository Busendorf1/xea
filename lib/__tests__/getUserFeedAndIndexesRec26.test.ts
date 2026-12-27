import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { normalizeAdPoolCategory } from "../feed/categoryPoolKeys";

const ROOT = path.resolve(__dirname, "../..");
const MIG_RPC_PATH = path.join(
  ROOT,
  "supabase/migrations/20261223140000_fix_get_user_feed_rpc_rec26.sql"
);
const MIG_IDX_PATH = path.join(
  ROOT,
  "supabase/migrations/20261223150000_addsactive_hot_cover_and_mutual_gin_indexes.sql"
);

const stripSqlComments = (sql: string): string =>
  sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

const extractUnionSelectColumns = (sql: string, cteName: string): string[] => {
  const re = new RegExp(`\\b${cteName}\\s+AS\\s*\\(\\s*SELECT([\\s\\S]*?)\\bFROM\\b`, "i");
  const match = sql.match(re);
  if (!match) return [];
  const raw = match[1].replace(/\s+/g, " ").trim();
  const cols: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of raw) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      cols.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) cols.push(current.trim());
  return cols.map((col) => {
    const asMatch = col.match(/\bAS\s+([a-zA-Z0-9_]+)$/i);
    if (asMatch) return asMatch[1].toLowerCase();
    const dotMatch = col.match(/\.([a-zA-Z0-9_]+)$/);
    return (dotMatch ? dotMatch[1] : col).toLowerCase();
  });
};

describe("Rec #26 — get_user_feed RPC (20261223140000_fix_get_user_feed_rpc_rec26.sql)", () => {
  const rawSql = fs.readFileSync(MIG_RPC_PATH, "utf8").replace(/\r\n/g, "\n");
  const sql = stripSqlComments(rawSql);

  it("enforces SQL security hygiene: search_path, timeouts, overload cleanup, and service_role-only grants", () => {
    expect(sql).toContain("SECURITY DEFINER");
    expect(sql).toContain("SET search_path = public, pg_temp");
    expect(sql).toContain("SET statement_timeout = '5s'");
    expect(sql).toContain("SET lock_timeout = '2s'");
    // STABLE PL/pgSQL functions cannot execute SET LOCAL in body; verify header-only timeouts on STABLE function
    const fnBody = sql.slice(sql.indexOf("CREATE OR REPLACE FUNCTION public.get_user_feed"));
    expect(fnBody).toMatch(/\bSTABLE\b/);
    expect(fnBody).not.toMatch(/\bSET\s+LOCAL\b/i);

    // Superseded overloads dropped cleanly before canonical definition
    expect(sql).toContain("DROP FUNCTION IF EXISTS public.get_user_feed(TEXT);");
    expect(sql).toContain("DROP FUNCTION IF EXISTS public.get_user_feed(TEXT, INTEGER);");
    expect(sql).toContain("DROP FUNCTION IF EXISTS public.get_user_feed(TEXT, INTEGER, INTEGER);");
    expect(sql).toContain(
      "DROP FUNCTION IF EXISTS public.get_user_feed(TEXT, INTEGER, INTEGER, TEXT, TEXT, TEXT);"
    );

    // Strict EXECUTE lockdown
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.get_user_feed(TEXT, INTEGER, INTEGER, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.get_user_feed(TEXT, INTEGER, INTEGER, TEXT, TEXT, TEXT) TO service_role;"
    );
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.normalize_ad_pool_category(TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.normalize_ad_pool_category(TEXT, BOOLEAN) TO service_role;"
    );
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.normalize_country_tokens(TEXT) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.normalize_country_tokens(TEXT) TO service_role;"
    );
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.safe_parse_timestamptz(TEXT) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.safe_parse_timestamptz(TEXT) TO service_role;"
    );
    expect(sql).toContain("NOTIFY pgrst, 'reload schema';");
  });

  it("eliminates active regexp_replace, LIKE, and ILIKE predicates completely", () => {
    expect(sql).not.toMatch(/\bregexp_replace\b/i);
    expect(sql).not.toMatch(/\bILIKE\b/i);
    expect(sql).not.toMatch(/\bLIKE\b/i);
    expect(sql).toContain("LOWER(BTRIM(a.country)) = v_country_lower");
    expect(sql).toContain("public.normalize_country_tokens(a.country)");
    expect(sql).toContain("a.mutual_targets @> ARRAY[v_email_lower]::TEXT[]");
  });

  it("supports blind-index location-hash compatibility matching 20261220020000_hash_user_location.sql", () => {
    expect(sql).toContain("u.country_hash");
    expect(sql).toContain("u.state_hash");
    expect(sql).toContain("u.location_hash");
    expect(sql).toContain("current_setting('app.location_hash_secret', true)");
    expect(sql).toContain("^loc_v1_[0-9a-f]{64}$");
    expect(sql).toContain("^enc:v[12]:");
    expect(sql).toContain("public.normalize_location_for_hash(v_db_country, 'country')");
    expect(sql).toContain("public.normalize_location_for_hash(v_db_state, 'state')");
    expect(sql).toContain("public.normalize_location_for_hash(v_db_location, 'location')");
    expect(sql).toContain("public.normalize_location_for_hash(raw_st, 'state')");
    expect(sql).not.toContain("public.normalize_geo_token(");
    expect(sql).toContain("public.matches_hashed_geo(v_country_hash,");
    expect(sql).toContain("public.matches_hashed_geo(v_state_hash,");
    expect(sql).toContain("public.matches_hashed_geo(v_location_hash,");
    // Hashed-only country resolution runs ONCE over DISTINCT active tokens BEFORE eligible_country_ads
    const preResolveIdx = sql.indexOf("public.matches_hashed_geo(v_country_hash, d.ct, 'country')");
    const eligibleCteStart = sql.indexOf("eligible_country_ads AS (");
    const eligibleCteEnd = sql.indexOf("main_pool_ranked AS (");
    expect(preResolveIdx).toBeGreaterThan(-1);
    expect(preResolveIdx).toBeLessThan(eligibleCteStart);
    expect(sql.slice(eligibleCteStart, eligibleCteEnd)).not.toContain("matches_hashed_geo");
    // Braced/quoted single-country strings & wildcard country arrays handled
    expect(sql).toContain("LEFT(BTRIM(a.country), 1) IN ('[', '{', '\"')");
    expect(sql).toContain("cardinality(public.normalize_country_tokens(a.country)) = 0");
    // Fail-safe when both plaintext country and hash are missing
    expect(sql).toContain("IF v_country_lower = '' AND v_country_hash IS NULL THEN");
    // Never compare raw u.country directly to a.country without stripping hashes/ciphertext
    expect(sql).not.toContain("LOWER(BTRIM(COALESCE(u.country, '')))");
  });

  it("keeps public.normalize_ad_pool_category() in parity with lib/feed/categoryPoolKeys.ts", () => {
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.normalize_ad_pool_category(");
    expect(sql).toMatch(/IMMUTABLE/);
    // Canonical categories & aliases must match TS helper exactly
    const expectedCases: Array<[string | null | undefined, boolean, string]> = [
      ["individual", false, "individual"],
      ["business", false, "business"],
      ["product_sales", false, "product_sales"],
      ["government", false, "government"],
      ["politics", false, "politics"],
      ["creators_and_artist", false, "creators_and_artist"],
      ["religion", false, "politics"],
      ["admin_broadcast", false, "platform"],
      ["Creators & Artists", false, "creators_and_artist"],
      ["creator", false, "creators_and_artist"],
      ["creators", false, "creators_and_artist"],
      ["product_sale", false, "product_sales"],
      ["products", false, "product_sales"],
      ["", false, "general"],
      [null, true, "platform"],
      ["politics", true, "platform"],
    ];
    for (const [raw, isAdmin, expected] of expectedCases) {
      expect(normalizeAdPoolCategory(raw, isAdmin)).toBe(expected);
    }
    for (const token of [
      "'individual'",
      "'creators_and_artist'",
      "'business'",
      "'product_sales'",
      "'government'",
      "'politics'",
      "'religion'",
      "'admin_broadcast'",
      "'platform'",
      "'general'",
      "'creators_and_artists'",
      "'creator_and_artist'",
      "'product_sale'",
    ]) {
      expect(sql).toContain(token);
    }
  });

  it("enforces Rec #12 per-category candidate bounding, per-category bidding, and admin exclusion", () => {
    // Per-category slicing (prevents global LIMIT 250 starvation)
    expect(sql).toMatch(/main_pool_ranked[\s\S]*PARTITION BY ec\.norm_category/);
    expect(sql).toMatch(/standard_pool_ranked[\s\S]*PARTITION BY ec\.norm_category/);
    expect(sql).toMatch(/rollover_pool_ranked[\s\S]*PARTITION BY ec\.norm_category/);
    expect(sql).toContain("WHERE m.cat_rn <= 80");
    expect(sql).toContain("WHERE s.cat_rn <= 40");
    expect(sql).toContain("WHERE r.cat_rn <= 25");

    // Per-category advertiser spacing, tier ranking, and 3:1 interleaving
    expect(sql).toMatch(
      /fair_spaced[\s\S]*PARTITION BY \(s\.cur_views > 0\), s\.norm_category, LOWER\(COALESCE\(s\.user_email, ''\)\)/
    );
    expect(sql).toMatch(
      /cat_tier_ranked[\s\S]*PARTITION BY f\.is_retarget_priority, f\.norm_category, f\.is_bidded_tier/
    );
    expect(sql).toContain("c.cat_tier_pos + ((c.cat_tier_pos - 1) / 3)");
    expect(sql).toContain("c.cat_tier_pos * 4");
    expect(sql).toMatch(/final_ranked[\s\S]*PARTITION BY ci\.is_retarget_priority, ci\.norm_category/);

    // Category-neutral cross-category ordering (no global +120 bidded offset!)
    expect(sql).not.toContain("+ 120.0");
    expect(sql).toContain("f.cat_round_pos ASC");
    expect(sql).toContain("f.cat_max_psych_score DESC");
    expect(sql).toContain("f.cat_max_effective_price DESC");

    // Admin posts strictly excluded from bidded tier
    const biddedTierMatches = sql.match(/COALESCE\((?:m|a)\.is_admin_post, false\) = false/g) || [];
    expect(biddedTierMatches.length).toBeGreaterThanOrEqual(2);
  });

  it("replaces correlated cohort_reserved scalar subquery with pre-aggregated CTE + LEFT JOIN", () => {
    expect(sql).toContain("cohort_candidates AS (");
    expect(sql).toContain("cohort_stats AS (");
    expect(sql).toContain("GROUP BY ri.ad_id");
    expect(sql).toContain("LEFT JOIN cohort_stats cs ON cs.ad_id = pb.id");
    expect(sql).not.toContain("WHERE ri.ad_id = pb.id");
  });

  it("deduplicates bidded_ads, rescues sync-lagged live bids, and guarantees identical column counts/names across UNION ALL pools", () => {
    expect(sql).toContain("top_active_bids AS (");
    expect(sql).toContain("bid_sync_pool_ranked AS (");
    expect(sql).toContain("active_bids AS (");
    expect(sql).toContain("SELECT DISTINCT ON (ba.ad_id)");
    expect(sql).toContain("INNER JOIN candidate_ids cid ON cid.id = ba.ad_id");

    const mainCols = extractUnionSelectColumns(sql, "main_pool");
    const stdCols = extractUnionSelectColumns(sql, "standard_pool");
    const rollCols = extractUnionSelectColumns(sql, "rollover_pool");
    const bidSyncCols = extractUnionSelectColumns(sql, "bid_sync_pool");
    const mutualCols = extractUnionSelectColumns(sql, "mutual_pool");

    expect(mainCols.length).toBe(59);
    expect(stdCols).toEqual(mainCols);
    expect(rollCols).toEqual(mainCols);
    expect(bidSyncCols).toEqual(mainCols);
    expect(mutualCols).toEqual(mainCols);
  });

  it("preserves exact 61-column RETURNS TABLE contract and compatible schema column names", () => {
    const returnsMatch = sql.match(/RETURNS TABLE\s*\(([\s\S]*?)\)\s*LANGUAGE plpgsql/i);
    expect(returnsMatch).not.toBeNull();
    const returnedCols = returnsMatch![1]
      .split(",")
      .map((line) => line.trim())
      .filter(Boolean);
    expect(returnedCols.length).toBe(61);

    // Core table & Rec #15/Rec #7 compatibility checks
    expect(sql).toContain("public.deactivated_users");
    expect(sql).toContain("public.blocked_ads");
    expect(sql).toContain("public.blocked_advertisers");
    expect(sql).toContain("public.ad_impressions");
    expect(sql).toContain("ai.view_count");
    expect(sql).toContain("ai.today_view_count");
    expect(sql).toContain("ai.last_viewed_at");
    expect(sql).toContain("v_ad_status IN ('deactivated', 'perm_banned')");
    // Rec #7 parity: suppress non-admin ads from banned/suspended/temp_blocked/temp_banned advertisers
    expect(sql).toContain(
      "LOWER(BTRIM(COALESCE(adv.ad_account_status, 'active'))) IN ('deactivated', 'perm_banned', 'suspended', 'temp_blocked')"
    );
    expect(sql).toContain("public.safe_parse_timestamptz(to_jsonb(adv)->>'ad_ban_until') > v_now");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.safe_parse_timestamptz(p_raw TEXT)");
    expect(sql).not.toMatch(/adv\.ad_ban_until\b/);
    // Calendar-safe DOB parsing preventing 22008 crashes on impossible dates like 2020-02-31
    expect(sql).toContain("^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])");
    expect(sql).toMatch(/EXCEPTION\s+WHEN\s+OTHERS\s+THEN\s+v_user_age\s*:=\s*NULL;/i);
    // Mutual target viewer capped at 1 view and bypasses cohort reservation
    expect(sql).toContain("e.is_mutual_viewer = true AND e.cur_views < 1");
    expect(sql).toContain("AND pb.is_mutual_viewer = false");
  });
});

describe("Rec #26 — addsactive HOT cover & mutual_targets GIN indexes (20261223150000)", () => {
  const rawSql = fs.readFileSync(MIG_IDX_PATH, "utf8").replace(/\r\n/g, "\n");
  const sql = stripSqlComments(rawSql);

  it("contains NO transaction wrapper (BEGIN/COMMIT) or DO block so CONCURRENTLY runs safely", () => {
    expect(sql).not.toMatch(/^\s*BEGIN\s*;/im);
    expect(sql).not.toMatch(/^\s*COMMIT\s*;/im);
    expect(sql).not.toMatch(/\bDO\s+\$\$/i);
    expect(sql).not.toMatch(/\bILIKE\b/i);
  });

  it("creates GIN index on TEXT[] column addsactive.mutual_targets matching @> queries", () => {
    expect(sql).toMatch(
      /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_mutual_targets_gin\s+ON public\.addsactive USING GIN \(mutual_targets\)\s+WHERE completed_at IS NULL;/i
    );
    // Must NOT use jsonb_path_ops since mutual_targets is TEXT[]
    expect(sql).not.toContain("jsonb_path_ops");
  });

  it("replaces idx_addsactive_active_bm_msg_cover with HOT-friendly index BEFORE dropping legacy index", () => {
    const createHotIdx = sql.indexOf(
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_active_bm_msg_hot"
    );
    const dropOldIdx = sql.indexOf(
      "DROP INDEX CONCURRENTLY IF EXISTS public.idx_addsactive_active_bm_msg_cover;"
    );

    expect(createHotIdx).toBeGreaterThan(-1);
    expect(dropOldIdx).toBeGreaterThan(-1);
    expect(createHotIdx).toBeLessThan(dropOldIdx);

    const createHotStmt = sql.slice(createHotIdx, sql.indexOf(";", createHotIdx) + 1);
    expect(createHotStmt).toMatch(/ON public\.addsactive \(id\)/i);
    expect(createHotStmt).toMatch(/WHERE completed_at IS NULL\s+AND COALESCE\(is_paused, false\) = false;/i);

    // Must NOT include or filter on frequently updated HOT-blocking columns
    expect(createHotStmt).not.toMatch(/\bINCLUDE\b/i);
    expect(createHotStmt).not.toContain("last_bookmark_message_at");
    expect(createHotStmt).not.toContain("impression_count");
    expect(createHotStmt).not.toContain("impressions");
  });

  it("passes CI blocking-index rule: every CREATE INDEX line uses CONCURRENTLY", () => {
    const bareIndexLines = rawSql
      .split(/\r?\n/)
      .filter(
        (l) =>
          /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(l) &&
          !/CONCURRENTLY/i.test(l) &&
          !/ci:allow-blocking-index/i.test(l)
      );
    expect(bareIndexLines).toEqual([]);
  });
});

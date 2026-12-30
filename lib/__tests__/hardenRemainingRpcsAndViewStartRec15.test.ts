import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const MIGRATIONS_DIR = path.join(process.cwd(), "supabase", "migrations");
const REC15_MIGRATION = "20261225090000_harden_remaining_rpcs_rec15.sql";

function makeJsonReq(url: string, body: Record<string, unknown>) {
  return new NextRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function normalizePgType(rawParam: string): string {
  // Strip DEFAULT clause and leading parameter name
  const withoutDefault = rawParam.replace(/\bDEFAULT\b[\s\S]*$/i, "").trim();
  const tokens = withoutDefault.split(/\s+/);
  // Drop parameter name when present (e.g., "p_ad_id UUID" -> "UUID")
  const typeTokens =
    tokens.length >= 2 && /^(p_|v_)?[a-z_][a-z0-9_]*$/i.test(tokens[0]) && !/^(timestamp|double|character|bit|varying|time|with|without|zone)$/i.test(tokens[0])
      ? tokens.slice(1)
      : tokens;
  const joined = typeTokens.join(" ").toLowerCase().replace(/\s+/g, " ").trim();
  return joined
    .replace(/\bint4\b/g, "integer")
    .replace(/\bint\b/g, "integer")
    .replace(/\bint8\b/g, "bigint")
    .replace(/\btimestamptz\b/g, "timestamp with time zone")
    .replace(/\s*\[\s*\]/g, "[]");
}

function findLatestFunctionDefinition(fnName: string): {
  file: string;
  sig: string;
  header: string;
  tailAfterBody: string;
} | null {
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  let latest: { file: string; sig: string; header: string; tailAfterBody: string } | null = null;
  const pattern = new RegExp(
    `CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+(?:public\\.)?${fnName}\\s*\\(([^)]*)\\)([\\s\\S]*?)AS\\s+\\$\\$`,
    "gi"
  );
  for (const file of files) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    let m: RegExpExecArray | null;
    pattern.lastIndex = 0;
    while ((m = pattern.exec(sql)) !== null) {
      const rawArgs = m[1].trim();
      const normArgs = rawArgs
        ? rawArgs
            .split(",")
            .map((p) => normalizePgType(p))
            .join(",")
        : "";
      const afterStart = m.index + m[0].length;
      const bodyEnd = sql.indexOf("$$;", afterStart);
      const tailAfterBody =
        bodyEnd >= 0 ? sql.slice(bodyEnd + 3, bodyEnd + 1200) : sql.slice(afterStart, afterStart + 1200);
      latest = {
        file,
        sig: `public.${fnName}(${normArgs})`,
        header: m[2],
        tailAfterBody,
      };
    }
  }
  return latest;
}

describe("Rec #15 (P1 #7): RPC hardening migration & /api/feed/view-start TTL + debounceMs hardening", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("places 20261225090000 strictly after Rec #11 and hardens exact latest signatures with pg_temp, timeouts, and service_role-only grants", () => {
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const rec11Idx = files.indexOf("20261225080000_unify_moderation_boost_freeze_rec11.sql");
    const rec15Idx = files.indexOf(REC15_MIGRATION);
    expect(rec11Idx).toBeGreaterThanOrEqual(0);
    expect(rec15Idx).toBeGreaterThan(rec11Idx);

    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, REC15_MIGRATION), "utf8");
    expect(sql).toContain("BEGIN;");
    expect(sql).toContain("COMMIT;");
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SET LOCAL statement_timeout = '30s';");
    expect(sql).toContain("ALTER FUNCTION %s SET search_path = %s");
    expect(sql).toContain("ALTER FUNCTION %s SET statement_timeout = %L");
    expect(sql).toContain("ALTER FUNCTION %s SET lock_timeout = %L");
    expect(sql).toContain("REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION %s TO service_role");

    // Extract every VALUES tuple and verify signature matches latest migration definition
    const tupleRegex = /\('public\.([a-z0-9_]+)\(([^)]*)\)',\s*'([^']+)',\s*'([^']+)',\s*'([^']+)'\)/gi;
    const tuples: Array<{ name: string; sig: string; searchPath: string; stmtTo: string; lockTo: string }> = [];
    let match: RegExpExecArray | null;
    while ((match = tupleRegex.exec(sql)) !== null) {
      tuples.push({
        name: match[1],
        sig: `public.${match[1]}(${match[2]})`,
        searchPath: match[3],
        stmtTo: match[4],
        lockTo: match[5],
      });
    }

    const requiredNames = [
      "record_user_ad_impression_atomic",
      "consume_ad_8h_window_quota",
      "get_campaign_moderation_counts",
      "apply_ad_rating_to_listeners",
      "apply_ad_rating_chunk",
      "submit_ad_report_atomic",
      "request_ad_pitch_atomic",
      "send_ad_pitch_atomic",
      "apply_agent_commission_atomic",
      "write_double_entry_ledger_pair",
      "check_and_update_monetization_status",
      "deduct_wallet_atomic",
      "refund_wallet_atomic",
      "spend_wallet_balance_atomic",
      "refund_wallet_deduction_atomic",
    ];
    for (const reqName of requiredNames) {
      expect(tuples.some((t) => t.name === reqName)).toBe(true);
    }

    for (const t of tuples) {
      const latest = findLatestFunctionDefinition(t.name);
      expect(latest, `Expected latest definition for ${t.name}`).not.toBeNull();
      expect(t.sig).toBe(latest!.sig);
      expect(latest!.header).toMatch(/SECURITY\s+DEFINER/i);
      const schemas = t.searchPath.split(",").map((s) => s.trim());
      expect(schemas[schemas.length - 1]).toBe("pg_temp");
      expect(t.stmtTo).toMatch(/^\d+s$/);
      expect(t.lockTo).toMatch(/^\d+s$/);
    }
  });

  it("confirms previously hardened RPCs (Rec #6, #8, #9) already enforce pg_temp, timeouts, and service_role-only grants", () => {
    const alreadyHardened = [
      "increment_user_click_progress",
      "get_campaign_daily_stats_buckets",
      "get_campaign_daily_impression_buckets",
      "archive_completed_ad",
    ];
    for (const fnName of alreadyHardened) {
      const latest = findLatestFunctionDefinition(fnName);
      expect(latest, `Missing latest def for ${fnName}`).not.toBeNull();
      expect(latest!.header).toMatch(/SECURITY\s+DEFINER/i);
      expect(latest!.header).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
      expect(latest!.header).toMatch(/SET\s+statement_timeout\s*=\s*'\d+s'/i);
      expect(latest!.header).toMatch(/SET\s+lock_timeout\s*=\s*'\d+s'/i);
      expect(latest!.tailAfterBody).toMatch(
        new RegExp(`REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+public\\.${fnName}\\([^)]*\\)\\s+FROM\\s+PUBLIC,\\s*anon,\\s*authenticated`, "i")
      );
      expect(latest!.tailAfterBody).toMatch(
        new RegExp(`GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+public\\.${fnName}\\([^)]*\\)\\s+TO\\s+service_role`, "i")
      );
    }
  });

  it("POST /api/feed/view-start enforces 30m TTL (1_800_000ms), ignores debounceMs spoofing, and preserves legitimate 20s earn dwell", async () => {
    const store = new Map<string, string>();
    vi.doMock("@/lib/redis", () => ({
      isRedisReady: () => true,
      default: {
        get: vi.fn(async (k: string) => store.get(k) ?? null),
        set: vi.fn(async (k: string, v: string, ...args: string[]) => {
          if (args.includes("NX") && store.has(k)) return null;
          store.set(k, v);
          return "OK";
        }),
        exists: vi.fn(async (k: string) => (store.has(k) ? 1 : 0)),
        del: vi.fn(async (k: string) => {
          store.delete(k);
          return 1;
        }),
        incr: vi.fn(async () => 1),
        expire: vi.fn(async () => 1),
      },
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "viewer@paayh.com"),
    }));
    vi.doMock("@/lib/auth0", () => ({
      auth0: { getSession: vi.fn(async () => null) },
    }));
    vi.doMock("@/lib/env", () => ({
      env: { NODE_ENV: "test", AUTH0_SECRET: "test-secret" },
    }));
    vi.doMock("@/lib/security/kinematicsEvaluator", () => ({
      evaluateKinematics: vi.fn(() => ({ isHuman: true, score: 0, reasons: [] })),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      getCachedProfile: vi.fn(async () => null),
      setCachedProfile: vi.fn(async () => {}),
      registerL1FeedEvictionHandler: vi.fn(),
    }));

    const { signAdImpressionToken, verifyHmacSignature, getEarnTokenSecret } = await import(
      "../targetingEngine"
    );
    const { POST } = await import("../../app/api/feed/view-start/route");
    const { validateEarnSecurityAndPoh } = await import("../earn/pohValidator");

    const email = "viewer@paayh.com";
    const adId = "11111111-1111-1111-1111-111111111111";

    // 1. Missing required parameters -> 400
    const missingRes = await POST(makeJsonReq("http://localhost:3000/api/feed/view-start", { adId }));
    expect(missingRes.status).toBe(400);

    // 2. Token 30m + 1s old -> 403 TOKEN_EXPIRED
    const expired30m1s = Date.now() - 1_801_000;
    const expiredRes = await POST(
      makeJsonReq("http://localhost:3000/api/feed/view-start", {
        adId,
        token: signAdImpressionToken(adId, email, expired30m1s),
        servedAt: expired30m1s,
      })
    );
    expect(expiredRes.status).toBe(403);
    expect((await expiredRes.json()).code).toBe("TOKEN_EXPIRED");

    // 3. Token 45m old (previously accepted under 2h TTL) -> 403 TOKEN_EXPIRED
    const expired45m = Date.now() - 2_700_000;
    const expired45Res = await POST(
      makeJsonReq("http://localhost:3000/api/feed/view-start", {
        adId,
        token: signAdImpressionToken(adId, email, expired45m),
        servedAt: expired45m,
      })
    );
    expect(expired45Res.status).toBe(403);
    expect((await expired45Res.json()).code).toBe("TOKEN_EXPIRED");

    // 4. Future-skewed token (> 60s ahead) -> 403 TOKEN_EXPIRED
    const futureSkew = Date.now() + 61_000;
    const futureRes = await POST(
      makeJsonReq("http://localhost:3000/api/feed/view-start", {
        adId,
        token: signAdImpressionToken(adId, email, futureSkew),
        servedAt: futureSkew,
      })
    );
    expect(futureRes.status).toBe(403);
    expect((await futureRes.json()).code).toBe("TOKEN_EXPIRED");

    // 5. Scoped bookmark (bm:) and shared (sh:) tokens must NOT mint earn viewTokens
    const freshServedAt = Date.now() - 5_000;
    const freshValidSig = signAdImpressionToken(adId, email, freshServedAt);
    for (const prefix of ["bm:", "sh:"]) {
      const scopedRes = await POST(
        makeJsonReq("http://localhost:3000/api/feed/view-start", {
          adId,
          token: `${prefix}${freshValidSig}`,
          servedAt: freshServedAt,
        })
      );
      expect(scopedRes.status).toBe(403);
    }

    // 6. Boundary valid token (29m 50s old) with various spoofed debounceMs/debounce_ms payloads
    const boundaryServedAt = Date.now() - 1_790_000;
    const boundaryToken = signAdImpressionToken(adId, email, boundaryServedAt);
    for (const extra of [
      { debounceMs: 2500 },
      { debounceMs: 60000 },
      { debounce_ms: 2500 },
      { debounceMs: -5000 },
      { debounceMs: "not-a-number" },
    ]) {
      const before = Date.now();
      const okRes = await POST(
        makeJsonReq("http://localhost:3000/api/feed/view-start", {
          adId,
          token: boundaryToken,
          servedAt: boundaryServedAt,
          ...extra,
        })
      );
      const after = Date.now();
      expect(okRes.status).toBe(200);
      const okJson = await okRes.json();
      expect(okJson.success).toBe(true);
      expect(okJson.viewStartedAt).toBeGreaterThanOrEqual(before);
      expect(okJson.viewStartedAt).toBeLessThanOrEqual(after);
      expect(
        verifyHmacSignature(
          [`view:${adId}:${email}:${okJson.viewStartedAt}:${boundaryServedAt}`],
          okJson.viewToken,
          [getEarnTokenSecret()]
        )
      ).toBe(true);
    }

    // 6. Real dwell integration: even if servedAt was 29m50s ago, claiming at +16s with spoofed debounceMs=2500
    //    must NOT pass; claiming after a full 20s viewStartedAt elapsed passes (2h /api/earn window intact).
    const nowReal = Date.now();
    const fakeNowSpy = vi.spyOn(Date, "now");
    try {
      const t0 = nowReal;
      const servedAtNear30m = t0 - 1_790_000;
      const feedToken = signAdImpressionToken(adId, email, servedAtNear30m);

      fakeNowSpy.mockReturnValue(t0);
      const startRes = await POST(
        makeJsonReq("http://localhost:3000/api/feed/view-start", {
          adId,
          token: feedToken,
          servedAt: servedAtNear30m,
          debounceMs: 2500,
        })
      );
      expect(startRes.status).toBe(200);
      const { viewStartedAt, viewToken } = await startRes.json();
      expect(viewStartedAt).toBe(t0);

      // 16s later: would have looked like 18.5s under old 2500ms debounceMs backdating -> MUST fail
      fakeNowSpy.mockReturnValue(t0 + 16_000);
      const tooEarly = await validateEarnSecurityAndPoh({
        adId,
        type: "earn",
        emailKey: email,
        rawEmail: email,
        token: feedToken,
        servedAt: servedAtNear30m,
        viewStartedAt,
        viewToken,
        telemetry: [{ x: 10, y: 20, t: 100, p: 0.5 }],
        bonusSecondsInput: 0,
        adDetail: { poll_options: [] },
      });
      expect(tooEarly.errorResponse?.status).toBe(400);

      // 20.5s later: servedAt is now 30m10.5s old, but view started before 30m -> /api/earn succeeds!
      store.clear();
      fakeNowSpy.mockReturnValue(t0 + 20_500);
      const legit = await validateEarnSecurityAndPoh({
        adId,
        type: "earn",
        emailKey: email,
        rawEmail: email,
        token: feedToken,
        servedAt: servedAtNear30m,
        viewStartedAt,
        viewToken,
        telemetry: [{ x: 12, y: 24, t: 140, p: 0.5 }],
        bonusSecondsInput: 0,
        adDetail: { poll_options: [] },
      });
      expect(legit.errorResponse).toBeUndefined();
      expect(legit.verifiedViewDurationMs).toBeGreaterThanOrEqual(20_000);
    } finally {
      fakeNowSpy.mockRestore();
    }
  });

  it("keeps Edge handleViewStartAction aligned to 30m TTL and server-authoritative viewStartedAt", () => {
    const edgePath = path.join(
      process.cwd(),
      "supabase",
      "functions",
      "earn-payout",
      "engagementActions.ts"
    );
    const src = fs.readFileSync(edgePath, "utf8");
    const fnStart = src.indexOf("export async function handleViewStartAction(");
    expect(fnStart).toBeGreaterThan(0);
    const fnBody = src.slice(fnStart);
    expect(fnBody).toContain("nowMs - parsedServedAt > 1_800_000");
    expect(fnBody).not.toContain("7_200_000");
    expect(fnBody).toContain("const viewStartedAt = nowMs;");
    expect(fnBody).toContain('code: "TOKEN_EXPIRED"');
  });
});

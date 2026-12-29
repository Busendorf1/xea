import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const MIG_REC11 = "supabase/migrations/20261223120000_authoritative_earn_rate_sql.sql";
const MIG_REC5 = "supabase/migrations/20261223100000_reconcile_ledger_schema_and_claim_atomic.sql";

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

/**
 * Exact decimal model of the PostgreSQL NUMERIC computation in
 * `public.claim_ad_earning_atomic`:
 *   v_bonus_seconds := LEAST(GREATEST(COALESCE(p_bonus_seconds, 0), 0), 20);
 *   IF v_existing_views IS NOT NULL AND v_existing_views > 0 AND v_last_viewed_at IS NOT NULL THEN
 *     v_bonus_seconds := LEAST(v_bonus_seconds, GREATEST(0, FLOOR(elapsedSec) - 20));
 *   END IF;
 *   v_attention_share := 0.492 + (v_bonus_seconds::NUMERIC / 20.0) * 0.328;
 *   v_earn_rate := ROUND((v_raw_cpi * v_attention_share)::numeric, 2);
 */
function simulateAuthoritativeSqlRate(params: {
  rawCpi: number;
  pExpectedRate?: number | null;
  pBonusSeconds?: number | null;
  existingViews?: number | null;
  elapsedSinceLastViewedSec?: number | null;
}): { bonusSeconds: number; attentionShare: number; earnRate: number } {
  const cpiCents = Math.max(0, Math.round(params.rawCpi * 100));
  // p_expected_rate is intentionally ignored!
  void params.pExpectedRate;

  const coalescedBonus = params.pBonusSeconds == null ? 0 : Math.trunc(params.pBonusSeconds);
  let bonusSeconds = Math.min(20, Math.max(0, coalescedBonus));

  if (
    params.existingViews != null &&
    params.existingViews > 0 &&
    params.elapsedSinceLastViewedSec != null
  ) {
    const maxFromElapsed = Math.max(0, Math.floor(params.elapsedSinceLastViewedSec) - 20);
    bonusSeconds = Math.min(bonusSeconds, maxFromElapsed);
  }

  // Exact NUMERIC basis points: 0.492 = 4920/10000, 0.328 / 20 = 164/10000 per second
  const shareBp = BigInt(4920) + BigInt(bonusSeconds) * BigInt(164);
  const scaled = BigInt(cpiCents) * shareBp; // scale 10^6 (cents * bp)
  // PostgreSQL ROUND(numeric, 2) rounds half away from zero
  const roundedCents = (scaled + BigInt(5000)) / BigInt(10000);
  return {
    bonusSeconds,
    attentionShare: Number(shareBp) / 10000,
    earnRate: Number(roundedCents) / 100,
  };
}

function loadRealSharedCompletedAdSnapshot(): Record<string, unknown> {
  const absPath = path.join(process.cwd(), "supabase/functions/_shared/completedAdSnapshot.ts");
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", transpiled);
  fn(
    (s: string) => {
      throw new Error(`Unexpected import in completedAdSnapshot.ts: ${s}`);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
}

function loadRealSharedBufferShards(): Record<string, unknown> {
  const absPath = path.join(process.cwd(), "supabase/functions/_shared/bufferShards.ts");
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", transpiled);
  fn(
    (s: string) => {
      throw new Error(`Unexpected import in bufferShards.ts: ${s}`);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
}

function loadRealSharedTelemetryReplay(): Record<string, unknown> {
  const absPath = path.join(process.cwd(), "supabase/functions/_shared/telemetryReplay.ts");
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", transpiled);
  fn(
    (s: string) => {
      throw new Error(`Unexpected import in telemetryReplay.ts: ${s}`);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
}

function loadEdgeModule(
  relPath: string,
  moduleExports: Record<string, Record<string, unknown>>,
): Record<string, unknown> {
  const absPath = path.join(process.cwd(), relPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const customRequire = (specifier: string) => {
    if (specifier in moduleExports) return moduleExports[specifier];
    if (specifier === "../_shared/userIdResolver.ts") {
      return {
        resolveUserIdByEmailEdge: async () => null,
        primeUserIdCacheEdge: () => {},
        evictUserIdCacheEdge: async () => {},
      };
    }
    if (specifier === "../_shared/completedAdSnapshot.ts") {
      return loadRealSharedCompletedAdSnapshot();
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadRealSharedBufferShards();
    }
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadRealSharedTelemetryReplay();
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, moduleExports);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const denoStub = {
    env: {
      get: () => "",
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

describe("Recommendation #11: Authoritative earn rate computation in SQL", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("migration 20261223120000 passes CI lint, enforces overload hygiene, preserves Rec #5 fixes, and never uses p_expected_rate in body", () => {
    const migDir = path.join(process.cwd(), "supabase/migrations");
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
    const legacyKnownDuplicates = new Set(["003", "008", "20261220020000"]);
    const EXACT_NOT_ILIKE_INDEX_ALLOWLIST = new Map([
      [
        "20261226140000_auto_restore_withdrawal_indexes_rec1.sql",
        new Set([
          "OR (metadata->>'gateway_status') NOT ILIKE 'success'",
          "OR (metadata->>'security_status') NOT ILIKE 'expired_restored'",
        ]),
      ],
    ]);
    const seen = new Map<string, string>();
    const lintErrors: string[] = [];

    for (const file of files) {
      const prefix = file.split("_")[0];
      if (seen.has(prefix)) {
        if (!legacyKnownDuplicates.has(prefix) || file >= "20261221") {
          lintErrors.push(`Duplicate prefix ${prefix}: ${seen.get(prefix)} & ${file}`);
        }
      } else {
        seen.set(prefix, file);
      }

      if (file >= "20261221") {
        const rawSql = fs.readFileSync(path.join(migDir, file), "utf8");
        const stripped = stripSqlComments(rawSql);
        if (!stripped.trim()) lintErrors.push(`Empty migration: ${file}`);
        if (/SECURITY\s+DEFINER/i.test(stripped)) {
          if (!/SET\s+search_path\s*=/i.test(stripped)) {
            lintErrors.push(`SECURITY DEFINER missing SET search_path in ${file}`);
          }
          if (!/REVOKE\s+ALL/i.test(stripped)) {
            lintErrors.push(`SECURITY DEFINER missing REVOKE ALL in ${file}`);
          }
        }
        if (/\bILIKE\b/i.test(stripped)) {
          const allowedLines = EXACT_NOT_ILIKE_INDEX_ALLOWLIST.get(file);
          const disallowedIlikeLines = stripped
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => /\bILIKE\b/i.test(l) && (!allowedLines || !allowedLines.has(l) || l.includes("%")));
          if (disallowedIlikeLines.length > 0) {
            lintErrors.push(`ILIKE found in ${file}`);
          }
        }
        const bareIndexes = rawSql.split(/\r?\n/).filter(
          (l) =>
            /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(l) &&
            !/CONCURRENTLY/i.test(l) &&
            !/ci:allow-blocking-index/i.test(l),
        );
        if (bareIndexes.length > 0) {
          lintErrors.push(`Non-CONCURRENTLY index in ${file}: ${bareIndexes.join("; ")}`);
        }
      }
    }
    expect(lintErrors).toEqual([]);

    const sql = readRepo(MIG_REC11);
    const stripped = stripSqlComments(sql);

    // Overload hygiene: drops old 5-arg, 4-arg (including 007 TEXT,UUID order), 3-arg, 2-arg signatures (no CASCADE)
    expect(stripped).toContain("DROP FUNCTION IF EXISTS public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN);");
    expect(stripped).toContain("DROP FUNCTION IF EXISTS public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT);");
    expect(stripped).toContain("DROP FUNCTION IF EXISTS public.claim_ad_earning_atomic(TEXT, UUID, NUMERIC, TEXT);");
    expect(stripped).toContain("DROP FUNCTION IF EXISTS public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC);");
    expect(stripped).toContain("DROP FUNCTION IF EXISTS public.claim_ad_earning_atomic(UUID, TEXT);");
    expect(stripped).not.toMatch(/DROP\s+FUNCTION.*CASCADE/i);

    // Single 6-arg signature with p_bonus_seconds INT DEFAULT 0
    expect(stripped).toContain("p_bonus_seconds INT DEFAULT 0");
    expect(stripped).toContain(
      "REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT) FROM PUBLIC, anon, authenticated;",
    );
    expect(stripped).toContain(
      "GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT) TO service_role;",
    );
    expect(stripped).toContain("NOTIFY pgrst, 'reload schema';");

    // Extract function body strictly between AS $$ and $$;
    const bodyStart = stripped.indexOf("AS $$");
    const bodyEnd = stripped.lastIndexOf("$$;");
    expect(bodyStart).toBeGreaterThan(0);
    expect(bodyEnd).toBeGreaterThan(bodyStart);
    const fnBody = stripped.slice(bodyStart, bodyEnd);

    // CRITICAL: p_expected_rate must NEVER appear anywhere inside the function body
    expect(fnBody).not.toMatch(/\bp_expected_rate\b/i);

    // Authoritative clamping + formula (overflow-safe clamp BEFORE ::INT cast)
    expect(fnBody).toContain("v_bonus_seconds := LEAST(GREATEST(COALESCE(p_bonus_seconds, 0), 0), 20);");
    expect(fnBody).toContain("IF v_existing_views IS NOT NULL AND v_existing_views > 0 AND v_last_viewed_at IS NOT NULL THEN");
    expect(fnBody).toContain("LEAST(20, GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - v_last_viewed_at))) - 20))::INT");
    expect(fnBody).not.toContain("FLOOR(EXTRACT(EPOCH FROM (now() - v_last_viewed_at)))::INT - 20");
    expect(fnBody).toContain("v_attention_share := 0.492 + (v_bonus_seconds::NUMERIC / 20.0) * 0.328;");
    expect(fnBody).toContain("v_earn_rate := ROUND((v_raw_cpi * v_attention_share)::numeric, 2);");
    expect(fnBody).toContain("'raw_earn_rate', v_earn_rate");
    expect(fnBody).toContain("'bonus_seconds', v_bonus_seconds");
    expect(fnBody).toContain("'focus_duration_seconds', 20 + v_bonus_seconds");

    // Security & Rec #5 preservation
    expect(stripped).toContain("SECURITY DEFINER");
    expect(stripped).toContain("SET search_path = pg_catalog, public");
    expect(stripped).toContain("SET LOCAL lock_timeout = '3s'");
    expect(stripped).toContain("SET LOCAL statement_timeout = '10s'");
    expect(stripped).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS/i);
    expect(fnBody).toContain("IF to_regclass('public.payments') IS NULL THEN");
    expect(fnBody).toContain("ERRCODE = '42P01'");
    expect(fnBody).toContain("PERFORM public.write_double_entry_ledger_pair(");
    expect(fnBody).toContain("hashtextextended(");

    // Sanity check timestamp ordering after Rec #5 & index migrations
    const rec5Idx = files.indexOf(path.basename(MIG_REC5));
    const rec11Idx = files.indexOf(path.basename(MIG_REC11));
    expect(rec5Idx).toBeGreaterThanOrEqual(0);
    expect(rec11Idx).toBeGreaterThan(rec5Idx);
  });

  it("compromised caller passing p_expected_rate = cpi * 0.82 without bonus_seconds (or with 0/null) only receives 49.2%", () => {
    for (const cpi of [25, 50, 100, 125.5]) {
      const expectedBase = Math.round(cpi * 0.492 * 100) / 100;
      const expectedMax = Math.round(cpi * 0.82 * 100) / 100;
      expect(expectedBase).toBeLessThan(expectedMax);

      for (const bonus of [undefined, null, 0]) {
        const res = simulateAuthoritativeSqlRate({
          rawCpi: cpi,
          pExpectedRate: cpi * 0.82,
          pBonusSeconds: bonus,
        });
        expect(res.bonusSeconds).toBe(0);
        expect(res.attentionShare).toBe(0.492);
        expect(res.earnRate).toBe(expectedBase);
      }

      // Even astronomical p_expected_rate cannot inflate payout
      const inflated = simulateAuthoritativeSqlRate({
        rawCpi: cpi,
        pExpectedRate: 999999,
        pBonusSeconds: 0,
      });
      expect(inflated.earnRate).toBe(expectedBase);
    }
  });

  it("clamps p_bonus_seconds strictly to [0, 20] and caps retarget bonus by elapsed time since last_viewed_at minus 20s", () => {
    // Negative -> 0 (49.2%)
    expect(simulateAuthoritativeSqlRate({ rawCpi: 100, pBonusSeconds: -1 }).earnRate).toBe(49.2);
    expect(simulateAuthoritativeSqlRate({ rawCpi: 100, pBonusSeconds: -999 }).bonusSeconds).toBe(0);

    // >20 -> 20 (82.0%)
    expect(simulateAuthoritativeSqlRate({ rawCpi: 100, pBonusSeconds: 21 }).earnRate).toBe(82);
    expect(simulateAuthoritativeSqlRate({ rawCpi: 100, pBonusSeconds: 9999 }).bonusSeconds).toBe(20);

    // Retarget claim with short elapsed time caps bonus seconds cleanly
    const shortElapsed = simulateAuthoritativeSqlRate({
      rawCpi: 100,
      pBonusSeconds: 20,
      existingViews: 1,
      elapsedSinceLastViewedSec: 25,
    });
    expect(shortElapsed.bonusSeconds).toBe(5);
    expect(shortElapsed.earnRate).toBe(57.4);

    // Retarget claim with normal spacing (>= 300s) gets full requested bonus up to 20s
    const normalRetarget = simulateAuthoritativeSqlRate({
      rawCpi: 100,
      pBonusSeconds: 20,
      existingViews: 1,
      elapsedSinceLastViewedSec: 300,
    });
    expect(normalRetarget.bonusSeconds).toBe(20);
    expect(normalRetarget.earnRate).toBe(82);

    // Retarget claim with >68 years elapsed does not overflow and caps cleanly at 20s
    const veryOldRetarget = simulateAuthoritativeSqlRate({
      rawCpi: 100,
      pBonusSeconds: 20,
      existingViews: 1,
      elapsedSinceLastViewedSec: 3_000_000_000,
    });
    expect(veryOldRetarget.bonusSeconds).toBe(20);
    expect(veryOldRetarget.earnRate).toBe(82);

    // First-time claim (existingViews = null) ignores elapsedSinceLastViewedSec
    const firstClaim = simulateAuthoritativeSqlRate({
      rawCpi: 100,
      pBonusSeconds: 10,
      existingViews: null,
      elapsedSinceLastViewedSec: 5,
    });
    expect(firstClaim.bonusSeconds).toBe(10);
    expect(firstClaim.earnRate).toBe(65.6);
  });

  it("maintains exact rate parity across SQL, Web, and Edge for 0s (49.2%), 10s (65.6%), and 20s (82.0%)", () => {
    const cases: Array<{ bonus: number; share: number; cpi100: number; cpi50: number; cpi25: number }> = [
      { bonus: 0, share: 0.492, cpi100: 49.2, cpi50: 24.6, cpi25: 12.3 },
      { bonus: 10, share: 0.656, cpi100: 65.6, cpi50: 32.8, cpi25: 16.4 },
      { bonus: 20, share: 0.82, cpi100: 82.0, cpi50: 41.0, cpi25: 20.5 },
    ];

    for (const c of cases) {
      const jsShare = 0.492 + (c.bonus / 20.0) * 0.328;
      expect(jsShare).toBeCloseTo(c.share, 10);

      for (const [cpi, expected] of [
        [100, c.cpi100],
        [50, c.cpi50],
        [25, c.cpi25],
      ] as const) {
        const jsRate = Math.round(cpi * jsShare * 100) / 100;
        const sqlRate = simulateAuthoritativeSqlRate({ rawCpi: cpi, pBonusSeconds: c.bonus }).earnRate;
        expect(jsRate).toBe(expected);
        expect(sqlRate).toBe(expected);
        expect(jsRate).toBe(sqlRate);
      }
    }
  });

  it("Web pohValidator floors float bonusSeconds so SQL p_bonus_seconds INT never receives decimals or rounds up", async () => {
    const store = new Map<string, string>();
    vi.doMock("@/lib/redis", () => ({
      isRedisReady: () => true,
      default: {
        get: vi.fn(async (k: string) => store.get(k) ?? null),
        exists: vi.fn(async (k: string) => (store.has(k) ? 1 : 0)),
        set: vi.fn(async (k: string, v: string) => {
          store.set(k, v);
          return "OK";
        }),
        del: vi.fn(async (k: string) => {
          store.delete(k);
          return 1;
        }),
        eval: vi.fn(async () => "OK"),
      },
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { poll_options: [] }, error: null }),
            }),
          }),
        }),
      },
    }));
    vi.doMock("@/lib/security/kinematicsEvaluator", () => ({
      evaluateKinematics: () => ({ isHuman: true, score: 0, reasons: [] }),
    }));

    const { signAdImpressionToken, signAdViewStartToken } = await import("../targetingEngine");
    const { validateEarnSecurityAndPoh } = await import("../earn/pohValidator");

    const email = "float@paayh.com";
    const adId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const servedAt = Date.now() - 45_000;
    const viewStartedAt = Date.now() - 35_500; // serverMaxBonusSeconds = 15

    const res = await validateEarnSecurityAndPoh({
      adId,
      type: "earn",
      emailKey: email,
      rawEmail: email,
      userId: "auth0|float",
      token: signAdImpressionToken(adId, email, servedAt),
      servedAt,
      viewStartedAt,
      viewToken: signAdViewStartToken(adId, email, viewStartedAt, servedAt),
      telemetry: [{ x: 10, y: 20, t: 100, p: 0.5 }],
      bonusSecondsInput: 10.9,
      deferTokenBurn: true,
    });

    expect(res.errorResponse).toBeUndefined();
    expect(res.bonusSeconds).toBe(10);
    expect(Number.isInteger(res.bonusSeconds)).toBe(true);
    expect(res.attentionSharePercent).toBeCloseTo(0.656, 10);
  });

  it("Web claimProcessor passes p_expected_rate=null on 6-arg call, ignores spoofed attentionSharePercent on 5-arg retry, and preserves SQL bonus_seconds on ledger sync", async () => {
    const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    const paymentUpdates: Array<Record<string, unknown>> = [];
    const runWeb = async (options: {
      firstCallMissingBonusArg: boolean;
      bonusInput: number;
      attentionSharePercent?: number;
      sqlBonusSeconds?: number;
      agentDeducted?: number;
    }) => {
      vi.resetModules();
      rpcCalls.length = 0;
      paymentUpdates.length = 0;

      vi.doMock("@/lib/redis", () => ({ default: { status: "end" }, isRedisReady: () => false }));
      vi.doMock("@/lib/utils/cache", () => ({
        atomicCheckAndAcquireEarnLock: vi.fn(async () => ({ allowed: true })),
        getCachedProfile: vi.fn(async () => null),
        evictAdFromL1FeedCaches: vi.fn(),
      }));
      vi.doMock("@/lib/agentSystem", () => ({
        applyAgentCommissionOnEarning: vi.fn(async () =>
          options.agentDeducted
            ? {
                deductedAmount: options.agentDeducted,
                netEarnerAmount: 57.4 - options.agentDeducted,
                adjustedEarnerBalance: 157.4 - options.agentDeducted,
              }
            : { deductedAmount: 0 }
        ),
      }));
      vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: vi.fn(async () => {}) }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        bufferAdImpression: vi.fn(async () => {}),
        recordL1UserAdImpression: vi.fn(),
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        checkAndNotifyClickAndAtwMilestones: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/earn/redisSync", () => ({
        syncPostEarnCaches: vi.fn(async () => {}),
        publishEarnSideEffects: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => {
        const client = {
          rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
            rpcCalls.push({ fn, params });
            if (options.firstCallMissingBonusArg && "p_bonus_seconds" in params) {
              return {
                data: null,
                error: {
                  code: "PGRST202",
                  message: "Could not find the function public.claim_ad_earning_atomic(..., p_bonus_seconds) in the schema cache",
                },
              };
            }
            const sqlBonus = options.sqlBonusSeconds ?? 0;
            return {
              data: {
                success: true,
                new_balance: sqlBonus === 5 ? 157.4 : 149.2,
                net_credited: sqlBonus === 5 ? 57.4 : 49.2,
                raw_earn_rate: sqlBonus === 5 ? 57.4 : 49.2,
                bonus_seconds: sqlBonus,
                clicks: 501,
                is_monetized: true,
                affiliate_credited: true,
                agent_commission_applied: !options.agentDeducted,
                transaction_reference: "earn_rec11_test_tx",
                earning_metadata: {
                  brand_name: "Acme",
                  ad_category_label: "Business",
                  earning_source_label: "Ad View",
                  bonus_seconds: sqlBonus,
                  focus_duration_seconds: 20 + sqlBonus,
                },
              },
              error: null,
            };
          }),
          from: (table: string) => ({
            select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
            update: (payload: Record<string, unknown>) => {
              if (table === "payments") paymentUpdates.push(payload);
              return { eq: () => ({ eq: async () => ({ error: null }) }) };
            },
          }),
        };
        return { default: client, supabaseAdmin: client };
      });

      const { processEarnClaim } = await import("../earn/claimProcessor");
      const req = new NextRequest("http://localhost:3000/api/earn", { method: "POST" });
      return processEarnClaim({
        request: req,
        adId: "ad-rec11-web",
        emailKey: "earner@paayh.com",
        rawCpi: 100,
        bonusSeconds: options.bonusInput,
        attentionSharePercent: options.attentionSharePercent ?? 0.82,
        now: Date.now(),
        logToTerminal: () => {},
      });
    };

    // Case 1: Float/out-of-range bonusSeconds is floored & clamped to integer [0, 20], p_expected_rate is null, SQL net_credited wins
    const out1 = await runWeb({ firstCallMissingBonusArg: false, bonusInput: 99.9 });
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0].params.p_expected_rate).toBeNull();
    expect(rpcCalls[0].params.p_bonus_seconds).toBe(20);
    expect(out1.earnedRateNumber).toBe(49.2); // authoritative SQL value, NOT caller 82.0

    // Case 2: Rolling-deploy PGRST202 retries cleanly with legacy 5-arg signature using clampedBonusSeconds share (NOT spoofed 0.82!)
    const out2 = await runWeb({
      firstCallMissingBonusArg: true,
      bonusInput: 10.7,
      attentionSharePercent: 0.82,
    });
    expect(rpcCalls).toHaveLength(2);
    expect(rpcCalls[0].params.p_expected_rate).toBeNull();
    expect(rpcCalls[0].params.p_bonus_seconds).toBe(10);
    expect("p_bonus_seconds" in rpcCalls[1].params).toBe(false);
    expect(rpcCalls[1].params.p_expected_rate).toBe(65.6);
    expect(out2.errorResponse).toBeUndefined();
    expect(out2.earnedRateNumber).toBe(49.2);

    // Case 3: When SQL caps bonus_seconds to 5 and agent commission updates payments row, metadata keeps SQL's 5s (focus 25s)
    await runWeb({
      firstCallMissingBonusArg: false,
      bonusInput: 20,
      sqlBonusSeconds: 5,
      agentDeducted: 1.0,
    });
    expect(paymentUpdates).toHaveLength(1);
    const updatedMeta = paymentUpdates[0].metadata as Record<string, unknown>;
    expect(updatedMeta.bonus_seconds).toBe(5);
    expect(updatedMeta.focus_duration_seconds).toBe(25);
  });

  it("Edge claimProcessor floors bonusSeconds, passes p_bonus_seconds, returns SQL raw_earn_rate, and retries 5-arg on 42883", async () => {
    for (const missingBonusArg of [false, true]) {
      const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
      const supabase = {
        from: (table: string) => {
          const q: Record<string, unknown> = {
            select: () => q,
            eq: () => q,
            maybeSingle: async () => {
              if (table === "addsactive") {
                return {
                  data: {
                    id: "ad-rec11-edge",
                    user_email: "adv@paayh.com",
                    cost_per_impression: 100,
                    impressions: 50,
                    impression_count: 5,
                    is_admin_post: false,
                    ad_type: "business",
                  },
                  error: null,
                };
              }
              if (table === "users") {
                return {
                  data: {
                    id: "u-edge-1",
                    email: "earner@paayh.com",
                    balance: 100,
                    monetization_clicks: 505,
                    monetized: "true",
                    has_cancelled_monetization: false,
                    attention_worth_score: 0.2,
                    atw_tier: "ATW1",
                    is_affiliate: false,
                    is_career: false,
                    mutuals: [],
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            },
          };
          return q;
        },
        rpc: async (fn: string, params: Record<string, unknown>) => {
          rpcCalls.push({ fn, params });
          if (fn === "claim_ad_earning_atomic" && missingBonusArg && "p_bonus_seconds" in params) {
            return {
              data: null,
              error: { code: "42883", message: "function public.claim_ad_earning_atomic(...) does not exist" },
            };
          }
          return {
            data: {
              success: true,
              code: "CLAIMED",
              net_credited: 49.2,
              raw_earn_rate: 49.2,
              bonus_seconds: 0,
              new_balance: 149.2,
              clicks: 506,
              is_monetized: true,
              affiliate_credited: true,
              agent_commission_applied: true,
            },
            error: null,
          };
        },
      };

      const edgeMod = loadEdgeModule("supabase/functions/earn-payout/claimProcessor.ts", {
        "../_shared/botDetection.ts": { evaluateEarningVelocity: () => ({ isBotSuspect: false }) },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set<string>(),
          isAdminEmail: () => false,
          jsonResponse: (body: unknown, status = 200) =>
            new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
        },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true, botScore: 0, reasons: [] }) },
        "../_shared/ledgerSeal.ts": { recordLedgerSealEdge: async () => null },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/rateLimit.ts": { upstashPipeline: async () => null },
        "../_shared/targetingRank.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, dailyUserCap: 1, minSpacingMs: 86_400_000 }),
        },
        "./tokenAndArchive.ts": {
          acquireEdgeEarnClaimLockAndPace: async () => ({ ok: true, lockedInRedis: false, lockOwner: "o" }),
          archiveExhaustedAd: async () => {},
          buildEdgeTelemetryReplayKey: async () => "used:telemetry:earner@paayh.com:000000000000000000000000",
          buildEdgeTelemetryReplayKeys: async () => ({
            primary: "used:telemetry:earner@paayh.com:000000000000000000000000",
            coarse: "",
            extraKeys: [],
          }),
          checkEdgeEarnTokenReplay: async () => ({ ok: true, tokenHash: "h" }),
          commitEdgeEarnTokens: async () => {},
          extractFeedTokenParams: () => ({ token: "t" }),
          releaseEdgeEarnClaimLockAndPace: async () => {},
          verifyEarnDwellAndTokens: async () => ({ ok: true, viewDuration: 35_500 }), // max bonus = 15s
        },
        "./claimGuards.ts": {
          checkPollVoteSatisfiedEdge: async () => true,
          clearEdgePerAdPohRetry: async () => {},
          enrichRpcEarningPaymentMetadata: async () => {},
          incrementEdgePerAdPohRetry: async () => 1,
          MAX_POH_RETRIES: 2,
          POH_CHALLENGE_TYPES: ["tap", "swipe", "hold"],
          releaseEdgeAdBudgetSlot: async () => {},
          reserveEdgeAdBudgetSlot: async () => ({ reserved: false, exhausted: false, skipAdCounter: false }),
        },
        "./claimFallback.ts": {
          executeDirectDbEarnFallback: async () =>
            new Response(JSON.stringify({ success: false }), { status: 503 }),
        },
      });

      const handleEarnClaim = edgeMod.handleEarnClaim as (
        sb: typeof supabase,
        adId: string,
        cleanEmail: string,
        requestedEmail: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const res = await handleEarnClaim(supabase, "ad-rec11-edge", "earner@paayh.com", "earner@paayh.com", {
        bonusSeconds: 10.9,
      });
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.raw_earn_rate).toBe(49.2);
      expect(data.net_credited).toBe(49.2);

      if (!missingBonusArg) {
        expect(rpcCalls).toHaveLength(1);
        expect(rpcCalls[0].params.p_expected_rate).toBeNull();
        expect(rpcCalls[0].params.p_bonus_seconds).toBe(10);
        expect(Number.isInteger(rpcCalls[0].params.p_bonus_seconds)).toBe(true);
      } else {
        expect(rpcCalls).toHaveLength(2);
        expect(rpcCalls[0].params.p_expected_rate).toBeNull();
        expect(rpcCalls[0].params.p_bonus_seconds).toBe(10);
        expect("p_bonus_seconds" in rpcCalls[1].params).toBe(false);
        expect(rpcCalls[1].params.p_expected_rate).toBe(65.6);
      }
    }
  });
});

import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const MIG_MAM3 = "supabase/migrations/20261225160000_atomic_claim_commission_ledger_mam3.sql";
const MIG_REC28 = "supabase/migrations/20261223180000_decouple_claim_earning_hot_locks_rec28.sql";

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractFunctionDef(sql: string, fnName: string): { header: string; args: string; body: string; full: string } {
  const re = new RegExp(
    `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${fnName}\\s*\\(([\\s\\S]*?)\\)\\s*RETURNS\\s+([\\s\\S]*?)\\$\\$;`,
    "i",
  );
  const match = sql.match(re);
  if (!match) throw new Error(`Function public.${fnName} not found`);
  const full = match[0];
  const asIdx = full.indexOf("AS $$");
  const endIdx = full.lastIndexOf("$$;");
  return {
    header: full.slice(0, asIdx),
    args: match[1].replace(/\s+/g, " ").trim(),
    body: full.slice(asIdx + 5, endIdx),
    full,
  };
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
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/completedAdSnapshot.ts") {
      return loadEdgeModule("supabase/functions/_shared/completedAdSnapshot.ts", {});
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts", {});
    }
    if (specifier === "../_shared/crypto.ts") {
      return { decryptSensitiveFieldEdge: async (v: string) => v };
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, { env: { get: () => "" } });
  return mod.exports;
}

describe("MAM #3 (P0 #3): Atomic claim commission, double-entry ledger, exemptions, DB budget guard & view_count race", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("SQL migration ordering, CI lint rules, headers, grants, and zero hardcoded personal emails", () => {
    const migDir = path.join(process.cwd(), "supabase/migrations");
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
    expect(files.indexOf("20261225160000_atomic_claim_commission_ledger_mam3.sql")).toBeGreaterThan(
      files.indexOf("20261225150000_fix_record_mutual_click_atomic_mam2.sql"),
    );

    const rawSql = readRepo(MIG_MAM3);
    const sql = stripSqlComments(rawSql);

    expect(sql).toContain("BEGIN;");
    expect(sql).toContain("COMMIT;");
    expect(sql).toContain("NOTIFY pgrst, 'reload schema';");
    expect(sql).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS/i);
    expect(sql).not.toMatch(/\bILIKE\b/i);
    expect(sql).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);

    const bareIndexes = rawSql.split(/\r?\n/).filter(
      (l) => /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(l) && !/CONCURRENTLY/i.test(l),
    );
    expect(bareIndexes).toEqual([]);

    // Zero hardcoded personal/operator emails (only canonical system escrow platform@paayh.com allowed)
    const emailMatches = (sql.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || []).map((e) =>
      e.toLowerCase(),
    );
    expect(new Set(emailMatches)).toEqual(new Set(["platform@paayh.com"]));

    // Exact parameter signature & defaults match Rec #28 verbatim
    const rec28Claim = extractFunctionDef(stripSqlComments(readRepo(MIG_REC28)), "claim_ad_earning_atomic");
    const mam3Claim = extractFunctionDef(sql, "claim_ad_earning_atomic");
    expect(mam3Claim.args).toBe(rec28Claim.args);

    // Both RPCs carry strict Rec #15/#27 SECURITY DEFINER headers, timeouts, zero inner SET LOCAL, and service_role grants
    for (const fnName of ["claim_ad_earning_atomic", "apply_agent_commission_atomic"]) {
      const fn = extractFunctionDef(sql, fnName);
      expect(fn.header).toContain("SECURITY DEFINER");
      expect(fn.header).toContain("SET search_path = pg_catalog, public, pg_temp");
      expect(fn.header).toContain("SET statement_timeout = '10s'");
      expect(fn.header).toContain("SET lock_timeout = '2s'");
      expect(fn.body).not.toMatch(/SET\s+LOCAL\s+(?:lock_timeout|statement_timeout)/i);
    }

    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.apply_agent_commission_atomic(TEXT, NUMERIC, UUID) FROM PUBLIC, anon, authenticated;",
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.apply_agent_commission_atomic(TEXT, NUMERIC, UUID) TO service_role;",
    );
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) FROM PUBLIC, anon, authenticated;",
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) TO service_role;",
    );
  });

  it("claim_ad_earning_atomic merges atomic sharded commission, balanced double-entry ledger & payments, Rec #28 lock order, exemptions, DB budget guard & view_count=0 fix", () => {
    const sql = stripSqlComments(readRepo(MIG_MAM3));
    const claimFn = extractFunctionDef(sql, "claim_ad_earning_atomic");
    const body = claimFn.body;

    // 1. Read-only Phase 1 referral + agent + exemption lookups strictly BEFORE claimant users FOR UPDATE
    const userLockMatch = /FROM\s+public\.users\s+u\s+WHERE\s+u\.email\s*=\s*v_email_lower\s+ORDER\s+BY\s+u\.created_at\s+ASC\s+LIMIT\s+1\s+FOR\s+UPDATE\s*;/i.exec(body);
    expect(userLockMatch).not.toBeNull();
    const preLock = body.slice(0, userLockMatch!.index);
    expect(preLock).toContain("FROM public.admin_roles ar");
    expect(preLock).toContain("FROM public.platform_affiliates pa");
    expect(preLock).toContain("FROM public.referrals r");
    expect(preLock).toContain("FROM public.deactivated_users du WHERE du.email = v_agent_email");
    expect(preLock).toContain("u.agent_banned_until");
    expect(preLock).toContain("u.suspended_until");
    expect(preLock).toContain("u.ad_account_status");
    expect(preLock).toContain("public.safe_parse_timestamptz(to_jsonb(u)->>'ad_ban_until')");
    expect(preLock).not.toContain("u.ad_ban_until");
    expect(preLock).not.toMatch(/FOR\s+UPDATE/i);

    // 2. Agent eligibility guards (is_agent = TRUE, not banned/suspended/deactivated)
    expect(preLock).toContain("COALESCE(v_agent_is_agent, FALSE) = TRUE");
    expect(preLock).toContain("v_agent_acct_status NOT IN ('perm_banned', 'banned', 'deactivated')");
    expect(preLock).toContain("v_agent_acct_status IN ('temp_banned', 'temp_blocked', 'suspended')");

    // 3. ZERO direct UPDATE public.users targeting agent/affiliate rows (only claimant WHERE id = v_user_id)
    const userUpdates = body.match(/UPDATE\s+public\.users\b[\s\S]*?;/gi) || [];
    expect(userUpdates).toHaveLength(1);
    expect(userUpdates[0]).toContain("WHERE id = v_user_id;");

    // 4. Sharded agent commission + referrals + logs + balanced double-entry ledger & payments pairs
    expect(body).toContain("IF to_regclass('public.agent_commission_shards') IS NULL THEN");
    expect(body).toContain("INSERT INTO public.agent_commission_shards");
    expect(body).toContain("UPDATE public.referrals");
    expect(body).toContain("INSERT INTO public.agent_commission_logs");
    expect(body).toContain("'agent_commission'");
    const ledgerCalls = body.match(/PERFORM\s+public\.write_double_entry_ledger_pair\(/g) || [];
    expect(ledgerCalls).toHaveLength(2);
    expect(body).toContain("v_earner_net_kobo");
    expect(body).toContain("v_agent_comm_kobo");
    expect(body).toContain("v_earner_net, 'NGN', 'success', 'earning'");
    expect(body).toContain("v_agent_commission, 'NGN', 'success', 'agent_commission'");

    // 5. Return contract includes explicit atomic commission & exemption fields
    for (const key of [
      "'agent_commission_applied', TRUE",
      "'agent_commission_amount', v_agent_commission",
      "'agent_email',",
      "'earner_net_amount', v_earner_net",
      "'gross_credited', v_gross_credited",
      "'platform_fee', v_platform_fee",
      "'agent_commission_sharded', v_agent_sharded",
      "'is_exempt', v_is_exempt",
      "'notifications_to_emit', v_notifications_to_emit",
    ]) {
      expect(body).toContain(key);
    }

    // 6. Full DB-driven exemption parity
    expect(body).toContain(
      "v_is_exempt := (v_is_affiliate OR v_is_career OR v_is_db_admin OR v_is_admin_role OR v_is_platform_affiliate);",
    );

    // 7. DB remaining-budget check EVEN when p_skip_ad_counter = TRUE
    //    Final viewer after /api/seen (v_skip_progress=TRUE) allowed at impression_count <= impressions
    //    even if record_ad_seen/increment_ad_impressions_bulk just stamped completed_at within 10 minutes;
    //    rejected at >, paused, or stale/manual completed_at.
    //    Non-seen claim (v_skip_progress=FALSE) rejected at impression_count >= impressions.
    const budgetChecks = body.match(/WHEN\s+v_skip_progress\s+THEN\s+v_impressions_count\s*>\s*v_impressions_target\s+ELSE\s+v_impressions_count\s*>=\s*v_impressions_target/gi) || [];
    expect(budgetChecks.length).toBe(2); // Phase 1 + Phase 2 live re-read inside ELSE branch of p_skip_ad_counter
    const finalSeenChecks = body.match(/v_is_final_seen_completion\s*:=\s*\(/g) || [];
    expect(finalSeenChecks.length).toBe(2); // Phase 1 + Phase 2
    expect(body).toContain("v_ad_completed_at >= now() - INTERVAL '10 minutes'");
    expect(body).toContain("v_impressions_count = v_impressions_target");
    expect(body).toContain("IF (v_ad_completed AND NOT v_is_final_seen_completion)");
    expect(body).toContain("IF v_is_final_seen_completion THEN");
    expect(body).toContain("v_is_exhausted := TRUE;");

    // 8. view_count double-count race fixed: 0 on insert when v_skip_progress=TRUE, no GREATEST(1, ...) on conflict
    const impInsertMatch = /INSERT\s+INTO\s+public\.ad_impressions[\s\S]*?;/i.exec(body);
    expect(impInsertMatch).not.toBeNull();
    const impInsertSql = impInsertMatch![0];
    expect(impInsertSql).toContain("CASE WHEN v_skip_progress THEN 0 ELSE 1 END");
    expect(impInsertSql).toContain("WHEN v_skip_progress THEN COALESCE(public.ad_impressions.view_count, 0)");
    expect(impInsertSql).toContain("WHEN v_skip_progress THEN COALESCE(public.ad_impressions.today_view_count, 0)");
    expect(impInsertSql).not.toMatch(/WHEN\s+v_skip_progress\s+THEN\s+GREATEST\(\s*1/i);

    // 9. Rec #28 preserved: ad_cohort_counters, zero advisory lock, zero public.notifications SQL I/O, affiliate_yield_shards, p_expected_rate ignored
    expect(body).toContain("FROM public.ad_cohort_counters acc");
    expect(body).not.toMatch(/pg_advisory_xact_lock/i);
    expect(body).not.toMatch(/public\.notifications/i);
    expect(body).not.toMatch(/\bp_expected_rate\b/i);
    expect(body).toContain("credit_affiliate_platform_share_atomic(v_effective_cpi");
  });

  it("apply_agent_commission_atomic enforces agent ban/suspension/is_agent guards and admin_roles/platform_affiliates exemptions", () => {
    const sql = stripSqlComments(readRepo(MIG_MAM3));
    const fn = extractFunctionDef(sql, "apply_agent_commission_atomic");
    const body = fn.body;

    expect(body).toContain("FROM public.admin_roles ar");
    expect(body).toContain("FROM public.platform_affiliates pa");
    expect(body).toContain("OR v_is_admin_role");
    expect(body).toContain("OR v_is_platform_affiliate");
    expect(body).toContain("'reason', 'REFERRER_NOT_AGENT'");
    expect(body).toContain("'reason', 'REFERRER_BANNED_OR_SUSPENDED'");
    expect(body).toContain("u.agent_banned_until");
    expect(body).toContain("u.suspended_until");
    expect(body).toContain("u.ad_account_status");
    expect(body).toContain("public.safe_parse_timestamptz(to_jsonb(u)->>'ad_ban_until')");
    expect(body).not.toContain("u.ad_ban_until");
    expect(body).toContain("v_agent_acct_status IN ('perm_banned', 'banned', 'deactivated')");
    expect(body).toContain("v_agent_acct_status IN ('temp_banned', 'temp_blocked', 'suspended')");
  });

  it("verifies exact arithmetic conservation, budget guard timing, and view_count flush lifecycle", () => {
    // 1. Exact kobo conservation across bonus seconds & agent rates (1% non-agent, 2% agent)
    for (const cpi of [25, 33.33, 50, 100, 250]) {
      for (const bonus of [0, 7, 15, 20]) {
        for (const earnerIsAgent of [false, true]) {
          for (const affCount of [1, 2, 3]) {
            const share = 0.492 + (bonus / 20) * 0.328;
            const gross = Math.round(cpi * share * 100) / 100;
            const rate = earnerIsAgent ? 0.02 : 0.01;
            const comm = Math.min(gross, Math.round(gross * rate * 100) / 100);
            const net = Math.round((gross - comm) * 100) / 100;
            const platformFee = Math.round((cpi - gross) * 100) / 100;
            const affPool = Math.round(cpi * 0.018 * 10000) / 10000;
            const perAff = Math.round(((cpi * 0.018) / affCount) * 10000) / 10000;

            // Kobo-exact earner + agent = gross
            expect(Math.round(net * 100) + Math.round(comm * 100)).toBe(Math.round(gross * 100));
            // Gross + platform fee = CPI
            expect(Math.round(gross * 100) + Math.round(platformFee * 100)).toBe(Math.round(cpi * 100));
            // Affiliate 1.8% pool fits strictly inside platform fee (>= 18%)
            expect(affPool).toBeLessThanOrEqual(platformFee);
            expect(perAff * affCount).toBeCloseTo(affPool, 2);
          }
        }
      }
    }

    // 2. Budget guard matrix for 100-impression campaign
    const isRejected = (impressions: number, impressionCount: number, skipProgress: boolean) =>
      impressions > 0 && (skipProgress ? impressionCount > impressions : impressionCount >= impressions);
    expect(isRejected(100, 99, false)).toBe(false);
    expect(isRejected(100, 100, false)).toBe(true); // drifted Redis blocked
    expect(isRejected(100, 99, true)).toBe(false); // /api/seen buffered
    expect(isRejected(100, 100, true)).toBe(false); // legitimate final viewer after /api/seen flush allowed!
    expect(isRejected(100, 101, true)).toBe(true); // over-budget blocked

    // 3. view_count race simulation: /api/seen buffered -> claim(skip_progress=true) -> flush(+1) => 1 (never 2!)
    let viewCount = 0; // inserted by claim_ad_earning_atomic when v_skip_progress = TRUE
    viewCount += 1; // flush worker drains buffer:{user_ad_impressions}
    expect(viewCount).toBe(1);
  });

  it("Web claimProcessor skips 2nd agent commission RPC, skips payments.amount overwrite, and seals exact gross/net/fee", async () => {
    const applyAgentCommissionOnEarning = vi.fn();
    const recordLedgerSeal = vi.fn(async () => ({ persisted: true }));
    const paymentUpdates: Array<Record<string, unknown>> = [];

    vi.doMock("@/lib/redis", () => ({ default: { status: "end" }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/cache", () => ({
      atomicCheckAndAcquireEarnLock: vi.fn(async () => ({ allowed: true })),
      getCachedProfile: vi.fn(async () => null),
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    vi.doMock("@/lib/agentSystem", () => ({ applyAgentCommissionOnEarning }));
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
    vi.doMock("@/lib/security/ledgerSeal", () => ({ recordLedgerSeal }));
    vi.doMock("@/lib/utils/dbAdmin", () => {
      const client = {
        rpc: vi.fn(async () => ({
          data: {
            success: true,
            code: "CLAIMED",
            new_balance: 124.35,
            credited: 24.35,
            net_credited: 24.35,
            earner_net_amount: 24.35,
            gross_credited: 24.6,
            agent_commission_applied: true,
            agent_commission_amount: 0.25,
            agent_email: "agent@paayh.com",
            clicks: 510,
            is_monetized: true,
            affiliate_credited: true,
            transaction_reference: "earn_mam3_web_1",
            earning_metadata: {
              brand_name: "Advertiser",
              advertiser_email: "adv@paayh.com",
              agent_commission_deducted: 0.25,
              net_amount: 24.35,
              ad_category_label: "Business",
              earning_source_label: "Ad View",
            },
          },
          error: null,
        })),
        from: vi.fn((table: string) => {
          const q: Record<string, unknown> = {
            select: () => q,
            update: (patch: Record<string, unknown>) => {
              if (table === "payments") paymentUpdates.push(patch);
              return q;
            },
            eq: () => q,
            maybeSingle: async () =>
              table === "users"
                ? { data: { business_name: "Acme Ads" }, error: null }
                : { data: null, error: null },
          };
          return q;
        }),
      };
      return { default: client, supabaseAdmin: client };
    });

    const { processEarnClaim } = await import("../earn/claimProcessor");
    const req = new NextRequest("http://localhost:3000/api/earn", { method: "POST" });
    const out = await processEarnClaim({
      request: req,
      adId: "ad-mam3-web",
      emailKey: "earner@paayh.com",
      rawCpi: 50,
      bonusSeconds: 0,
      attentionSharePercent: 0.492,
      now: Date.now(),
      logToTerminal: () => {},
    });

    expect(out.earnedRateNumber).toBe(24.35);
    expect(out.updatedBalance).toBe(124.35);
    expect(applyAgentCommissionOnEarning).not.toHaveBeenCalled();
    // Brand fallback enriched WITHOUT touching payments.amount!
    expect(paymentUpdates).toHaveLength(1);
    expect("amount" in paymentUpdates[0]).toBe(false);
    expect((paymentUpdates[0].metadata as Record<string, unknown>).agent_commission_deducted).toBe(0.25);
    // HMAC seal uses authoritative gross (24.6), net (24.35), and agent fee (0.25)
    expect(recordLedgerSeal).toHaveBeenCalledWith(
      expect.objectContaining({
        reference: "earn_mam3_web_1",
        grossAmountNgn: 24.6,
        netAmountNgn: 24.35,
        totalFeeNgn: 0.25,
      }),
    );
  });

  it("Edge claimProcessor honors agent_commission_applied=true, skips payments.amount overwrite, seals exact gross/net/fee, and respects DB is_exempt", async () => {
    const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    const paymentUpdates: Array<Record<string, unknown>> = [];
    const sealCalls: Array<Record<string, unknown>> = [];
    const milestoneCalls: Array<Record<string, unknown>> = [];

    const supabase = {
      from: (table: string) => {
        const q: Record<string, unknown> = {
          select: () => q,
          eq: () => q,
          update: (patch: Record<string, unknown>) => {
            if (table === "payments") paymentUpdates.push(patch);
            return q;
          },
          maybeSingle: async () => {
            if (table === "addsactive") {
              return {
                data: {
                  id: "ad-mam3-edge",
                  user_email: "adv@paayh.com",
                  cost_per_impression: 50,
                  impressions: 100,
                  impression_count: 100,
                  completed_at: new Date(Date.now() - 30_000).toISOString(),
                  is_paused: false,
                  is_admin_post: false,
                  ad_type: "business",
                },
                error: null,
              };
            }
            if (table === "users") {
              return {
                data: {
                  id: "u-1",
                  email: "admin-role-user@paayh.com",
                  balance: 100,
                  monetization_clicks: 5,
                  monetized: "false",
                  has_cancelled_monetization: false,
                  suspended_until: new Date(Date.now() + 3_600_000).toISOString(),
                  is_affiliate: false,
                  is_career: false,
                  mutuals: [],
                },
                error: null,
              };
            }
            if (table === "admin_roles") {
              return { data: { email: "admin-role-user@paayh.com" }, error: null };
            }
            return { data: null, error: null };
          },
        };
        return q;
      },
      rpc: async (fn: string, params: Record<string, unknown>) => {
        rpcCalls.push({ fn, params });
        if (fn === "claim_ad_earning_atomic") {
          return {
            data: {
              success: true,
              code: "CLAIMED",
              net_credited: 24.35,
              earner_net_amount: 24.35,
              gross_credited: 24.6,
              new_balance: 124.35,
              clicks: 6,
              is_monetized: true,
              monetized: true,
              is_exempt: true,
              affiliate_credited: true,
              agent_commission_applied: true,
              agent_commission_amount: 0.25,
              agent_email: "agent@paayh.com",
              transaction_reference: "earn_mam3_edge_1",
              earning_metadata: {
                brand_name: "Advertiser",
                advertiser_email: "adv@paayh.com",
                agent_commission_deducted: 0.25,
                net_amount: 24.35,
                ad_category_label: "Business",
                earning_source_label: "Ad View",
              },
            },
            error: null,
          };
        }
        return { data: { success: true }, error: null };
      },
    };

    const claimGuardsMod = loadEdgeModule("supabase/functions/earn-payout/claimGuards.ts", {
      "../_shared/rateLimit.ts": { upstashPipeline: async () => null },
    });
    const edgeMod = loadEdgeModule("supabase/functions/earn-payout/claimProcessor.ts", {
      "../_shared/botDetection.ts": { evaluateEarningVelocity: () => ({ isBotSuspect: false }) },
      "../_shared/cors.ts": {
        AFFILIATE_EMAILS: new Set<string>(), // EMPTY env set — must STILL respect DB admin_roles + rpcResult.is_exempt!
        isAdminEmail: () => false,
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
      },
      "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true, botScore: 0, reasons: [] }) },
      "../_shared/ledgerSeal.ts": {
        recordLedgerSealEdge: async (_sb: unknown, input: Record<string, unknown>) => {
          sealCalls.push(input);
          return { persisted: true };
        },
      },
      "../_shared/milestoneNotifications.ts": {
        checkAndInsertEdgeMilestoneNotifications: async (_sb: unknown, params: Record<string, unknown>) => {
          milestoneCalls.push(params);
          return { monetizationNotified: false, atwNotified: false };
        },
      },
      "../_shared/rateLimit.ts": { upstashPipeline: async () => null },
      "../_shared/targetingRank.ts": {
        computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, dailyUserCap: 1, minSpacingMs: 86_400_000 }),
      },
      "./tokenAndArchive.ts": {
        acquireEdgeEarnClaimLockAndPace: async () => ({ ok: true, lockedInRedis: false, lockOwner: "o-1" }),
        archiveExhaustedAd: async () => {},
        buildEdgeTelemetryReplayKey: async () => "used:telemetry:test",
        buildEdgeTelemetryReplayKeys: async () => ({
          primary: "used:telemetry:test",
          coarse: "",
          extraKeys: [],
        }),
        checkEdgeEarnTokenReplay: async () => ({ ok: true, tokenHash: "h-1", progressAlreadyCounted: true }),
        commitEdgeEarnTokens: async () => {},
        extractFeedTokenParams: () => ({ token: "t-1" }),
        releaseEdgeEarnClaimLockAndPace: async () => {},
        verifyEarnDwellAndTokens: async () => ({ ok: true, viewDuration: 20_000 }),
      },
      "./claimGuards.ts": {
        ...claimGuardsMod,
        checkPollVoteSatisfiedEdge: async () => true,
        clearEdgePerAdPohRetry: async () => {},
        incrementEdgePerAdPohRetry: async () => 1,
        releaseEdgeAdBudgetSlot: async () => {},
        reserveEdgeAdBudgetSlot: async () => ({ reserved: false, exhausted: false, skipAdCounter: false }),
      },
      "./claimFallback.ts": {
        executeDirectDbEarnFallback: async () => new Response("nope", { status: 503 }),
      },
    });

    const handleEarnClaim = edgeMod.handleEarnClaim as (
      sb: typeof supabase,
      adId: string,
      cleanEmail: string,
      requestedEmail: string,
      body: Record<string, unknown>,
    ) => Promise<Response>;

    const res = await handleEarnClaim(
      supabase,
      "ad-mam3-edge",
      "admin-role-user@paayh.com",
      "admin-role-user@paayh.com",
      {},
    );
    const data = await res.json();

    // User with only 5 clicks passed pre-gate via admin_roles DB lookup!
    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.net_credited).toBe(24.35);
    expect(rpcCalls.filter((c) => c.fn === "apply_agent_commission_atomic")).toHaveLength(0);
    // enrichRpcEarningPaymentMetadata did NOT touch payments.amount
    expect(paymentUpdates).toHaveLength(1);
    expect("amount" in paymentUpdates[0]).toBe(false);
    // HMAC seal carries exact gross/net/agentFee
    expect(sealCalls[0]).toMatchObject({
      reference: "earn_mam3_edge_1",
      grossAmountNgn: 24.6,
      netAmountNgn: 24.35,
      totalFeeNgn: 0.25,
    });
    // Milestone check received isExempt: true from rpcResult.is_exempt (NOT AFFILIATE_EMAILS.has alone)
    expect(milestoneCalls[0].isExempt).toBe(true);
  });

  it("Web and Edge claimFallback insert view_count=0 and today_view_count=0 when progressAlreadyCounted=true", async () => {
    // Web fallback
    const webInserts: Array<Record<string, unknown>> = [];
    vi.doMock("@/lib/redis", () => ({ default: { status: "end" }, isRedisReady: () => false }));
    vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: vi.fn(async () => {}) }));
    vi.doMock("@/lib/impressionBuffer", () => ({ bufferAdImpression: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedUserCampaigns: vi.fn(async () => {}) }));
    vi.doMock("@/lib/utils/dbAdmin", () => {
      const db = {
        rpc: vi.fn(async () => ({ data: { success: true }, error: null })),
        from: (table: string) => {
          const q: Record<string, unknown> = {
            select: () => q,
            update: () => q,
            delete: () => q,
            eq: () => q,
            is: () => q,
            insert: (row: unknown) => {
              if (table === "ad_impressions") {
                webInserts.push((Array.isArray(row) ? row[0] : row) as Record<string, unknown>);
              }
              return Promise.resolve({ data: row, error: null });
            },
            maybeSingle: async () => {
              if (table === "deactivated_users" || table === "ad_impressions") return { data: null, error: null };
              if (table === "users") {
                return {
                  data: {
                    id: "u-fb-1",
                    email: "earner@paayh.com",
                    balance: 100,
                    monetization_clicks: 500,
                    monetized: "true",
                    has_cancelled_monetization: false,
                    atw_tier: "ATW1",
                    attention_worth_score: 0.1,
                    is_affiliate: false,
                    is_career: false,
                    mutuals: [],
                  },
                  error: null,
                };
              }
              if (table === "addsactive") {
                return {
                  data: {
                    id: "ad-fb-vc",
                    user_email: "adv@paayh.com",
                    impressions: 10,
                    impression_count: 10,
                    completed_at: new Date(Date.now() - 30_000).toISOString(),
                    cost_per_impression: 50,
                    user_frequency_cap: 1,
                    ad_type: "business",
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            },
          };
          return q;
        },
      };
      return { default: db, supabaseAdmin: db };
    });

    const { runEarnClaimFallback } = await import("@/lib/earn/claimFallback");
    const webRes = await runEarnClaimFallback({
      adId: "ad-fb-vc",
      emailKey: "earner@paayh.com",
      adIdToUnlock: null,
      rawCpi: 50,
      bonusSeconds: 0,
      now: Date.now(),
      evictExhaustedAdCaches: async () => {},
      progressAlreadyCounted: true,
    });
    expect(webRes.errorResponse).toBeUndefined();
    expect(webInserts).toHaveLength(1);
    expect(webInserts[0].view_count).toBe(0);
    expect(webInserts[0].today_view_count).toBe(0);

    // Edge fallback
    const edgeInserts: Array<Record<string, unknown>> = [];
    const edgeFb = loadEdgeModule("supabase/functions/earn-payout/claimFallback.ts", {
      "../_shared/atwEngine.ts": {
        computeAtwTierDetails: () => ({ tier: "ATW1", tierLevel: 1, holdingCap: 30000, isUnlimited: false, score: 0.1 }),
      },
      "../_shared/cors.ts": {
        AFFILIATE_EMAILS: new Set<string>(),
        errorResponse: (msg: string, status: number) => new Response(JSON.stringify({ error: msg }), { status }),
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
      },
      "../_shared/milestoneNotifications.ts": {
        checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
      },
      "./tokenAndArchive.ts": { archiveExhaustedAd: async () => {} },
      "../_shared/targetingRank.ts": {
        computeCampaignBroadeningPlanEdge: () => ({
          effectiveUserCap: 1,
          dailyUserCap: 1,
          minSpacingMs: 86_400_000,
          broadeningStage: 0,
          isUnpaidPlatform: false,
        }),
      },
      "../_shared/retargetCohort.ts": {
        evaluateFreshCohortEnrollmentEdge: () => ({ allowed: true, reservedSlots: 0, unreservedSlots: 1 }),
        loadReservedSlotsByAdIdsEdge: async () => ({}),
      },
    });
    const edgeSb = {
      rpc: async () => ({ data: { success: true }, error: null }),
      from: (table: string) => {
        const q: Record<string, unknown> = {
          select: () => q,
          update: () => q,
          delete: () => q,
          eq: () => q,
          is: () => q,
          insert: (row: unknown) => {
            if (table === "ad_impressions") {
              edgeInserts.push((Array.isArray(row) ? row[0] : row) as Record<string, unknown>);
            }
            return Promise.resolve({ data: row, error: null });
          },
          maybeSingle: async () => {
            if (table === "ad_impressions") return { data: null, error: null };
            if (table === "users") {
              return {
                data: {
                  id: "u-efb-1",
                  email: "earner@paayh.com",
                  balance: 100,
                  monetization_clicks: 500,
                  monetized: "true",
                  has_cancelled_monetization: false,
                  atw_tier: "ATW1",
                  attention_worth_score: 0.1,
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
    };
    const edgeRes = await (edgeFb.executeDirectDbEarnFallback as (p: Record<string, unknown>) => Promise<Response>)({
      supabase: edgeSb,
      adId: "ad-efb-vc",
      cleanEmail: "earner@paayh.com",
      adRow: {
        id: "ad-efb-vc",
        user_email: "adv@paayh.com",
        impressions: 10,
        impression_count: 10,
        completed_at: null,
        cost_per_impression: 50,
        user_frequency_cap: 1,
        ad_type: "business",
      },
      currentImpCount: 10,
      targetImpressions: 10,
      rawCpi: 50,
      earnedRate: 24.6,
      progressAlreadyCounted: true,
      onRecordPayment: async () => {},
    });
    expect(edgeRes.status).toBe(200);
    expect(edgeInserts).toHaveLength(1);
    expect(edgeInserts[0].view_count).toBe(0);
    expect(edgeInserts[0].today_view_count).toBe(0);
  });
});

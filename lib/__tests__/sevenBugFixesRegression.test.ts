import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { validateBookmarkSalesMessage } from "../bookmarks/messageValidation";
import { validateAndComputeAdPricing } from "../ads/pricingEnforcement";
import { ATTENTION_PACE_TTL_SEC } from "../earn/pohTokenBurn";

const readRepoFile = (relPath: string) =>
  fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

const importEdgeModule = (subPath: string): Promise<any> =>
  import(/* @vite-ignore */ `../../supabase/functions/${subPath}`);

describe("Seven Bug Fixes Regression Suite", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("1. Bookmark sales message validation allows normal sales copy & matches Edge mirror", () => {
    const allowedSamples = [
      "20% off today!",
      "₦5,000 only",
      "$10.50 only",
      "Don't miss out",
      "Don’t miss out",
      "Ends 6:00 PM",
      "5-day sale (limited stock)",
      "Buy 1 / get 2nd half price",
      "Data: 10GB for ₦2,000!",
      "Data: text us via the ad button!",
      "Data: image bundle 10GB!",
    ];
    const blockedSamples = [
      "Check https://evil.com now",
      "Visit www.example.ng today",
      "Ping wa.me/2348000000",
      "Open //evil/path",
      "<script>alert(1)</script>",
      "javascript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,hi",
      "data: text/html",
      "data:text",
      "data:image/svg+xml,hi",
      "data:application/javascript,hi",
      "Offer'; DROP TABLE users; --",
      "Offer -- comment",
      "Offer /* comment */",
      "Offer' OR '1'='1",
      "UNION SELECT password FROM users",
      "Price=100",
      "Pipe|delimited",
      "Limited deal 🔥",
    ];

    const edgeSrc = readRepoFile("supabase/functions/campaigns-action/bookmarks.ts");
    const safeMatch = edgeSrc.match(/const SAFE_CHAR_WHITELIST_REGEX = (\/.*\/[a-z]*);/);
    const urlMatch = edgeSrc.match(/const URL_OR_DOMAIN_REGEX =\s*(\/.*\/[a-z]*);/);
    const scriptMatch = edgeSrc.match(/const SCRIPT_OR_SQL_PATTERN_REGEX =\s*(\/.*\/[a-z]*);/);
    expect(safeMatch).toBeTruthy();
    expect(urlMatch).toBeTruthy();
    expect(scriptMatch).toBeTruthy();

    const edgeSafe = eval(safeMatch![1]) as RegExp;
    const edgeUrl = eval(urlMatch![1]) as RegExp;
    const edgeScript = eval(scriptMatch![1]) as RegExp;
    const edgeValidate = (msg: string) => {
      const normalized = msg.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
      return (
        normalized.length > 0 &&
        normalized.length <= 180 &&
        edgeSafe.test(normalized) &&
        !edgeUrl.test(normalized) &&
        !edgeScript.test(normalized)
      );
    };

    for (const msg of allowedSamples) {
      expect(validateBookmarkSalesMessage(msg).valid, `web should allow: ${msg}`).toBe(true);
      expect(edgeValidate(msg), `edge should allow: ${msg}`).toBe(true);
    }
    for (const msg of blockedSamples) {
      expect(validateBookmarkSalesMessage(msg).valid, `web should block: ${msg}`).toBe(false);
      expect(edgeValidate(msg), `edge should block: ${msg}`).toBe(false);
    }

    // Error copy on Web must match the expanded punctuation rules (not the stale ". , ?" message)
    const webEmojiErr = validateBookmarkSalesMessage("Limited deal 🔥");
    expect(webEmojiErr.error).not.toContain("fullstops, commas, and question marks");
    expect(webEmojiErr.error).toContain("₦");
    expect(edgeSrc).toContain(webEmojiErr.error!);
  });

  it("2. Web and Edge share 12s attention_pace TTL and user:last_earn_at dwell anchoring", async () => {
    expect(ATTENTION_PACE_TTL_SEC).toBe(12);

    const webPohSrc = readRepoFile("lib/earn/pohTokenBurn.ts");
    const edgeTokenSrc = readRepoFile("supabase/functions/earn-payout/tokenAndArchive.ts");
    const edgeClaimSrc = readRepoFile("supabase/functions/earn-payout/claimProcessor.ts");
    expect(webPohSrc).toMatch(
      /redisConnection\.set\(\s*globalPaceKey,\s*lockOwner,\s*"EX",\s*ATTENTION_PACE_TTL_SEC,\s*"NX"\s*\)/
    );
    expect(edgeTokenSrc).toContain("export const ATTENTION_PACE_TTL_SEC = 12;");
    const edgePaceSetMatches = edgeTokenSrc.match(
      /\["SET",\s*paceLockKey,\s*lockOwner,\s*"EX",\s*ATTENTION_PACE_TTL_SEC,\s*"NX"\]/g
    );
    expect(edgePaceSetMatches?.length).toBe(2);
    expect(edgeClaimSrc).toMatch(/await upstashPipeline\(postEarnCmds\)\.catch\(\(\) => (?:null|\{\})\);/);
    expect(edgeClaimSrc).toContain(
      '["SET", `user:last_earn_at:${cleanEmail}`, String(Date.now()), "EX", 1800],'
    );

    // Execute real Edge verifyEarnDwellAndTokens with mocked Upstash last_earn_at
    const now = Date.parse("2026-12-22T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const secret = "test-edge-secret-key-for-hmac-32ch!";
    let lastEarnAtResp: string | null = String(now - 5_000); // earned 5s ago!

    vi.stubGlobal("Deno", {
      env: {
        get: (k: string) => {
          if (k === "EARN_TOKEN_SECRET") return secret;
          if (k === "UPSTASH_REDIS_REST_URL") return "https://mock.upstash.io";
          if (k === "UPSTASH_REDIS_REST_TOKEN") return "mock-token";
          return "";
        },
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const cmds = JSON.parse(String(init?.body || "[]"));
        if (Array.isArray(cmds) && cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("user:last_earn_at:")) {
          return new Response(JSON.stringify([{ result: lastEarnAtResp }]), { status: 200 });
        }
        return new Response(JSON.stringify([{ result: null }]), { status: 200 });
      })
    );

    const edgeTokenMod = await importEdgeModule("earn-payout/tokenAndArchive.ts");
    const email = "earner@paayh.com";
    const adId = "11111111-1111-4111-8111-111111111111";
    const servedAt = now - 60_000;
    const viewStartedAt = now - 45_000;
    const token = await edgeTokenMod.signHmacToken(`${adId}:${email}:${servedAt}`, secret);
    const viewToken = await edgeTokenMod.signHmacToken(
      `view:${adId}:${email}:${viewStartedAt}:${servedAt}`,
      secret
    );

    // Pre-started 45s ago, but user earned another ad only 5s ago -> must reject 400 DWELL_TOO_SHORT
    const blocked = await edgeTokenMod.verifyEarnDwellAndTokens({
      adId,
      cleanEmail: email,
      requestedEmail: email,
      body: { token, servedAt, viewToken, viewStartedAt },
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.response.status).toBe(400);
      const body = await blocked.response.json();
      expect(body.code).toBe("DWELL_TOO_SHORT");
    }

    // Earned 25s ago -> effective dwell is 25s (not 45s!)
    lastEarnAtResp = String(now - 25_000);
    const allowed = await edgeTokenMod.verifyEarnDwellAndTokens({
      adId,
      cleanEmail: email,
      requestedEmail: email,
      body: { token, servedAt, viewToken, viewStartedAt },
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.viewDuration).toBe(25_000);
    }
  });

  it("4. Edge claimFallback rolls back addsactive & ad_impressions on BALANCE_CONFLICT (including exhausted ad)", async () => {
    vi.stubGlobal("Deno", { env: { get: () => "" } });
    const { executeDirectDbEarnFallback } = await importEdgeModule(
      "earn-payout/claimFallback.ts"
    );

    const state = {
      ad: {
        id: "ad-edge-1",
        user_email: "adv@paayh.com",
        impressions: 10,
        impression_count: 9,
        completed_at: null as string | null,
        cost_per_impression: 50,
        user_frequency_cap: 1,
        ad_type: "business",
      },
      impressions: [] as Array<Record<string, any>>,
      user: {
        id: "u-edge-1",
        email: "earner@paayh.com",
        balance: 100,
        monetization_clicks: 500,
        monetized: "true",
        has_cancelled_monetization: false,
        atw_tier: "ATW1",
        attention_worth_score: 0,
        is_affiliate: false,
        is_career: false,
        mutuals: [],
      },
    };
    const onRecordPayment = vi.fn(async () => {});
    const simulateConcurrentBalanceChange = { armed: true };

    const mockSupabase: any = {
      rpc: vi.fn(async () => ({ data: null, error: null })),
      from: vi.fn((table: string) => {
        let op: "select" | "update" | "insert" | "delete" = "select";
        let patch: Record<string, any> = {};
        const filters: Array<[string, any]> = [];
        const isNullFilters: string[] = [];

        const matches = (row: Record<string, any>) =>
          filters.every(([k, v]) => row[k] === v) &&
          isNullFilters.every((k) => row[k] == null);

        const exec = () => {
          if (table === "addsactive") {
            if (op === "update" && matches(state.ad)) {
              Object.assign(state.ad, patch);
              return { data: [{ id: state.ad.id }], error: null };
            }
            if (op === "select" && matches(state.ad)) {
              return { data: [{ ...state.ad }], error: null };
            }
            return { data: [], error: null };
          }
          if (table === "ad_impressions") {
            if (op === "insert") {
              const rows = Array.isArray(patch) ? patch : [patch];
              const row = { id: `imp-${state.impressions.length + 1}`, ...rows[0] };
              state.impressions.push(row);
              return { data: [row], error: null };
            }
            if (op === "delete") {
              const before = state.impressions.length;
              state.impressions = state.impressions.filter((r) => !matches(r));
              return { data: before !== state.impressions.length ? [{}] : [], error: null };
            }
            if (op === "select") {
              return { data: state.impressions.filter(matches), error: null };
            }
            return { data: [], error: null };
          }
          if (table === "users") {
            if (op === "update") {
              if (simulateConcurrentBalanceChange.armed) {
                // Simulate another transaction modifying balance right before CAS update
                state.user.balance = 150;
                simulateConcurrentBalanceChange.armed = false;
              }
              if (matches(state.user)) {
                Object.assign(state.user, patch);
                return { data: [{ id: state.user.id }], error: null };
              }
              return { data: [], error: null };
            }
            if (op === "select" && matches(state.user)) {
              return { data: [{ ...state.user }], error: null };
            }
            return { data: [], error: null };
          }
          return { data: [], error: null };
        };

        const builder: any = {
          select: vi.fn(() => builder),
          update: vi.fn((p: Record<string, any>) => {
            op = "update";
            patch = p;
            return builder;
          }),
          insert: vi.fn((p: any) => {
            op = "insert";
            patch = p;
            const res = exec();
            return Promise.resolve(res);
          }),
          delete: vi.fn(() => {
            op = "delete";
            return builder;
          }),
          eq: vi.fn((k: string, v: any) => {
            filters.push([k, v]);
            return builder;
          }),
          is: vi.fn((k: string) => {
            isNullFilters.push(k);
            return builder;
          }),
          maybeSingle: vi.fn(async () => {
            const res = exec();
            return { data: res.data[0] ?? null, error: res.error };
          }),
          then: (resolve: any) => Promise.resolve(exec()).then(resolve),
        };
        return builder;
      }),
    };

    const res = await executeDirectDbEarnFallback({
      supabase: mockSupabase,
      adId: state.ad.id,
      cleanEmail: state.user.email,
      adRow: { ...state.ad },
      currentImpCount: 9,
      targetImpressions: 10,
      rawCpi: 50,
      earnedRate: 24.6,
      onRecordPayment,
    });

    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.code).toBe("BALANCE_CONFLICT");
    // Advertiser impression slot AND completed_at MUST be restored!
    expect(state.ad.impression_count).toBe(9);
    expect(state.ad.completed_at).toBeNull();
    // Inserted ad_impressions row MUST be deleted!
    expect(state.impressions).toHaveLength(0);
    // Payment MUST NOT be recorded and user balance stays at concurrent value 150
    expect(onRecordPayment).not.toHaveBeenCalled();
    expect(state.user.balance).toBe(150);
  });

  it("5. Web claimFallback enforces balance CAS guard, rolls back on conflict, and writes only payments (no wallet_transactions)", async () => {
    const bufferSpy = vi.fn(async () => {});
    const affiliateSpy = vi.fn(async () => {});
    const walletTxInserts: any[] = [];
    const paymentInserts: any[] = [];

    const state = {
      ad: {
        id: "ad-web-1",
        user_email: "adv@paayh.com",
        cost_per_impression: 50,
        user_frequency_cap: 1,
        impressions: 100,
        impression_count: 10,
        completed_at: null as string | null,
        is_paused: false,
        is_admin_post: false,
        ad_type: "business",
      },
      impressions: [] as Array<Record<string, any>>,
      user: {
        id: "u-web-1",
        email: "earner@paayh.com",
        balance: 100,
        monetization_clicks: 500,
        monetized: "true",
        has_cancelled_monetization: false,
        atw_tier: "ATW1",
      },
      raceBalance: true,
    };

    const makeMockClient = () => ({
      rpc: vi.fn(async () => ({ data: null, error: null })),
      from: vi.fn((table: string) => {
        let op: "select" | "update" | "insert" | "delete" = "select";
        let patch: any = null;
        const filters: Array<[string, any]> = [];
        const isNullFilters: string[] = [];
        const matches = (row: Record<string, any>) =>
          filters.every(([k, v]) => row[k] === v) &&
          isNullFilters.every((k) => row[k] == null);
        const exec = () => {
          if (table === "deactivated_users") return { data: [], error: null };
          if (table === "addsactive") {
            if (op === "update" && matches(state.ad)) {
              Object.assign(state.ad, patch);
              return { data: [{ ...state.ad }], error: null };
            }
            if (op === "select" && matches(state.ad)) return { data: [{ ...state.ad }], error: null };
            return { data: [], error: null };
          }
          if (table === "ad_impressions") {
            if (op === "insert") {
              const row = { id: `imp-${state.impressions.length + 1}`, ...patch };
              state.impressions.push(row);
              return { data: [row], error: null };
            }
            if (op === "delete") {
              state.impressions = state.impressions.filter((r) => !matches(r));
              return { data: [], error: null };
            }
            if (op === "select") return { data: state.impressions.filter(matches), error: null };
            return { data: [], error: null };
          }
          if (table === "users") {
            if (op === "update") {
              if (state.raceBalance) {
                state.user.balance = 250;
                state.raceBalance = false;
              }
              if (matches(state.user)) {
                Object.assign(state.user, patch);
                return { data: [{ id: state.user.id }], error: null };
              }
              return { data: [], error: null };
            }
            if (op === "select" && matches(state.user)) return { data: [{ ...state.user }], error: null };
            return { data: [], error: null };
          }
          if (table === "payments" && op === "insert") {
            paymentInserts.push(patch);
            return { data: [patch], error: null };
          }
          if (table === "wallet_transactions" && op === "insert") {
            walletTxInserts.push(patch);
            return { data: [patch], error: null };
          }
          return { data: [], error: null };
        };

        const q: any = {
          select: vi.fn(() => q),
          update: vi.fn((p: any) => {
            op = "update";
            patch = p;
            return q;
          }),
          insert: vi.fn((p: any) => {
            op = "insert";
            patch = p;
            return Promise.resolve(exec());
          }),
          delete: vi.fn(() => {
            op = "delete";
            return q;
          }),
          eq: vi.fn((k: string, v: any) => {
            filters.push([k, v]);
            return q;
          }),
          is: vi.fn((k: string) => {
            isNullFilters.push(k);
            return q;
          }),
          maybeSingle: vi.fn(async () => {
            const res = exec();
            return { data: res.data[0] ?? null, error: res.error };
          }),
          then: (resolve: any) => Promise.resolve(exec()).then(resolve),
        };
        return q;
      }),
    });

    vi.doMock("@/lib/utils/dbAdmin", () => {
      const c = makeMockClient();
      return { default: c, supabaseAdmin: c };
    });
    vi.doMock("@/lib/authHelper", () => ({ isAdminEmail: () => false }));
    vi.doMock("@/lib/redis", () => ({ default: { status: "end" }, isRedisReady: () => false }));
    vi.doMock("@/lib/impressionBuffer", () => ({ bufferAdImpression: bufferSpy }));
    vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: affiliateSpy }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => null),
    }));

    const { runEarnClaimFallback } = await import("../earn/claimFallback");

    // 5a. Balance race -> 409 BALANCE_CONFLICT, rolls back addsactive & ad_impressions, no payment/affiliate
    const raceRes = await runEarnClaimFallback({
      adId: state.ad.id,
      emailKey: state.user.email,
      adIdToUnlock: null,
      rawCpi: 50,
      bonusSeconds: 0,
      now: Date.now(),
      evictExhaustedAdCaches: async () => {},
    });
    expect(raceRes.errorResponse?.status).toBe(409);
    const raceJson = await raceRes.errorResponse!.json();
    expect(raceJson.code).toBe("BALANCE_CONFLICT");
    expect(state.ad.impression_count).toBe(10);
    expect(state.impressions).toHaveLength(0);
    expect(paymentInserts).toHaveLength(0);
    expect(walletTxInserts).toHaveLength(0);
    expect(affiliateSpy).not.toHaveBeenCalled();

    // 5b. Retry succeeds -> writes payments ONLY (zero wallet_transactions!)
    const okRes = await runEarnClaimFallback({
      adId: state.ad.id,
      emailKey: state.user.email,
      adIdToUnlock: null,
      rawCpi: 50,
      bonusSeconds: 0,
      now: Date.now(),
      evictExhaustedAdCaches: async () => {},
    });
    expect(okRes.errorResponse).toBeUndefined();
    expect(state.ad.impression_count).toBe(11);
    expect(state.impressions).toHaveLength(1);
    expect(paymentInserts).toHaveLength(1);
    expect(walletTxInserts).toHaveLength(0);
    expect(affiliateSpy).toHaveBeenCalledTimes(1);
  });

  it("6. Bookmark pending overlay covers 18x10s (3m), summary fallback paginates >500 msgs, and send probe returns exact count", async () => {
    vi.useFakeTimers();
    const nowMs = Date.parse("2026-12-22T12:05:00.000Z");
    vi.setSystemTime(nowMs);
    const currentBucket = Math.floor(nowMs / 10_000);

    const hashes = new Map<string, Map<string, string>>();
    const hset = (k: string, f: string, v: string) => {
      const m = hashes.get(k) || new Map<string, string>();
      m.set(f, v);
      hashes.set(k, m);
    };
    // Message sitting 150s ago (bucket - 15) should STILL be visible; bucket - 18 should not
    hset(`pending:bm_msg:${currentBucket - 15}`, "ad-delayed", `${Math.floor(nowMs / 1000) - 150}|Still visible!`);
    hset(`pending:bm_msg:${currentBucket - 18}`, "ad-expired", `${Math.floor(nowMs / 1000) - 180}|Too old`);

    vi.doMock("@/lib/redis", () => ({
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
      default: {
        status: "ready",
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
        eval: vi.fn(async () => ["OK", "1"]),
        hmget: vi.fn(async (k: string, ...fields: string[]) =>
          fields.map((f) => hashes.get(k)?.get(f) ?? null)
        ),
        mget: vi.fn(async (...keys: string[]) => keys.map(() => null)),
        pipeline: vi.fn(() => {
          const ops: Array<() => [null, unknown]> = [];
          const p: any = {
            hmget: vi.fn((k: string, ...fields: string[]) => {
              ops.push(() => [null, fields.map((f) => hashes.get(k)?.get(f) ?? null)]);
              return p;
            }),
            exec: vi.fn(async () => ops.map((fn) => fn())),
          };
          return p;
        }),
      },
    }));

    // 6b: summary fallback with 650 unread messages across 2 pages
    const adId1 = "11111111-1111-4111-8111-111111111111";
    const allMsgs = Array.from({ length: 650 }, (_, idx) => ({
      id: `m-${idx}`,
      ad_id: adId1,
      created_at: new Date(nowMs - (idx + 1) * 1000).toISOString(),
    }));
    const mockDb: any = {
      rpc: vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } })),
      from: vi.fn((table: string) => {
        let countMode = false;
        const q: any = {
          select: vi.fn((_cols: string, opts?: { count?: string; head?: boolean }) => {
            countMode = Boolean(opts?.count === "exact" && opts?.head);
            return q;
          }),
          eq: vi.fn(() => q),
          in: vi.fn(() => q),
          gt: vi.fn(() => q),
          order: vi.fn(() => q),
          limit: vi.fn(async () => {
            if (table === "ad_bookmarks") {
              return {
                data: [{ ad_id: adId1, created_at: new Date(nowMs - 3_600_000).toISOString() }],
                error: null,
              };
            }
            return { data: [], error: null };
          }),
          range: vi.fn(async (start: number, end: number) => {
            if (table === "ad_bookmark_messages") {
              return { data: allMsgs.slice(start, end + 1), error: null };
            }
            return { data: [], error: null };
          }),
          maybeSingle: vi.fn(async () => {
            if (table === "users") {
              return { data: { bookmarks_last_viewed_at: null }, error: null };
            }
            if (table === "addsactive") {
              return {
                data: {
                  id: adId1,
                  user_email: "adv@paayh.com",
                  impressions: 100,
                  impression_count: 10,
                  bookmark_count: 0, // stale 0 cache
                  completed_at: null,
                  is_paused: false,
                  last_bookmark_message_at: null,
                },
                error: null,
              };
            }
            return { data: null, error: null };
          }),
          then: (resolve: any) => {
            if (table === "ad_bookmarks" && countMode) {
              return Promise.resolve({ count: 42, data: null, error: null }).then(resolve);
            }
            if (table === "addsactive") {
              return Promise.resolve({
                data: [
                  {
                    id: adId1,
                    user_email: "adv@paayh.com",
                    impressions: 100,
                    impression_count: 10,
                    completed_at: null,
                    is_paused: false,
                  },
                ],
                error: null,
              }).then(resolve);
            }
            return Promise.resolve({ data: [], error: null }).then(resolve);
          },
        };
        return q;
      }),
    };
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedUserCampaigns: vi.fn(async () => {}) }));
    vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
      getBookmarkRestrictionStatus: vi.fn(async () => ({ restricted: false })),
    }));

    const buffers = await import("../bookmarks/bookmarkBuffers");
    expect(buffers.BOOKMARK_MSG_PENDING_BUCKET_COUNT).toBe(18);
    const pending = await buffers.getPendingBookmarkMessagesByAdIds(["ad-delayed", "ad-expired"]);
    expect(pending.get("ad-delayed")?.message).toBe("Still visible!");
    expect(pending.has("ad-expired")).toBe(false);

    const summaryMod = await import("../bookmarks/bookmarkSummaryAndToggle");
    const summary = await summaryMod.getBookmarkSummaryForUser("viewer@paayh.com", {
      bypassCache: true,
    });
    expect(summary.unreadCount).toBe(650);

    const campaignMod = await import("../bookmarks/bookmarkCampaignActions");
    const sendRes = await campaignMod.sendBookmarkSalesMessage(
      "adv@paayh.com",
      adId1,
      "20% off today!"
    );
    expect(sendRes.success).toBe(true);
    expect(sendRes.recipientCount).toBe(42);
  });

  it("7. USD pricing validation rejects $0.03, $0.50, ₦760, and large-campaign 0.75*N slop", async () => {
    const db = {} as any;
    const baseInput = {
      adType: "business",
      impressions: 100,
      costPerImpression: 0.2,
      userCountry: "United States",
    };

    // Exact ($20.00) and 1-cent rounding ($19.99 / $20.01) pass
    expect((await validateAndComputeAdPricing(db, { ...baseInput, clientTotalCost: 20.0 })).ok).toBe(true);
    expect((await validateAndComputeAdPricing(db, { ...baseInput, clientTotalCost: 19.99 })).ok).toBe(true);
    expect((await validateAndComputeAdPricing(db, { ...baseInput, clientTotalCost: 20.01 })).ok).toBe(true);

    // $0.03 off and $0.50 (₦750) off must fail
    expect((await validateAndComputeAdPricing(db, { ...baseInput, clientTotalCost: 19.97 })).ok).toBe(false);
    expect((await validateAndComputeAdPricing(db, { ...baseInput, clientTotalCost: 19.5 })).ok).toBe(false);

    // Large campaign (10,000 impressions): old rule allowed ₦7,500 ($5.00) mismatch!
    const largeOk = await validateAndComputeAdPricing(db, {
      ...baseInput,
      impressions: 10_000,
      clientTotalCost: 2000.0,
    });
    expect(largeOk.ok).toBe(true);

    const largeTampered = await validateAndComputeAdPricing(db, {
      ...baseInput,
      impressions: 10_000,
      clientTotalCost: 1995.5,
    });
    expect(largeTampered.ok).toBe(false);

    // Edge mirror uses the exact same tightened tolerances
    // Edge mirror uses the exact same tightened tolerances — execute validateAndComputeAdPricingEdge directly
    vi.stubGlobal("Deno", { env: { get: () => "" } });
    const { validateAndComputeAdPricingEdge } = await importEdgeModule(
      "_shared/adPricing.ts"
    );
    expect((await validateAndComputeAdPricingEdge(db, { ...baseInput, clientTotalCost: 20.0 })).ok).toBe(true);
    expect((await validateAndComputeAdPricingEdge(db, { ...baseInput, clientTotalCost: 19.99 })).ok).toBe(true);
    expect((await validateAndComputeAdPricingEdge(db, { ...baseInput, clientTotalCost: 19.98 })).ok).toBe(false);
    expect((await validateAndComputeAdPricingEdge(db, { ...baseInput, clientTotalCost: 19.5 })).ok).toBe(false);
    expect(
      (
        await validateAndComputeAdPricingEdge(db, {
          ...baseInput,
          impressions: 10_000,
          clientTotalCost: 1995.5,
        })
      ).ok
    ).toBe(false);
    // storedInCanonicalNgn: true with USD client total rounding (300 NGN/imp * 100 = 30,000 NGN = $20.00)
    expect(
      (
        await validateAndComputeAdPricingEdge(db, {
          adType: "business",
          impressions: 100,
          costPerImpression: 300,
          userCountry: "United States",
          storedInCanonicalNgn: true,
          clientTotalCost: 20.0,
        })
      ).ok
    ).toBe(true);
    expect(
      (
        await validateAndComputeAdPricingEdge(db, {
          adType: "business",
          impressions: 100,
          costPerImpression: 300,
          userCountry: "United States",
          storedInCanonicalNgn: true,
          clientTotalCost: 19.99,
        })
      ).ok
    ).toBe(true);
    expect(
      (
        await validateAndComputeAdPricingEdge(db, {
          adType: "business",
          impressions: 100,
          costPerImpression: 300,
          userCountry: "United States",
          storedInCanonicalNgn: true,
          clientTotalCost: 19.98,
        })
      ).ok
    ).toBe(false);
    const edgeAdPricingSrc = readRepoFile("supabase/functions/_shared/adPricing.ts");
    expect(edgeAdPricingSrc).not.toContain("760");
  });

  it("8. Edge/Web claimFallback rollback edge cases: existingImp race, impWriteErr, casErr 503, null balance, holding-cap clicks race, retry attempt>0", async () => {
    vi.stubGlobal("Deno", { env: { get: () => "" } });
    const { executeDirectDbEarnFallback } = await importEdgeModule(
      "earn-payout/claimFallback.ts"
    );

    const makeEdgeHarness = (opts: {
      adImpCount: number | null;
      targetImpressions?: number;
      existingImp?: Record<string, any> | null;
      balance: number | null;
      clicks?: number;
      onBeforeImpUpdate?: (s: any) => void;
      impInsertError?: any;
      casError?: any;
      onBeforeUserUpdate?: (s: any) => void;
      missFirstSlotRollback?: boolean;
    }) => {
      const state = {
        ad: {
          id: "ad-edge-rb",
          user_email: "adv@paayh.com",
          impressions: opts.targetImpressions ?? 10,
          impression_count: opts.adImpCount,
          completed_at: null as string | null,
          cost_per_impression: 50,
          user_frequency_cap: 3,
          campaign_days: 3,
          ad_type: "business",
        },
        impressions: opts.existingImp ? [{ ...opts.existingImp }] : ([] as Array<Record<string, any>>),
        user: {
          id: "u-rb",
          email: "earner@paayh.com",
          balance: opts.balance,
          monetization_clicks: opts.clicks ?? 500,
          monetized: "true",
          has_cancelled_monetization: false,
          atw_tier: "ATW1",
          attention_worth_score: 0,
          is_affiliate: false,
          is_career: false,
          mutuals: [],
        },
        slotRollbackAttempts: 0,
        usedIsBalanceNull: false,
      };
      let firstImpUpdate = true;
      let firstUserUpdate = true;
      let missedRollbackOnce = false;

      const supabase: any = {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "get_ads_reserved_slots") {
            return { data: [], error: null };
          }
          return { data: null, error: null };
        }),
        from: vi.fn((table: string) => {
          let op: "select" | "update" | "insert" | "delete" = "select";
          let patch: any = {};
          const filters: Array<[string, any]> = [];
          const isNullFilters: string[] = [];
          const matches = (row: Record<string, any>) =>
            filters.every(([k, v]) => row[k] === v) &&
            isNullFilters.every((k) => row[k] == null);
          const exec = () => {
            if (table === "addsactive") {
              if (op === "update") {
                const isRollback =
                  typeof patch.impression_count === "number" &&
                  patch.impression_count <= (state.ad.impression_count ?? 0);
                if (isRollback) {
                  state.slotRollbackAttempts++;
                  if (opts.missFirstSlotRollback && !missedRollbackOnce) {
                    missedRollbackOnce = true;
                    state.ad.impression_count = Number(state.ad.impression_count || 0) + 1;
                    return { data: [], error: null };
                  }
                }
                if (matches(state.ad)) {
                  Object.assign(state.ad, patch);
                  return { data: [{ id: state.ad.id }], error: null };
                }
                return { data: [], error: null };
              }
              if (op === "select" && matches(state.ad)) return { data: [{ ...state.ad }], error: null };
              return { data: [], error: null };
            }
            if (table === "ad_impressions") {
              if (op === "insert") {
                if (opts.impInsertError) return { data: null, error: opts.impInsertError };
                const rows = Array.isArray(patch) ? patch : [patch];
                const row = { id: `imp-${state.impressions.length + 1}`, ...rows[0] };
                state.impressions.push(row);
                return { data: [row], error: null };
              }
              if (op === "update") {
                if (firstImpUpdate) {
                  firstImpUpdate = false;
                  opts.onBeforeImpUpdate?.(state);
                }
                const target = state.impressions.find(matches);
                if (target) {
                  Object.assign(target, patch);
                  return { data: [{ id: target.id }], error: null };
                }
                return { data: [], error: null };
              }
              if (op === "delete") {
                state.impressions = state.impressions.filter((r) => !matches(r));
                return { data: [], error: null };
              }
              if (op === "select") return { data: state.impressions.filter(matches), error: null };
              return { data: [], error: null };
            }
            if (table === "users") {
              if (op === "update") {
                if (isNullFilters.includes("balance")) state.usedIsBalanceNull = true;
                if (opts.casError) return { data: [], error: opts.casError };
                if (firstUserUpdate) {
                  firstUserUpdate = false;
                  opts.onBeforeUserUpdate?.(state);
                }
                if (matches(state.user)) {
                  Object.assign(state.user, patch);
                  return { data: [{ id: state.user.id }], error: null };
                }
                return { data: [], error: null };
              }
              if (op === "select" && matches(state.user)) return { data: [{ ...state.user }], error: null };
              return { data: [], error: null };
            }
            return { data: [], error: null };
          };
          const q: any = {
            select: vi.fn(() => q),
            update: vi.fn((p: any) => {
              op = "update";
              patch = p;
              return q;
            }),
            insert: vi.fn((p: any) => {
              op = "insert";
              patch = p;
              return Promise.resolve(exec());
            }),
            delete: vi.fn(() => {
              op = "delete";
              return q;
            }),
            eq: vi.fn((k: string, v: any) => {
              filters.push([k, v]);
              return q;
            }),
            is: vi.fn((k: string) => {
              isNullFilters.push(k);
              return q;
            }),
            maybeSingle: vi.fn(async () => {
              const res = exec();
              return { data: res.data?.[0] ?? null, error: res.error };
            }),
            then: (resolve: any) => Promise.resolve(exec()).then(resolve),
          };
          return q;
        }),
      };
      return { state, supabase };
    };

    // 8a. existingImp concurrent view_count update race -> 409, rolls back addsactive, leaves concurrent row intact!
    const hImpRace = makeEdgeHarness({
      adImpCount: 5,
      balance: 100,
      existingImp: {
        id: "imp-exist",
        ad_id: "ad-edge-rb",
        user_email: "earner@paayh.com",
        view_count: 1,
        today_view_count: 1,
        last_viewed_at: "2026-01-01T00:00:00.000Z",
      },
      onBeforeImpUpdate: (s) => {
        s.impressions[0].view_count = 2;
        s.impressions[0].last_viewed_at = "2026-12-22T01:00:00.000Z";
      },
    });
    const resImpRace = await executeDirectDbEarnFallback({
      supabase: hImpRace.supabase,
      adId: hImpRace.state.ad.id,
      cleanEmail: "earner@paayh.com",
      adRow: { ...hImpRace.state.ad },
      currentImpCount: 5,
      targetImpressions: 10,
      rawCpi: 50,
      earnedRate: 24.6,
      onRecordPayment: async () => {},
    });
    expect(resImpRace.status).toBe(409);
    expect(hImpRace.state.ad.impression_count).toBe(5);
    expect(hImpRace.state.impressions[0].view_count).toBe(2);

    // 8b. impWriteErr on insert -> 409, rolls back addsactive
    const hImpErr = makeEdgeHarness({
      adImpCount: 5,
      balance: 100,
      impInsertError: { code: "23505", message: "duplicate" },
    });
    const resImpErr = await executeDirectDbEarnFallback({
      supabase: hImpErr.supabase,
      adId: hImpErr.state.ad.id,
      cleanEmail: "earner@paayh.com",
      adRow: { ...hImpErr.state.ad },
      currentImpCount: 5,
      targetImpressions: 10,
      rawCpi: 50,
      earnedRate: 24.6,
      onRecordPayment: async () => {},
    });
    expect(resImpErr.status).toBe(409);
    expect(hImpErr.state.ad.impression_count).toBe(5);

    // 8c. casErr -> 503 DB_ERROR, rolls back addsactive & ad_impressions (with retry attempt > 0!)
    const hCasErr = makeEdgeHarness({
      adImpCount: 5,
      balance: 100,
      casError: { message: "timeout" },
      missFirstSlotRollback: true,
    });
    const resCasErr = await executeDirectDbEarnFallback({
      supabase: hCasErr.supabase,
      adId: hCasErr.state.ad.id,
      cleanEmail: "earner@paayh.com",
      adRow: { ...hCasErr.state.ad },
      currentImpCount: 5,
      targetImpressions: 10,
      rawCpi: 50,
      earnedRate: 24.6,
      onRecordPayment: async () => {},
    });
    expect(resCasErr.status).toBe(503);
    expect((await resCasErr.json()).code).toBe("DB_ERROR");
    expect(hCasErr.state.slotRollbackAttempts).toBe(2);
    expect(hCasErr.state.ad.impression_count).toBe(6); // concurrent +1 preserved, our +1 removed (5+1+1-1 = 6)
    expect(hCasErr.state.impressions).toHaveLength(0);

    // 8d. user.balance === null -> uses .is("balance", null) and succeeds
    const hNullBal = makeEdgeHarness({
      adImpCount: null,
      balance: null,
    });
    const resNullBal = await executeDirectDbEarnFallback({
      supabase: hNullBal.supabase,
      adId: hNullBal.state.ad.id,
      cleanEmail: "earner@paayh.com",
      adRow: { ...hNullBal.state.ad },
      currentImpCount: 0,
      targetImpressions: 10,
      rawCpi: 50,
      earnedRate: 24.6,
      onRecordPayment: async () => {},
    });
    expect(resNullBal.status).toBe(200);
    expect(hNullBal.state.usedIsBalanceNull).toBe(true);
    expect(hNullBal.state.user.balance).toBe(24.6);

    // 8e. Holding cap (balance unchanged = 30000), concurrent click increment -> 409 BALANCE_CONFLICT, rolls back slot & imp!
    const hClickRace = makeEdgeHarness({
      adImpCount: 5,
      balance: 30_000,
      clicks: 500,
      onBeforeUserUpdate: (s) => {
        s.user.monetization_clicks = 501; // balance stays 30,000!
      },
    });
    const resClickRace = await executeDirectDbEarnFallback({
      supabase: hClickRace.supabase,
      adId: hClickRace.state.ad.id,
      cleanEmail: "earner@paayh.com",
      adRow: { ...hClickRace.state.ad },
      currentImpCount: 5,
      targetImpressions: 10,
      rawCpi: 50,
      earnedRate: 24.6,
      onRecordPayment: async () => {},
    });
    expect(resClickRace.status).toBe(409);
    expect((await resClickRace.json()).code).toBe("BALANCE_CONFLICT");
    expect(hClickRace.state.ad.impression_count).toBe(5);
    expect(hClickRace.state.impressions).toHaveLength(0);
    expect(hClickRace.state.user.monetization_clicks).toBe(501);
  });

  it("9. Edge handleGetBookmarks 18-bucket pipeline math, handleSendBookmarkMessage exact count & 503 guards, Web summary userRes.error & bustBookmarkMessageCaches(18)", async () => {
    vi.useFakeTimers();
    const nowMs = Date.parse("2026-12-22T12:05:00.000Z");
    vi.setSystemTime(nowMs);
    const nowBucket = Math.floor(nowMs / 10_000);
    const adId1 = "11111111-1111-4111-8111-111111111111";
    const adId2 = "22222222-2222-4222-8222-222222222222";

    vi.stubGlobal("Deno", {
      env: {
        get: (k: string) => {
          if (k === "UPSTASH_REDIS_REST_URL") return "https://mock.upstash.io";
          if (k === "UPSTASH_REDIS_REST_TOKEN") return "mock-token";
          if (k === "EARN_TOKEN_SECRET") return "test-edge-secret-key-for-hmac-32ch!";
          return "";
        },
      },
    });

    const buckets = new Map<string, Map<string, string>>();
    buckets.set(
      `pending:bm_msg:${nowBucket - 15}`,
      new Map([[adId1, `${Math.floor(nowMs / 1000) - 150}|Bucket15 message!`]])
    );
    buckets.set(
      `pending:bm_msg:${nowBucket - 18}`,
      new Map([[adId2, `${Math.floor(nowMs / 1000) - 180}|Too old bucket18`]])
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<any>>;
        const out = cmds.map((cmd) => {
          const op = String(cmd[0]).toUpperCase();
          if (op === "MGET") return { result: cmd.slice(1).map(() => null) };
          if (op === "HMGET") {
            const key = String(cmd[1]);
            const fields = cmd.slice(2).map(String);
            if (key === "buffer:{ad_bookmark_deltas}") return { result: fields.map(() => "3") };
            const h = buckets.get(key);
            return { result: fields.map((f) => h?.get(f) ?? null) };
          }
          if (op === "SMISMEMBER") {
            const key = String(cmd[1]);
            const members = cmd.slice(2).map(String);
            return { result: members.map((m) => (key.startsWith("earned:") && m === adId1 ? 1 : 0)) };
          }
          if (op === "SISMEMBER") return { result: String(cmd[1]).startsWith("earned:") && cmd[2] === adId1 ? 1 : 0 };
          if (op === "GET") return { result: null };
          if (op === "EVAL") return { result: [1, "OK", "1"] };
          return { result: "OK" };
        });
        return new Response(JSON.stringify(out), { status: 200 });
      })
    );

    let probeShouldFail = false;
    const edgeDb: any = {
      rpc: vi.fn(async (fn: string) => {
        if (fn === "get_user_bookmarks_page_atomic") {
          return {
            data: [
              { ad_id: adId1, created_at: new Date(nowMs - 3_600_000).toISOString() },
              { ad_id: adId2, created_at: new Date(nowMs - 3_600_000).toISOString() },
            ],
            error: null,
          };
        }
        return { data: null, error: null };
      }),
      from: vi.fn((table: string) => {
        let countMode = false;
        const q: any = {
          select: vi.fn((_cols: string, opts?: any) => {
            countMode = Boolean(opts?.count === "exact" && opts?.head);
            return q;
          }),
          eq: vi.fn(() => q),
          in: vi.fn(() => q),
          limit: vi.fn(() => q),
          maybeSingle: vi.fn(async () => {
            if (table === "users") return { data: { mutuals: [] }, error: null };
            if (table === "addsactive") {
              return {
                data: {
                  id: adId2,
                  user_email: "adv@paayh.com",
                  impressions: 100,
                  impression_count: 10,
                  bookmark_count: 0,
                  completed_at: null,
                  is_paused: false,
                  last_bookmark_message_at: null,
                },
                error: null,
              };
            }
            return { data: null, error: null };
          }),
          then: (resolve: any) => {
            if (table === "addsactive") {
              return Promise.resolve({
                data: [
                  { id: adId1, user_email: "adv@paayh.com", impressions: 100, impression_count: 10, bookmark_count: 5 },
                  { id: adId2, user_email: "adv@paayh.com", impressions: 100, impression_count: 10, bookmark_count: 2 },
                ],
                error: null,
              }).then(resolve);
            }
            if (table === "ad_bookmarks" && countMode) {
              return Promise.resolve(
                probeShouldFail
                  ? { count: null, data: null, error: { message: "boom" } }
                  : { count: 42, data: null, error: null }
              ).then(resolve);
            }
            return Promise.resolve({ data: [], error: null }).then(resolve);
          },
        };
        return q;
      }),
    };

    const edgeBm = await importEdgeModule("campaigns-action/bookmarks.ts");
    const feedRes = await edgeBm.handleGetBookmarks(edgeDb, "viewer@paayh.com", { peek: true });
    expect(feedRes.status).toBe(200);
    const feedJson = await feedRes.json();
    const ad1Out = feedJson.ads.find((a: any) => a.id === adId1);
    const ad2Out = feedJson.ads.find((a: any) => a.id === adId2);
    // Bucket -15 overlay survived, bucket -18 did NOT, earned offset aligned, and bookmark_count is stripped from public viewer payload (P0 #4)!
    expect(ad1Out?.last_bookmark_message || ad1Out?.bookmark_message?.message).toBe("Bucket15 message!");
    expect(ad1Out?.bookmark_count).toBeUndefined();
    expect(ad1Out?.is_earned ?? ad1Out?.has_earned ?? ad1Out?.alreadyEarned).toBe(true);
    expect(ad2Out?.last_bookmark_message || ad2Out?.bookmark_message?.message || "").not.toBe("Too old bucket18");
    expect(ad2Out?.bookmark_count).toBeUndefined();

    // handleSendBookmarkMessage returns exact count (42) when bookmark_count+delta <= 0
    // Override delta to 0 for send test
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<any>>;
        const out = cmds.map((cmd) => {
          const op = String(cmd[0]).toUpperCase();
          if (op === "HMGET") return { result: ["0"] };
          if (op === "EVAL") return { result: [1, "OK", "1"] };
          if (op === "INCR") return { result: 1 };
          if (op === "EXPIRE") return { result: 1 };
          return { result: null };
        });
        return new Response(JSON.stringify(out), { status: 200 });
      })
    );
    const sendOk = await edgeBm.handleSendBookmarkMessage(edgeDb, "adv@paayh.com", {
      adId: adId2,
      message: "20% off today!",
    });
    expect(sendOk.status).toBe(200);
    expect((await sendOk.json()).recipientCount).toBe(42);

    // probeErr -> 503
    probeShouldFail = true;
    const sendErr = await edgeBm.handleSendBookmarkMessage(
      edgeDb,
      "adv@paayh.com",
      { adId: "33333333-3333-4333-8333-333333333333", message: "20% off today!" }
    );
    expect(sendErr.status).toBe(503);

    // Web bustBookmarkMessageCaches clears all 18 pending buckets
    const hdelCalls: Array<[string, string]> = [];
    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        del: vi.fn(async () => 1),
        hdel: vi.fn(async (k: string, f: string) => {
          hdelCalls.push([k, f]);
          return 1;
        }),
      },
      isRedisReady: () => false,
      scanDeletePattern: vi.fn(async () => 0),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({ recordAdminAuditTrail: vi.fn(async () => {}) }));
    vi.doMock("@/lib/adminHelper", () => ({ isAdminEmail: () => false }));
    vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
      setBookmarkRestrictionCache: vi.fn(async () => {}),
    }));
    const mutMod = await import("../admin/bookmarkMessagesMutations");
    await mutMod.bustBookmarkMessageCaches(adId1);
    expect(hdelCalls).toHaveLength(18);
    expect(hdelCalls.map(([k]) => k)).toContain(`pending:bm_msg:${nowBucket}`);
    expect(hdelCalls.map(([k]) => k)).toContain(`pending:bm_msg:${nowBucket - 17}`);

    // Web summary fallback returns degraded:true on userRes.error (no phantom unread spike)
    vi.doMock("@/lib/utils/dbAdmin", () => {
      const dbMock: any = {
        rpc: vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } })),
        from: vi.fn((table: string) => {
          const q: any = {
            select: vi.fn(() => q),
            eq: vi.fn(() => q),
            in: vi.fn(() => q),
            order: vi.fn(() => q),
            limit: vi.fn(async () =>
              table === "ad_bookmarks"
                ? { data: [{ ad_id: adId1, created_at: new Date(nowMs - 3_600_000).toISOString() }], error: null }
                : { data: [], error: null }
            ),
            maybeSingle: vi.fn(async () =>
              table === "users"
                ? { data: null, error: { message: "users read failed" } }
                : { data: null, error: null }
            ),
          };
          return q;
        }),
      };
      return { default: dbMock, supabaseReadOnly: dbMock };
    });
    const sumMod = await import("../bookmarks/bookmarkSummaryAndToggle");
    const degradedSum = await sumMod.getBookmarkSummaryForUser("usererr@paayh.com", {
      bypassCache: true,
    });
    expect(degradedSum.degraded).toBe(true);
    expect(degradedSum.unreadCount).toBe(0);
  });
});

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
    serveCapture?: (fn: (req: Request) => Promise<Response>) => void;
  } = {},
) {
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
    if (specifier === "https://deno.land/std@0.224.0/http/server.ts") {
      return {
        serve: (fn: (req: Request) => Promise<Response>) => {
          mocks.serveCapture?.(fn);
        },
      };
    }
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    if (specifier === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/savedAudience.ts") {
      return loadEdgeModule("supabase/functions/_shared/savedAudience.ts");
    }
    if (specifier === "./savedAudience.ts") {
      return {
        handleSavedAudienceSummaryEdge: async () => new Response(JSON.stringify({ success: true })),
        handleSavedAudienceCountEdge: async () => new Response(JSON.stringify({ success: true })),
      };
    }
    if (specifier === "./adCredits.ts") {
      return {
        handleGetAdCreditEdge: async () => new Response(JSON.stringify({ credit: null, reachSummary: null })),
        handleSubmitAdCreditAdEdge: async () => new Response(JSON.stringify({ success: true })),
      };
    }
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    UPSTASH_REDIS_REST_URL: "",
    UPSTASH_REDIS_REST_TOKEN: "",
    EARN_TOKEN_SECRET: "test-earn-secret-rec7",
    ADMIN_EMAIL: "admin@paayh.com",
    ...(mocks.env || {}),
  };

  const denoStub = {
    env: {
      get: (k: string) => envMap[k],
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

const makeJson = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const makeError = (error: string, status = 400, extra: Record<string, unknown> = {}) =>
  makeJson({ success: false, error, ...extra }, status);

const makeCorsMod = (envAdmin = "admin@paayh.com") => ({
  errorResponse: makeError,
  handleCorsOptions: () => new Response(null, { status: 204 }),
  jsonResponse: makeJson,
  withCors: (r: Response) => r,
  isAdminEmail: (email: string) =>
    envAdmin
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean)
      .includes(String(email || "").toLowerCase().trim()),
});

function makePostRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://example.supabase.co/functions/v1/campaigns-action", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function makeMockSupabase(
  resolver: (table: string, selectCols: string[], callIdx: number, method: string) => { data?: unknown; error?: unknown },
) {
  const calls: Array<{ table: string; selectCols: string[] }> = [];
  const from = vi.fn((table: string) => {
    const idx = calls.length;
    const entry = { table, selectCols: [] as string[] };
    calls.push(entry);
    let lastMethod = "select";
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn((cols: string) => {
      entry.selectCols.push(cols);
      return chain;
    });
    for (const m of ["eq", "in", "or", "order", "limit", "contains", "is", "gte", "lte"]) {
      chain[m] = vi.fn(() => {
        if (m === "in") lastMethod = "in";
        return chain;
      });
    }
    chain.maybeSingle = vi.fn(async () => resolver(table, entry.selectCols, idx, "maybeSingle"));
    chain.single = vi.fn(async () => resolver(table, entry.selectCols, idx, "single"));
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(resolver(table, entry.selectCols, idx, lastMethod)).then(resolve, reject);
    return chain;
  });
  return { from, calls };
}

function loadRealBehavioralMod() {
  return loadEdgeModule("supabase/functions/_shared/behavioralSegments.ts", {
    moduleExports: {
      "./rateLimit.ts": {
        upstashPipeline: vi.fn(async () => null),
      },
    },
  });
}

function loadRealFeedProfilesMod() {
  return loadEdgeModule("supabase/functions/campaigns-action/feedProfiles.ts", {
    moduleExports: {
      "../_shared/crypto.ts": {
        decryptSensitiveFieldEdge: vi.fn(async (v: string) => v),
      },
      "../_shared/cors.ts": makeCorsMod(),
      "../_shared/rateLimit.ts": {
        upstashPipeline: vi.fn(async () => null),
      },
    },
  });
}

describe("Recommendation #7: Edge get_feed & get_highlights lockdown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("campaigns-action/index.ts auth, block, IP, and mismatch gates", () => {
    function setupIndex(opts: {
      verifiedEmail?: string | null;
      blocked?: boolean;
      blockedIp?: boolean;
      rateLimitAllowed?: boolean;
    }) {
      const handleGetFeed = vi.fn(async () => makeJson({ ads: [], profiles: {} }));
      const handleGetHighlights = vi.fn(async () => makeJson({ highlights: [], profiles: {} }));
      const checkAccountBlockedEdge = vi.fn(async () => ({
        blocked: Boolean(opts.blocked),
        blockType: opts.blocked ? "permanent" : undefined,
        message: opts.blocked ? "Blocked by admin" : undefined,
      }));
      const checkEdgeRateLimit = vi.fn(async () => ({
        allowed: opts.rateLimitAllowed ?? true,
        blockedIp: Boolean(opts.blockedIp),
        remaining: 100,
        retryAfter: opts.rateLimitAllowed === false ? 30 : 0,
      }));
      const scheduleEdgeTrafficRecord = vi.fn();
      const noop = vi.fn(async () => makeJson({ ok: true }));

      let handler!: (req: Request) => Promise<Response>;
      loadEdgeModule("supabase/functions/campaigns-action/index.ts", {
        serveCapture: (fn) => {
          handler = fn;
        },
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => ({})) },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge,
            getVerifiedUserEmail: vi.fn(async () => opts.verifiedEmail ?? null),
          },
          "../_shared/cors.ts": makeCorsMod(),
          "../_shared/rateLimit.ts": { checkEdgeRateLimit },
          "../_shared/securityControls.ts": {
            checkEdgeSecurityControls: vi.fn(async () => ({ allowed: true, statusCode: 200 })),
          },
          "../_shared/trafficTelemetry.ts": { scheduleEdgeTrafficRecord },
          "./engagement.ts": {
            handlePauseOrCancel: noop,
            handleRateListeners: noop,
            handleRecordClick: noop,
            handleRecordHighlightImpression: noop,
            handleRecordSeen: noop,
            handleReportAd: noop,
            handleVotePoll: noop,
          },
          "./feed.ts": { handleGetFeed, handleGetHighlights },
          "./manage.ts": {
            handleBoostCampaignOrHighlight: noop,
            handleCheckCapacity: noop,
            handleListCampaigns: noop,
            handleSubmitAd: noop,
            handleSubmitHighlight: noop,
          },
          "./bookmarks.ts": {
            handleGetBookmarkSummary: noop,
            handleGetBookmarks: noop,
            handleSendBookmarkMessage: noop,
            handleToggleBookmark: noop,
          },
          "./pitch.ts": {
            handleListPitchRequestsEdge: noop,
            handleRequestPitchEdge: noop,
            handleSendPitchEdge: noop,
          },
        },
      });

      return {
        handler,
        handleGetFeed,
        handleGetHighlights,
        checkAccountBlockedEdge,
        checkEdgeRateLimit,
        scheduleEdgeTrafficRecord,
      };
    }

    it("rejects unauthenticated get_feed and get_highlights with 401 and skips handlers", async () => {
      const ctx = setupIndex({ verifiedEmail: null });
      const feedRes = await ctx.handler(makePostRequest({ action: "get_feed" }));
      expect(feedRes.status).toBe(401);
      expect(ctx.handleGetFeed).not.toHaveBeenCalled();
      expect(ctx.scheduleEdgeTrafficRecord).not.toHaveBeenCalled();

      const hlRes = await ctx.handler(makePostRequest({ action: "get_highlights" }));
      expect(hlRes.status).toBe(401);
      expect(ctx.handleGetHighlights).not.toHaveBeenCalled();
    });

    it("blocks banned IPs with 403 IP_BLOCKED on both get_feed and get_highlights", async () => {
      const ctx = setupIndex({ verifiedEmail: "user@test.com", blockedIp: true });
      const feedRes = await ctx.handler(
        makePostRequest({ action: "get_feed" }, { "cf-connecting-ip": "203.0.113.5" }),
      );
      expect(feedRes.status).toBe(403);
      expect((await feedRes.json()).code).toBe("IP_BLOCKED");
      expect(ctx.handleGetFeed).not.toHaveBeenCalled();

      const hlRes = await ctx.handler(
        makePostRequest({ action: "get_highlights" }, { "cf-connecting-ip": "203.0.113.5" }),
      );
      expect(hlRes.status).toBe(403);
      expect((await hlRes.json()).code).toBe("IP_BLOCKED");
      expect(ctx.handleGetHighlights).not.toHaveBeenCalled();
    });

    it("rejects rate-limited get_feed and get_highlights with 429", async () => {
      const ctx = setupIndex({ verifiedEmail: "user@test.com", rateLimitAllowed: false });
      expect((await ctx.handler(makePostRequest({ action: "get_feed" }))).status).toBe(429);
      expect((await ctx.handler(makePostRequest({ action: "get_highlights" }))).status).toBe(429);
    });

    it("rejects x-user-email / body.email session mismatch with 403 on both actions", async () => {
      const ctx = setupIndex({ verifiedEmail: "alice@test.com" });
      const r1 = await ctx.handler(
        makePostRequest({ action: "get_feed", email: "bob@test.com" }),
      );
      expect(r1.status).toBe(403);
      expect(ctx.handleGetFeed).not.toHaveBeenCalled();

      const r2 = await ctx.handler(
        makePostRequest({ action: "get_highlights" }, { "x-user-email": "bob@test.com" }),
      );
      expect(r2.status).toBe(403);
      expect(ctx.handleGetHighlights).not.toHaveBeenCalled();
    });

    it("runs checkAccountBlockedEdge on get_highlights and returns 403 ACCOUNT_BLOCKED", async () => {
      const ctx = setupIndex({ verifiedEmail: "banned@test.com", blocked: true });
      const res = await ctx.handler(makePostRequest({ action: "get_highlights" }));
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe("ACCOUNT_BLOCKED");
      expect(body.blocked).toBe(true);
      expect(ctx.checkAccountBlockedEdge).toHaveBeenCalledWith(expect.anything(), "banned@test.com");
      expect(ctx.handleGetHighlights).not.toHaveBeenCalled();
    });

    it("allows authenticated non-blocked callers on get_feed and get_highlights", async () => {
      const ctx = setupIndex({ verifiedEmail: "ok@test.com" });
      const feedRes = await ctx.handler(
        makePostRequest({ action: " GET_FEED ", email: "ok@test.com" }, { "cf-connecting-ip": "1.2.3.4" }),
      );
      expect(feedRes.status).toBe(200);
      expect(ctx.handleGetFeed).toHaveBeenCalledTimes(1);
      expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith("campaigns:ip:get_feed:1.2.3.4", 120, 60, {
        clientIp: "1.2.3.4",
      });

      const hlRes = await ctx.handler(
        makePostRequest({ action: "get_highlights" }, { "cf-connecting-ip": "5.6.7.8" }),
      );
      expect(hlRes.status).toBe(200);
      expect(ctx.handleGetHighlights).toHaveBeenCalledTimes(1);
      expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
        "campaigns:ip:get_highlights:5.6.7.8",
        3000,
        60,
        { clientIp: "5.6.7.8" },
      );
      expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
        "campaigns:get_highlights:ok@test.com",
        120,
        60,
        { clientIp: "5.6.7.8" },
      );
    });
  });

  describe("feedProfiles.ts sanitizeEdgePublicFeedItems field stripping", () => {
    it("strips private/internal/targeting/bid/budget/moderation fields and keeps mobile UI fields", async () => {
      const { sanitizeEdgePublicFeedItems } = loadRealFeedProfilesMod() as {
        sanitizeEdgePublicFeedItems: (
          items: Array<Record<string, unknown>>,
          viewerEmail?: string | null,
          viewerMutuals?: string[] | null,
          profilesMap?: Record<string, Record<string, unknown>> | null,
        ) => Promise<Array<Record<string, unknown>>>;
      };

      const rawItem = {
        id: "ad-1",
        user_email: "owner@secret.com",
        email: "owner@secret.com",
        user_id: "uid-123",
        title: "Promo",
        ad_content: "Buy now",
        ad_media: "https://cdn.paayh.com/a.jpg",
        ad_type: "product_sales",
        country: "Nigeria",
        category: "Tech",
        interest: ["Tech"],
        industry: ["Software"],
        behavior: ["Shoppers"],
        lifestyle: ["Urban"],
        personality: ["Early adopter"],
        state: "Lagos",
        province: "Ikeja",
        gender: "female",
        employment_status: "employed",
        age_range: "18-35",
        targeting_all: false,
        target_behavior_segments: ["buy_clickers"],
        target_user_emails: ["vip@secret.com"],
        mutual_targets: ["friend@secret.com"],
        mutual_impression_count: 12,
        bid_price: 5000,
        is_bidded: true,
        is_boosted: true,
        boosted_amount: 10000,
        boosted_at: "2026-01-01T00:00:00Z",
        daily_impression_count: 42,
        daily_impression_cap: 100,
        rollover_balance: 55,
        rollover_started_at: "2026-01-01T00:00:00Z",
        last_reset_date: "2026-01-02",
        is_rollover: true,
        broadening_stage: 2,
        admin_statement: "APPROVED:ok",
        is_paused: false,
        scheduled_start_at: "2026-01-01T00:00:00Z",
        scheduled_end_at: "2026-01-10T00:00:00Z",
        expires_at: "2026-01-10T00:00:00Z",
        completed_at: null,
        approved_at: "2026-01-01T00:00:00Z",
        cost_per_impression: 15,
        impressions: 1000,
        impression_count: 200,
        user_frequency_cap: 2,
        daily_retarget_cap: 2,
        highlight_type: "feed",
        allow_bookmark: true,
        is_bookmarked: false,
        poll_question: "Like it?",
        poll_options: ["Yes", "No"],
        earnToken: "tok123",
        verification_token: "tok123",
        served_at: 123456,
      };

      const [sanitized] = await sanitizeEdgePublicFeedItems([rawItem], "viewer@test.com", [], {});

      const forbiddenKeys = [
        "user_email",
        "email",
        "user_id",
        "mutual_targets",
        "target_user_emails",
        "target_behavior_segments",
        "bid_price",
        "is_bidded",
        "is_boosted",
        "boosted_amount",
        "boosted_at",
        "daily_impression_count",
        "daily_impression_cap",
        "rollover_balance",
        "rollover_started_at",
        "last_reset_date",
        "is_rollover",
        "admin_statement",
        "mutual_impression_count",
        "broadening_stage",
        "is_paused",
        "scheduled_start_at",
        "scheduled_end_at",
        "expires_at",
        "completed_at",
        "approved_at",
        "interest",
        "industry",
        "behavior",
        "lifestyle",
        "personality",
        "state",
        "province",
        "gender",
        "employment_status",
        "age_range",
        "targeting_all",
        "cost_per_impression",
        "impressions",
        "impression_count",
        "clicks_poll",
        "bookmark_count",
        "mutual_adds_count",
        "views",
        "is_highest_bidder",
        "guaranteed_hold_mins",
      ];
      for (const k of forbiddenKeys) {
        expect(k in sanitized, `expected ${k} stripped`).toBe(false);
      }

      expect(sanitized.id).toBe("ad-1");
      expect(typeof sanitized.publisher_key).toBe("string");
      expect(sanitized.ad_content).toBe("Buy now");
      expect(sanitized.country).toBe("Nigeria");
      expect(sanitized.category).toBe("Tech");
      expect(sanitized.is_platform_post).toBe(false);
      expect(sanitized.user_frequency_cap).toBe(2);
      expect(sanitized.daily_retarget_cap).toBe(2);
      expect(sanitized.highlight_type).toBe("feed");
      expect(sanitized.allow_bookmark).toBe(true);
      expect(sanitized.earnToken).toBe("tok123");
      expect(sanitized.verification_token).toBe("tok123");
    });
  });

  describe("_shared/behavioralSegments.ts parity and fail-closed checks", () => {
    it("parses JSON/Postgres/CSV lists, fails closed on unknown segments, and evaluates thresholds", async () => {
      const mod = loadRealBehavioralMod() as {
        parseTargetingListEdge: (v: unknown) => string[];
        matchesBehavioralTargetingEdge: (p: Record<string, unknown>) => boolean;
        getUserBehavioralSnapshotEdge: (sb: unknown, email: string) => Promise<Record<string, unknown>>;
        clearEdgeBehaviorCacheForTest: () => void;
      };
      mod.clearEdgeBehaviorCacheForTest();

      expect(mod.parseTargetingListEdge('["buy_clickers","vip@test.com"]')).toEqual([
        "buy_clickers",
        "vip@test.com",
      ]);
      expect(mod.parseTargetingListEdge('{"monetized","top_earners"}')).toEqual([
        "monetized",
        "top_earners",
      ]);
      expect(mod.parseTargetingListEdge("clickers, advertisers_all")).toEqual([
        "clickers",
        "advertisers_all",
      ]);

      // Unknown segment must fail closed
      expect(
        mod.matchesBehavioralTargetingEdge({
          segments: ["future_restricted_cohort"],
          viewerEmail: "a@test.com",
          isMonetized: true,
        }),
      ).toBe(false);

      // OR semantics with target_user_emails
      expect(
        mod.matchesBehavioralTargetingEdge({
          segments: ["top_earners"],
          targetEmails: ["vip@test.com"],
          viewerEmail: "vip@test.com",
          isMonetized: false,
          snapshot: { totalEarned: 0 },
        }),
      ).toBe(true);

      // Rollup error returns zeroed snapshot (fails closed on activity segments)
      const errSb = makeMockSupabase(() => ({ data: null, error: { message: "relation missing" } }));
      const snap = await mod.getUserBehavioralSnapshotEdge(errSb, "nouser@test.com");
      expect(snap.totalClicks).toBe(0);
      expect(snap.buyClicks).toBe(0);
      expect(
        mod.matchesBehavioralTargetingEdge({
          segments: ["buy_clickers"],
          viewerEmail: "nouser@test.com",
          isMonetized: true,
          snapshot: snap,
        }),
      ).toBe(false);
    });

    it("does not poison L1 or L2 Redis cache on transient DB errors", async () => {
      const upstashPipeline = vi.fn(async (_cmds: unknown[][]) => null);
      const mod = loadEdgeModule("supabase/functions/_shared/behavioralSegments.ts", {
        moduleExports: {
          "./rateLimit.ts": { upstashPipeline },
        },
      }) as {
        getUserBehavioralSnapshotEdge: (
          sb: unknown,
          email: string,
        ) => Promise<{ buyClicks: number; totalEarned: number; isAdvertiser: boolean }>;
      };

      let callNum = 0;
      const sb = makeMockSupabase((table) => {
        if (table === "admin_listener_rollup") {
          callNum += 1;
          if (callNum === 1) return { data: null, error: { code: "57014", message: "timeout" } };
          return {
            data: { buy_clicks: 3, total_earned: 900, total_clicks: 6, is_monetized: true },
            error: null,
          };
        }
        if (table === "admin_advertiser_rollup") {
          return { data: { total_spend: 15000, total_ads_count: 2 }, error: null };
        }
        return { data: null, error: null };
      });

      const first = await mod.getUserBehavioralSnapshotEdge(sb, "flaky@test.com");
      expect(first.buyClicks).toBe(0);
      // Must NOT have written a SET to shared L2 Redis when listener query errored
      expect(
        upstashPipeline.mock.calls.some((args) =>
          Array.isArray(args[0]) && (args[0] as unknown[][]).some((cmd) => cmd[0] === "SET"),
        ),
      ).toBe(false);

      // Next healthy call must bypass L1 and fetch real rollup values
      const second = await mod.getUserBehavioralSnapshotEdge(sb, "flaky@test.com");
      expect(second.buyClicks).toBe(3);
      expect(second.totalEarned).toBe(900);
      expect(second.isAdvertiser).toBe(true);
      expect(
        upstashPipeline.mock.calls.some((args) =>
          Array.isArray(args[0]) && (args[0] as unknown[][]).some((cmd) => cmd[0] === "SET"),
        ),
      ).toBe(true);
    });
  });

  describe("feedHighlights.ts column allowlist, account block, and behavioral filtering", () => {
    function loadFeedHighlights(opts: {
      verifiedEmail: string | null;
      blocked?: boolean;
    }) {
      const behavioral = loadRealBehavioralMod();
      const profiles = loadRealFeedProfilesMod();
      const checkAccountBlockedEdge = vi.fn(async () => ({
        blocked: Boolean(opts.blocked),
        blockType: opts.blocked ? "temporary" : undefined,
        message: opts.blocked ? "Suspended" : undefined,
      }));
      const mod = loadEdgeModule("supabase/functions/campaigns-action/feedHighlights.ts", {
        moduleExports: {
          "../_shared/auth.ts": {
            checkAccountBlockedEdge,
            getVerifiedUserEmail: vi.fn(async () => opts.verifiedEmail),
          },
          "../_shared/behavioralSegments.ts": behavioral,
          "../_shared/cors.ts": makeCorsMod(),
          "../_shared/highlightImpressionToken.ts": {
            signHighlightImpressionTokenEdge: vi.fn(async (id: string) => `hlimp_tok_${id}`),
          },
          "../_shared/rateLimit.ts": {
            upstashPipeline: vi.fn(async () => null),
          },
          "../_shared/targeting.ts": {
            normalizeStringList: (v: unknown) =>
              Array.isArray(v)
                ? v.map((x) => String(x).toLowerCase().trim()).filter(Boolean)
                : typeof v === "string"
                  ? v.split(",").map((x) => x.toLowerCase().trim()).filter(Boolean)
                  : [],
          },
          "./bookmarks.ts": {
            checkBookmarkedAdIdsEdge: vi.fn(async () => new Set<string>()),
          },
          "./feedProfiles.ts": profiles,
        },
      });
      return {
        handleGetHighlights: mod.handleGetHighlights as (
          sb: unknown,
          req: Request,
          body: Record<string, unknown>,
          options?: { blockChecked?: boolean },
        ) => Promise<Response>,
        invalidateEdgeHighlightsPoolL1: mod.invalidateEdgeHighlightsPoolL1 as () => void,
        checkAccountBlockedEdge,
      };
    }

    it("preserves targeting columns on unrelated 42703 fallback and skips duplicate block check when blockChecked=true", async () => {
      const ctx = loadFeedHighlights({ verifiedEmail: "viewer@test.com" });
      const nowIso = new Date().toISOString();
      let newsCallCount = 0;
      const sb = makeMockSupabase((table, cols, _idx, method) => {
        if (table === "newsactive") {
          newsCallCount += 1;
          const sel = cols[0] || "";
          if (sel.includes("custom_sponsor_logo")) {
            return {
              data: null,
              error: { code: "42703", message: "column newsactive.custom_sponsor_logo does not exist" },
            };
          }
          return {
            data: [
              {
                id: "hl-pub",
                title: "Public",
                content: "Visible",
                interest: "Tech",
                user_email: "pub@test.com",
                created_at: nowIso,
                campaign_days: 1,
                target_user_emails: null,
                target_behavior_segments: null,
              },
              {
                id: "hl-secret",
                title: "Secret",
                content: "Hidden",
                interest: "Tech",
                user_email: "admin@paayh.com",
                is_admin_post: true,
                created_at: nowIso,
                campaign_days: 1,
                target_user_emails: ["vip@test.com"],
              },
            ],
            error: null,
          };
        }
        if (table === "users") {
          if (method === "in") return { data: [], error: null };
          return { data: { email: "viewer@test.com", interest: ["Tech"], country: "Nigeria" }, error: null };
        }
        return { data: [], error: null };
      });

      const res = await ctx.handleGetHighlights(
        sb,
        makePostRequest({ action: "get_highlights" }),
        {},
        { blockChecked: true },
      );
      expect(res.status).toBe(200);
      expect(ctx.checkAccountBlockedEdge).not.toHaveBeenCalled();
      // 4 sharded pool queries (nigeria + __global__ x feed + status) x 2 (42703 fallback) = 8
      expect(newsCallCount).toBe(8);
      const fallbackNewsCall = sb.calls
        .filter((c) => c.table === "newsactive")
        .find((c) => !String(c.selectCols[0] || "").includes("custom_sponsor_logo"));
      expect(fallbackNewsCall?.selectCols[0]).toContain("target_behavior_segments");
      expect(fallbackNewsCall?.selectCols[0]).toContain("target_user_emails");
      const json = await res.json();
      expect(json.highlights.map((h: Record<string, unknown>) => h.id)).toEqual(["hl-pub"]);

      // Non-42703 DB error fails closed to empty array (clear L1 pool from prior sub-case)
      ctx.invalidateEdgeHighlightsPoolL1();
      const sbErr = makeMockSupabase((table) => {
        if (table === "newsactive") return { data: null, error: { code: "50000", message: "db down" } };
        if (table === "users") return { data: { email: "viewer@test.com" }, error: null };
        return { data: [], error: null };
      });
      const errRes = await ctx.handleGetHighlights(sbErr, makePostRequest({}), {}, { blockChecked: true });
      expect((await errRes.json()).highlights).toEqual([]);

      // Partial migration: target_behavior_segments missing while target_user_emails exists
      // must keep target_user_emails so email-restricted highlights do not leak
      ctx.invalidateEdgeHighlightsPoolL1();
      const sbPartial = makeMockSupabase((table, cols, _idx, method) => {
        if (table === "newsactive") {
          const sel = cols[0] || "";
          if (sel.includes("target_behavior_segments")) {
            return {
              data: null,
              error: { code: "42703", message: "column newsactive.target_behavior_segments does not exist" },
            };
          }
          return {
            data: [
              {
                id: "hl-pub-partial",
                title: "Public",
                content: "Visible",
                interest: "Tech",
                user_email: "pub@test.com",
                created_at: nowIso,
                campaign_days: 1,
                target_user_emails: null,
              },
              {
                id: "hl-vip-partial",
                title: "VIP",
                content: "Hidden",
                interest: "Tech",
                user_email: "admin@paayh.com",
                is_admin_post: true,
                created_at: nowIso,
                campaign_days: 1,
                target_user_emails: ["vip@test.com"],
              },
            ],
            error: null,
          };
        }
        if (table === "users") {
          if (method === "in") return { data: [], error: null };
          return { data: { email: "viewer@test.com", interest: ["Tech"], country: "Nigeria" }, error: null };
        }
        return { data: [], error: null };
      });
      const partialRes = await ctx.handleGetHighlights(
        sbPartial,
        makePostRequest({ action: "get_highlights" }),
        {},
        { blockChecked: true },
      );
      expect(partialRes.status).toBe(200);
      const partialNewsCalls = sbPartial.calls.filter((c) => c.table === "newsactive");
      // 4 sharded pool queries (nigeria + __global__ x feed + status) x 2 (42703 fallback) = 8
      expect(partialNewsCalls).toHaveLength(8);
      const partialFallbackCall = partialNewsCalls.find(
        (c) => !String(c.selectCols[0] || "").includes("target_behavior_segments")
      );
      expect(partialFallbackCall?.selectCols[0]).not.toContain("target_behavior_segments");
      expect(partialFallbackCall?.selectCols[0]).toContain("target_user_emails");
      expect((await partialRes.json()).highlights.map((h: Record<string, unknown>) => h.id)).toEqual([
        "hl-pub-partial",
      ]);
    });

    it("returns 401 when unauthenticated and 403 ACCOUNT_BLOCKED when viewer is blocked", async () => {
      const unauth = loadFeedHighlights({ verifiedEmail: null });
      const sb1 = makeMockSupabase(() => ({ data: [], error: null }));
      expect(
        (await unauth.handleGetHighlights(sb1, makePostRequest({ action: "get_highlights" }), {})).status,
      ).toBe(401);
      expect(sb1.from).not.toHaveBeenCalled();

      const blocked = loadFeedHighlights({ verifiedEmail: "bad@test.com", blocked: true });
      const sb2 = makeMockSupabase(() => ({ data: [], error: null }));
      const res = await blocked.handleGetHighlights(
        sb2,
        makePostRequest({ action: "get_highlights" }),
        {},
      );
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("ACCOUNT_BLOCKED");
      expect(sb2.from).not.toHaveBeenCalled();
    });

    it("never uses select('*'), filters targeted highlights before fallback/broadening, and strips sensitive fields", async () => {
      const ctx = loadFeedHighlights({ verifiedEmail: "viewer@test.com" });
      const nowIso = new Date().toISOString();
      const sb = makeMockSupabase((table, _cols, _idx, method) => {
        if (table === "newsactive") {
          return {
            data: [
              {
                id: "hl-public",
                title: "Public HL",
                content: "Hello",
                interest: "Tech",
                user_email: "pub@test.com",
                created_at: nowIso,
                campaign_days: 1,
                bid_price: 5000,
                is_bidded: true,
                broadening_stage: 2,
                admin_statement: "APPROVED:ok",
                target_behavior_segments: null,
                target_user_emails: null,
                highlight_type: "feed",
              },
              {
                id: "hl-private-email",
                title: "Private Email HL",
                content: "VIP only",
                interest: "Finance",
                user_email: "admin@paayh.com",
                is_admin_post: true,
                created_at: nowIso,
                campaign_days: 1,
                broadening_stage: 2,
                target_user_emails: ["vip@test.com"],
                highlight_type: "feed",
              },
              {
                id: "hl-private-seg",
                title: "Top Earners HL",
                content: "Earners only",
                interest: "Tech",
                user_email: "pub@test.com",
                created_at: nowIso,
                campaign_days: 1,
                target_behavior_segments: ["top_earners"],
                highlight_type: "status",
              },
            ],
            error: null,
          };
        }
        if (table === "users") {
          if (method === "in") return { data: [], error: null };
          return {
            data: {
              email: "viewer@test.com",
              interest: ["Tech"],
              country: "Nigeria",
              state: "Lagos",
              monetized: true,
            },
            error: null,
          };
        }
        if (table === "admin_listener_rollup") {
          return {
            data: {
              is_monetized: true,
              total_earned: 100, // below 500 threshold
              total_focus_seconds: 10,
              total_views: 5,
              total_clicks: 0,
              buy_clicks: 0,
            },
            error: null,
          };
        }
        return { data: [], error: null };
      });

      const res = await ctx.handleGetHighlights(
        sb,
        makePostRequest({ action: "get_highlights" }),
        {},
      );
      expect(res.status).toBe(200);
      const newsCall = sb.calls.find((c) => c.table === "newsactive");
      expect(newsCall).toBeDefined();
      expect(newsCall!.selectCols[0]).not.toBe("*");
      expect(newsCall!.selectCols[0]).toContain("target_behavior_segments");
      expect(newsCall!.selectCols[0]).toContain("target_user_emails");

      const body = await res.json();
      expect(body.highlights.map((h: Record<string, unknown>) => h.id)).toEqual(["hl-public"]);
      const hl = body.highlights[0];
      expect(hl.category).toBe("Tech");
      expect("interest" in hl).toBe(false);
      expect("bid_price" in hl).toBe(false);
      expect("broadening_stage" in hl).toBe(false);
      expect("admin_statement" in hl).toBe(false);
      expect("target_user_emails" in hl).toBe(false);
      expect("target_behavior_segments" in hl).toBe(false);
      expect("user_email" in hl).toBe(false);
    });
  });

  describe("feedAds.ts location gate, shared token scope, behavioral targeting, and NaN guard", () => {
    function loadFeedAds(verifiedEmail: string | null) {
      const behavioral = loadRealBehavioralMod();
      const profiles = loadRealFeedProfilesMod();
      const rateLimitMock = {
        isUpstashQuotaCircuitOpen: () => false,
        upstashPipeline: vi.fn(async () => null),
      };
      const deliveryControlMod = loadEdgeModule("supabase/functions/_shared/deliveryControl.ts");
      const newSignupSupplyMod = loadEdgeModule("supabase/functions/_shared/newSignupSupply.ts", {
        moduleExports: {
          "./deliveryControl.ts": deliveryControlMod,
          "./rateLimit.ts": rateLimitMock,
        },
      });
      const mod = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        moduleExports: {
          "../_shared/auth.ts": {
            evaluateAccountBlockRows: vi.fn(async () => ({ blocked: false })),
            getVerifiedUserEmail: vi.fn(async () => verifiedEmail),
          },
          "../_shared/behavioralSegments.ts": behavioral,
          "../_shared/bookmarkCostGuard.ts": {
            isEdgeDbCircuitOpen: () => true,
          },
          "../_shared/cors.ts": makeCorsMod(),
          "../_shared/rateLimit.ts": rateLimitMock,
          "../_shared/userIdResolver.ts": {
            primeUserIdCacheEdge: () => {},
            resolveUserIdByEmailEdge: vi.fn(async () => null),
          },
          "../_shared/categoryPool.ts": loadEdgeModule("supabase/functions/_shared/categoryPool.ts", {
            moduleExports: {
              "./rateLimit.ts": rateLimitMock,
            },
          }),
          "../_shared/deliveryControl.ts": deliveryControlMod,
          "../_shared/newSignupSupply.ts": newSignupSupplyMod,
          "../_shared/savedAudience.ts": {
            evaluateSavedAudienceDeliveryEdge: () => null,
            extractRetargetAdvertiserIdEdge: () => null,
            loadSavedAudienceEnrolledEdge: async () => ({}),
            matchViewerSavedAudiencesEdge: async () => new Map(),
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({
              isScheduledFuture: false,
              isExpiredPlatformPost: false,
              broadeningStage: 0,
              baseUserCap: 1,
              effectiveUserCap: 1,
              dailyUserCap: 1,
              minSpacingMs: 0,
              urgencyMultiplier: 1,
              isUnpaidPlatform: false,
            }),
            evaluateAdTargeting: () => ({ eligible: true, relevanceScore: 10 }),
            interleaveBiddedAndStandardAds: (arr: unknown[]) => arr,
            rankAndSpaceAds: (arr: unknown[]) => arr,
          },
          "./bookmarks.ts": {
            checkBookmarkedAdIdsEdge: vi.fn(async () => new Set<string>()),
          },
          "./feedProfiles.ts": profiles,
          "./engagementPollVote.ts": {
            normalizePollCountsEdge: () => [],
            normalizePollOptionsEdge: () => [],
          },
          "../_shared/retargetCohort.ts": {
            evaluateFreshCohortEnrollmentEdge: () => ({ allowed: true }),
            loadReservedSlotsByAdIdsEdge: async () => ({}),
          },
        },
      });
      return mod.handleGetFeed as (
        sb: unknown,
        req: Request,
        body: Record<string, unknown>,
      ) => Promise<Response>;
    }

    it("returns 401 when unauthenticated and 503 when account status DB query fails", async () => {
      const unauthFeed = loadFeedAds(null);
      expect(
        (await unauthFeed(makeMockSupabase(() => ({ data: [], error: null })), makePostRequest({}), {})).status,
      ).toBe(401);

      const authFeed = loadFeedAds("viewer@test.com");
      const errSb = makeMockSupabase((table) =>
        table === "users"
          ? { data: null, error: { message: "db down" } }
          : { data: null, error: null },
      );
      const res = await authFeed(errSb, makePostRequest({}), {});
      expect(res.status).toBe(503);
    });

    it("enforces Terms §1.4 location gate for missing, placeholder, and skipped location", async () => {
      const handleGetFeed = loadFeedAds("viewer@test.com");
      for (const scenario of [
        { user: { email: "viewer@test.com", country: null, state: null, location: null }, body: {} },
        { user: { email: "viewer@test.com", country: "PLACEHOLDER", state: "PLACEHOLDER", location: "" }, body: {} },
        { user: { email: "viewer@test.com", country: "Nigeria", state: "Lagos", location: "Ikeja" }, body: { locationSkipped: true } },
      ]) {
        const sb = makeMockSupabase((table) => {
          if (table === "users") return { data: scenario.user, error: null };
          if (table === "deactivated_users") return { data: null, error: null };
          return { data: [], error: null };
        });
        const res = await handleGetFeed(sb, makePostRequest(scenario.body), scenario.body);
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.locationRequired).toBe(true);
        expect(json.ads).toEqual([]);
        expect(json.profiles).toEqual({});
        expect(sb.calls.some((c) => c.table === "addsactive")).toBe(false);
      }
    });

    it("signs sharedAdId with 'shared' scope when location is missing and enforces private targeting on sharedAdId", async () => {
      const handleGetFeed = loadFeedAds("viewer@test.com");
      const publicSharedAd = {
        id: "shared-pub-1",
        user_email: "adv@test.com",
        ad_content: "Shared ad",
        cost_per_impression: 10,
        impressions: 100,
        target_behavior_segments: null,
        target_user_emails: null,
        mutual_targets: null,
      };
      const privateSharedAd = {
        ...publicSharedAd,
        id: "shared-priv-1",
        target_user_emails: ["vip@test.com"],
      };

      const sbNoLoc = makeMockSupabase((table, _cols, _idx, method) => {
        if (table === "users") {
          return { data: method === "in" ? [] : { email: "viewer@test.com", country: null }, error: null };
        }
        if (table === "deactivated_users") return { data: null, error: null };
        if (table === "addsactive") return { data: publicSharedAd, error: null };
        return { data: [], error: null };
      });
      const resNoLoc = await handleGetFeed(sbNoLoc, makePostRequest({}), { sharedAdId: "shared-pub-1" });
      const jsonNoLoc = await resNoLoc.json();
      expect(jsonNoLoc.sharedAdMode).toBe(true);
      expect(jsonNoLoc.ads).toHaveLength(1);
      expect(String(jsonNoLoc.ads[0].verification_token)).toMatch(/^sh:[0-9a-f]+$/);

      const expectedSig = crypto
        .createHmac("sha384", "test-earn-secret-rec7")
        .update(`sh:shared-pub-1:viewer@test.com:${jsonNoLoc.ads[0].served_at}`)
        .digest("hex");
      expect(jsonNoLoc.ads[0].verification_token).toBe(`sh:${expectedSig}`);

      // Targeted shared ad must not leak to non-targeted viewer
      const sbPriv = makeMockSupabase((table) => {
        if (table === "users") return { data: { email: "viewer@test.com", country: "Nigeria" }, error: null };
        if (table === "deactivated_users") return { data: null, error: null };
        if (table === "addsactive") return { data: privateSharedAd, error: null };
        return { data: [], error: null };
      });
      const resPriv = await handleGetFeed(sbPriv, makePostRequest({}), { sharedAdId: "shared-priv-1" });
      const jsonPriv = await resPriv.json();
      expect(jsonPriv.ads).toEqual([]);
      expect(jsonPriv.sharedAdUnavailable).toBe(true);

      // locationSkipped: true forces "shared" scope even when user profile has country
      const sbSkipped = makeMockSupabase((table, _cols, _idx, method) => {
        if (table === "users") {
          return { data: method === "in" ? [] : { email: "viewer@test.com", country: "Nigeria" }, error: null };
        }
        if (table === "deactivated_users") return { data: null, error: null };
        if (table === "addsactive") return { data: publicSharedAd, error: null };
        return { data: [], error: null };
      });
      const resSkipped = await handleGetFeed(sbSkipped, makePostRequest({}), {
        sharedAdId: "shared-pub-1",
        locationSkipped: true,
      });
      const jsonSkipped = await resSkipped.json();
      expect(String(jsonSkipped.ads[0].verification_token)).toMatch(/^sh:[0-9a-f]+$/);

      // Invalid sharedAdId format and offset > 0 return safely
      const resBad = await handleGetFeed(sbSkipped, makePostRequest({}), { sharedAdId: "../bad!" });
      expect((await resBad.json()).sharedAdUnavailable).toBe(true);
      const resOff = await handleGetFeed(sbSkipped, makePostRequest({}), { sharedAdId: "shared-pub-1", offset: 15 });
      const jsonOff = await resOff.json();
      expect(jsonOff.ads).toEqual([]);
      expect(jsonOff.sharedAdMode).toBe(true);
    });

    it("allows exempt viewer (is_career) without location to receive feed ads", async () => {
      const handleGetFeed = loadFeedAds("career@test.com");
      const sb = makeMockSupabase((table, _cols, _idx, method) => {
        if (table === "users") {
          if (method === "in") return { data: [], error: null };
          return { data: { email: "career@test.com", country: null, is_career: true }, error: null };
        }
        if (table === "deactivated_users") return { data: null, error: null };
        if (table === "addsactive") {
          return {
            data: [{ id: "ad-career-1", user_email: "adv@test.com", ad_content: "Hi", cost_per_impression: 10, impressions: 100 }],
            error: null,
          };
        }
        return { data: [], error: null };
      });
      const res = await handleGetFeed(sb, makePostRequest({}), {});
      const json = await res.json();
      expect(json.locationRequired).toBeUndefined();
      expect(json.ads).toHaveLength(1);
      expect(String(json.ads[0].verification_token)).toMatch(/^[0-9a-f]{96}$/);
    });

    it("enforces target_behavior_segments & target_user_emails (with mutual target parity), signs 'feed' token with location, and guards NaN limit/offset", async () => {
      const handleGetFeed = loadFeedAds("viewer@test.com");
      const ads = [
        {
          id: "ad-pub",
          user_email: "adv@test.com",
          ad_content: "Public",
          cost_per_impression: 10,
          impressions: 100,
          impression_count: 1,
          bid_price: 900,
          is_bidded: true,
        },
        {
          id: "ad-vip-only",
          user_email: "admin@paayh.com",
          is_admin_post: true,
          ad_content: "VIP Broadcast",
          target_user_emails: ["vip@test.com"],
        },
        {
          id: "ad-mutual-bypass",
          user_email: "adv2@test.com",
          ad_content: "Mutual Target",
          target_user_emails: ["someoneelse@test.com"],
          mutual_targets: ["viewer@test.com"],
        },
        {
          id: "ad-buy-clickers",
          user_email: "adv3@test.com",
          ad_content: "Buy Clickers Only",
          target_behavior_segments: ["buy_clickers"],
        },
      ];
      const sb = makeMockSupabase((table, _cols, _idx, method) => {
        if (table === "users") {
          if (method === "in") return { data: [], error: null };
          return {
            data: {
              email: "viewer@test.com",
              country: "Nigeria",
              state: "Lagos",
              location: "Ikeja",
              monetized: true,
            },
            error: null,
          };
        }
        if (table === "deactivated_users") return { data: null, error: null };
        if (table === "addsactive") return { data: ads, error: null };
        if (table === "admin_listener_rollup") {
          return { data: { buy_clicks: 0, total_clicks: 0 }, error: null };
        }
        return { data: [], error: null };
      });

      const res = await handleGetFeed(sb, makePostRequest({}), {
        limit: "not-a-number",
        offset: "also-nan",
      });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.ads.map((a: Record<string, unknown>) => a.id)).toEqual([
        "ad-pub",
        "ad-mutual-bypass",
      ]);
      // Location enabled -> signed with "feed" scope (no "sh:" prefix)
      expect(String(json.ads[0].verification_token)).toMatch(/^[0-9a-f]{96}$/);
      // Sensitive fields stripped
      expect("bid_price" in json.ads[0]).toBe(false);
      expect("user_email" in json.ads[0]).toBe(false);
      expect("mutual_targets" in json.ads[1]).toBe(false);
    });

    it("parses Postgres array string viewer mutuals so is_mutual and display_mutual_button are accurate", async () => {
      const handleGetFeed = loadFeedAds("viewer@test.com");
      const sb = makeMockSupabase((table, _cols, _idx, method) => {
        if (table === "users") {
          if (method === "in") return { data: [], error: null };
          return {
            data: {
              email: "viewer@test.com",
              country: "Nigeria",
              state: "Lagos",
              location: "Ikeja",
              mutuals: "{friend@test.com,peer@test.com}",
            },
            error: null,
          };
        }
        if (table === "deactivated_users") return { data: null, error: null };
        if (table === "addsactive") {
          return {
            data: [
              {
                id: "ad-friend",
                user_email: "friend@test.com",
                ad_content: "From friend",
                cost_per_impression: 10,
                impressions: 100,
                display_mutual_button: true,
              },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      });

      const res = await handleGetFeed(sb, makePostRequest({}), {});
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.ads).toHaveLength(1);
      expect(json.ads[0].is_mutual).toBe(true);
      expect(json.ads[0].display_mutual_button).toBe(false);
    });
  });

  describe("Web parity alignments (Rec #7)", () => {
    beforeEach(() => {
      vi.resetModules();
    });

    afterEach(() => {
      vi.doUnmock("@/lib/utils/dbAdmin");
      vi.doUnmock("@/lib/utils/cache");
      vi.doUnmock("@/lib/redis");
      vi.doUnmock("@/lib/highlights/highlightLifecycle");
      vi.doUnmock("@/lib/edgeRateLimit");
      vi.doUnmock("@/lib/impressionBuffer");
      vi.doUnmock("@/lib/targeting/behavioralSegments");
      vi.doUnmock("@/lib/authHelper");
    });

    it("fails closed on unknown behavioral segments in Web behavioralSegmentDefs.ts", async () => {
      const { matchesBehavioralTargeting } = await import("../targeting/behavioralSegmentDefs");

      expect(
        matchesBehavioralTargeting({
          segments: ["future_restricted_cohort"],
          viewerEmail: "viewer@test.com",
          isMonetized: true,
        }),
      ).toBe(false);

      // OR semantics still honor explicit targetEmails
      expect(
        matchesBehavioralTargeting({
          segments: ["future_restricted_cohort"],
          targetEmails: ["vip@test.com"],
          viewerEmail: "vip@test.com",
          isMonetized: false,
        }),
      ).toBe(true);

      // "all" and unrestricted posts remain visible
      expect(
        matchesBehavioralTargeting({
          segments: ["all"],
          viewerEmail: "viewer@test.com",
          isMonetized: false,
        }),
      ).toBe(true);
      expect(
        matchesBehavioralTargeting({
          segments: [],
          targetEmails: [],
          viewerEmail: "viewer@test.com",
          isMonetized: false,
        }),
      ).toBe(true);
    });

    it("preserves targeting columns on unrelated 42703 fallback in highlightsPool.ts and fails closed on errors", async () => {
      const makePoolDb = (
        handler: (selectCols: string, callIdx: number) => { data?: unknown; error?: unknown } | never,
      ) => {
        const selectCalls: string[] = [];
        const db = {
          from: vi.fn(() => {
            const idx = selectCalls.length;
            const chain: Record<string, unknown> = {};
            chain.select = vi.fn((cols: string) => {
              selectCalls.push(cols);
              return chain;
            });
            for (const m of ["or", "gte", "order"]) {
              chain[m] = vi.fn(() => chain);
            }
            chain.limit = vi.fn(async () => handler(selectCalls[idx] || "", idx));
            return chain;
          }),
        };
        return { db, selectCalls };
      };

      const mockCommon = (db: unknown) => {
        vi.doMock("@/lib/utils/dbAdmin", () => ({
          default: db,
          supabaseReadOnly: db,
        }));
        vi.doMock("@/lib/utils/cache", () => ({
          registerL1HighlightsEvictionHandler: vi.fn(),
        }));
        vi.doMock("@/lib/redis", () => ({
          default: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK"), del: vi.fn() },
          isRedisReady: vi.fn().mockReturnValue(false),
        }));
        vi.doMock("@/lib/highlights/highlightLifecycle", async () => {
          const actual = await vi.importActual<typeof import("@/lib/highlights/highlightLifecycle")>(
            "@/lib/highlights/highlightLifecycle"
          );
          return {
            ...actual,
            isHighlightCurrentlyActive: vi.fn().mockReturnValue(true),
          };
        });
      };

      // Case 1: unrelated 42703 preserves target_behavior_segments & target_user_emails
      const nowIso = new Date().toISOString();
      const unrelated = makePoolDb((cols) => {
        if (cols.includes("custom_sponsor_logo")) {
          return {
            data: null,
            error: { code: "42703", message: "column newsactive.custom_sponsor_logo does not exist" },
          };
        }
        return {
          data: [
            {
              id: "hl-1",
              created_at: nowIso,
              campaign_days: 1,
              target_user_emails: ["vip@test.com"],
            },
          ],
          error: null,
        };
      });
      mockCommon(unrelated.db);
      let poolMod = await import("../../app/api/highlights/highlightsPool");
      const rows = await poolMod.loadActiveHighlightsPool({ highlightType: "feed" });
      expect(rows.map((r: { id: string }) => r.id)).toEqual(["hl-1"]);
      expect(unrelated.selectCalls).toHaveLength(2);
      expect(unrelated.selectCalls[1]).toContain("target_behavior_segments");
      expect(unrelated.selectCalls[1]).toContain("target_user_emails");

      // Case 2: unrelated 42703 followed by target_behavior_segments 42703 drops ONLY target_behavior_segments
      vi.resetModules();
      const twoStep = makePoolDb((cols) => {
        if (cols.includes("custom_sponsor_logo")) {
          return {
            data: null,
            error: { code: "42703", message: "column newsactive.custom_sponsor_logo does not exist" },
          };
        }
        if (cols.includes("target_behavior_segments")) {
          return {
            data: null,
            error: { code: "42703", message: "column newsactive.target_behavior_segments does not exist" },
          };
        }
        return { data: [{ id: "hl-legacy", created_at: nowIso, campaign_days: 1 }], error: null };
      });
      mockCommon(twoStep.db);
      poolMod = await import("../../app/api/highlights/highlightsPool");
      const legacyRows = await poolMod.loadActiveHighlightsPool({ highlightType: "feed" });
      expect(legacyRows.map((r: { id: string }) => r.id)).toEqual(["hl-legacy"]);
      expect(twoStep.selectCalls).toHaveLength(3);
      expect(twoStep.selectCalls[2]).not.toContain("target_behavior_segments");
      expect(twoStep.selectCalls[2]).toContain("target_user_emails");

      // Case 2b: unrelated 42703 followed by both targeting columns missing sequentially drops both (4 queries)
      vi.resetModules();
      const threeStep = makePoolDb((cols) => {
        if (cols.includes("custom_sponsor_logo")) {
          return {
            data: null,
            error: { code: "42703", message: "column newsactive.custom_sponsor_logo does not exist" },
          };
        }
        if (cols.includes("target_behavior_segments")) {
          return {
            data: null,
            error: { code: "42703", message: "column newsactive.target_behavior_segments does not exist" },
          };
        }
        if (cols.includes("target_user_emails")) {
          return {
            data: null,
            error: { code: "42703", message: "column newsactive.target_user_emails does not exist" },
          };
        }
        return { data: [{ id: "hl-no-targeting", created_at: nowIso, campaign_days: 1 }], error: null };
      });
      mockCommon(threeStep.db);
      poolMod = await import("../../app/api/highlights/highlightsPool");
      const noTargetingRows = await poolMod.loadActiveHighlightsPool({ highlightType: "feed" });
      expect(noTargetingRows.map((r: { id: string }) => r.id)).toEqual(["hl-no-targeting"]);
      expect(threeStep.selectCalls).toHaveLength(4);
      expect(threeStep.selectCalls[3]).not.toContain("target_behavior_segments");
      expect(threeStep.selectCalls[3]).not.toContain("target_user_emails");

      // Case 3: direct targeting-column 42703 drops ONLY the reported missing targeting column
      vi.resetModules();
      const directMissing = makePoolDb((cols) => {
        if (cols.includes("target_user_emails")) {
          return {
            data: null,
            error: { code: "42703", message: "column newsactive.target_user_emails does not exist" },
          };
        }
        return { data: [{ id: "hl-direct-fb", created_at: nowIso, campaign_days: 1 }], error: null };
      });
      mockCommon(directMissing.db);
      poolMod = await import("../../app/api/highlights/highlightsPool");
      const directRows = await poolMod.loadActiveHighlightsPool({ highlightType: "feed" });
      expect(directRows.map((r: { id: string }) => r.id)).toEqual(["hl-direct-fb"]);
      expect(directMissing.selectCalls).toHaveLength(2);
      expect(directMissing.selectCalls[1]).not.toContain("target_user_emails");
      expect(directMissing.selectCalls[1]).toContain("target_behavior_segments");

      // Case 3b: target_behavior_segments missing while target_user_emails exists preserves target_user_emails
      vi.resetModules();
      const segMissing = makePoolDb((cols) => {
        if (cols.includes("target_behavior_segments")) {
          return {
            data: null,
            error: { code: "42703", message: "column newsactive.target_behavior_segments does not exist" },
          };
        }
        return {
          data: [{ id: "hl-keep-emails", created_at: nowIso, campaign_days: 1, target_user_emails: ["vip@test.com"] }],
          error: null,
        };
      });
      mockCommon(segMissing.db);
      poolMod = await import("../../app/api/highlights/highlightsPool");
      const segMissingRows = await poolMod.loadActiveHighlightsPool({ highlightType: "feed" });
      expect(segMissingRows.map((r: { id: string }) => r.id)).toEqual(["hl-keep-emails"]);
      expect(segMissing.selectCalls).toHaveLength(2);
      expect(segMissing.selectCalls[1]).not.toContain("target_behavior_segments");
      expect(segMissing.selectCalls[1]).toContain("target_user_emails");

      // Case 4: non-42703 error fails closed to [] with failed: true
      vi.resetModules();
      const dbErr = makePoolDb(() => ({
        data: null,
        error: { code: "50000", message: "db down" },
      }));
      mockCommon(dbErr.db);
      poolMod = await import("../../app/api/highlights/highlightsPool");
      expect(await poolMod.loadActiveHighlightsPoolWithStatus({ highlightType: "feed" })).toEqual({
        rows: [],
        failed: true,
        partialFailure: false,
      });

      // Case 4b: unrelated 42703 followed by non-42703 fallback error fails closed to [] with failed: true
      vi.resetModules();
      const fbErr = makePoolDb((cols) => {
        if (cols.includes("custom_sponsor_logo")) {
          return {
            data: null,
            error: { code: "42703", message: "column newsactive.custom_sponsor_logo does not exist" },
          };
        }
        return { data: null, error: { code: "57014", message: "statement timeout" } };
      });
      mockCommon(fbErr.db);
      poolMod = await import("../../app/api/highlights/highlightsPool");
      expect(await poolMod.loadActiveHighlightsPoolWithStatus({ highlightType: "feed" })).toEqual({
        rows: [],
        failed: true,
        partialFailure: false,
      });
      expect(fbErr.selectCalls).toHaveLength(2);
      expect(fbErr.selectCalls[1]).toContain("target_behavior_segments");
      expect(fbErr.selectCalls[1]).toContain("target_user_emails");

      // Case 4c: unrelated 42703 in fallback terminates loop and returns failed: true
      vi.resetModules();
      const fbUnknownCol = makePoolDb((cols) => {
        if (cols.includes("custom_sponsor_logo")) {
          return {
            data: null,
            error: { code: "42703", message: "column newsactive.custom_sponsor_logo does not exist" },
          };
        }
        return {
          data: null,
          error: { code: "42703", message: "column newsactive.daily_retarget_cap does not exist" },
        };
      });
      mockCommon(fbUnknownCol.db);
      poolMod = await import("../../app/api/highlights/highlightsPool");
      expect(await poolMod.loadActiveHighlightsPoolWithStatus({ highlightType: "feed" })).toEqual({
        rows: [],
        failed: true,
        partialFailure: false,
      });
      expect(fbUnknownCol.selectCalls).toHaveLength(2);

      // Case 5: thrown error fails closed to [] with failed: true
      vi.resetModules();
      const thrownDb = makePoolDb(() => {
        throw new Error("connection reset");
      });
      mockCommon(thrownDb.db);
      poolMod = await import("../../app/api/highlights/highlightsPool");
      expect(await poolMod.loadActiveHighlightsPoolWithStatus()).toEqual({
        rows: [],
        failed: true,
        partialFailure: false,
      });

      // Case 6: healthy empty table returns failed: false
      vi.resetModules();
      const emptyOkDb = makePoolDb(() => ({ data: [], error: null }));
      mockCommon(emptyOkDb.db);
      poolMod = await import("../../app/api/highlights/highlightsPool");
      expect(await poolMod.loadActiveHighlightsPoolWithStatus()).toEqual({
        rows: [],
        failed: false,
        partialFailure: false,
      });
    });

    it("GET /api/highlights enforces 403 ACCOUNT_BLOCKED via getAuthenticatedEmailWithBlockInfo and falls back when mocked partially", async () => {
      const mockDbFrom = vi.fn(() => {
        const chain: Record<string, unknown> = {};
        chain.select = vi.fn(() => chain);
        for (const m of ["or", "eq", "gte", "in", "order"]) {
          chain[m] = vi.fn(() => chain);
        }
        chain.limit = vi.fn(async () => ({ data: [], error: null }));
        chain.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
        return chain;
      });
      const setupCommonRouteMocks = (cachedHighlights: unknown = null) => {
        vi.doMock("@/lib/edgeRateLimit", () => ({
          checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
        }));
        vi.doMock("@/lib/utils/dbAdmin", () => ({
          default: { from: mockDbFrom },
          supabaseReadOnly: { from: mockDbFrom },
        }));
        vi.doMock("@/lib/utils/cache", () => ({
          getCachedProfile: vi.fn().mockResolvedValue({ email: "ok@test.com", country: "Nigeria" }),
          getCachedHighlights: vi.fn().mockResolvedValue(cachedHighlights),
          setCachedHighlights: vi.fn().mockResolvedValue(undefined),
          registerL1HighlightsEvictionHandler: vi.fn(),
        }));
        vi.doMock("@/lib/redis", () => ({
          default: { hgetall: vi.fn().mockResolvedValue(null), get: vi.fn().mockResolvedValue(null), set: vi.fn(), del: vi.fn() },
          isRedisReady: vi.fn().mockReturnValue(false),
        }));
        vi.doMock("@/lib/impressionBuffer", () => ({
          overlayPendingHighlightMetrics: vi.fn(async (rows: unknown[]) => rows),
        }));
        vi.doMock("@/lib/targeting/behavioralSegments", async () => {
          const defs = await import("../targeting/behavioralSegmentDefs");
          return {
            ...defs,
            getUserBehavioralSnapshot: vi.fn().mockResolvedValue(null),
          };
        });
      };

      // Blocked account takes precedence even when auth helper also returns an email
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmailWithBlockInfo: vi.fn().mockResolvedValue({
          email: "banned@test.com",
          blocked: {
            blockType: "temporary",
            blockedUntil: "2026-12-30T00:00:00Z",
            reason: "Policy violation",
            message: "Account suspended",
          },
        }),
        getAuthenticatedEmail: vi.fn().mockResolvedValue("banned@test.com"),
      }));
      let routeMod = await import("../../app/api/highlights/route");
      const blockedRes = await routeMod.GET(new NextRequest("https://paayh.com/api/highlights"));
      expect(blockedRes.status).toBe(403);
      expect(await blockedRes.json()).toEqual({
        code: "ACCOUNT_BLOCKED",
        blocked: true,
        blockType: "temporary",
        blockedUntil: "2026-12-30T00:00:00Z",
        reason: "Policy violation",
        error: "Account suspended",
      });
      expect(mockDbFrom).not.toHaveBeenCalled();

      // Partial mock without getAuthenticatedEmailWithBlockInfo -> falls back to getAuthenticatedEmail
      // and filters out unknown behavioral segment (fail closed) on cache HIT
      vi.resetModules();
      const nowIso = new Date().toISOString();
      setupCommonRouteMocks([
        {
          id: "hl-pub",
          title: "Public",
          content: "OK",
          created_at: nowIso,
          campaign_days: 1,
          target_behavior_segments: null,
        },
        {
          id: "hl-unknown-seg",
          title: "Restricted",
          content: "Secret",
          created_at: nowIso,
          campaign_days: 1,
          target_behavior_segments: ["future_restricted_cohort"],
        },
      ]);
      const getAuthEmailFallback = vi.fn().mockResolvedValue("ok@test.com");
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: getAuthEmailFallback,
      }));
      routeMod = await import("../../app/api/highlights/route");
      const okRes = await routeMod.GET(new NextRequest("https://paayh.com/api/highlights?interests=Tech"));
      expect(okRes.status).toBe(200);
      expect(getAuthEmailFallback).toHaveBeenCalledTimes(1);
      const okJson = await okRes.json();
      expect(okJson.highlights.map((h: { id: string }) => h.id)).toEqual(["hl-pub"]);

      // Cache MISS path: pool DB error returns [] and MUST NOT poison L1/L2 via setCachedHighlights
      vi.resetModules();
      const setCachedHighlightsErr = vi.fn().mockResolvedValue(undefined);
      const makeRouteDb = (result: { data: unknown; error: unknown }) => ({
        from: vi.fn(() => {
          const chain: Record<string, unknown> = {};
          chain.select = vi.fn(() => chain);
          for (const m of ["or", "eq", "gte", "in", "order"]) {
            chain[m] = vi.fn(() => chain);
          }
          chain.limit = vi.fn(async () => result);
          chain.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
          return chain;
        }),
      });
      const errRouteDb = makeRouteDb({ data: null, error: { code: "57014", message: "timeout" } });
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: errRouteDb,
        supabaseReadOnly: errRouteDb,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedProfile: vi.fn().mockResolvedValue({ email: "ok@test.com", country: "Nigeria" }),
        getCachedHighlights: vi.fn().mockResolvedValue(null),
        setCachedHighlights: setCachedHighlightsErr,
        registerL1HighlightsEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { hgetall: vi.fn().mockResolvedValue(null), get: vi.fn().mockResolvedValue(null), set: vi.fn(), del: vi.fn() },
        isRedisReady: vi.fn().mockReturnValue(false),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingHighlightMetrics: vi.fn(async (rows: unknown[]) => rows),
      }));
      vi.doMock("@/lib/targeting/behavioralSegments", async () => {
        const defs = await import("../targeting/behavioralSegmentDefs");
        return { ...defs, getUserBehavioralSnapshot: vi.fn().mockResolvedValue(null) };
      });
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmailWithBlockInfo: vi.fn().mockResolvedValue({ email: "ok@test.com" }),
        getAuthenticatedEmail: vi.fn().mockResolvedValue("ok@test.com"),
      }));
      routeMod = await import("../../app/api/highlights/route");
      const missErrRes = await routeMod.GET(new NextRequest("https://paayh.com/api/highlights?interests=Tech"));
      expect(missErrRes.status).toBe(200);
      expect((await missErrRes.json()).highlights).toEqual([]);
      expect(setCachedHighlightsErr).not.toHaveBeenCalled();

      // Cache MISS path: healthy pool filters out unknown behavioral segment and caches shared rows
      vi.resetModules();
      const setCachedHighlightsOk = vi.fn().mockResolvedValue(undefined);
      const okRouteDb = makeRouteDb({
        data: [
          {
            id: "hl-miss-pub",
            title: "Public",
            content: "OK",
            interest: "Tech",
            created_at: nowIso,
            campaign_days: 1,
            target_behavior_segments: null,
          },
          {
            id: "hl-miss-unknown",
            title: "Restricted",
            content: "Hidden",
            interest: "Tech",
            created_at: nowIso,
            campaign_days: 1,
            target_behavior_segments: ["future_restricted_cohort"],
          },
        ],
        error: null,
      });
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: okRouteDb,
        supabaseReadOnly: okRouteDb,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedProfile: vi.fn().mockResolvedValue({ email: "ok@test.com", country: "Nigeria" }),
        getCachedHighlights: vi.fn().mockResolvedValue(null),
        setCachedHighlights: setCachedHighlightsOk,
        registerL1HighlightsEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { hgetall: vi.fn().mockResolvedValue(null), get: vi.fn().mockResolvedValue(null), set: vi.fn(), del: vi.fn() },
        isRedisReady: vi.fn().mockReturnValue(false),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingHighlightMetrics: vi.fn(async (rows: unknown[]) => rows),
      }));
      vi.doMock("@/lib/targeting/behavioralSegments", async () => {
        const defs = await import("../targeting/behavioralSegmentDefs");
        return { ...defs, getUserBehavioralSnapshot: vi.fn().mockResolvedValue(null) };
      });
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmailWithBlockInfo: vi.fn().mockResolvedValue({ email: "ok@test.com" }),
        getAuthenticatedEmail: vi.fn().mockResolvedValue("ok@test.com"),
      }));
      routeMod = await import("../../app/api/highlights/route");
      const missOkRes = await routeMod.GET(new NextRequest("https://paayh.com/api/highlights?interests=Tech"));
      expect(missOkRes.status).toBe(200);
      expect((await missOkRes.json()).highlights.map((h: { id: string }) => h.id)).toEqual(["hl-miss-pub"]);
      expect(setCachedHighlightsOk).toHaveBeenCalledTimes(1);

      // Cache MISS path: genuinely empty table (no error) caches [] normally
      vi.resetModules();
      const setCachedHighlightsEmpty = vi.fn().mockResolvedValue(undefined);
      const emptyRouteDb = makeRouteDb({ data: [], error: null });
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: emptyRouteDb,
        supabaseReadOnly: emptyRouteDb,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedProfile: vi.fn().mockResolvedValue({ email: "ok@test.com", country: "Nigeria" }),
        getCachedHighlights: vi.fn().mockResolvedValue(null),
        setCachedHighlights: setCachedHighlightsEmpty,
        registerL1HighlightsEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { hgetall: vi.fn().mockResolvedValue(null), get: vi.fn().mockResolvedValue(null), set: vi.fn(), del: vi.fn() },
        isRedisReady: vi.fn().mockReturnValue(false),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingHighlightMetrics: vi.fn(async (rows: unknown[]) => rows),
      }));
      vi.doMock("@/lib/targeting/behavioralSegments", async () => {
        const defs = await import("../targeting/behavioralSegmentDefs");
        return { ...defs, getUserBehavioralSnapshot: vi.fn().mockResolvedValue(null) };
      });
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmailWithBlockInfo: vi.fn().mockResolvedValue({ email: "ok@test.com" }),
        getAuthenticatedEmail: vi.fn().mockResolvedValue("ok@test.com"),
      }));
      routeMod = await import("../../app/api/highlights/route");
      const missEmptyRes = await routeMod.GET(new NextRequest("https://paayh.com/api/highlights?interests=Tech"));
      expect(missEmptyRes.status).toBe(200);
      expect((await missEmptyRes.json()).highlights).toEqual([]);
      expect(setCachedHighlightsEmpty).toHaveBeenCalledTimes(1);
    });
  });
});

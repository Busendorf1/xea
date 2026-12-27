import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const SHARED_CGNAT_IP = "203.0.113.10";

function makeReq(url: string, opts?: { method?: string; ip?: string; body?: unknown }) {
  const headers: Record<string, string> = {};
  if (opts?.ip) headers["cf-connecting-ip"] = opts.ip;
  if (opts?.body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(url, {
    method: opts?.method ?? "GET",
    headers,
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

function makeChainDb() {
  const chain: Record<string, any> = {
    select: () => chain,
    eq: () => chain,
    is: () => chain,
    in: () => chain,
    or: () => chain,
    gte: () => chain,
    order: () => chain,
    limit: () => Promise.resolve({ data: [], count: 0, error: null }),
    maybeSingle: () => Promise.resolve({ data: null, error: null }),
    then: (resolve: any, reject: any) =>
      Promise.resolve({ data: [], count: 0, error: null }).then(resolve, reject),
  };
  return {
    from: vi.fn(() => chain),
    rpc: vi.fn(async () => ({ data: null, error: null })),
  };
}

function loadEdgeIndex(verifiedEmail: string | null) {
  const absPath = path.join(process.cwd(), "supabase/functions/campaigns-action/index.ts");
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const rateLimitCalls: Array<{ key: string; limit: number; windowSeconds: number; opts?: any }> = [];
  const buckets = new Map<string, number>();

  const checkEdgeRateLimit = vi.fn(
    async (key: string, limit: number, windowSeconds: number, opts?: any) => {
      rateLimitCalls.push({ key, limit, windowSeconds, opts });
      const next = (buckets.get(key) || 0) + 1;
      buckets.set(key, next);
      if (next > limit) {
        return { allowed: false, remaining: 0, retryAfter: 60 };
      }
      return { allowed: true, remaining: Math.max(0, limit - next), retryAfter: 0 };
    }
  );

  let currentEmail: string | null = verifiedEmail;
  let capturedHandler: ((req: Request) => Promise<Response>) | null = null;
  const handleGetHighlights = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  const handleListCampaigns = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  const handleSubmitAd = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  const handleSubmitHighlight = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));

  const customRequire = (spec: string) => {
    if (spec.includes("std@") || spec.includes("std/")) {
      return {
        serve: (fn: (req: Request) => Promise<Response>) => {
          capturedHandler = fn;
        },
      };
    }
    if (spec.includes("supabase-js")) {
      return { createClient: () => ({}) };
    }
    if (spec === "../_shared/auth.ts") {
      return {
        getVerifiedUserEmail: vi.fn(async () => currentEmail),
        checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
      };
    }
    if (spec === "../_shared/cors.ts") {
      return {
        errorResponse: (msg: string, status: number, extra?: any) =>
          new Response(JSON.stringify({ error: msg, ...extra }), { status }),
        handleCorsOptions: () => new Response(null, { status: 200 }),
        jsonResponse: (data: any, status = 200) => new Response(JSON.stringify(data), { status }),
        withCors: (res: Response) => res,
      };
    }
    if (spec === "../_shared/rateLimit.ts") {
      return { checkEdgeRateLimit };
    }
    if (spec === "../_shared/securityControls.ts") {
      return { checkEdgeSecurityControls: vi.fn(async () => ({ allowed: true })) };
    }
    if (spec === "../_shared/trafficTelemetry.ts") {
      return { scheduleEdgeTrafficRecord: vi.fn() };
    }
    if (spec === "./feed.ts") {
      return { handleGetFeed: vi.fn(), handleGetHighlights };
    }
    if (spec === "./manage.ts") {
      return {
        handleBoostCampaignOrHighlight: vi.fn(),
        handleCheckCapacity: vi.fn(),
        handleListCampaigns,
        handleSubmitAd,
        handleSubmitHighlight,
      };
    }
    return new Proxy({}, { get: () => vi.fn() });
  };

  const denoStub = {
    env: {
      get: (k: string) =>
        k === "SUPABASE_URL"
          ? "https://example.supabase.co"
          : k === "SUPABASE_SERVICE_ROLE_KEY"
          ? "svc-key"
          : "",
    },
  };

  const mod = { exports: {} };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);

  return {
    handler: capturedHandler!,
    setEmail: (email: string | null) => {
      currentEmail = email;
    },
    rateLimitCalls,
    checkEdgeRateLimit,
    handleGetHighlights,
    handleListCampaigns,
    handleSubmitAd,
    handleSubmitHighlight,
  };
}

describe("Recommendation #13 (P1 #5): CGNAT-safe user-keyed rate limits", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { clearInMemoryRateLimitPrefix } = await import("@/lib/edgeRateLimit");
    for (const prefix of [
      "campaigns",
      "campaigns_ip_guard",
      "campaigns_create",
      "campaigns_create_ip_guard",
      "highlights_get",
      "highlights_get_anon",
      "highlights_bid_bad_bearer",
      "highlights_ip_guard",
    ]) {
      clearInMemoryRateLimitPrefix(prefix);
    }
    vi.resetModules();
  });

  it("GET /api/campaigns isolates authenticated users sharing a CGNAT IP, throttles a single user across IPs, returns 401 unauth, and shields IP floods", async () => {
    let activeUser: string | null = "alice@paayh.com";
    const db = makeChainDb();

    vi.doMock("@/lib/redis", () => ({
      default: { status: "end" },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      isIpBlocked: vi.fn(async () => false),
      recordSecuritySignal: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => activeUser),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      resolveUserIdByEmail: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: db,
      supabaseReadOnly: db,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      getCachedUserCampaigns: vi.fn(async () => ({
        adsQueue: [],
        adsActive: [],
        highlightsQueue: [],
        highlightsActive: [],
      })),
      setCachedUserCampaigns: vi.fn(async () => {}),
      registerL1FeedEvictionHandler: vi.fn(),
    }));
    vi.doMock("@/lib/services/cleanupService", () => ({
      cleanupExpiredApprovedCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/services/cronOrchestrator", () => ({
      triggerSelfHealingJobsIfDue: vi.fn(async () => {}),
    }));

    const { GET } = await import("../../app/api/campaigns/route");
    const { clearInMemoryRateLimitPrefix } = await import("@/lib/edgeRateLimit");
    clearInMemoryRateLimitPrefix("campaigns");
    clearInMemoryRateLimitPrefix("campaigns_ip_guard");

    // Two distinct authenticated users on the SAME CGNAT IP each get full 60/min quota (120 total -> all 200)
    activeUser = "alice@paayh.com";
    for (let i = 0; i < 60; i++) {
      const res = await GET(makeReq("http://localhost/api/campaigns", { ip: SHARED_CGNAT_IP }));
      expect(res.status).toBe(200);
    }
    activeUser = "bob@paayh.com";
    for (let i = 0; i < 60; i++) {
      const res = await GET(makeReq("http://localhost/api/campaigns", { ip: SHARED_CGNAT_IP }));
      expect(res.status).toBe(200);
    }

    // Alice's 61st request is throttled with 429 even from a completely DIFFERENT IP
    activeUser = "alice@paayh.com";
    const aliceBlocked = await GET(makeReq("http://localhost/api/campaigns", { ip: "198.51.100.77" }));
    expect(aliceBlocked.status).toBe(429);

    // Bob is already at 60 -> 61st also 429
    activeUser = "bob@paayh.com";
    const bobBlocked = await GET(makeReq("http://localhost/api/campaigns", { ip: "198.51.100.78" }));
    expect(bobBlocked.status).toBe(429);

    // Third user on same CGNAT IP still succeeds (proves IP was not throttled)
    activeUser = "carol@paayh.com";
    const carolOk = await GET(makeReq("http://localhost/api/campaigns", { ip: SHARED_CGNAT_IP }));
    expect(carolOk.status).toBe(200);

    // Unauthenticated returns 401
    activeUser = null;
    const unauth = await GET(makeReq("http://localhost/api/campaigns", { ip: "198.51.100.200" }));
    expect(unauth.status).toBe(401);

    // Pre-auth IP DDoS flood shield blocks unauthenticated flood at 3000/min before auth
    const authMod = await import("@/lib/authHelper");
    const getAuthMock = authMod.getAuthenticatedEmail as ReturnType<typeof vi.fn>;
    getAuthMock.mockClear();
    const { checkRateLimit } = await import("@/lib/edgeRateLimit");
    // Exhaust remaining 2999 slots of 3000/min guard on flood IP directly? Do via route for real end-to-end check on 10 calls then top up via limiter
    const floodIp = "198.51.100.250";
    for (let i = 0; i < 3000; i++) {
      await checkRateLimit(makeReq("http://localhost/api/campaigns", { ip: floodIp }), {
        limit: 3000,
        windowSeconds: 60,
        identifierPrefix: "campaigns_ip_guard",
      });
    }
    getAuthMock.mockClear();
    const floodRes = await GET(makeReq("http://localhost/api/campaigns", { ip: floodIp }));
    expect(floodRes.status).toBe(429);
    expect(getAuthMock).not.toHaveBeenCalled();
  });

  it("POST /api/campaigns/create uses 15/min user-keyed RL (CGNAT-safe), throttles single user across IPs, returns 401 unauth, and shields IP floods at 300/min", async () => {
    let activeUser: string | null = "creator1@paayh.com";

    vi.doMock("@/lib/redis", () => ({
      default: { status: "end" },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      isIpBlocked: vi.fn(async () => false),
      recordSecuritySignal: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => activeUser),
    }));
    vi.doMock("@/lib/adminHelper", () => ({
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: makeChainDb(),
    }));
    vi.doMock("@/lib/queue", () => ({
      campaignsQueue: { add: vi.fn(async () => {}) },
    }));

    const { POST } = await import("../../app/api/campaigns/create/route");
    const { clearInMemoryRateLimitPrefix, checkRateLimit } = await import("@/lib/edgeRateLimit");
    clearInMemoryRateLimitPrefix("campaigns_create");
    clearInMemoryRateLimitPrefix("campaigns_create_ip_guard");

    // Two creators sharing CGNAT IP each get full 15/min quota (400 = passed RL, hit validation)
    activeUser = "creator1@paayh.com";
    for (let i = 0; i < 15; i++) {
      const res = await POST(
        makeReq("http://localhost/api/campaigns/create", {
          method: "POST",
          ip: SHARED_CGNAT_IP,
          body: {},
        })
      );
      expect(res.status).toBe(400);
    }

    activeUser = "creator2@paayh.com";
    for (let i = 0; i < 15; i++) {
      const res = await POST(
        makeReq("http://localhost/api/campaigns/create", {
          method: "POST",
          ip: SHARED_CGNAT_IP,
          body: {},
        })
      );
      expect(res.status).toBe(400);
    }

    // Creator 1's 16th call hits 429 even from a different IP
    activeUser = "creator1@paayh.com";
    const c1Blocked = await POST(
      makeReq("http://localhost/api/campaigns/create", {
        method: "POST",
        ip: "198.51.100.88",
        body: {},
      })
    );
    expect(c1Blocked.status).toBe(429);

    // Creator 3 on the same CGNAT IP still passes RL
    activeUser = "creator3@paayh.com";
    const c3Ok = await POST(
      makeReq("http://localhost/api/campaigns/create", {
        method: "POST",
        ip: SHARED_CGNAT_IP,
        body: {},
      })
    );
    expect(c3Ok.status).toBe(400);

    // Unauthenticated returns 401
    activeUser = null;
    const unauth = await POST(
      makeReq("http://localhost/api/campaigns/create", {
        method: "POST",
        ip: "198.51.100.201",
        body: {},
      })
    );
    expect(unauth.status).toBe(401);

    // Pre-auth IP flood shield blocks at 300/min before auth
    const authMod = await import("@/lib/authHelper");
    const getAuthMock = authMod.getAuthenticatedEmail as ReturnType<typeof vi.fn>;
    const floodIp = "198.51.100.251";
    for (let i = 0; i < 300; i++) {
      await checkRateLimit(
        makeReq("http://localhost/api/campaigns/create", { method: "POST", ip: floodIp }),
        { limit: 300, windowSeconds: 60, identifierPrefix: "campaigns_create_ip_guard" }
      );
    }
    getAuthMock.mockClear();
    const floodRes = await POST(
      makeReq("http://localhost/api/campaigns/create", { method: "POST", ip: floodIp, body: {} })
    );
    expect(floodRes.status).toBe(429);
    expect(getAuthMock).not.toHaveBeenCalled();
  });

  it("GET /api/highlights isolates authenticated users on CGNAT IP, throttles single user across IPs, returns 401 unauth, and falls back to IP RL for anonymous highestBid queries", async () => {
    let activeUser: string | null = "viewer1@paayh.com";
    const db = makeChainDb();

    vi.doMock("@/lib/redis", () => ({
      default: { status: "end", hgetall: vi.fn(async () => null), get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      isIpBlocked: vi.fn(async () => false),
      recordSecuritySignal: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => activeUser),
      getAuthenticatedEmailWithBlockInfo: vi.fn(async () => ({ email: activeUser, blocked: null })),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: db,
      supabaseReadOnly: db,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      getCachedProfile: vi.fn(async () => ({ interest: ["Tech"], country: "Nigeria" })),
      getCachedHighlights: vi.fn(async () => []),
      setCachedHighlights: vi.fn(async () => {}),
      registerL1HighlightsEvictionHandler: vi.fn(),
    }));
    vi.doMock("@/lib/impressionBuffer", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/lib/impressionBuffer")>();
      return {
        ...actual,
        overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
      };
    });
    vi.doMock("@/lib/targeting/behavioralSegments", () => ({
      getUserBehavioralSnapshot: vi.fn(async () => null),
      matchesBehavioralTargeting: vi.fn(() => true),
    }));

    const { GET } = await import("../../app/api/highlights/route");
    const { clearInMemoryRateLimitPrefix, checkRateLimit } = await import("@/lib/edgeRateLimit");
    clearInMemoryRateLimitPrefix("highlights_get");
    clearInMemoryRateLimitPrefix("highlights_get_anon");
    clearInMemoryRateLimitPrefix("highlights_ip_guard");

    // Two authenticated users sharing CGNAT IP each get full 120/min quota
    activeUser = "viewer1@paayh.com";
    for (let i = 0; i < 120; i++) {
      const res = await GET(makeReq("http://localhost/api/highlights", { ip: SHARED_CGNAT_IP }));
      expect(res.status).toBe(200);
    }
    activeUser = "viewer2@paayh.com";
    for (let i = 0; i < 120; i++) {
      const res = await GET(makeReq("http://localhost/api/highlights", { ip: SHARED_CGNAT_IP }));
      expect(res.status).toBe(200);
    }

    // Viewer 1's 121st request (even on a different IP and on highestBid=true) is 429
    activeUser = "viewer1@paayh.com";
    expect(
      (await GET(makeReq("http://localhost/api/highlights", { ip: "198.51.100.91" }))).status
    ).toBe(429);
    expect(
      (
        await GET(
          makeReq("http://localhost/api/highlights?highestBid=true&interest=Tech", {
            ip: "198.51.100.92",
          })
        )
      ).status
    ).toBe(429);

    // Unauthenticated main feed returns 401
    activeUser = null;
    expect(
      (await GET(makeReq("http://localhost/api/highlights", { ip: "198.51.100.202" }))).status
    ).toBe(401);

    // Anonymous highestBid query falls back safely to IP rate limit (120/min per IP)
    const anonIpA = "198.51.100.55";
    const anonIpB = "198.51.100.56";
    for (let i = 0; i < 120; i++) {
      const res = await GET(
        makeReq("http://localhost/api/highlights?highestBid=true&interest=Tech", { ip: anonIpA })
      );
      expect(res.status).toBe(200);
    }
    const anonABlocked = await GET(
      makeReq("http://localhost/api/highlights?highestBid=true&interest=Tech", { ip: anonIpA })
    );
    expect(anonABlocked.status).toBe(429);

    // Different anonymous IP is NOT throttled
    const anonBOk = await GET(
      makeReq("http://localhost/api/highlights?highestBid=true&interest=Tech", { ip: anonIpB })
    );
    expect(anonBOk.status).toBe(200);

    // Pre-auth IP flood shield blocks at 3000/min before auth
    const authMod = await import("@/lib/authHelper");
    const getBlockMock = authMod.getAuthenticatedEmailWithBlockInfo as ReturnType<typeof vi.fn>;
    const floodIp = "198.51.100.252";
    for (let i = 0; i < 3000; i++) {
      await checkRateLimit(makeReq("http://localhost/api/highlights", { ip: floodIp }), {
        limit: 3000,
        windowSeconds: 60,
        identifierPrefix: "highlights_ip_guard",
      });
    }
    getBlockMock.mockClear();
    const floodRes = await GET(makeReq("http://localhost/api/highlights", { ip: floodIp }));
    expect(floodRes.status).toBe(429);
    expect(getBlockMock).not.toHaveBeenCalled();
  });

  it("Edge campaigns-action uses user-keyed RL for get_highlights (CGNAT-safe) as well as list_campaigns, submit_ad, and submit_highlight", async () => {
    const edge = loadEdgeIndex("alice@paayh.com");

    // Alice sends 120 get_highlights requests from SHARED_CGNAT_IP -> all 200
    for (let i = 0; i < 120; i++) {
      const res = await edge.handler(
        new Request("https://example.supabase.co/functions/v1/campaigns-action", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": SHARED_CGNAT_IP },
          body: JSON.stringify({ action: "get_highlights" }),
        })
      );
      expect(res.status).toBe(200);
    }

    // Bob on the EXACT same CGNAT IP gets his own 120/min quota -> all 200
    edge.setEmail("bob@paayh.com");
    for (let i = 0; i < 120; i++) {
      const res = await edge.handler(
        new Request("https://example.supabase.co/functions/v1/campaigns-action", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": SHARED_CGNAT_IP },
          body: JSON.stringify({ action: "get_highlights" }),
        })
      );
      expect(res.status).toBe(200);
    }

    // Alice's 121st request returns 429 even from a different IP
    edge.setEmail("alice@paayh.com");
    const aliceBlocked = await edge.handler(
      new Request("https://example.supabase.co/functions/v1/campaigns-action", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.99" },
        body: JSON.stringify({ action: "get_highlights" }),
      })
    );
    expect(aliceBlocked.status).toBe(429);

    // Confirm list_campaigns, submit_ad, submit_highlight are user-keyed (90/60s)
    edge.rateLimitCalls.length = 0;
    for (const action of ["list_campaigns", "submit_ad", "submit_highlight"]) {
      const res = await edge.handler(
        new Request("https://example.supabase.co/functions/v1/campaigns-action", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": SHARED_CGNAT_IP },
          body: JSON.stringify({ action }),
        })
      );
      expect(res.status).toBe(200);
      expect(edge.checkEdgeRateLimit).toHaveBeenCalledWith(
        `campaigns:${action}:alice@paayh.com`,
        90,
        60,
        { clientIp: SHARED_CGNAT_IP }
      );
    }

    // Mixed-case verified email on get_highlights is normalized to lowercase in rate-limit key
    edge.rateLimitCalls.length = 0;
    edge.setEmail("  MixedCase@Paayh.COM  ");
    const mixedRes = await edge.handler(
      new Request("https://example.supabase.co/functions/v1/campaigns-action", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": SHARED_CGNAT_IP },
        body: JSON.stringify({ action: "get_highlights" }),
      })
    );
    expect(mixedRes.status).toBe(200);
    expect(edge.checkEdgeRateLimit).toHaveBeenCalledWith(
      "campaigns:get_highlights:mixedcase@paayh.com",
      120,
      60,
      { clientIp: SHARED_CGNAT_IP }
    );
  });

  it("Redis mode keys rate limits by normalized user email (not IP), and isolates bad-Bearer floods on GET /api/highlights?highestBid=true", async () => {
    const redisStore = new Map<string, number>();
    const evalMock = vi.fn(async (_lua: string, _numKeys: number, key: string) => {
      const next = (redisStore.get(key) || 0) + 1;
      redisStore.set(key, next);
      return [next, 60];
    });
    const getMock = vi.fn(async (key: string) => {
      const v = redisStore.get(key);
      return v !== undefined ? String(v) : null;
    });

    let activeUser: string | null = "  Alice@Paayh.COM  ";
    const db = makeChainDb();

    vi.doMock("@/lib/redis", () => ({
      default: { status: "ready", eval: evalMock, get: getMock, hgetall: vi.fn(async () => null), set: vi.fn(async () => "OK") },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      isIpBlocked: vi.fn(async () => false),
      recordSecuritySignal: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => activeUser),
      getAuthenticatedEmailWithBlockInfo: vi.fn(async () => ({ email: activeUser, blocked: null })),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      resolveUserIdByEmail: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: db,
      supabaseReadOnly: db,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      getCachedUserCampaigns: vi.fn(async () => ({
        adsQueue: [],
        adsActive: [],
        highlightsQueue: [],
        highlightsActive: [],
      })),
      setCachedUserCampaigns: vi.fn(async () => {}),
      getCachedProfile: vi.fn(async () => ({ interest: ["Tech"], country: "Nigeria" })),
      registerL1FeedEvictionHandler: vi.fn(),
      getCachedHighlights: vi.fn(async () => []),
      setCachedHighlights: vi.fn(async () => {}),
      registerL1HighlightsEvictionHandler: vi.fn(),
    }));
    vi.doMock("@/lib/services/cleanupService", () => ({
      cleanupExpiredApprovedCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/services/cronOrchestrator", () => ({
      triggerSelfHealingJobsIfDue: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/impressionBuffer", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/lib/impressionBuffer")>();
      return {
        ...actual,
        overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
      };
    });
    vi.doMock("@/lib/targeting/behavioralSegments", () => ({
      getUserBehavioralSnapshot: vi.fn(async () => null),
      matchesBehavioralTargeting: vi.fn(() => true),
    }));

    const { GET: getCampaigns } = await import("../../app/api/campaigns/route");
    const { GET: getHighlights } = await import("../../app/api/highlights/route");

    // 1. Redis eval receives normalized user-keyed bucket for GET /api/campaigns
    const rAlice = await getCampaigns(makeReq("http://localhost/api/campaigns", { ip: SHARED_CGNAT_IP }));
    expect(rAlice.status).toBe(200);
    activeUser = "bob@paayh.com";
    const rBob = await getCampaigns(makeReq("http://localhost/api/campaigns", { ip: SHARED_CGNAT_IP }));
    expect(rBob.status).toBe(200);

    const evalKeys = evalMock.mock.calls.map((c) => c[2]);
    expect(evalKeys).toContain(`ratelimit:campaigns_ip_guard:${SHARED_CGNAT_IP}`);
    expect(evalKeys).toContain("ratelimit:campaigns:alice@paayh.com");
    expect(evalKeys).toContain("ratelimit:campaigns:bob@paayh.com");

    // 2. Whitespace-only email on GET /api/highlights returns 401 on main feed and falls back to highlights_get_anon on highestBid
    activeUser = "   ";
    expect((await getCampaigns(makeReq("http://localhost/api/campaigns", { ip: SHARED_CGNAT_IP }))).status).toBe(401);
    expect((await getHighlights(makeReq("http://localhost/api/highlights", { ip: SHARED_CGNAT_IP }))).status).toBe(401);

    evalMock.mockClear();
    const wsBid = await getHighlights(
      makeReq("http://localhost/api/highlights?highestBid=true&interest=Tech", { ip: "198.51.100.33" })
    );
    expect(wsBid.status).toBe(200);
    expect(evalMock.mock.calls.map((c) => c[2])).toContain("ratelimit:highlights_get_anon:198.51.100.33");
    expect(evalMock.mock.calls.map((c) => c[2])).not.toContain("ratelimit:highlights_get:198.51.100.33");

    // 3. Invalid Bearer flood on GET /api/highlights?highestBid=true short-circuits getAuthenticatedEmail after 60 bad bearers
    activeUser = null;
    const authMod = await import("@/lib/authHelper");
    const getAuthMock = authMod.getAuthenticatedEmail as ReturnType<typeof vi.fn>;
    getAuthMock.mockClear();
    const floodIp = "198.51.100.144";
    for (let i = 0; i < 75; i++) {
      const req = new NextRequest(
        "http://localhost/api/highlights?highestBid=true&interest=Tech",
        {
          headers: {
            "cf-connecting-ip": floodIp,
            authorization: `Bearer fake-opaque-token-${i}`,
          },
        }
      );
      const res = await getHighlights(req);
      expect(res.status).toBe(200);
    }
    // Exactly 60 auth calls ran before the bad-bearer circuit short-circuited requests 61..75
    expect(getAuthMock).toHaveBeenCalledTimes(60);

    // Remaining requests 76..120 still pass anon IP limit without calling auth, and 121st gets 429
    for (let i = 75; i < 120; i++) {
      const req = new NextRequest(
        "http://localhost/api/highlights?highestBid=true&interest=Tech",
        {
          headers: {
            "cf-connecting-ip": floodIp,
            authorization: `Bearer fake-opaque-token-${i}`,
          },
        }
      );
      expect((await getHighlights(req)).status).toBe(200);
    }
    const blockedFlood = await getHighlights(
      new NextRequest("http://localhost/api/highlights?highestBid=true&interest=Tech", {
        headers: {
          "cf-connecting-ip": floodIp,
          authorization: "Bearer fake-opaque-token-121",
        },
      })
    );
    expect(blockedFlood.status).toBe(429);
    expect(getAuthMock).toHaveBeenCalledTimes(60);
  });
});

import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect, vi, beforeEach } from "vitest";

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
    mod.exports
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
    mod.exports
  );
  return mod.exports;
}

function loadEdgeServeHandler(
  relPath: string,
  mocks: {
    moduleExports: Record<string, Record<string, unknown>>;
    env?: Record<string, string>;
  }
): (req: Request) => Promise<Response> {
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

  let capturedHandler: ((req: Request) => Promise<Response>) | null = null;

  const customRequire = (specifier: string) => {
    if (specifier === "https://deno.land/std@0.224.0/http/server.ts") {
      return {
        serve: (fn: (req: Request) => Promise<Response>) => {
          capturedHandler = fn;
        },
      };
    }
    if (specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    if (specifier === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/completedAdSnapshot.ts") {
      return loadRealSharedCompletedAdSnapshot();
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadRealSharedBufferShards();
    }
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts", {
        moduleExports: {},
        env: mocks.env,
      });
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
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, mocks.moduleExports);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const envMap: Record<string, string> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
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

  if (!capturedHandler) {
    throw new Error(`serve() handler was not registered in ${relPath}`);
  }
  return capturedHandler;
}

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports: Record<string, Record<string, unknown>>;
    env?: Record<string, string>;
  }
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
    if (specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    if (specifier === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/completedAdSnapshot.ts") {
      return loadRealSharedCompletedAdSnapshot();
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadRealSharedBufferShards();
    }
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts", {
        moduleExports: {},
        env: mocks.env,
      });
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
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, mocks.moduleExports);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const envMap: Record<string, string> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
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

function makeJsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeErrorResponse(message: string, status = 400, extra?: Record<string, unknown>) {
  return makeJsonResponse({ error: message, ...(extra || {}) }, status);
}

function makePostRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://example.supabase.co/functions/v1/test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("Recommendation #1: Edge earn-payout & campaigns-action action allowlists", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function setupEarnPayout(overrides?: {
    verifiedEmail?: string | null;
    rateLimitAllowed?: boolean;
    blocked?: boolean;
  }) {
    const checkEdgeRateLimit = vi.fn(async () => ({
      allowed: overrides?.rateLimitAllowed ?? true,
      remaining: 59,
      retryAfter: overrides?.rateLimitAllowed === false ? 42 : 0,
    }));
    const checkAccountBlockedEdge = vi.fn(async () =>
      overrides?.blocked
        ? { blocked: true, message: "Account blocked", blockType: "permanent" }
        : { blocked: false }
    );
    const getVerifiedUserEmail = vi.fn(async () =>
      overrides && "verifiedEmail" in overrides
        ? overrides.verifiedEmail
        : "user@test.com"
    );
    const handleEarnClaim = vi.fn(async () => makeJsonResponse({ handler: "earn" }));
    const handleMutualAction = vi.fn(async () => makeJsonResponse({ handler: "mutual" }));
    const handleSeenAction = vi.fn(async () => makeJsonResponse({ handler: "seen" }));
    const handleViewStartAction = vi.fn(async () =>
      makeJsonResponse({ handler: "view_start" })
    );

    const handler = loadEdgeServeHandler("supabase/functions/earn-payout/index.ts", {
      moduleExports: {
        "https://esm.sh/@supabase/supabase-js@2": {
          createClient: vi.fn(() => ({})),
        },
        "../_shared/auth.ts": {
          checkAccountBlockedEdge,
          getVerifiedUserEmail,
        },
        "../_shared/cors.ts": {
          errorResponse: makeErrorResponse,
          handleCorsOptions: () => new Response(null, { status: 204 }),
          jsonResponse: makeJsonResponse,
          withCors: (res: Response) => res,
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit,
        },
        "../_shared/securityControls.ts": {
          checkEdgeSecurityControls: vi.fn(async () => ({
            allowed: true,
            statusCode: 200,
          })),
        },
        "./claimProcessor.ts": { handleEarnClaim },
        "./engagementActions.ts": {
          handleMutualAction,
          handleSeenAction,
          handleViewStartAction,
        },
      },
    });

    return {
      handler,
      checkEdgeRateLimit,
      checkAccountBlockedEdge,
      getVerifiedUserEmail,
      handleEarnClaim,
      handleMutualAction,
      handleSeenAction,
      handleViewStartAction,
    };
  }

  function setupCampaignsAction(overrides?: {
    verifiedEmail?: string | null;
    rateLimitAllowed?: boolean;
    blocked?: boolean;
  }) {
    const checkEdgeRateLimit = vi.fn(async () => ({
      allowed: overrides?.rateLimitAllowed ?? true,
      remaining: 89,
      retryAfter: overrides?.rateLimitAllowed === false ? 30 : 0,
    }));
    const checkAccountBlockedEdge = vi.fn(async () =>
      overrides?.blocked
        ? { blocked: true, message: "Account blocked", blockType: "permanent" }
        : { blocked: false }
    );
    const getVerifiedUserEmail = vi.fn(async () =>
      overrides && "verifiedEmail" in overrides
        ? overrides.verifiedEmail
        : "user@test.com"
    );
    const scheduleEdgeTrafficRecord = vi.fn();

    const makeStub = (name: string) =>
      vi.fn(async () => makeJsonResponse({ handler: name }));

    const handlers = {
      handlePauseOrCancel: makeStub("pause_or_cancel"),
      handleRateListeners: makeStub("rate_listeners"),
      handleRecordClick: makeStub("record_click"),
      handleRecordHighlightImpression: makeStub("record_highlight_impression"),
      handleRecordSeen: makeStub("record_seen"),
      handleReportAd: makeStub("report_ad"),
      handleVotePoll: makeStub("vote_poll"),
      handleGetFeed: makeStub("get_feed"),
      handleGetHighlights: makeStub("get_highlights"),
      handleBoostCampaignOrHighlight: makeStub("boost"),
      handleCheckCapacity: makeStub("check_capacity"),
      handleListCampaigns: makeStub("list_campaigns"),
      handleSubmitAd: makeStub("submit_ad"),
      handleSubmitHighlight: makeStub("submit_highlight"),
      handleGetBookmarkSummary: makeStub("get_bookmark_summary"),
      handleGetBookmarks: makeStub("get_bookmarks"),
      handleSendBookmarkMessage: makeStub("send_bookmark_message"),
      handleToggleBookmark: makeStub("toggle_bookmark"),
      handleListPitchRequestsEdge: makeStub("list_pitch_requests"),
      handleRequestPitchEdge: makeStub("request_pitch"),
      handleSendPitchEdge: makeStub("send_pitch"),
    };

    const handler = loadEdgeServeHandler("supabase/functions/campaigns-action/index.ts", {
      moduleExports: {
        "https://esm.sh/@supabase/supabase-js@2": {
          createClient: vi.fn(() => ({})),
        },
        "../_shared/auth.ts": {
          checkAccountBlockedEdge,
          getVerifiedUserEmail,
        },
        "../_shared/cors.ts": {
          errorResponse: makeErrorResponse,
          handleCorsOptions: () => new Response(null, { status: 204 }),
          jsonResponse: makeJsonResponse,
          withCors: (res: Response) => res,
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit,
        },
        "../_shared/securityControls.ts": {
          checkEdgeSecurityControls: vi.fn(async () => ({
            allowed: true,
            statusCode: 200,
          })),
        },
        "../_shared/trafficTelemetry.ts": {
          scheduleEdgeTrafficRecord,
        },
        "./engagement.ts": {
          handlePauseOrCancel: handlers.handlePauseOrCancel,
          handleRateListeners: handlers.handleRateListeners,
          handleRecordClick: handlers.handleRecordClick,
          handleRecordHighlightImpression: handlers.handleRecordHighlightImpression,
          handleRecordSeen: handlers.handleRecordSeen,
          handleReportAd: handlers.handleReportAd,
          handleVotePoll: handlers.handleVotePoll,
        },
        "./feed.ts": {
          handleGetFeed: handlers.handleGetFeed,
          handleGetHighlights: handlers.handleGetHighlights,
        },
        "./manage.ts": {
          handleBoostCampaignOrHighlight: handlers.handleBoostCampaignOrHighlight,
          handleCheckCapacity: handlers.handleCheckCapacity,
          handleListCampaigns: handlers.handleListCampaigns,
          handleSubmitAd: handlers.handleSubmitAd,
          handleSubmitHighlight: handlers.handleSubmitHighlight,
        },
        "./bookmarks.ts": {
          handleGetBookmarkSummary: handlers.handleGetBookmarkSummary,
          handleGetBookmarks: handlers.handleGetBookmarks,
          handleSendBookmarkMessage: handlers.handleSendBookmarkMessage,
          handleToggleBookmark: handlers.handleToggleBookmark,
        },
        "./pitch.ts": {
          handleListPitchRequestsEdge: handlers.handleListPitchRequestsEdge,
          handleRequestPitchEdge: handlers.handleRequestPitchEdge,
          handleSendPitchEdge: handlers.handleSendPitchEdge,
        },
      },
    });

    return {
      handler,
      checkEdgeRateLimit,
      checkAccountBlockedEdge,
      getVerifiedUserEmail,
      scheduleEdgeTrafficRecord,
      handlers,
    };
  }

  describe("earn-payout/index.ts", () => {
    it("rejects unknown, prototype-key, whitespace, and non-string actionTypes with 400 before rate-limiting or falling through", async () => {
      const ctx = setupEarnPayout();
      const badValues: unknown[] = [
        "x1",
        "x2",
        "earn_1",
        "claim",
        "foo:bar:baz",
        "__proto__",
        "constructor",
        "toString",
        "hasOwnProperty",
        "   ",
        "earn\x00",
        123,
        0,
        false,
        true,
        ["earn"],
        { toString: () => "earn" },
      ];

      for (const bad of badValues) {
        const res = await ctx.handler(makePostRequest({ adId: "ad-1", type: bad }));
        expect(res.status, `expected 400 for type=${JSON.stringify(bad)}`).toBe(400);
        const json = await res.json();
        expect(json.error).toBe("Unsupported action type.");
      }

      // Also check via `action` field and whitespace `type` overriding valid `action`
      const viaAction = await ctx.handler(makePostRequest({ adId: "ad-1", action: "x99" }));
      expect(viaAction.status).toBe(400);
      const wsOverride = await ctx.handler(
        makePostRequest({ adId: "ad-1", type: "   ", action: "seen" })
      );
      expect(wsOverride.status).toBe(400);
      // Bookmark source + unknown action must still 400 before Redis/DB
      const bmUnknown = await ctx.handler(
        makePostRequest({ adId: "ad-1", type: "x1", source: "bookmark", token: "bm:123" })
      );
      expect(bmUnknown.status).toBe(400);

      // Flood of 200 distinct unknown values
      for (let i = 0; i < 200; i++) {
        const res = await ctx.handler(makePostRequest({ adId: "ad-1", type: `spam_${i}` }));
        expect(res.status).toBe(400);
      }

      expect(ctx.checkEdgeRateLimit).not.toHaveBeenCalled();
      expect(ctx.checkAccountBlockedEdge).not.toHaveBeenCalled();
      expect(ctx.handleEarnClaim).not.toHaveBeenCalled();
      expect(ctx.handleMutualAction).not.toHaveBeenCalled();
      expect(ctx.handleSeenAction).not.toHaveBeenCalled();
      expect(ctx.handleViewStartAction).not.toHaveBeenCalled();
    });

    it("rejects unknown actionType even for service_role (no fallthrough to handleEarnClaim)", async () => {
      const ctx = setupEarnPayout({ verifiedEmail: "service_role" });
      const res = await ctx.handler(
        makePostRequest({ adId: "ad-1", type: "x1", email: "user@test.com" })
      );
      expect(res.status).toBe(400);
      expect(ctx.handleEarnClaim).not.toHaveBeenCalled();
      expect(ctx.checkEdgeRateLimit).not.toHaveBeenCalled();
    });

    it("keeps auth (401/403) and missing adId (400) checks ahead of allowlist without touching Redis", async () => {
      const unauth = setupEarnPayout({ verifiedEmail: null });
      expect(
        (await unauth.handler(makePostRequest({ adId: "ad-1", type: "x1" }))).status
      ).toBe(401);
      expect(unauth.checkEdgeRateLimit).not.toHaveBeenCalled();

      const mismatch = setupEarnPayout({ verifiedEmail: "alice@test.com" });
      expect(
        (
          await mismatch.handler(
            makePostRequest(
              { adId: "ad-1", type: "x1" },
              { "x-user-email": "bob@test.com" }
            )
          )
        ).status
      ).toBe(403);
      expect(mismatch.checkEdgeRateLimit).not.toHaveBeenCalled();

      const missingAd = setupEarnPayout();
      expect(
        (await missingAd.handler(makePostRequest({ type: "x1" }))).status
      ).toBe(400);
      expect(missingAd.checkEdgeRateLimit).not.toHaveBeenCalled();

      for (const weirdBody of [null, [], "str", 42]) {
        const res = await missingAd.handler(makePostRequest(weirdBody));
        expect(res.status).toBe(400);
      }
      expect(missingAd.checkEdgeRateLimit).not.toHaveBeenCalled();
    });

    it("allows valid actionTypes, canonicalizes view-start -> view_start in rate-limit key, and preserves bookmark/shared/block/429 guards", async () => {
      const ctx = setupEarnPayout();

      const cases: Array<{
        body: Record<string, unknown>;
        expectedKey: string;
        expectedHandler: string;
      }> = [
        {
          body: { adId: "ad-1" },
          expectedKey: "earn_action:earn:user@test.com",
          expectedHandler: "earn",
        },
        {
          body: { adId: "ad-1", type: "" },
          expectedKey: "earn_action:earn:user@test.com",
          expectedHandler: "earn",
        },
        {
          body: { adId: "ad-1", type: "EARN ", action: "x1" },
          expectedKey: "earn_action:earn:user@test.com",
          expectedHandler: "earn",
        },
        {
          body: { adId: "ad-1", action: "mutual" },
          expectedKey: "earn_action:mutual:user@test.com",
          expectedHandler: "mutual",
        },
        {
          body: { adId: "ad-1", type: null, action: "seen" },
          expectedKey: "earn_action:seen:user@test.com",
          expectedHandler: "seen",
        },
        {
          body: { adId: "ad-1", type: "view_start" },
          expectedKey: "earn_action:view_start:user@test.com",
          expectedHandler: "view_start",
        },
        {
          body: { adId: "ad-1", type: "VIEW-START" },
          expectedKey: "earn_action:view_start:user@test.com",
          expectedHandler: "view_start",
        },
      ];

      for (const c of cases) {
        ctx.checkEdgeRateLimit.mockClear();
        const res = await ctx.handler(makePostRequest(c.body));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ handler: c.expectedHandler });
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledTimes(1);
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(c.expectedKey, 60, 60, {
          clientIp: "unknown",
        });
      }

      // Bookmark guards
      const bmEarn = await ctx.handler(
        makePostRequest({ adId: "ad-1", type: "earn", source: "bookmark" })
      );
      expect(bmEarn.status).toBe(403);
      expect((await bmEarn.json()).code).toBe("BOOKMARK_NOT_EARNABLE");

      const bmSeen = await ctx.handler(
        makePostRequest({ adId: "ad-1", type: "seen", token: "bm:abc" })
      );
      expect(bmSeen.status).toBe(200);
      expect((await bmSeen.json()).bookmarkViewsDisabled).toBe(true);

      // Shared unverified token guard
      const shEarn = await ctx.handler(
        makePostRequest({ adId: "ad-1", type: "earn", token: "sh:abc" })
      );
      expect(shEarn.status).toBe(403);
      expect((await shEarn.json()).code).toBe("LOCATION_REQUIRED_FOR_EARN");

      // Rate-limited (429) and blocked (403)
      const limited = setupEarnPayout({ rateLimitAllowed: false });
      const res429 = await limited.handler(makePostRequest({ adId: "ad-1", type: "earn" }));
      expect(res429.status).toBe(429);
      expect((await res429.json()).retryAfter).toBe(42);
      expect(limited.handleEarnClaim).not.toHaveBeenCalled();

      const blocked = setupEarnPayout({ blocked: true });
      const res403 = await blocked.handler(makePostRequest({ adId: "ad-1", type: "earn" }));
      expect(res403.status).toBe(403);
      expect((await res403.json()).code).toBe("ACCOUNT_BLOCKED");
      expect(blocked.handleEarnClaim).not.toHaveBeenCalled();

      // Non-string body.email / body.userEmail with broken toString must not throw 500
      const brokenEmailRes = await ctx.handler(
        new Request("https://example.supabase.co/functions/v1/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"adId":"ad-1","type":"earn","userEmail":{"toString":null},"email":{"toString":null}}',
        })
      );
      expect(brokenEmailRes.status).toBe(200);
    });
  });

  describe("campaigns-action/index.ts", () => {
    it("rejects unknown, prototype-key, whitespace, and non-string actions with 400 before calling checkEdgeRateLimit or checkAccountBlockedEdge", async () => {
      const ctx = setupCampaignsAction();
      const badActions: unknown[] = [
        "x1",
        "fake_action",
        "foo:bar:baz",
        "__proto__",
        "constructor",
        "toString",
        "hasOwnProperty",
        "   ",
        "list_campaigns\x00",
        123,
        0,
        false,
        true,
        ["list_campaigns"],
        { toString: () => "list_campaigns" },
      ];

      for (const bad of badActions) {
        const res = await ctx.handler(makePostRequest({ action: bad }));
        expect(res.status, `expected 400 for action=${JSON.stringify(bad)}`).toBe(400);
        expect((await res.json()).error).toBe("Unsupported campaign action.");
      }

      // Flood of 200 distinct unknown actions
      for (let i = 0; i < 200; i++) {
        const res = await ctx.handler(makePostRequest({ action: `pollute_${i}` }));
        expect(res.status).toBe(400);
      }

      expect(ctx.checkEdgeRateLimit).not.toHaveBeenCalled();
      expect(ctx.checkAccountBlockedEdge).not.toHaveBeenCalled();
      for (const fn of Object.values(ctx.handlers)) {
        expect(fn).not.toHaveBeenCalled();
      }
    });

    it("returns 401 for unauthenticated unknown actions without touching Redis, and 400 for service_role unknown actions", async () => {
      const unauth = setupCampaignsAction({ verifiedEmail: null });
      expect((await unauth.handler(makePostRequest({ action: "x1" }))).status).toBe(401);
      expect(unauth.checkEdgeRateLimit).not.toHaveBeenCalled();

      const svc = setupCampaignsAction({ verifiedEmail: "service_role" });
      expect(
        (await svc.handler(makePostRequest({ action: "x1", email: "user@test.com" }))).status
      ).toBe(400);
      expect(svc.checkEdgeRateLimit).not.toHaveBeenCalled();
    });

    it("requires auth (401) for get_feed and get_highlights while keeping hardcoded IP rate-limit keys", async () => {
      const unauth = setupCampaignsAction({ verifiedEmail: null });
      const unauthFeed = await unauth.handler(
        makePostRequest({ action: " GET_FEED " }, { "cf-connecting-ip": "1.2.3.4" })
      );
      expect(unauthFeed.status).toBe(401);
      expect(unauth.handlers.handleGetFeed).not.toHaveBeenCalled();
      expect(unauth.checkEdgeRateLimit).toHaveBeenCalledWith(
        "campaigns:ip:get_feed:1.2.3.4",
        120,
        60,
        { clientIp: "1.2.3.4" }
      );

      const unauthHl = await unauth.handler(
        makePostRequest({ action: "get_highlights" }, { "cf-connecting-ip": "5.6.7.8" })
      );
      expect(unauthHl.status).toBe(401);
      expect(unauth.handlers.handleGetHighlights).not.toHaveBeenCalled();
      expect(unauth.checkEdgeRateLimit).toHaveBeenCalledWith(
        "campaigns:ip:get_highlights:5.6.7.8",
        3000,
        60,
        { clientIp: "5.6.7.8" }
      );

      const ctx = setupCampaignsAction({ verifiedEmail: "user@test.com" });
      const feedRes = await ctx.handler(
        makePostRequest({ action: " GET_FEED " }, { "cf-connecting-ip": "1.2.3.4" })
      );
      expect(feedRes.status).toBe(200);
      expect(await feedRes.json()).toEqual({ handler: "get_feed" });
      expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
        "campaigns:ip:get_feed:1.2.3.4",
        120,
        60,
        { clientIp: "1.2.3.4" }
      );

      const hlRes = await ctx.handler(
        makePostRequest({ action: "get_highlights" }, { "cf-connecting-ip": "5.6.7.8" })
      );
      expect(hlRes.status).toBe(200);
      expect(await hlRes.json()).toEqual({ handler: "get_highlights" });
      expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
        "campaigns:ip:get_highlights:5.6.7.8",
        3000,
        60,
        { clientIp: "5.6.7.8" }
      );
      expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
        "campaigns:get_highlights:user@test.com",
        120,
        60,
        { clientIp: "5.6.7.8" }
      );
    });

    it("allows all 24 authenticated campaign actions, defaults empty/null/non-object body to list_campaigns, and canonicalizes poll_vote -> vote_poll", async () => {
      const ctx = setupCampaignsAction();
      const actionMap: Array<[string, string, string]> = [
        ["check_capacity", "check_capacity", "check_capacity"],
        ["submit_ad", "submit_ad", "submit_ad"],
        ["submit_highlight", "submit_highlight", "submit_highlight"],
        ["pause_ad", "pause_ad", "pause_or_cancel"],
        ["pause_highlight", "pause_highlight", "pause_or_cancel"],
        ["cancel_ad", "cancel_ad", "pause_or_cancel"],
        ["delete_highlight", "delete_highlight", "pause_or_cancel"],
        ["boost_ad", "boost_ad", "boost"],
        ["boost_highlight", "boost_highlight", "boost"],
        ["list_campaigns", "list_campaigns", "list_campaigns"],
        ["record_seen", "record_seen", "record_seen"],
        ["record_highlight_impression", "record_highlight_impression", "record_highlight_impression"],
        ["record_click", "record_click", "record_click"],
        ["vote_poll", "vote_poll", "vote_poll"],
        ["poll_vote", "vote_poll", "vote_poll"],
        ["rate_listeners", "rate_listeners", "rate_listeners"],
        ["report_ad", "report_ad", "report_ad"],
        ["get_bookmark_summary", "get_bookmark_summary", "get_bookmark_summary"],
        ["get_bookmarks", "get_bookmarks", "get_bookmarks"],
        ["toggle_bookmark", "toggle_bookmark", "toggle_bookmark"],
        ["send_bookmark_message", "send_bookmark_message", "send_bookmark_message"],
        ["request_pitch", "request_pitch", "request_pitch"],
        ["list_pitch_requests", "list_pitch_requests", "list_pitch_requests"],
        ["send_pitch", "send_pitch", "send_pitch"],
      ];

      for (const [action, expectedRlKey, expectedHandler] of actionMap) {
        ctx.checkEdgeRateLimit.mockClear();
        const res = await ctx.handler(makePostRequest({ action }));
        expect(res.status, `action=${action}`).toBe(200);
        expect(await res.json()).toEqual({ handler: expectedHandler });
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
          `campaigns:${expectedRlKey}:user@test.com`,
          90,
          60,
          { clientIp: "unknown" }
        );
      }

      for (const defaultBody of [{}, { action: "" }, { action: null }, null, [], "str"]) {
        ctx.checkEdgeRateLimit.mockClear();
        const res = await ctx.handler(makePostRequest(defaultBody));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ handler: "list_campaigns" });
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
          "campaigns:list_campaigns:user@test.com",
          90,
          60,
          { clientIp: "unknown" }
        );
      }

      const limited = setupCampaignsAction({ rateLimitAllowed: false });
      expect((await limited.handler(makePostRequest({ action: "list_campaigns" }))).status).toBe(
        429
      );
      expect(limited.handlers.handleListCampaigns).not.toHaveBeenCalled();

      const blocked = setupCampaignsAction({ blocked: true });
      expect((await blocked.handler(makePostRequest({ action: "list_campaigns" }))).status).toBe(
        403
      );
      expect(blocked.handlers.handleListCampaigns).not.toHaveBeenCalled();
    });

    it("sanitizes malformed or oversized IP headers to 'unknown' on get_feed/get_highlights", async () => {
      const ctx = setupCampaignsAction({ verifiedEmail: "user@test.com" });
      const badIps = [
        "fake_ip_1",
        "deadbeef",
        "999.999.999.999",
        "a:b ".repeat(30),
        "1.2.3.4:junk",
        ":::",
        "::::::::::",
        "a:1",
        "dead:beef",
        "2001:db8::1::2",
        "1:2:3:4:5:6:7:8:9",
        "12345::1",
        "01.02.03.04",
        "0.0.0.0",
        "::",
        "::ffff:0.0.0.0",
        "::ffff:0:0",
        "::ffff:01.02.03.04",
        "[2001:db8::1]",
        "fe80::1%eth0",
      ];
      for (const badIp of badIps) {
        ctx.checkEdgeRateLimit.mockClear();
        const res = await ctx.handler(
          makePostRequest({ action: "get_feed" }, { "cf-connecting-ip": badIp })
        );
        expect(res.status, `ip=${badIp}`).toBe(200);
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
          "campaigns:ip:get_feed:unknown",
          120,
          60,
          { clientIp: "unknown" }
        );
      }

      // Valid IPv4-mapped IPv6 (dotted + hex), canonicalized IPv6, and IPv4-embedded IPv6
      const validCampaignIps: Array<[Record<string, string>, string]> = [
        [{ "cf-connecting-ip": "::ffff:192.0.2.1" }, "192.0.2.1"],
        [{ "cf-connecting-ip": "::FFFF:C000:0201" }, "192.0.2.1"],
        [{ "cf-connecting-ip": "0:0:0:0:0:ffff:192.0.2.1" }, "192.0.2.1"],
        [{ "x-forwarded-for": "10.0.0.1, 2001:DB8::1" }, "2001:db8::1"],
        [{ "x-forwarded-for": "2001:0DB8:0000:0000:0000:0000:0000:0001" }, "2001:db8::1"],
        [{ "x-real-ip": "2001:db8::192.0.2.1" }, "2001:db8::c000:201"],
        [{ "x-real-ip": "0:0:0:0:0:0:0:1" }, "::1"],
      ];
      for (const [headers, expectedIp] of validCampaignIps) {
        ctx.checkEdgeRateLimit.mockClear();
        await ctx.handler(makePostRequest({ action: "get_highlights" }, headers));
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
          `campaigns:ip:get_highlights:${expectedIp}`,
          3000,
          60,
          { clientIp: expectedIp }
        );
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
          "campaigns:get_highlights:user@test.com",
          120,
          60,
          { clientIp: expectedIp }
        );
      }

      // Non-string body.email with broken toString must not throw 500
      const authCtx = setupCampaignsAction();
      const nonStrEmailRes = await authCtx.handler(
        new Request("https://example.supabase.co/functions/v1/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"action":"list_campaigns","email":{"toString":null}}',
        })
      );
      expect(nonStrEmailRes.status).toBe(200);
    });
  });

  describe("campaigns-action handler Redis key pollution guards", () => {
    it("engagementManage pause_ad & pause_highlight validate ID and ownership before calling 12h checkEdgeRateLimit", async () => {
      const checkEdgeRateLimit = vi.fn(async () => ({
        allowed: true,
        remaining: 4,
        retryAfter: 0,
      }));
      const lookupRow = { current: null as Record<string, unknown> | null };
      const sb = {
        from: () => ({
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: lookupRow.current, error: null }),
              }),
            }),
          }),
          update: () => ({
            eq: () => ({
              eq: async () => ({ error: null }),
            }),
          }),
        }),
      };

      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementManage.ts", {
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => sb) },
          "../_shared/atwEngine.ts": {
            computeAtwTierDetails: vi.fn(),
            getScoreIncrementForStars: vi.fn(),
          },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set(),
            errorResponse: makeErrorResponse,
            jsonResponse: makeJsonResponse,
          },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: vi.fn(),
            parseNumericAtwLevel: vi.fn(),
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit,
            upstashPipeline: vi.fn(async () => null),
          },
          "../_shared/recovery.ts": {
            archiveRowsToRecoveryTrashEdge: vi.fn(),
          },
          "../_shared/categoryPool.ts": {
            evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
            invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}),
          },
          "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
          "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
        },
      });
      const handlePauseOrCancel = mod.handlePauseOrCancel as (
        supabase: unknown,
        cleanEmail: string,
        action: string,
        body: Record<string, unknown>
      ) => Promise<Response>;

      // Malformed / oversized / colon-injected IDs return 400 with zero Redis writes
      for (const badId of ["x".repeat(129), "ad:inject", "ad space"]) {
        expect(
          (await handlePauseOrCancel(sb, "u@test.com", "pause_ad", { adId: badId, isPaused: true }))
            .status
        ).toBe(400);
        expect(
          (
            await handlePauseOrCancel(sb, "u@test.com", "pause_highlight", {
              highlightId: badId,
              isPaused: true,
            })
          ).status
        ).toBe(400);
      }

      // Nonexistent / unowned IDs return 404 with zero 12h Redis keys written
      for (let i = 0; i < 50; i++) {
        expect(
          (
            await handlePauseOrCancel(sb, "u@test.com", "pause_ad", {
              adId: `fake-ad-${i}`,
              isPaused: true,
            })
          ).status
        ).toBe(404);
        expect(
          (
            await handlePauseOrCancel(sb, "u@test.com", "pause_highlight", {
              highlightId: `fake-hl-${i}`,
              isPaused: true,
            })
          ).status
        ).toBe(404);
      }
      expect(checkEdgeRateLimit).not.toHaveBeenCalled();

      // Owned ad & highlight still apply 5 / 43_200 rate limit
      lookupRow.current = { id: "ad-owned-1", is_paused: false, admin_statement: null };
      const okAd = await handlePauseOrCancel(sb, "u@test.com", "pause_ad", {
        adId: "ad-owned-1",
        isPaused: true,
      });
      expect(okAd.status).toBe(200);
      expect(checkEdgeRateLimit).toHaveBeenCalledWith("pause_ad:u@test.com:ad-owned-1", 5, 43_200);

      checkEdgeRateLimit.mockClear();
      lookupRow.current = { id: "hl-owned-1", is_paused: false, admin_statement: null };
      const okHl = await handlePauseOrCancel(sb, "u@test.com", "pause_highlight", {
        highlightId: "hl-owned-1",
        isPaused: true,
      });
      expect(okHl.status).toBe(200);
      expect(checkEdgeRateLimit).toHaveBeenCalledWith("pause_hl:u@test.com:hl-owned-1", 5, 43_200);

      // Rate-limited owned ad still returns 429
      checkEdgeRateLimit.mockResolvedValueOnce({ allowed: false, remaining: 0, retryAfter: 100 });
      expect(
        (
          await handlePauseOrCancel(sb, "u@test.com", "pause_ad", {
            adId: "ad-owned-1",
            isPaused: true,
          })
        ).status
      ).toBe(429);
    });

    it("engagementHelpers handleRecordHighlightImpression rejects bad/missing/owner highlights before writing hl:imp Redis keys", async () => {
      const checkEdgeRateLimit = vi.fn(
        async (_key: string, _limit: number, _windowSec: number) => ({
          allowed: true,
          remaining: 59,
          retryAfter: 0,
        })
      );
      const highlightRow = { current: null as Record<string, unknown> | null };
      const sb = {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: highlightRow.current, error: null }),
            }),
          }),
          update: () => ({
            eq: async () => ({ error: null }),
          }),
        }),
        rpc: vi.fn(async () => ({ error: null })),
      };

      const upstashPipeline = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map((cmd) => (cmd[0] === "SET" ? { result: "OK" } : { result: null }))
      );
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementHelpers.ts", {
        moduleExports: {
          "../_shared/atwEngine.ts": { computeAtwTierDetails: vi.fn() },
          "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}) },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set(),
            errorResponse: makeErrorResponse,
            jsonResponse: makeJsonResponse,
          },
          "../_shared/highlightImpressionToken.ts": {
            HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 15,
            HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
            HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
            HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 300,
            HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
            verifyHighlightImpressionTokenEdge: async (tok: unknown) =>
              tok === "valid-tok"
                ? { valid: true, expSec: Math.floor(Date.now() / 1000) + 3600 }
                : { valid: false, reason: "missing" },
          },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: vi.fn(),
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit,
            upstashPipeline,
          },
        },
      });
      const handleRecordHighlightImpression = mod.handleRecordHighlightImpression as (
        supabase: unknown,
        cleanEmail: string,
        body: Record<string, unknown>
      ) => Promise<Response>;

      // Bad IDs return 400; missing token returns 403; nonexistent returns 404; owner returns 200 — none write hl:imp:*
      expect(
        (await handleRecordHighlightImpression(sb, "u@test.com", { highlightId: "x".repeat(129), impression_token: "valid-tok" }))
          .status
      ).toBe(400);
      expect(
        (await handleRecordHighlightImpression(sb, "u@test.com", { highlightId: "hl:inject", impression_token: "valid-tok" }))
          .status
      ).toBe(400);
      expect(
        (await handleRecordHighlightImpression(sb, "u@test.com", { highlightId: "hl-real" }))
          .status
      ).toBe(403);
      expect(
        (await handleRecordHighlightImpression(sb, "u@test.com", { highlightId: "missing-1", impression_token: "valid-tok" }))
          .status
      ).toBe(404);
      highlightRow.current = { id: "hl-own", user_email: "u@test.com", impression_count: 3 };
      const ownerRes = await handleRecordHighlightImpression(sb, "u@test.com", {
        highlightId: "hl-own",
        impression_token: "valid-tok",
      });
      expect(ownerRes.status).toBe(200);
      expect((await ownerRes.json()).isOwner).toBe(true);
      expect(
        checkEdgeRateLimit.mock.calls.filter((c) => String(c[0]).startsWith("hl:imp:"))
      ).toHaveLength(0);
      expect(
        upstashPipeline.mock.calls.flatMap((call) => call[0]).filter((cmd) => String(cmd?.[1] || "").startsWith("lock:hl:imp:"))
      ).toHaveLength(0);

      // Non-owner existing highlight uses per-user rate limit and shared Web/Edge lock:hl:imp:<email>:<id> SET EX 15 NX
      highlightRow.current = { id: "hl-real", user_email: "other@test.com", impression_count: 5 };
      const okRes = await handleRecordHighlightImpression(sb, "u@test.com", {
        highlightId: "hl-real",
        impression_token: "valid-tok",
      });
      expect(okRes.status).toBe(200);
      expect(checkEdgeRateLimit).toHaveBeenCalledWith("hl_imp_user:u@test.com", 60, 60);
      expect(
        upstashPipeline.mock.calls.flatMap((call) => call[0])
      ).toContainEqual(["SET", "lock:hl:imp:u@test.com:hl-real", "1", "EX", 15, "NX"]);
    });

    it("engagementPollVote never interpolates raw unhashed token into feed_progress_tok Redis key if digest throws", async () => {
      const checkEdgeRateLimit = vi.fn(
        async (_key: string, _limit: number, _windowSec: number) => ({
          allowed: true,
          remaining: 39,
          retryAfter: 0,
        })
      );
      const secret = "test-poll-secret";
      const adId = "ad-poll-1";
      const email = "u@test.com";
      const servedAt = String(Date.now() - 5000);
      const nodeCrypto = await import("node:crypto");
      const token = nodeCrypto
        .createHmac("sha256", secret)
        .update(`${adId}:${email}:${servedAt}`)
        .digest("hex");

      const sb = {
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () =>
                table === "addsactive"
                  ? {
                      data: {
                        id: adId,
                        user_email: "owner@test.com",
                        is_paused: false,
                        completed_at: null,
                        poll_question: "Q?",
                        poll_options: ["A", "B"],
                        poll_vote_counts: [0, 0],
                        poll_total_votes: 0,
                      },
                      error: null,
                    }
                  : { data: null, error: null },
            }),
          }),
        }),
        rpc: vi.fn(async (fn: string) =>
          fn === "vote_ad_poll_atomic"
            ? {
                data: {
                  success: true,
                  already_voted: false,
                  option_index: 0,
                  poll_vote_counts: [1, 0],
                  poll_total_votes: 1,
                },
                error: null,
              }
            : { data: null, error: null }
        ),
      };

      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementPollVote.ts", {
        moduleExports: {
          "../_shared/atwEngine.ts": { computeAtwTierDetails: vi.fn() },
          "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}) },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set(),
            errorResponse: makeErrorResponse,
            jsonResponse: makeJsonResponse,
          },
          "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: vi.fn(),
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit,
            upstashPipeline: vi.fn(async () => null),
          },
          "./engagementHelpers.ts": {
            getFeedSigningCandidateSecrets: () => [secret],
            tryBurnSeenFeedProgressWithStatus: vi.fn(async () => "unavailable"),
          },
        },
      });
      const handleVotePoll = mod.handleVotePoll as (
        supabase: unknown,
        cleanEmail: string,
        body: Record<string, unknown>
      ) => Promise<Response>;

      const digestSpy = vi
        .spyOn(globalThis.crypto.subtle, "digest")
        .mockRejectedValueOnce(new Error("digest unavailable"));
      try {
        const res = await handleVotePoll(sb, email, {
          adId,
          optionIndex: 0,
          token,
          servedAt,
          telemetry: [{ x: 10, y: 20, t: 100 }],
        });
        expect(res.status).toBe(503);
        const body = await res.json();
        expect(body.code).toBe("REPLAY_GUARD_UNAVAILABLE");
        const calledKeys = checkEdgeRateLimit.mock.calls.map((c) => String(c[0]));
        expect(calledKeys).not.toContain(`feed_progress_tok:${token}`);
        expect(calledKeys.some((k) => k.startsWith("feed_progress_tok:"))).toBe(false);
        expect(sb.rpc).not.toHaveBeenCalledWith("increment_user_click_progress", expect.anything());
      } finally {
        digestSpy.mockRestore();
      }
    });

    it("engagementSeenClick handleRecordClick guards CLICK_TYPE_CANONICAL_MAP/CLICK_COLUMN_MAP against prototype keys and non-string clickType", async () => {
      const checkEdgeRateLimit = vi.fn(
        async (_key: string, _limit: number, _windowSec: number) => ({
          allowed: true,
          remaining: 29,
          retryAfter: 0,
        })
      );
      const upstashPipeline = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map((cmd) => (cmd[0] === "SET" ? { result: "OK" } : { result: 1 }))
      );
      const sb = {
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () =>
                table === "addsactive"
                  ? {
                      data: {
                        id: "ad-biz-1",
                        ad_type: "business",
                        user_email: "owner@test.com",
                        is_paused: false,
                        completed_at: null,
                        clicks_product_cta: 0,
                      },
                      error: null,
                    }
                  : { data: null, error: null },
            }),
          }),
        }),
        rpc: vi.fn(async () => ({ data: { allowed: true }, error: null })),
      };

      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        env: {
          UPSTASH_REDIS_REST_URL: "https://fake-upstash.example.com",
          UPSTASH_REDIS_REST_TOKEN: "fake-upstash-token",
        },
        moduleExports: {
          "../_shared/adPricing.ts": {
            isCtaButtonAllowedForCategoryEdge: () => true,
          },
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            jsonResponse: makeJsonResponse,
          },
          "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
          "../_shared/rateLimit.ts": { checkEdgeRateLimit, upstashPipeline },
          "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: vi.fn() },
          "../_shared/eightHourWindowCap.ts": {
            consumeEightHourWindowQuotaEdge: vi.fn(async () => ({ allowed: true })),
            resolveDailyRetargetMultiplierEdge: () => 1,
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: vi.fn(),
            finalizeSeenUserProgress: vi.fn(),
            handleRecordHighlightImpression: vi.fn(),
            tryBurnSeenFeedProgress: vi.fn(async () => true),
            verifySignedFeedTokenEdge: vi.fn(async () => ({ ok: true, tokenScope: "feed" })),
          },
        },
      });
      const handleRecordClick = mod.handleRecordClick as (
        supabase: unknown,
        cleanEmail: string,
        body: Record<string, unknown>
      ) => Promise<Response>;

      for (const protoKey of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
        checkEdgeRateLimit.mockClear();
        upstashPipeline.mockClear();
        const res = await handleRecordClick(sb, "u@test.com", {
          adId: "ad-biz-1",
          clickType: protoKey,
          telemetry: [
            { x: 100, y: 200, t: 0, mode: "tap" },
            { x: 101, y: 201, t: 38, mode: "tap" },
            { x: 100, y: 200, t: 84, mode: "tap" },
          ],
        });
        expect(res.status, `clickType=${protoKey}`).toBe(200);
        const json = await res.json();
        expect(json.clickType, `clickType=${protoKey}`).toBe("product_cta");
        expect(checkEdgeRateLimit).toHaveBeenCalledWith(
          "click:u@test.com:ad-biz-1:product_cta",
          1,
          15
        );
        const pipeCmds = upstashPipeline.mock.calls.flatMap((c) => c[0]);
        expect(pipeCmds.some((cmd) => String(cmd[1]).startsWith("buffer:{clicks_product_cta}"))).toBe(
          true
        );
        expect(
          pipeCmds.some((cmd) =>
            cmd.some(
              (part) =>
                String(part).includes("[object Object]") || String(part).includes("function ")
            )
          )
        ).toBe(false);
      }

      // Non-string clickType (including broken toString) returns 400 instead of 500
      for (const badType of [123, false, ["whatsapp"], { toString: () => "whatsapp" }, { toString: null }]) {
        checkEdgeRateLimit.mockClear();
        upstashPipeline.mockClear();
        const res = await handleRecordClick(sb, "u@test.com", {
          adId: "ad-biz-1",
          clickType: badType,
        });
        expect(res.status, `badType=${JSON.stringify(badType)}`).toBe(400);
        expect(checkEdgeRateLimit).not.toHaveBeenCalled();
        expect(upstashPipeline).not.toHaveBeenCalled();
      }
    });
  });

  describe("payments-action/index.ts allowlist", () => {
    function setupPaymentsAction(overrides?: { verifiedEmail?: string | null }) {
      const checkEdgeRateLimit = vi.fn(async () => ({
        allowed: true,
        remaining: 19,
        retryAfter: 0,
      }));
      const checkAccountBlockedEdge = vi.fn(async () => ({ blocked: false }));
      const getVerifiedUserEmail = vi.fn(async () =>
        overrides && "verifiedEmail" in overrides ? overrides.verifiedEmail : "user@test.com"
      );
      const makeStub = (name: string) =>
        vi.fn(async () => makeJsonResponse({ handler: name }));
      const handlers = {
        handleGetBeneficiaries: makeStub("beneficiaries"),
        handleResolveRecipient: makeStub("resolve_recipient"),
        handleTransfer: makeStub("transfer"),
        handleWalletPay: makeStub("wallet_pay"),
        handleInitialize: makeStub("initialize"),
        handleVerify: makeStub("verify"),
      };

      const checkEdgeSecurityControls = vi.fn(async () => ({
        allowed: true,
        statusCode: 200,
      }));
      const handler = loadEdgeServeHandler("supabase/functions/payments-action/index.ts", {
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => ({})) },
          "../_shared/auth.ts": { checkAccountBlockedEdge, getVerifiedUserEmail },
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            withCors: (res: Response) => res,
          },
          "../_shared/rateLimit.ts": { checkEdgeRateLimit },
          "../_shared/securityControls.ts": { checkEdgeSecurityControls },
          "./handlers.ts": handlers,
        },
      });
      return { handler, checkEdgeRateLimit, checkAccountBlockedEdge, checkEdgeSecurityControls, handlers };
    }

    it("rejects unknown, prototype-key, whitespace, non-string, and flooded actions before Redis/block checks", async () => {
      const ctx = setupPaymentsAction();
      const badActions: unknown[] = [
        "x1",
        "__proto__",
        "constructor",
        "toString",
        "   ",
        "initialize\x00",
        123,
        false,
        ["initialize"],
        { toString: () => "initialize" },
      ];
      for (const bad of badActions) {
        const res = await ctx.handler(makePostRequest({ action: bad }));
        expect(res.status, `action=${JSON.stringify(bad)}`).toBe(400);
        expect((await res.json()).error).toBe("Unsupported payment action.");
      }
      for (let i = 0; i < 100; i++) {
        expect((await ctx.handler(makePostRequest({ action: `pay_spam_${i}` }))).status).toBe(400);
      }
      expect(ctx.checkEdgeRateLimit).not.toHaveBeenCalled();
      expect(ctx.checkAccountBlockedEdge).not.toHaveBeenCalled();
      for (const fn of Object.values(ctx.handlers)) {
        expect(fn).not.toHaveBeenCalled();
      }

      const svc = setupPaymentsAction({ verifiedEmail: "service_role" });
      expect(
        (await svc.handler(makePostRequest({ action: "x1", email: "user@test.com" }))).status
      ).toBe(400);
    });

    it("allows all 6 payment actions and defaults empty/null/omitted action to initialize", async () => {
      const ctx = setupPaymentsAction();
      for (const action of [
        "beneficiaries",
        "resolve_recipient",
        "transfer",
        "wallet_pay",
        "initialize",
        "verify",
      ]) {
        ctx.checkEdgeRateLimit.mockClear();
        const res = await ctx.handler(makePostRequest({ action }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ handler: action });
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
          `payments:${action}:user@test.com`,
          action === "transfer" ? 10 : 20,
          60,
          { clientIp: "unknown" }
        );
      }

      for (const body of [{}, { action: "" }, { action: null }, null, [], "str", 42]) {
        ctx.checkEdgeRateLimit.mockClear();
        const res = await ctx.handler(makePostRequest(body));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ handler: "initialize" });
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
          "payments:initialize:user@test.com",
          20,
          60,
          { clientIp: "unknown" }
        );
      }

      // Case/whitespace normalization and nested type/metadata.type never leak into Redis key
      ctx.checkEdgeRateLimit.mockClear();
      expect(
        (await ctx.handler(makePostRequest({ action: "  TRANSFER  " }))).status
      ).toBe(200);
      expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
        "payments:transfer:user@test.com",
        10,
        60,
        { clientIp: "unknown" }
      );

      ctx.checkEdgeRateLimit.mockClear();
      expect(
        (await ctx.handler(makePostRequest({ action: " Resolve_Recipient " }))).status
      ).toBe(200);
      expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
        "payments:resolve_recipient:user@test.com",
        20,
        60,
        { clientIp: "unknown" }
      );

      ctx.checkEdgeRateLimit.mockClear();
      expect(
        (
          await ctx.handler(
            makePostRequest({
              action: "initialize",
              type: "evil:nested:type",
              metadata: { type: "evil:meta:type" },
            })
          )
        ).status
      ).toBe(200);
      expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
        "payments:initialize:user@test.com",
        20,
        60,
        { clientIp: "unknown" }
      );

      // Auth guards (401 / 403 mismatch) never call Redis/block check
      const unauth = setupPaymentsAction({ verifiedEmail: null });
      expect((await unauth.handler(makePostRequest({ action: "initialize" }))).status).toBe(401);
      expect(unauth.checkEdgeRateLimit).not.toHaveBeenCalled();
      expect(unauth.checkAccountBlockedEdge).not.toHaveBeenCalled();

      const mismatch = setupPaymentsAction({ verifiedEmail: "alice@test.com" });
      expect(
        (
          await mismatch.handler(
            makePostRequest({ action: "transfer" }, { "x-user-email": "bob@test.com" })
          )
        ).status
      ).toBe(403);
      expect(mismatch.checkEdgeRateLimit).not.toHaveBeenCalled();
      expect(mismatch.checkAccountBlockedEdge).not.toHaveBeenCalled();

      // Rate-limited (429) and blocked (403) paths stop handler execution
      ctx.checkEdgeRateLimit.mockResolvedValueOnce({
        allowed: false,
        remaining: 0,
        retryAfter: 17,
      });
      ctx.handlers.handleTransfer.mockClear();
      const res429 = await ctx.handler(makePostRequest({ action: "transfer" }));
      expect(res429.status).toBe(429);
      expect((await res429.json()).retryAfter).toBe(17);
      expect(ctx.handlers.handleTransfer).not.toHaveBeenCalled();

      ctx.checkAccountBlockedEdge.mockResolvedValueOnce({
        blocked: true,
        message: "Account blocked",
        blockType: "permanent",
      } as never);
      ctx.checkEdgeRateLimit.mockClear();
      const res403 = await ctx.handler(makePostRequest({ action: "wallet_pay" }));
      expect(res403.status).toBe(403);
      expect((await res403.json()).code).toBe("ACCOUNT_BLOCKED");
      expect(ctx.checkEdgeRateLimit).not.toHaveBeenCalled();

      // Non-string body.email with broken toString must not throw 500
      const brokenEmailRes = await ctx.handler(
        new Request("https://example.supabase.co/functions/v1/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"action":"initialize","email":{"toString":null}}',
        })
      );
      expect(brokenEmailRes.status).toBe(200);
    });
  });

  describe("withdrawals-action/index.ts IP sanitization & rlActionKey bounding", () => {
    function setupWithdrawalsAction(overrides?: {
      verifiedEmail?: string | null;
      rateLimitAllowed?: boolean;
      gateDecision?: string;
    }) {
      const checkEdgeRateLimit = vi.fn(async () => ({
        allowed: overrides?.rateLimitAllowed ?? true,
        remaining: 59,
        retryAfter: overrides?.rateLimitAllowed === false ? 25 : 0,
      }));
      const checkAccountBlockedEdge = vi.fn(async () => ({ blocked: false }));
      const auditInserts: Array<Record<string, unknown>> = [];
      const sb = {
        from: (table: string) => {
          if (table === "withdrawal_security_audits") {
            return {
              insert: async (rows: Array<Record<string, unknown>>) => {
                auditInserts.push(...rows);
                return { error: null };
              },
            };
          }
          if (table === "deactivated_users") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: null, error: null }),
                }),
              }),
            };
          }
          if (table === "users") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      email: "user@test.com",
                      country: "Nigeria",
                      balance: 5000,
                      withdrawal: 0,
                      phone: "08012345678",
                      phone_hash: null,
                      ad_account_status: "active",
                      suspended_until: null,
                      security_hold_until: null,
                      firstName: "Test",
                      lastName: "User",
                      username: "testuser",
                      is_agent: false,
                      agent_invites_count: 0,
                      is_affiliate: false,
                      is_career: false,
                      wallet_pin_hash: "hash",
                      passphrase: null,
                      wallet_pin_failed_attempts: 0,
                      wallet_pin_locked_until: null,
                    },
                    error: null,
                  }),
                }),
              }),
            };
          }
          if (table === "payments") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    eq: () => ({
                      contains: () => ({
                        limit: () => ({
                          maybeSingle: async () => ({ data: null, error: null }),
                        }),
                      }),
                    }),
                  }),
                }),
              }),
            };
          }
          return {
            select: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            }),
          };
        },
        rpc: vi.fn(async (fn: string) =>
          fn === "evaluate_withdrawal_security_gate"
            ? {
                data: {
                  decision: overrides?.gateDecision ?? "block",
                  risk_score: 90,
                  reasons: ["test_block"],
                },
                error: null,
              }
            : { data: null, error: null }
        ),
      };

      const handler = loadEdgeServeHandler("supabase/functions/withdrawals-action/index.ts", {
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => sb) },
          "../_shared/adPricing.ts": { getUserCurrencyEdge: () => "NGN" },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge,
            getVerifiedUserEmail: vi.fn(async () =>
              overrides && "verifiedEmail" in overrides ? overrides.verifiedEmail : "user@test.com"
            ),
          },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set(),
            computePhoneHash: vi.fn(async (v: string) => `hash:${v}`),
            errorResponse: makeErrorResponse,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            jsonResponse: makeJsonResponse,
            withCors: (res: Response) => res,
          },
          "../_shared/crypto.ts": {
            decryptSensitiveFieldEdge: vi.fn(async (v: string) => v),
            encryptSensitiveFieldEdge: vi.fn(async (v: string) => `enc:v2:${v}`),
            getPhoneBlindHashCandidatesEdge: vi.fn(async () => []),
            matchesCandidatePhoneHashEdge: vi.fn(async () => false),
          },
          "../_shared/paymentActivation.ts": {
            deductWalletAtomic: vi.fn(),
            refundWalletAtomic: vi.fn(),
          },
          "../_shared/payoutProvider.ts": {
            calculateTransferFee: () => 53.75,
            getActiveGateway: () => "kora",
            initiatePayoutWithProvider: vi.fn(),
            listBanksWithProvider: vi.fn(async () => ({
              success: true,
              provider: "kora",
              banks: [],
            })),
            resolveBankAccountWithProvider: vi.fn(async () => ({
              success: true,
              provider: "kora",
              account_number: "0123456789",
              account_name: "Test User",
            })),
          },
          "../_shared/koraDisbursement.ts": {
            normalizeNigerianAccountNumberEdge: (v: string) =>
              String(v || "").replace(/\D/g, ""),
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit,
            isUpstashQuotaCircuitOpen: () => false,
            upstashPipeline: vi.fn(async () => [{ result: "OK" }]),
          },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: vi.fn(async () => ({
              allowed: true,
              statusCode: 200,
            })),
            checkEdgeRedisSecurityHold: vi.fn(async () => ({
              active: false,
            })),
          },
          "../_shared/walletPin.ts": {
            verifyTransactionPinEdge: vi.fn(async () => ({ valid: true })),
          },
          "../_shared/ledgerSeal.ts": {
            recordWithdrawalLedgerSealEdge: vi.fn(),
          },
        },
        env: { DENO_ENV: "test" },
      });

      return { handler, checkEdgeRateLimit, checkAccountBlockedEdge, auditInserts };
    }

    it("sanitizes malformed, oversized, or missing IP headers to 'unknown' and rejects unknown/non-string actions before per-user Redis/block checks", async () => {
      const ctx = setupWithdrawalsAction();
      const badHeaderCases: Array<Record<string, string>> = [
        {},
        { "cf-connecting-ip": "fake_ip_1" },
        { "cf-connecting-ip": "deadbeef" },
        { "cf-connecting-ip": "999.999.999.999" },
        { "cf-connecting-ip": "::ffff:999.999.999.999" },
        { "cf-connecting-ip": "1.2.3.4:junk" },
        { "cf-connecting-ip": "a:b ".repeat(30) },
        { "cf-connecting-ip": ":::" },
        { "cf-connecting-ip": "::::::::::" },
        { "cf-connecting-ip": "a:1" },
        { "cf-connecting-ip": "dead:beef" },
        { "cf-connecting-ip": "2001:db8::1::2" },
        { "cf-connecting-ip": "1:2:3:4:5:6:7:8:9" },
        { "cf-connecting-ip": "12345::1" },
        { "cf-connecting-ip": "01.02.03.04" },
        { "cf-connecting-ip": "0.0.0.0" },
        { "cf-connecting-ip": "::" },
        { "cf-connecting-ip": "::ffff:0.0.0.0" },
        { "cf-connecting-ip": "::ffff:0:0" },
        { "cf-connecting-ip": "::ffff:01.02.03.04" },
        { "cf-connecting-ip": "[2001:db8::1]" },
        { "cf-connecting-ip": "fe80::1%eth0" },
        // Corrupt cf-connecting-ip must NOT fall back to x-forwarded-for
        { "cf-connecting-ip": "bad:ip:header", "x-forwarded-for": "203.0.113.10" },
        { "x-real-ip": "injected:key:spam" },
        { "x-forwarded-for": "10.0.0.1, bad_last_hop" },
      ];

      for (const headers of badHeaderCases) {
        ctx.checkEdgeRateLimit.mockClear();
        const res = await ctx.handler(makePostRequest({ action: "banks" }, headers));
        expect(res.status, `headers=${JSON.stringify(headers)}`).toBe(200);
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
          "withdrawals:ip:banks:unknown",
          60,
          60,
          { clientIp: "unknown" }
        );
      }

      // Unknown / prototype / whitespace / non-string actions map IP bucket to 'other' and return 400
      // WITHOUT calling per-user checkEdgeRateLimit('withdrawals:other:...') or checkAccountBlockedEdge
      const badActions: unknown[] = [
        "x1",
        "__proto__",
        "constructor",
        "toString",
        "   ",
        "banks\x00",
        123,
        false,
        ["banks"],
        { toString: () => "banks" },
      ];
      for (const badAction of badActions) {
        ctx.checkEdgeRateLimit.mockClear();
        ctx.checkAccountBlockedEdge.mockClear();
        const res = await ctx.handler(
          makePostRequest({ action: badAction }, { "cf-connecting-ip": "bad_ip" })
        );
        expect(res.status, `action=${JSON.stringify(badAction)}`).toBe(400);
        expect((await res.json()).error).toBe("Unsupported withdrawal action.");
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledTimes(1);
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
          "withdrawals:ip:other:unknown",
          40,
          60,
          { clientIp: "unknown" }
        );
        expect(ctx.checkAccountBlockedEdge).not.toHaveBeenCalled();
      }

      // Broken toString on action or email must not throw 500
      ctx.checkEdgeRateLimit.mockClear();
      ctx.checkAccountBlockedEdge.mockClear();
      const brokenActionRes = await ctx.handler(
        new Request("https://example.supabase.co/functions/v1/test", {
          method: "POST",
          headers: { "Content-Type": "application/json", "cf-connecting-ip": ":::" },
          body: '{"action":{"toString":null}}',
        })
      );
      expect(brokenActionRes.status).toBe(400);
      expect(ctx.checkEdgeRateLimit).toHaveBeenCalledTimes(1);
      expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
        "withdrawals:ip:other:unknown",
        40,
        60,
        { clientIp: "unknown" }
      );
      expect(ctx.checkAccountBlockedEdge).not.toHaveBeenCalled();

      const brokenEmailRes = await ctx.handler(
        new Request("https://example.supabase.co/functions/v1/test", {
          method: "POST",
          headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.7" },
          body: '{"action":"banks","email":{"toString":null}}',
        })
      );
      expect(brokenEmailRes.status).toBe(200);

      // Empty/null/omitted/non-object bodies default to 'banks'
      for (const defaultBody of [{}, { action: "" }, { action: null }, null, [], "str", 42]) {
        ctx.checkEdgeRateLimit.mockClear();
        const res = await ctx.handler(
          makePostRequest(defaultBody, { "cf-connecting-ip": "203.0.113.7" })
        );
        expect(res.status).toBe(200);
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
          "withdrawals:ip:banks:203.0.113.7",
          60,
          60,
          { clientIp: "203.0.113.7" }
        );
      }

      // Unauthenticated unknown action returns 401 after IP rate-limit; service_role unknown action returns 400 without per-user RL
      const unauth = setupWithdrawalsAction({ verifiedEmail: null });
      const unauthRes = await unauth.handler(
        makePostRequest({ action: "x1" }, { "cf-connecting-ip": ":::" })
      );
      expect(unauthRes.status).toBe(401);
      expect(unauth.checkEdgeRateLimit).toHaveBeenCalledTimes(1);
      expect(unauth.checkEdgeRateLimit).toHaveBeenCalledWith(
        "withdrawals:ip:other:unknown",
        40,
        60,
        { clientIp: "unknown" }
      );

      const svc = setupWithdrawalsAction({ verifiedEmail: "service_role" });
      const svcRes = await svc.handler(
        makePostRequest({ action: "x1", email: "user@test.com" }, { "cf-connecting-ip": "203.0.113.7" })
      );
      expect(svcRes.status).toBe(400);
      expect(svc.checkEdgeRateLimit).toHaveBeenCalledTimes(1);
      expect(svc.checkEdgeRateLimit).toHaveBeenCalledWith(
        "withdrawals:ip:other:203.0.113.7",
        40,
        60,
        { clientIp: "203.0.113.7" }
      );

      // Valid IPv4, IPv4-mapped IPv6 (dotted + hex), canonicalized IPv6, IPv4-embedded IPv6, and x-forwarded-for last hop
      const validCases: Array<[Record<string, string>, string]> = [
        [{ "cf-connecting-ip": "203.0.113.7" }, "203.0.113.7"],
        [{ "cf-connecting-ip": "::ffff:192.0.2.1" }, "192.0.2.1"],
        [{ "cf-connecting-ip": "::FFFF:C000:0201" }, "192.0.2.1"],
        [{ "cf-connecting-ip": "0:0:0:0:0:ffff:192.0.2.1" }, "192.0.2.1"],
        [{ "x-real-ip": "198.51.100.42" }, "198.51.100.42"],
        [{ "x-forwarded-for": "10.0.0.1, 2001:DB8::1" }, "2001:db8::1"],
        [{ "x-forwarded-for": "10.0.0.1, 2001:0DB8:0000:0000:0000:0000:0000:0001" }, "2001:db8::1"],
        [{ "x-real-ip": "2001:db8::192.0.2.1" }, "2001:db8::c000:201"],
        [{ "x-real-ip": "0:0:0:0:0:0:0:1" }, "::1"],
      ];
      for (const [headers, expectedIp] of validCases) {
        ctx.checkEdgeRateLimit.mockClear();
        const res = await ctx.handler(makePostRequest({ action: "banks" }, headers));
        expect(res.status).toBe(200);
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
          `withdrawals:ip:banks:${expectedIp}`,
          60,
          60,
          { clientIp: expectedIp }
        );
      }
    });

    it("enforces pre-auth 429 rate limiting on malformed IP headers and stores canonicalized audit ip_hash (null for unknown)", async () => {
      const nodeCrypto = await import("node:crypto");
      const limited = setupWithdrawalsAction({ verifiedEmail: null, rateLimitAllowed: false });
      const res429 = await limited.handler(
        makePostRequest({ action: "banks" }, { "cf-connecting-ip": "spoofed_garbage_ip" })
      );
      expect(res429.status).toBe(429);
      expect((await res429.json()).retryAfter).toBe(25);
      expect(limited.checkEdgeRateLimit).toHaveBeenCalledWith(
        "withdrawals:ip:banks:unknown",
        60,
        60,
        { clientIp: "unknown" }
      );

      for (const badIp of ["fake_ip_header", ":::", "a:1", "0.0.0.0", "::", "01.02.03.04"]) {
        const unknownAudit = setupWithdrawalsAction({ gateDecision: "block" });
        const unkRes = await unknownAudit.handler(
          makePostRequest(
            {
              action: "initiate",
              amount: 500,
              bankCode: "044",
              accountNumber: "0123456789",
              phone: "08012345678",
              pin: "1234",
            },
            { "cf-connecting-ip": badIp }
          )
        );
        expect(unkRes.status).toBe(403);
        expect(unknownAudit.auditInserts).toHaveLength(1);
        expect(unknownAudit.auditInserts[0].ip_hash, `badIp=${badIp}`).toBeNull();
      }

      const expectedV4Hash = nodeCrypto.createHash("sha256").update("192.0.2.1").digest("hex");
      for (const mappedIp of ["::ffff:192.0.2.1", "::FFFF:C000:0201", "192.0.2.1"]) {
        const validAudit = setupWithdrawalsAction({ gateDecision: "block" });
        const valRes = await validAudit.handler(
          makePostRequest(
            {
              action: "initiate",
              amount: 500,
              bankCode: "044",
              accountNumber: "0123456789",
              phone: "08012345678",
              pin: "1234",
            },
            { "cf-connecting-ip": mappedIp }
          )
        );
        expect(valRes.status).toBe(403);
        expect(validAudit.auditInserts).toHaveLength(1);
        expect(validAudit.auditInserts[0].ip_hash, `mappedIp=${mappedIp}`).toBe(expectedV4Hash);
      }

      const expectedV6Hash = nodeCrypto.createHash("sha256").update("2001:db8::1").digest("hex");
      const v6Audit = setupWithdrawalsAction({ gateDecision: "block" });
      const v6Res = await v6Audit.handler(
        makePostRequest(
          {
            action: "initiate",
            amount: 500,
            bankCode: "044",
            accountNumber: "0123456789",
            phone: "08012345678",
            pin: "1234",
          },
          { "cf-connecting-ip": "2001:0DB8::0001" }
        )
      );
      expect(v6Res.status).toBe(403);
      expect(v6Audit.auditInserts).toHaveLength(1);
      expect(v6Audit.auditInserts[0].ip_hash).toBe(expectedV6Hash);
    });
  });

  describe("user-action/index.ts & agentActions.ts allowlists", () => {
    function setupUserAction(overrides?: {
      verifiedEmail?: string | null;
      blockedIp?: boolean;
    }) {
      const checkEdgeRateLimit = vi.fn(async () => ({
        allowed: true,
        blockedIp: overrides?.blockedIp ?? false,
        remaining: 89,
        retryAfter: 0,
      }));
      const checkAccountBlockedEdge = vi.fn(async () => ({ blocked: false }));
      const getVerifiedUserEmail = vi.fn(async () =>
        overrides && "verifiedEmail" in overrides ? overrides.verifiedEmail : "user@test.com"
      );
      const makeStub = (name: string) =>
        vi.fn(async () => makeJsonResponse({ handler: name }));
      const sb = {
        rpc: vi.fn(async () => ({ data: 123, error: null })),
        from: () => ({
          update: () => ({ eq: async () => ({ error: null }) }),
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }),
        }),
      };

      const handler = loadEdgeServeHandler("supabase/functions/user-action/index.ts", {
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => sb) },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge,
            getVerifiedUserEmail,
            getVerifiedUserIdentity: vi.fn(async () => {
              const e = await getVerifiedUserEmail();
              return e ? { email: e } : null;
            }),
            invalidateEdgeAuthCacheForUser: vi.fn(),
          },
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            jsonResponse: makeJsonResponse,
            withCors: (res: Response) => res,
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit,
            upstashPipeline: vi.fn(async () => null),
          },
          "../_shared/securityControls.ts": {
            checkEdgeSecurityControls: vi.fn(async () => ({
              allowed: true,
              statusCode: 200,
            })),
          },
          "../_shared/walletPin.ts": {
            recordLocalWalletRevocationEdge: vi.fn(),
          },
          "../_shared/trafficTelemetry.ts": { scheduleEdgeTrafficRecord: vi.fn() },
          "./agent.ts": {
            handleAgentNetwork: makeStub("agent_network"),
            handleAgentOptOut: makeStub("agent_opt_out"),
            handleAgentRegister: makeStub("agent_register"),
          },
          "./deactivation.ts": { handleDeactivateAccount: makeStub("deactivate_account") },
          "./monetization.ts": {
            fetchMonetizationData: vi.fn(async () => ({ ok: true, data: {} })),
            handleCancelMonetization: makeStub("cancel_monetization"),
            handleGetMonetization: makeStub("get_monetization"),
            handleResumeMonetization: makeStub("resume_monetization"),
          },
          "./notificationsStatement.ts": {
            fetchUnreadNotificationsCount: vi.fn(async () => 0),
            handleDeleteNotifications: makeStub("delete_notifications"),
            handleGetNotifications: makeStub("get_notifications"),
            handleGetStatement: makeStub("get_statement"),
            handleMarkNotificationsRead: makeStub("mark_notifications_read"),
          },
          "./pin.ts": {
            handleWalletPinAction: makeStub("wallet_pin_action"),
            handleWalletPinStatus: makeStub("wallet_pin_status"),
          },
          "./syncState.ts": {
            handleGetSyncStateEdge: makeStub("get_sync_state"),
          },
          "./sessions.ts": {
            handleListSessionsEdge: makeStub("list_sessions"),
            handleRevokeSessionEdge: makeStub("revoke_session"),
            extractDeviceIdEdge: vi.fn(() => ""),
            hashDeviceIdEdge: vi.fn(async () => ""),
          },
          "./sessionHistory.ts": {
            handleGetSessionHistoryEdge: makeStub("get_session_history"),
            handleSessionHeartbeatEdge: makeStub("session_heartbeat"),
          },
          "./monetizeAnalytics.ts": {
            handleGetMonetizationAnalyticsEdge: makeStub("get_monetization_analytics"),
          },
          "./languageRequests.ts": {
            handleGetLanguageRequestsEdge: makeStub("get_language_requests"),
            handleRequestLanguageEdge: makeStub("request_language"),
            handleWithdrawLanguageRequestEdge: makeStub("withdraw_language_request"),
          },
          "./helpCenter.ts": {
            handleCreateHelpTicketEdge: makeStub("create_help_ticket"),
            handleGetHelpTicketDetailEdge: makeStub("get_help_ticket_detail"),
            handleGetHelpTicketsEdge: makeStub("get_help_tickets"),
            handleReopenHelpTicketEdge: makeStub("reopen_help_ticket"),
            handleReplyHelpTicketEdge: makeStub("reply_help_ticket"),
          },
          "./profile.ts": {
            fetchProfileData: vi.fn(async () => ({ ok: true, data: {}, rawUserRow: null })),
            handleCheckUsername: makeStub("check_username"),
            handleGetProfile: makeStub("get_profile"),
            handleRecalibrateLocation: makeStub("recalibrate_location"),
            handleUpdateProfile: makeStub("update_profile"),
          },
        },
      });
      return { handler, checkEdgeRateLimit, checkAccountBlockedEdge };
    }

    it("rejects unknown/empty/prototype/non-string actions before Redis/block checks and sanitizes public member_count IP", async () => {
      const ctx = setupUserAction();
      for (const bad of ["", "   ", "x1", "__proto__", "constructor", 123, null, ["get_profile"]]) {
        const res = await ctx.handler(makePostRequest({ action: bad }));
        expect(res.status, `action=${JSON.stringify(bad)}`).toBe(400);
        expect((await res.json()).error).toBe("Unsupported user action.");
      }
      for (let i = 0; i < 100; i++) {
        expect((await ctx.handler(makePostRequest({ action: `user_spam_${i}` }))).status).toBe(400);
      }
      expect(ctx.checkEdgeRateLimit).not.toHaveBeenCalled();
      expect(ctx.checkAccountBlockedEdge).not.toHaveBeenCalled();

      const svc = setupUserAction({ verifiedEmail: "service_role" });
      expect(
        (await svc.handler(makePostRequest({ action: "x1", email: "user@test.com" }))).status
      ).toBe(400);

      // Public member_count sanitizes malformed IP headers and canonicalizes valid IPv6 / IPv4-mapped IPv6
      const pub = setupUserAction({ verifiedEmail: null });
      for (const badIp of ["bad_ip_header", ":::", "a:1", "2001:db8::1::2", "01.02.03.04", "0.0.0.0", "::"]) {
        pub.checkEdgeRateLimit.mockClear();
        const mcRes = await pub.handler(
          makePostRequest({ action: "member_count" }, { "cf-connecting-ip": badIp })
        );
        expect(mcRes.status, `ip=${badIp}`).toBe(200);
        expect(pub.checkEdgeRateLimit).toHaveBeenCalledWith(
          "user:ip:member_count:unknown",
          60,
          60
        );
      }
      pub.checkEdgeRateLimit.mockClear();
      await pub.handler(
        makePostRequest({ action: "member_count" }, { "cf-connecting-ip": "::FFFF:C000:0201" })
      );
      expect(pub.checkEdgeRateLimit).toHaveBeenCalledWith(
        "user:ip:member_count:192.0.2.1",
        60,
        60
      );
      pub.checkEdgeRateLimit.mockClear();
      await pub.handler(
        makePostRequest({ action: "member_count" }, { "cf-connecting-ip": "2001:0DB8::0001" })
      );
      expect(pub.checkEdgeRateLimit).toHaveBeenCalledWith(
        "user:ip:member_count:2001:db8::1",
        60,
        60
      );

      // Non-string body.email with broken toString must not throw 500
      const brokenEmailRes = await ctx.handler(
        new Request("https://example.supabase.co/functions/v1/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"action":"get_profile","email":{"toString":null}}',
        })
      );
      expect(brokenEmailRes.status).toBe(200);
    });

    it("allows valid user actions, canonicalizes aliases, and preserves { clientIp } blocked-IP 403", async () => {
      const ctx = setupUserAction();
      const aliasCases: Array<[string, string]> = [
        ["logout", "logout"],
        ["sign_out", "logout"],
        ["agent_register", "agent_register"],
        ["register", "agent_register"],
        ["agent_opt_out", "agent_opt_out"],
        ["opt_out", "agent_opt_out"],
        ["get_profile", "get_profile"],
        ["lock", "lock"],
        ["request_language", "request_language"],
        ["get_help_tickets", "get_help_tickets"],
        ["get_help_ticket_detail", "get_help_ticket_detail"],
        ["create_help_ticket", "create_help_ticket"],
        ["reply_help_ticket", "reply_help_ticket"],
        ["reopen_help_ticket", "reopen_help_ticket"],
      ];
      for (const [action, expectedRl] of aliasCases) {
        ctx.checkEdgeRateLimit.mockClear();
        const res = await ctx.handler(
          makePostRequest({ action }, { "cf-connecting-ip": "198.51.100.7" })
        );
        expect(res.status, `action=${action}`).toBe(200);
        expect(ctx.checkEdgeRateLimit).toHaveBeenCalledWith(
          `user:${expectedRl}:user@test.com`,
          90,
          60,
          { clientIp: "198.51.100.7" }
        );
      }

      const blockedIpCtx = setupUserAction({ blockedIp: true });
      const res = await blockedIpCtx.handler(
        makePostRequest({ action: "get_profile" }, { "cf-connecting-ip": "198.51.100.7" })
      );
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("IP_BLOCKED");
    });

    it("routes all 5 Help Center actions through real helpCenter.ts handlers and validates input before DB writes", async () => {
      const validTicketId = "11111111-1111-4111-8111-111111111111";
      const checkHelpRl = vi.fn(async () => ({ allowed: true, remaining: 5, retryAfter: 0 }));
      const rpcSpy = vi.fn(async (fnName: string): Promise<{ data: unknown; error: unknown }> => {
        if (fnName === "create_help_ticket_atomic") {
          return {
            data: {
              success: true,
              deduplicated: false,
              ticket: {
                id: validTicketId,
                category: "Payments",
                subject: "Delayed payout",
                message: "My withdrawal has been pending for over an hour now.",
                status: "open",
                created_at: "2026-12-28T10:00:00.000Z",
              },
            },
            error: null,
          };
        }
        if (fnName === "append_help_ticket_reply_atomic") {
          return {
            data: {
              success: true,
              ticket: {
                id: validTicketId,
                category: "Payments",
                subject: "Delayed payout",
                message: "My withdrawal has been pending for over an hour now.",
                status: "open",
                reply_count: 1,
                created_at: "2026-12-28T10:00:00.000Z",
              },
              event: { id: "ev-reply-1", event_type: "user_reply" },
            },
            error: null,
          };
        }
        if (fnName === "update_help_ticket_status_atomic") {
          return {
            data: {
              success: true,
              ticket: {
                id: validTicketId,
                category: "Payments",
                subject: "Delayed payout",
                message: "My withdrawal has been pending for over an hour now.",
                status: "reopened",
                created_at: "2026-12-28T10:00:00.000Z",
              },
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });
      const maybeSingleResults: Array<{ data: unknown; error: unknown }> = [];
      const eventRowsByCall: Array<Array<Record<string, unknown>>> = [];
      const sb = {
        rpc: rpcSpy,
        from: (table: string) => {
          const chain: Record<string, unknown> = {};
          for (const m of ["select", "eq", "or", "order", "gte"]) {
            chain[m] = () => chain;
          }
          chain.limit = async () => ({
            data:
              table === "help_tickets"
                ? [
                    {
                      id: validTicketId,
                      category: "Payments",
                      subject: "Help check",
                      message: "Checking help ticket listing normalization.",
                      status: "open",
                      created_at: "2026-12-28T10:00:00.000Z",
                    },
                  ]
                : table === "help_ticket_events"
                ? eventRowsByCall.shift() ?? []
                : [],
            error: null,
          });
          chain.maybeSingle = async () => maybeSingleResults.shift() ?? { data: null, error: null };
          return chain;
        },
      };
      const helpCenterMod = loadEdgeModule("supabase/functions/user-action/helpCenter.ts", {
        moduleExports: {
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            jsonResponse: makeJsonResponse,
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: checkHelpRl,
            upstashPipeline: vi.fn(async () => null),
          },
        },
      });
      const makeNoopStub = (name: string) => vi.fn(async () => makeJsonResponse({ handler: name }));
      const handler = loadEdgeServeHandler("supabase/functions/user-action/index.ts", {
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => sb) },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
            getVerifiedUserEmail: vi.fn(async () => "user@test.com"),
            getVerifiedUserIdentity: vi.fn(async () => ({ email: "user@test.com" })),
            invalidateEdgeAuthCacheForUser: vi.fn(),
          },
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            handleCorsOptions: () => new Response(null, { status: 204 }),
            jsonResponse: makeJsonResponse,
            withCors: (res: Response) => res,
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, blockedIp: false, remaining: 89, retryAfter: 0 })),
            upstashPipeline: vi.fn(async () => null),
          },
          "../_shared/securityControls.ts": {
            checkEdgeSecurityControls: vi.fn(async () => ({ allowed: true, statusCode: 200 })),
          },
          "../_shared/walletPin.ts": { recordLocalWalletRevocationEdge: vi.fn() },
          "../_shared/trafficTelemetry.ts": { scheduleEdgeTrafficRecord: vi.fn() },
          "./agent.ts": {
            handleAgentNetwork: makeNoopStub("agent_network"),
            handleAgentOptOut: makeNoopStub("agent_opt_out"),
            handleAgentRegister: makeNoopStub("agent_register"),
          },
          "./deactivation.ts": { handleDeactivateAccount: makeNoopStub("deactivate_account") },
          "./monetization.ts": {
            fetchMonetizationData: vi.fn(async () => ({ ok: true, data: {} })),
            handleCancelMonetization: makeNoopStub("cancel_monetization"),
            handleGetMonetization: makeNoopStub("get_monetization"),
            handleResumeMonetization: makeNoopStub("resume_monetization"),
          },
          "./notificationsStatement.ts": {
            fetchUnreadNotificationsCount: vi.fn(async () => 0),
            handleDeleteNotifications: makeNoopStub("delete_notifications"),
            handleGetNotifications: makeNoopStub("get_notifications"),
            handleGetStatement: makeNoopStub("get_statement"),
            handleMarkNotificationsRead: makeNoopStub("mark_notifications_read"),
          },
          "./pin.ts": {
            handleWalletPinAction: makeNoopStub("wallet_pin_action"),
            handleWalletPinStatus: makeNoopStub("wallet_pin_status"),
          },
          "./syncState.ts": { handleGetSyncStateEdge: makeNoopStub("get_sync_state") },
          "./sessions.ts": {
            handleListSessionsEdge: makeNoopStub("list_sessions"),
            handleRevokeSessionEdge: makeNoopStub("revoke_session"),
            extractDeviceIdEdge: vi.fn(() => ""),
            hashDeviceIdEdge: vi.fn(async () => ""),
          },
          "./sessionHistory.ts": {
            handleGetSessionHistoryEdge: makeNoopStub("get_session_history"),
            handleSessionHeartbeatEdge: makeNoopStub("session_heartbeat"),
          },
          "./monetizeAnalytics.ts": {
            handleGetMonetizationAnalyticsEdge: makeNoopStub("get_monetization_analytics"),
          },
          "./languageRequests.ts": {
            handleGetLanguageRequestsEdge: makeNoopStub("get_language_requests"),
            handleRequestLanguageEdge: makeNoopStub("request_language"),
            handleWithdrawLanguageRequestEdge: makeNoopStub("withdraw_language_request"),
          },
          "./helpCenter.ts": helpCenterMod,
          "./profile.ts": {
            fetchProfileData: vi.fn(async () => ({ ok: true, data: {}, rawUserRow: null })),
            handleCheckUsername: makeNoopStub("check_username"),
            handleGetProfile: makeNoopStub("get_profile"),
            handleRecalibrateLocation: makeNoopStub("recalibrate_location"),
            handleUpdateProfile: makeNoopStub("update_profile"),
          },
        },
      });

      // get_help_tickets: invalid cursor -> 400; valid -> 200 normalized list
      expect((await handler(makePostRequest({ action: "get_help_tickets", cursor: "bad-cursor" }))).status).toBe(400);
      const listRes = await handler(makePostRequest({ action: "get_help_tickets", limit: 10 }));
      expect(listRes.status).toBe(200);
      const listJson = await listRes.json();
      expect(listJson.tickets[0].reference_code).toBe("SUP-11111111");

      // get_help_ticket_detail: invalid UUID -> 400; missing/unowned -> 404; valid filters out internal events
      expect((await handler(makePostRequest({ action: "get_help_ticket_detail", ticketId: "not-a-uuid" }))).status).toBe(400);
      maybeSingleResults.push({ data: null, error: null });
      expect((await handler(makePostRequest({ action: "get_help_ticket_detail", ticketId: validTicketId }))).status).toBe(404);
      maybeSingleResults.push({
        data: {
          id: validTicketId,
          category: "Payments",
          subject: "Delayed payout",
          message: "My withdrawal has been pending for over an hour now.",
          status: "replied",
          created_at: "2026-12-28T10:00:00.000Z",
        },
        error: null,
      });
      eventRowsByCall.push([
        { id: "ev-pub", ticket_id: validTicketId, actor_type: "admin", event_type: "admin_reply", message: "Looking into it", is_internal: false, created_at: "2026-12-28T10:05:00.000Z" },
        { id: "ev-priv", ticket_id: validTicketId, actor_type: "admin", event_type: "note", message: "Internal fraud note", is_internal: true, created_at: "2026-12-28T10:04:00.000Z" },
      ]);
      const detailRes = await handler(makePostRequest({ action: "get_help_ticket_detail", ticketId: validTicketId }));
      expect(detailRes.status).toBe(200);
      const detailJson = await detailRes.json();
      expect(detailJson.events).toHaveLength(1);
      expect(detailJson.events[0].id).toBe("ev-pub");
      expect(detailJson.events[0].actor_label).toBe("Support Team");

      // create_help_ticket: disallowed markup (including username) & short subject rejected before RPC;
      // spoofed IP sanitizes to "unknown"; valid -> 201
      const badCreate = await handler(
        makePostRequest({
          action: "create_help_ticket",
          category: "Payment / Earnings",
          subject: "<script>alert(1)</script>",
          message: "This message is definitely longer than twenty characters.",
        })
      );
      expect(badCreate.status).toBe(400);
      const badUsernameCreate = await handler(
        makePostRequest({
          action: "create_help_ticket",
          username: "<script>alert(1)</script>",
          category: "Payment / Earnings",
          subject: "Valid subject",
          message: "This message is definitely longer than twenty characters.",
        })
      );
      expect(badUsernameCreate.status).toBe(400);
      const shortCreate = await handler(
        makePostRequest({
          action: "create_help_ticket",
          category: "Payment / Earnings",
          subject: "Hi",
          message: "This message is definitely longer than twenty characters.",
        })
      );
      expect(shortCreate.status).toBe(400);
      expect(rpcSpy).not.toHaveBeenCalled();

      checkHelpRl.mockClear();
      const okCreate = await handler(
        makePostRequest(
          {
            action: "create_help_ticket",
            category: "Payment / Earnings",
            subject: "Delayed payout",
            message: "My withdrawal has been pending for over an hour now.",
          },
          { "cf-connecting-ip": "spoofed_junk_key" }
        )
      );
      expect(okCreate.status).toBe(201);
      expect(checkHelpRl).toHaveBeenCalledWith("helpcenter:create_ip:unknown", 20, 3600, {
        clientIp: "unknown",
      });
      expect(rpcSpy).toHaveBeenCalledWith("create_help_ticket_atomic", expect.objectContaining({ p_user_email: "user@test.com" }));

      // reply_help_ticket & reopen_help_ticket reject bad UUID / empty message / disallowed markup before RPC;
      // valid calls invoke their atomic RPCs
      rpcSpy.mockClear();
      expect((await handler(makePostRequest({ action: "reply_help_ticket", ticketId: "bad", message: "hello" }))).status).toBe(400);
      expect((await handler(makePostRequest({ action: "reply_help_ticket", ticketId: validTicketId, message: "   " }))).status).toBe(400);
      expect((await handler(makePostRequest({ action: "reply_help_ticket", ticketId: validTicketId, message: "<img src=x onerror=alert(1)>" }))).status).toBe(400);
      expect((await handler(makePostRequest({ action: "reopen_help_ticket", ticketId: "bad", reason: "still broken" }))).status).toBe(400);
      expect((await handler(makePostRequest({ action: "reopen_help_ticket", ticketId: validTicketId, reason: "javascript:alert(1)" }))).status).toBe(400);
      expect(rpcSpy).not.toHaveBeenCalled();

      const okReply = await handler(
        makePostRequest({ action: "reply_help_ticket", ticketId: validTicketId, message: "Here is my bank reference." })
      );
      expect(okReply.status).toBe(200);
      expect(rpcSpy).toHaveBeenCalledWith(
        "append_help_ticket_reply_atomic",
        expect.objectContaining({ p_ticket_id: validTicketId, p_actor_email: "user@test.com", p_is_internal: false })
      );

      const okReopen = await handler(
        makePostRequest({ action: "reopen_help_ticket", ticketId: validTicketId, reason: "Issue came back." })
      );
      expect(okReopen.status).toBe(200);
      expect(rpcSpy).toHaveBeenCalledWith(
        "update_help_ticket_status_atomic",
        expect.objectContaining({ p_ticket_id: validTicketId, p_actor_email: "user@test.com", p_new_status: "reopened" })
      );

      // Non-string status/priority objects with broken toString must not throw 500
      const weirdListRes = await handler(
        new Request("https://example.supabase.co/functions/v1/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"action":"get_help_tickets","status":{"toString":null}}',
        })
      );
      expect(weirdListRes.status).toBe(200);
      const weirdCreateRes = await handler(
        new Request("https://example.supabase.co/functions/v1/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "create_help_ticket",
            category: "Payment / Earnings",
            subject: "Valid priority fallback",
            message: "This message is definitely longer than twenty characters.",
            priority: { toString: null },
          }).replace('"priority":{}', '"priority":{"toString":null}'),
        })
      );
      expect(weirdCreateRes.status).toBe(201);

      // create_help_ticket enforces 429 when user or IP rate limit rejects
      checkHelpRl.mockResolvedValueOnce({ allowed: false, remaining: 0, retryAfter: 55 });
      const user429 = await handler(
        makePostRequest({
          action: "create_help_ticket",
          category: "Payment / Earnings",
          subject: "Rate limited ticket",
          message: "This message is definitely longer than twenty characters.",
        })
      );
      expect(user429.status).toBe(429);
      expect((await user429.json()).retryAfter).toBe(55);

      checkHelpRl
        .mockResolvedValueOnce({ allowed: true, remaining: 4, retryAfter: 0 })
        .mockResolvedValueOnce({ allowed: false, remaining: 0, retryAfter: 77 });
      const ip429 = await handler(
        makePostRequest({
          action: "create_help_ticket",
          category: "Payment / Earnings",
          subject: "IP limited ticket",
          message: "This message is definitely longer than twenty characters.",
        })
      );
      expect(ip429.status).toBe(429);
      expect((await ip429.json()).retryAfter).toBe(77);

      // RPC success:false code mapping & non-compat RPC 500
      rpcSpy.mockResolvedValueOnce({
        data: { success: false, code: "RATE_LIMIT", error: "Daily cap hit" },
        error: null,
      });
      expect(
        (
          await handler(
            makePostRequest({
              action: "create_help_ticket",
              category: "Payment / Earnings",
              subject: "RPC capped ticket",
              message: "This message is definitely longer than twenty characters.",
            })
          )
        ).status
      ).toBe(429);
      rpcSpy.mockResolvedValueOnce({
        data: { success: false, code: "NOT_FOUND", error: "Missing" },
        error: null,
      });
      expect(
        (
          await handler(
            makePostRequest({ action: "reply_help_ticket", ticketId: validTicketId, message: "Hello" })
          )
        ).status
      ).toBe(404);
      rpcSpy.mockResolvedValueOnce({
        data: { success: false, code: "FORBIDDEN", error: "Denied" },
        error: null,
      });
      expect(
        (
          await handler(
            makePostRequest({ action: "reopen_help_ticket", ticketId: validTicketId, reason: "Retry" })
          )
        ).status
      ).toBe(403);
      rpcSpy.mockResolvedValueOnce({
        data: null,
        error: { code: "XX000", message: "internal failure" },
      });
      expect(
        (
          await handler(
            makePostRequest({
              action: "create_help_ticket",
              category: "Payment / Earnings",
              subject: "RPC 500 test",
              message: "This message is definitely longer than twenty characters.",
            })
          )
        ).status
      ).toBe(500);

      // Schema-compatibility fallback paths (PGRST202 / 42703) tested directly on helpCenterMod
      const createFallbackSb = (mode: "err" | "capped" | "ok") => ({
        rpc: vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function" } })),
        from: () => {
          const chain: Record<string, unknown> = {};
          for (const m of ["select", "eq", "gte"]) chain[m] = () => chain;
          chain.limit = async () =>
            mode === "err"
              ? { data: null, error: { message: "db outage" } }
              : mode === "capped"
              ? { data: [{ id: "1" }, { id: "2" }, { id: "3" }, { id: "4" }, { id: "5" }], error: null }
              : { data: [{ id: "1" }], error: null };
          chain.insert = () => ({
            select: () => ({
              maybeSingle: async () => ({
                data: {
                  id: validTicketId,
                  category: "Payments",
                  subject: "Legacy insert",
                  message: "Legacy fallback insert path test message.",
                  status: "open",
                  created_at: "2026-12-28T10:00:00.000Z",
                },
                error: null,
              }),
            }),
          });
          return chain;
        },
      });
      const createEdge = helpCenterMod.handleCreateHelpTicketEdge as (
        sbArg: unknown,
        email: string,
        req: Request,
        body: Record<string, unknown>
      ) => Promise<Response>;
      const replyEdge = helpCenterMod.handleReplyHelpTicketEdge as (
        sbArg: unknown,
        email: string,
        body: Record<string, unknown>
      ) => Promise<Response>;
      const reopenEdge = helpCenterMod.handleReopenHelpTicketEdge as (
        sbArg: unknown,
        email: string,
        body: Record<string, unknown>
      ) => Promise<Response>;
      const listEdge = helpCenterMod.handleGetHelpTicketsEdge as (
        sbArg: unknown,
        email: string,
        body: Record<string, unknown>
      ) => Promise<Response>;
      const createPayload = {
        category: "Payment / Earnings",
        subject: "Legacy fallback test",
        message: "This message is definitely longer than twenty characters.",
      };
      expect((await createEdge(createFallbackSb("err"), "user@test.com", makePostRequest(createPayload), createPayload)).status).toBe(500);
      expect((await createEdge(createFallbackSb("capped"), "user@test.com", makePostRequest(createPayload), createPayload)).status).toBe(429);
      expect((await createEdge(createFallbackSb("ok"), "user@test.com", makePostRequest(createPayload), createPayload)).status).toBe(201);

      const legacyStatusSb = (status: string, dbError: unknown = null) => ({
        rpc: vi.fn(async () => ({ data: null, error: { code: "42883", message: "function does not exist" } })),
        from: () => {
          const chain: Record<string, unknown> = {};
          for (const m of ["select", "eq", "update"]) chain[m] = () => chain;
          chain.maybeSingle = async () =>
            dbError
              ? { data: null, error: dbError }
              : {
                  data: {
                    id: validTicketId,
                    category: "Payments",
                    subject: "Legacy ticket",
                    message: "Legacy ticket message body.",
                    status,
                    created_at: "2026-12-28T10:00:00.000Z",
                  },
                  error: null,
                };
          return chain;
        },
      });
      expect((await replyEdge(legacyStatusSb("closed"), "user@test.com", { ticketId: validTicketId, message: "hi" })).status).toBe(400);
      expect((await replyEdge(legacyStatusSb("open"), "user@test.com", { ticketId: validTicketId, message: "hi" })).status).toBe(503);
      expect((await reopenEdge(legacyStatusSb("open"), "user@test.com", { ticketId: validTicketId })).status).toBe(400);
      expect((await reopenEdge(legacyStatusSb("resolved"), "user@test.com", { ticketId: validTicketId })).status).toBe(200);
      expect((await reopenEdge(legacyStatusSb("resolved", { message: "boom" }), "user@test.com", { ticketId: validTicketId })).status).toBe(500);

      let listCall = 0;
      const legacyListSb = {
        from: () => {
          const chain: Record<string, unknown> = {};
          for (const m of ["select", "eq", "or", "order"]) chain[m] = () => chain;
          chain.limit = async () => {
            listCall += 1;
            return listCall === 1
              ? { data: null, error: { code: "42703", message: "column reference_code does not exist" } }
              : {
                  data: [
                    {
                      id: validTicketId,
                      category: "Payments",
                      subject: "Legacy list",
                      message: "Legacy list message body.",
                      status: "open",
                      created_at: "2026-12-28T10:00:00.000Z",
                    },
                  ],
                  error: null,
                };
          };
          return chain;
        },
      };
      const legacyListRes = await listEdge(legacyListSb, "user@test.com", {});
      expect(legacyListRes.status).toBe(200);
      expect(listCall).toBe(2);
    });

    it("agentActions handleAgentOptOut rejects unknown optOutAction before Redis and canonicalizes aliases", async () => {
      const checkEdgeRateLimit = vi.fn(async () => ({
        allowed: true,
        remaining: 19,
        retryAfter: 0,
      }));
      let mockOptOutStatus = "requested";
      let mockRequestedBy = "referee";
      const sb = {
        rpc: vi.fn(async () => ({ data: 0, error: null })),
        from: () => {
          let isUpdate = false;
          const filters: Record<string, unknown> = {};
          const chain: Record<string, unknown> = {};
          chain.select = () => {
            if (isUpdate) {
              return { maybeSingle: async () => ({ data: { id: "r1" }, error: null }) };
            }
            return chain;
          };
          chain.update = () => {
            isUpdate = true;
            return chain;
          };
          chain.eq = (k: string, v: unknown) => {
            filters[k] = v;
            return chain;
          };
          chain.neq = () => chain;
          chain.in = async () => ({ error: null });
          chain.limit = async () => ({ data: [], error: null });
          chain.maybeSingle = async () => {
            if (isUpdate) return { data: { id: "r1" }, error: null };
            const isAgentAccept = filters.referrer_email === "u@test.com" && filters.referee_email === "r@test.com";
            return {
              data: {
                id: "r1",
                referrer_email: isAgentAccept ? "u@test.com" : "agent@test.com",
                referee_email: isAgentAccept ? "r@test.com" : "u@test.com",
                status: "pending",
                opt_out_status: mockOptOutStatus,
                opt_out_requested_by: mockRequestedBy,
                is_opted_out: false,
                qualified_at: null,
              },
              error: null,
            };
          };
          chain.then = (resolve: (v: unknown) => unknown) =>
            Promise.resolve({ error: null }).then(resolve);
          return chain;
        },
      };
      const mod = loadEdgeModule("supabase/functions/user-action/agentActions.ts", {
        moduleExports: {
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            jsonResponse: makeJsonResponse,
          },
          "../_shared/crypto.ts": {
            decryptSensitiveFieldEdge: vi.fn(async () => null),
            isEncryptedFieldValueEdge: vi.fn(() => false),
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit,
            delEdgeRedisKeys: vi.fn(async () => {}),
            upstashPipeline: vi.fn(async (cmds: Array<Array<string | number>>) =>
              cmds.map((c) => (c[0] === "ZRANGEBYSCORE" ? { result: [] } : { result: 0 }))
            ),
          },
          "./agentNetwork.ts": {
            buildAgentNetworkResponse: vi.fn(async () => ({ isAgent: false })),
          },
        },
      });
      const handleAgentOptOut = mod.handleAgentOptOut as (
        supabase: unknown,
        cleanEmail: string,
        body: Record<string, unknown>
      ) => Promise<Response>;

      for (const bad of ["x1", "   ", "__proto__", 123, ["force"]]) {
        const res = await handleAgentOptOut(sb, "u@test.com", { optOutAction: bad });
        expect(res.status, `optOutAction=${JSON.stringify(bad)}`).toBe(400);
        expect((await res.json()).error).toBe("Invalid opt-out action.");
      }
      expect(checkEdgeRateLimit).not.toHaveBeenCalled();

      const aliasCases: Array<[Record<string, unknown>, string, number, number, string, string]> = [
        [{}, "request", 20, 60, "none", ""],
        [{ optOutAction: "cancel_request" }, "cancel", 20, 60, "requested", "referee"],
        [{ optAction: "accept", refereeEmail: "r@test.com" }, "approve", 20, 60, "requested", "referee"],
        [{ subAction: "referee_accept" }, "agent_approve", 20, 60, "agent_requested", "agent"],
        [{ optOutAction: "force" }, "force", 5, 300, "none", ""],
      ];
      for (const [body, expectedRl, limit, win, curOptStatus, curReqBy] of aliasCases) {
        mockOptOutStatus = curOptStatus;
        mockRequestedBy = curReqBy;
        checkEdgeRateLimit.mockClear();
        const res = await handleAgentOptOut(sb, "u@test.com", body);
        expect(res.status).toBe(200);
        expect(checkEdgeRateLimit).toHaveBeenCalledWith(
          `agent_opt:${expectedRl}:u@test.com`,
          limit,
          win
        );
      }
    });

    it("profileRead handleCheckUsername sanitizes malformed IP headers to 'unknown'", async () => {
      const checkEdgeRateLimit = vi.fn(async () => ({
        allowed: true,
        remaining: 29,
        retryAfter: 0,
      }));
      const mod = loadEdgeModule("supabase/functions/user-action/profileRead.ts", {
        moduleExports: {
          "../_shared/auth.ts": { getVerifiedUserEmail: vi.fn(async () => null) },
          "../_shared/atwEngine.ts": { computeAtwTierDetails: vi.fn() },
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
            isAdminEmail: () => false,
            jsonResponse: makeJsonResponse,
            RESERVED_USERNAMES: new Set(),
          },
          "../_shared/crypto.ts": { decryptProfilePIIEdge: vi.fn(async (v: unknown) => v) },
          "../_shared/phoneFormat.ts": { maskPhoneNumberUnifiedEdge: vi.fn((v: unknown) => v) },
          "../_shared/rateLimit.ts": { checkEdgeRateLimit },
        },
      });
      const handleCheckUsername = mod.handleCheckUsername as (
        supabase: unknown,
        req: Request,
        body: Record<string, unknown>
      ) => Promise<Response>;

      for (const badIp of ["fake_username_spam_99", ":::", "a:1", "2001:db8::1::2", "01.02.03.04", "0.0.0.0", "::"]) {
        checkEdgeRateLimit.mockClear();
        const res = await handleCheckUsername(
          {},
          makePostRequest({ username: "ab" }, { "x-real-ip": badIp }),
          { username: "ab" }
        );
        expect(res.status, `ip=${badIp}`).toBe(200);
        expect(checkEdgeRateLimit).toHaveBeenCalledWith("check_username:ip:unknown", 30, 60);
      }
      checkEdgeRateLimit.mockClear();
      await handleCheckUsername(
        {},
        makePostRequest({ username: "ab" }, { "x-real-ip": "::FFFF:C000:0201" }),
        { username: "ab" }
      );
      expect(checkEdgeRateLimit).toHaveBeenCalledWith("check_username:ip:192.0.2.1", 30, 60);
      checkEdgeRateLimit.mockClear();
      await handleCheckUsername(
        {},
        makePostRequest({ username: "ab" }, { "x-real-ip": "2001:0DB8::0001" }),
        { username: "ab" }
      );
      expect(checkEdgeRateLimit).toHaveBeenCalledWith("check_username:ip:2001:db8::1", 30, 60);
    });
  });

  describe("Web /api/earn parity check", () => {
    it("uses a fixed rate-limit prefix ('earn') and rejects unknown types with 400", async () => {
      vi.resetModules();
      const checkRateLimit = vi.fn(async () => ({ allowed: true }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "user@test.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit,
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn(async () => "OK") },
        isRedisReady: vi.fn(() => false),
      }));

      const { POST } = await import("../../app/api/earn/route");
      const req = new Request("http://localhost:3000/api/earn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ adId: "ad-1", type: "x1" }),
      });
      const res = await POST(req as Parameters<typeof POST>[0]);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "Invalid type" });
      expect(checkRateLimit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          identifierPrefix: "earn",
          identifier: "user@test.com",
          limit: 60,
          windowSeconds: 60,
        })
      );
    });
  });
});

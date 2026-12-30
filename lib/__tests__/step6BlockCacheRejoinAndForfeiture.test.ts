import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";

function transpileEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string>;
  } = {}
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

  const envMap: Record<string, string> = {
    SUPABASE_URL: "https://edge.test.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    ...(mocks.env || {}),
  };

  const denoStub = {
    env: {
      get: (k: string) => envMap[k],
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  const customRequire = (specifier: string) => {
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

function loadEdgeServe(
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

  let handler: ((req: Request) => Promise<Response>) | null = null;
  const denoStub = {
    env: {
      get: (k: string) =>
        ({
          SUPABASE_URL: "https://edge.test.supabase.co",
          SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
          ...(mocks.env || {}),
        })[k],
    },
  };
  const customRequire = (specifier: string) => {
    if (specifier === "https://deno.land/std@0.224.0/http/server.ts") {
      return {
        serve: (fn: (req: Request) => Promise<Response>) => {
          handler = fn;
        },
      };
    }
    if (specifier in mocks.moduleExports) return mocks.moduleExports[specifier];
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  if (!handler) throw new Error("serve() handler missing");
  return handler;
}

function makeFakeSupabase(opts?: {
  onSelect?: (table: string, state: { cols?: string; filters: Array<[string, ...unknown[]]> }) => {
    data: any;
    error: any;
  };
  onMutate?: (op: {
    table: string;
    action: "insert" | "update" | "delete" | "upsert";
    payload?: any;
    filters: Array<[string, ...unknown[]]>;
  }) => { data?: any; error: any };
  onRpc?: (name: string, params: Record<string, any>) => { data: any; error: any };
}) {
  const ops: Array<{
    table: string;
    action: string;
    cols?: string;
    payload?: any;
    filters: Array<[string, ...unknown[]]>;
  }> = [];
  const rpcs: Array<{ name: string; params: Record<string, any> }> = [];

  const makeChain = (table: string) => {
    const state: {
      action: "select" | "insert" | "update" | "delete" | "upsert";
      cols?: string;
      payload?: any;
      filters: Array<[string, ...unknown[]]>;
    } = { action: "select", filters: [] };

    const resolve = () => {
      ops.push({ ...state, table, filters: [...state.filters] });
      if (state.action === "select") {
        return opts?.onSelect
          ? opts.onSelect(table, { cols: state.cols, filters: state.filters })
          : { data: null, error: null };
      }
      return opts?.onMutate
        ? opts.onMutate({
            table,
            action: state.action,
            payload: state.payload,
            filters: state.filters,
          })
        : { data: [], error: null };
    };

    const chain: Record<string, any> = {
      select: (cols?: string) => {
        if (state.action === "select") state.cols = cols;
        return chain;
      },
      insert: (payload: any) => {
        state.action = "insert";
        state.payload = payload;
        return chain;
      },
      update: (payload: any) => {
        state.action = "update";
        state.payload = payload;
        return chain;
      },
      upsert: (payload: any) => {
        state.action = "upsert";
        state.payload = payload;
        return chain;
      },
      delete: () => {
        state.action = "delete";
        return chain;
      },
      eq: (...args: unknown[]) => {
        state.filters.push(["eq", ...args]);
        return chain;
      },
      neq: (...args: unknown[]) => {
        state.filters.push(["neq", ...args]);
        return chain;
      },
      gt: (...args: unknown[]) => {
        state.filters.push(["gt", ...args]);
        return chain;
      },
      lt: (...args: unknown[]) => {
        state.filters.push(["lt", ...args]);
        return chain;
      },
      in: (...args: unknown[]) => {
        state.filters.push(["in", ...args]);
        return chain;
      },
      not: (...args: unknown[]) => {
        state.filters.push(["not", ...args]);
        return chain;
      },
      or: (...args: unknown[]) => {
        state.filters.push(["or", ...args]);
        return chain;
      },
      contains: (...args: unknown[]) => {
        state.filters.push(["contains", ...args]);
        return chain;
      },
      like: (...args: unknown[]) => {
        state.filters.push(["like", ...args]);
        return chain;
      },
      limit: (...args: unknown[]) => {
        state.filters.push(["limit", ...args]);
        return chain;
      },
      order: (...args: unknown[]) => {
        state.filters.push(["order", ...args]);
        return chain;
      },
      maybeSingle: async () => resolve(),
      then: (res: (v: unknown) => void, rej?: (e: unknown) => void) =>
        Promise.resolve(resolve()).then(res, rej),
    };
    return chain;
  };

  return {
    ops,
    rpcs,
    client: {
      from: (table: string) => makeChain(table),
      rpc: async (name: string, params: Record<string, any> = {}) => {
        rpcs.push({ name, params });
        return opts?.onRpc ? opts.onRpc(name, params) : { data: null, error: null };
      },
      storage: {
        from: () => ({ remove: async () => ({ error: null }) }),
      },
    },
  };
}

describe("Step 6 — Unified Edge auth:status:* cache, quota cooldown & L1 invalidation", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    delete (globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil;
    delete (globalThis as Record<string, unknown>).__xeaEdgeAccountBlockCache;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("reads/writes shared auth:status:<email> schema (never acct:block_status:v1:), respects quota cooldown, clears L1 on invalidateEdgeAuthCacheForUser, and handles rejoined_at + banned/temp_banned", async () => {
    const rateLimitMock = {
      isUpstashQuotaCircuitOpen: vi.fn(() => false),
      isUpstashQuotaErrorMessage: vi.fn((m: unknown) =>
        String(m || "").toLowerCase().includes("quota exceeded")
      ),
      tripUpstashQuotaCircuit: vi.fn(),
    };

    const blockMod = transpileEdgeModule("supabase/functions/_shared/accountBlock.ts", {
      moduleExports: { "./rateLimit.ts": rateLimitMock },
      env: {
        UPSTASH_REDIS_REST_URL: "https://redis.edge.test",
        UPSTASH_REDIS_REST_TOKEN: "tok",
      },
    }) as {
      checkAccountBlockedEdge: (sb: any, email: string) => Promise<any>;
      invalidateAccountBlockCacheForUser: (email: string) => void;
    };

    const authMod = transpileEdgeModule("supabase/functions/_shared/auth.ts", {
      moduleExports: { "./accountBlock.ts": blockMod },
    }) as {
      invalidateEdgeAuthCacheForUser: (email: string) => void;
    };

    const fetchCalls: Array<{ url: string; method: string }> = [];
    let redisGetResult: string | null = JSON.stringify({
      state: "deactivated",
      blocked: false,
      reason: "voluntary_deactivation",
    });
    let redisGetStatus = 200;
    let redisGetBody = "";

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetchCalls.push({ url, method: init?.method || "GET" });
      if (url.includes("/get/")) {
        if (redisGetStatus !== 200) {
          return new Response(redisGetBody, { status: redisGetStatus });
        }
        return new Response(JSON.stringify({ result: redisGetResult }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: "OK" }), { status: 200 });
    }) as typeof fetch;

    let deactRow: any = null;
    let userRow: any = { id: "u1", ad_account_status: "active", suspended_until: null, ad_ban_reason: null };
    let forceMissingRejoinedAt = false;
    const sb = makeFakeSupabase({
      onSelect: (table, state) => {
        if (table === "deactivated_users") {
          if (forceMissingRejoinedAt && state.cols?.includes("rejoined_at")) {
            return {
              data: null,
              error: { code: "42703", message: "column deactivated_users.rejoined_at does not exist" },
            };
          }
          return { data: deactRow, error: null };
        }
        return { data: userRow, error: null };
      },
    });

    // 1. Reads Web-written `{ state: "deactivated", blocked: false }` from `auth:status:` and blocks on Edge
    const resDeact = await blockMod.checkAccountBlockedEdge(sb.client, "alice@test.com");
    expect(resDeact.blocked).toBe(true);
    expect(resDeact.blockType).toBe("permanent");
    expect(fetchCalls[0].url).toContain("auth%3Astatus%3Aalice%40test.com");
    expect(fetchCalls.some((c) => c.url.includes("acct%3Ablock_status"))).toBe(false);

    // 2. invalidateEdgeAuthCacheForUser clears L1 accountBlockCache immediately
    redisGetResult = null;
    deactRow = { reason: "voluntary_deactivation", rejoined_at: "2026-12-27T10:00:00Z" };
    authMod.invalidateEdgeAuthCacheForUser("alice@test.com");
    const resRejoined = await blockMod.checkAccountBlockedEdge(sb.client, "alice@test.com");
    expect(resRejoined).toEqual({ blocked: false, accountState: "active" });

    // 3. Perm-ban tombstone remains blocked EVEN if rejoined_at were somehow non-null
    authMod.invalidateEdgeAuthCacheForUser("alice@test.com");
    deactRow = { reason: "admin_perm_banned", rejoined_at: "2026-12-27T10:00:00Z" };
    const resPermEvenRejoined = await blockMod.checkAccountBlockedEdge(sb.client, "alice@test.com");
    expect(resPermEvenRejoined.blocked).toBe(true);
    expect(resPermEvenRejoined.blockType).toBe("permanent");

    // 4. Missing rejoined_at column (42703) falls back cleanly to selecting `reason`
    fetchCalls.length = 0;
    authMod.invalidateEdgeAuthCacheForUser("alice@test.com");
    forceMissingRejoinedAt = true;
    deactRow = { reason: "voluntary_deactivation" };
    const resFallback = await blockMod.checkAccountBlockedEdge(sb.client, "alice@test.com");
    expect(resFallback.blocked).toBe(true);
    // Redis SET payload uses Web-compatible `{ state: "deactivated", blocked: false }`
    const setCall = fetchCalls.find((c) => c.url.includes("/set/auth%3Astatus%3Aalice%40test.com/"));
    expect(setCall).toBeTruthy();
    const encodedPayload = setCall!.url.split("/set/auth%3Astatus%3Aalice%40test.com/")[1].split("?")[0];
    expect(JSON.parse(decodeURIComponent(encodedPayload))).toMatchObject({
      state: "deactivated",
      blocked: false,
    });

    // 5. Expired Web temp_blocked cache entry falls through to Postgres
    authMod.invalidateEdgeAuthCacheForUser("alice@test.com");
    forceMissingRejoinedAt = false;
    deactRow = null;
    redisGetResult = JSON.stringify({
      state: "temp_blocked",
      blocked: true,
      blockedUntil: "2020-01-01T00:00:00Z",
    });
    const resExpiredTemp = await blockMod.checkAccountBlockedEdge(sb.client, "alice@test.com");
    expect(resExpiredTemp).toEqual({ blocked: false, accountState: "active" });

    // 6. HTTP 402 quota error trips shared cooldown and skips Redis on next lookup
    authMod.invalidateEdgeAuthCacheForUser("alice@test.com");
    redisGetStatus = 402;
    redisGetBody = "Max daily request limit exceeded";
    fetchCalls.length = 0;
    await blockMod.checkAccountBlockedEdge(sb.client, "alice@test.com");
    expect(rateLimitMock.tripUpstashQuotaCircuit).toHaveBeenCalled();
    fetchCalls.length = 0;
    authMod.invalidateEdgeAuthCacheForUser("alice@test.com");
    await blockMod.checkAccountBlockedEdge(sb.client, "alice@test.com");
    expect(fetchCalls.length).toBe(0);

    // 7. `ad_account_status === "banned"` detected as permanent block
    userRow = { id: "u1", ad_account_status: "banned", suspended_until: null, ad_ban_reason: "fraud" };
    authMod.invalidateEdgeAuthCacheForUser("alice@test.com");
    const resBanned = await blockMod.checkAccountBlockedEdge(sb.client, "alice@test.com");
    expect(resBanned.blocked).toBe(true);
    expect(resBanned.blockType).toBe("permanent");
  });
});

describe("Step 6 — Edge user-action routing & profileRead.ts rejoin without deleting deactivated_users", () => {
  it("bypasses checkAccountBlockedEdge for logout, sign_out, get_profile, and boot_bundle while keeping it for other actions", async () => {
    const checkAccountBlockedEdge = vi.fn(async () => ({
      blocked: true,
      blockType: "permanent",
      message: "blocked",
    }));
    const fetchProfileData = vi.fn(async () => ({
      ok: true,
      data: { email: "rejoin@test.com" },
      rawUserRow: { id: "u1" },
    }));
    const handleGetProfile = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const stub = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const sb = makeFakeSupabase();

    const handler = loadEdgeServe("supabase/functions/user-action/index.ts", {
      moduleExports: {
        "https://esm.sh/@supabase/supabase-js@2": { createClient: () => sb.client },
        "../_shared/auth.ts": {
          checkAccountBlockedEdge,
          getVerifiedUserIdentity: async () => ({ email: "rejoin@test.com", iatMs: Date.now() }),
          invalidateEdgeAuthCacheForUser: vi.fn(),
        },
        "../_shared/cors.ts": {
          errorResponse: (msg: string, status = 400, extra = {}) =>
            new Response(JSON.stringify({ error: msg, ...extra }), { status }),
          handleCorsOptions: () => new Response(null, { status: 204 }),
          jsonResponse: (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s }),
          withCors: (r: Response) => r,
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, blockedIp: false, retryAfter: 0 })),
          upstashPipeline: vi.fn(async () => [{ result: "OK" }]),
        },
        "../_shared/securityControls.ts": {
          checkEdgeSecurityControls: vi.fn(async () => ({ allowed: true, statusCode: 200 })),
        },
        "../_shared/trafficTelemetry.ts": { scheduleEdgeTrafficRecord: vi.fn() },
        "../_shared/walletPin.ts": { recordLocalWalletRevocationEdge: vi.fn() },
        "./agent.ts": { handleAgentNetwork: stub, handleAgentOptOut: stub, handleAgentRegister: stub },
        "./deactivation.ts": { handleDeactivateAccount: stub },
        "./monetization.ts": {
          fetchMonetizationData: vi.fn(async () => ({ ok: true, data: {} })),
          handleCancelMonetization: stub,
          handleGetMonetization: stub,
          handleResumeMonetization: stub,
        },
        "./notificationsStatement.ts": {
          fetchUnreadNotificationsCount: vi.fn(async () => 0),
          handleDeleteNotifications: stub,
          handleGetNotifications: stub,
          handleGetStatement: stub,
          handleMarkNotificationsRead: stub,
        },
        "./pin.ts": { handleWalletPinAction: stub, handleWalletPinStatus: stub },
        "./syncState.ts": { handleGetSyncStateEdge: stub },
        "./sessions.ts": {
          handleListSessionsEdge: stub,
          handleRevokeSessionEdge: stub,
          extractDeviceIdEdge: () => null,
          hashDeviceIdEdge: async () => "",
        },
        "./sessionHistory.ts": { handleGetSessionHistoryEdge: stub, handleSessionHeartbeatEdge: stub },
        "./monetizeAnalytics.ts": { handleGetMonetizationAnalyticsEdge: stub },
        "./languageRequests.ts": {
          handleGetLanguageRequestsEdge: stub,
          handleRequestLanguageEdge: stub,
          handleWithdrawLanguageRequestEdge: stub,
        },
        "./helpCenter.ts": {
          handleCreateHelpTicketEdge: stub,
          handleGetHelpTicketDetailEdge: stub,
          handleGetHelpTicketsEdge: stub,
          handleReopenHelpTicketEdge: stub,
          handleReplyHelpTicketEdge: stub,
        },
        "./profile.ts": {
          fetchProfileData,
          handleCheckUsername: stub,
          handleGetProfile,
          handleRecalibrateLocation: stub,
          handleUpdateProfile: stub,
        },
      },
    });

    for (const action of ["logout", "sign_out", "get_profile", "boot_bundle"]) {
      checkAccountBlockedEdge.mockClear();
      const res = await handler(
        new Request("https://edge.test/user-action", {
          method: "POST",
          body: JSON.stringify({ action }),
        })
      );
      expect(res.status, `action=${action}`).toBe(200);
      expect(checkAccountBlockedEdge, `action=${action}`).not.toHaveBeenCalled();
    }

    const blockedRes = await handler(
      new Request("https://edge.test/user-action", {
        method: "POST",
        body: JSON.stringify({ action: "get_statement" }),
      })
    );
    expect(blockedRes.status).toBe(403);
    expect(checkAccountBlockedEdge).toHaveBeenCalledTimes(1);
  });

  it("profileRead.ts blocks banned/temp_banned/perm_banned, marks rejoined_at (never deletes deactivated_users), invalidates Redis, and clears public:member_count:v1 on auto_provision_user", async () => {
    const upstashPipeline = vi.fn(async () => []);
    const invalidateEdgeAuthCacheForUser = vi.fn();
    const profileMod = transpileEdgeModule("supabase/functions/user-action/profileRead.ts", {
      moduleExports: {
        "../_shared/auth.ts": {
          getVerifiedUserEmail: async () => "user@test.com",
          invalidateEdgeAuthCacheForUser,
        },
        "../_shared/atwEngine.ts": {
          computeAtwTierDetails: () => ({
            tier: "ATW1",
            tierLevel: 1,
            isUnlimited: false,
            holdingCap: 10000,
            score: 0.1,
          }),
        },
        "../_shared/cors.ts": {
          errorResponse: (msg: string, status = 400, extra = {}) =>
            new Response(JSON.stringify({ error: msg, ...extra }), { status }),
          isAdminEmail: () => false,
          jsonResponse: (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s }),
          RESERVED_USERNAMES: new Set(["admin"]),
        },
        "../_shared/crypto.ts": { decryptProfilePIIEdge: async (u: any) => u },
        "../_shared/phoneFormat.ts": { maskPhoneNumberUnifiedEdge: (p: string) => p },
        "../_shared/adCreditCache.ts": { invalidateUserAdCreditEdge: vi.fn(async () => {}) },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
          upstashPipeline,
        },
      },
    }) as { fetchProfileData: (sb: any, email: string, req?: Request) => Promise<any> };

    const makeJwt = (iatSec: number) =>
      `Bearer ${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(
        JSON.stringify({ iat: iatSec })
      ).toString("base64url")}.sig`;

    const deactMs = Date.now() - 60_000;
    const freshReq = new Request("https://edge.test", {
      headers: { Authorization: makeJwt(Math.floor(Date.now() / 1000)) },
    });

    // 1. Fresh login on self-deactivated user updates rejoined_at (NO delete!) + invalidates caches + public:member_count:v1
    let userCall = 0;
    const sbRejoin = makeFakeSupabase({
      onSelect: (table) => {
        if (table === "deactivated_users") {
          return {
            data: {
              email: "rejoin@test.com",
              reason: "voluntary_deactivation",
              deactivated_at: new Date(deactMs).toISOString(),
              rejoined_at: null,
              rejoined_count: 1,
            },
            error: null,
          };
        }
        userCall++;
        if (userCall === 1) return { data: null, error: null };
        return { data: { id: "new-1", email: "rejoin@test.com", balance: 0 }, error: null };
      },
      onRpc: (name) =>
        name === "auto_provision_user" ? { data: null, error: null } : { data: null, error: null },
      onMutate: (op) =>
        op.table === "deactivated_users" && op.action === "update"
          ? { data: [{ email: "rejoin@test.com" }], error: null }
          : { data: [], error: null },
    });
    const okRes = await profileMod.fetchProfileData(sbRejoin.client, "rejoin@test.com", freshReq);
    expect(okRes.ok).toBe(true);
    expect(sbRejoin.ops.some((o) => o.table === "deactivated_users" && o.action === "delete")).toBe(false);
    const updOp = sbRejoin.ops.find((o) => o.table === "deactivated_users" && o.action === "update");
    expect(updOp?.payload?.rejoined_at).toBeTruthy();
    expect(updOp?.payload?.rejoined_count).toBe(2);
    expect(invalidateEdgeAuthCacheForUser).toHaveBeenCalledWith("rejoin@test.com");
    expect(upstashPipeline).toHaveBeenCalledWith(
      expect.arrayContaining([
        ["DEL", "deactivated:rejoin@test.com"],
        ["SREM", "deactivated:users", "rejoin@test.com"],
        ["DEL", "auth:status:rejoin@test.com"],
        ["DEL", "user:profile:rejoin@test.com"],
        ["DEL", "profile:rejoin@test.com"],
      ]),
      expect.any(Number)
    );
    expect(upstashPipeline).toHaveBeenCalledWith([["DEL", "public:member_count:v1"]], expect.any(Number));

    // 2. Rejects `banned` and active `temp_banned` strictly
    const sbBanned = makeFakeSupabase({
      onSelect: (table) =>
        table === "deactivated_users"
          ? { data: null, error: null }
          : { data: { id: "b1", email: "b@test.com", ad_account_status: "banned" }, error: null },
    });
    const bannedRes = await profileMod.fetchProfileData(sbBanned.client, "b@test.com", freshReq);
    expect(bannedRes.ok).toBe(false);
    expect(bannedRes.response.status).toBe(403);

    const sbTemp = makeFakeSupabase({
      onSelect: (table) =>
        table === "deactivated_users"
          ? { data: null, error: null }
          : {
              data: {
                id: "t1",
                email: "t@test.com",
                ad_account_status: "temp_banned",
                suspended_until: "2099-01-01T00:00:00Z",
              },
              error: null,
            },
    });
    const tempRes = await profileMod.fetchProfileData(sbTemp.client, "t@test.com", freshReq);
    expect(tempRes.ok).toBe(false);
    expect(tempRes.response.status).toBe(403);

    // 3. Fails closed 503 on DB error
    const sbErr = makeFakeSupabase({
      onSelect: () => ({ data: null, error: { code: "57014", message: "timeout" } }),
    });
    const errRes = await profileMod.fetchProfileData(sbErr.client, "e@test.com", freshReq);
    expect(errRes.ok).toBe(false);
    expect(errRes.response.status).toBe(503);
  });
});

describe("Step 6 — deactivatedTombstone helper, authHelper & edgeRejoinHelper", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("recordDeactivatedTombstonePreservingReason never overwrites reason or non-empty pseudonym on conflict", async () => {
    const sb = makeFakeSupabase({
      onSelect: () => ({
        data: { reason: "admin_perm_banned", pseudonym: "deleted_hmac_existing" },
        error: null,
      }),
      onMutate: (op) => {
        if (op.table === "deactivated_users" && op.action === "insert") {
          return { error: { code: "23505", message: "duplicate key value violates unique constraint" } };
        }
        return { error: null };
      },
    });

    const { recordDeactivatedTombstonePreservingReason } = await import(
      "@/lib/security/deactivatedTombstone"
    );
    const res = await recordDeactivatedTombstonePreservingReason(sb.client, {
      email: "perm@test.com",
      reason: "voluntary_deactivation",
      pseudonym: "deleted_hmac_new",
    });
    expect(res.ok).toBe(true);
    expect(res.existingReason).toBe("admin_perm_banned");
    const upd = sb.ops.find((o) => o.table === "deactivated_users" && o.action === "update");
    expect(upd?.payload).not.toHaveProperty("reason");
    expect(upd?.payload).not.toHaveProperty("pseudonym");
    expect(upd?.payload).toHaveProperty("rejoined_at", null);
  });

  it("edgeRejoinHelper fails closed on DB error, detects banned, fixes user:profile:, and preserves deactivated_users row", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.test.upstash.io");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "tok");

    let mode: "error" | "banned" | "rejoin" = "error";
    const fake = makeFakeSupabase({
      onSelect: (table) => {
        if (mode === "error") {
          return { data: null, error: { code: "08006", message: "db outage" } };
        }
        if (mode === "banned") {
          return {
            data: table === "users" ? { ad_account_status: "banned" } : null,
            error: null,
          };
        }
        return {
          data:
            table === "deactivated_users"
              ? {
                  email: "r@paayh.com",
                  reason: "voluntary_deactivation",
                  rejoined_at: null,
                  rejoined_count: 0,
                }
              : { id: "u1", ad_account_status: "deactivated" },
          error: null,
        };
      },
      onMutate: (op) =>
        op.table === "deactivated_users" && op.action === "update"
          ? { data: [{ email: "r@paayh.com" }], error: null }
          : { data: [], error: null },
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: fake.client }));

    const { isEmailPermanentlyBannedEdge, clearSelfDeactivationForRejoinEdge } = await import(
      "@/lib/edgeRejoinHelper"
    );

    // DB outage fails closed without deleting or falsely marking permanentlyBanned
    expect(await isEmailPermanentlyBannedEdge("r@paayh.com")).toBe(true);
    expect(await clearSelfDeactivationForRejoinEdge("r@paayh.com")).toEqual({
      allowed: false,
      permanentlyBanned: false,
      unavailable: true,
    });
    expect(fake.ops.some((o) => o.action === "delete" || o.action === "update")).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    // `banned` status detected
    mode = "banned";
    expect(await isEmailPermanentlyBannedEdge("r@paayh.com")).toBe(true);
    expect(await clearSelfDeactivationForRejoinEdge("r@paayh.com")).toEqual({
      allowed: false,
      permanentlyBanned: true,
    });

    // Self-deactivated rejoin marks `rejoined_at`, does NOT delete `deactivated_users`, clears `user:profile:` + `profile:` + `SREM`
    mode = "rejoin";
    expect(await clearSelfDeactivationForRejoinEdge("r@paayh.com")).toEqual({
      allowed: true,
      permanentlyBanned: false,
    });
    expect(fake.ops.some((o) => o.table === "deactivated_users" && o.action === "delete")).toBe(false);
    expect(fake.ops.some((o) => o.table === "deactivated_users" && o.action === "update")).toBe(true);
    const urls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("user%3Aprofile%3Ar%40paayh.com"))).toBe(true);
    expect(urls.some((u) => u.includes("profile%3Ar%40paayh.com"))).toBe(true);
    expect(urls.some((u) => u.includes("user_profile%3A"))).toBe(false);
    expect(urls.some((u) => u.includes("/srem/deactivated%3Ausers/r%40paayh.com"))).toBe(true);
  });

  it("authHelper.getAccountAccessStatus treats temp_banned as temp_blocked", async () => {
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK"), del: vi.fn() },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/auth0", () => ({ auth0: { getSession: vi.fn() } }));
    const fake = makeFakeSupabase({
      onSelect: (table) =>
        table === "users"
          ? {
              data: {
                id: "u-tb",
                ad_account_status: "temp_banned",
                suspended_until: "2099-01-01T00:00:00Z",
                ad_ban_reason: "abuse",
              },
              error: null,
            }
          : { data: null, error: null },
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: fake.client }));

    const { getAccountAccessStatus } = await import("@/lib/authHelper");
    const st = await getAccountAccessStatus("tb@paayh.com");
    expect(st.state).toBe("temp_blocked");
    expect(st.blocked).toBe(true);
  });
});

describe("Step 6 — Forfeiture ordering, Edge if(!user) guard, Cron & Dashboard safety", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("Web POST /api/profile/deactivate emits zero forfeiture/reconciliation/alert rows on ADMIN_PROTECTED and uses FLAGGED -variance after RPC success", async () => {
    vi.stubEnv("ADMIN_EMAIL", "admin1@paayh.com");
    const runDeact = async (rpcRes: { data: any; error: any }) => {
      vi.resetModules();
      const redisOps: Array<[string, ...any[]]> = [];
      const fake = makeFakeSupabase({
        onSelect: (table, state) => {
          if (table === "users") {
            if (state.filters.some((f) => f[0] === "or")) {
              return { data: [], error: null };
            }
            return {
              data: {
                id: "u-forfeit",
                username: "alice",
                balance: 500,
                country: "NG",
                referral_code: "PA1",
                profileImage: null,
                wallet_pin_hash: "pin:v2:salt:hash",
                passphrase: null,
              },
              error: null,
            };
          }
          if (table === "admin_roles") {
            return { data: [{ email: "rbac-admin@paayh.com" }], error: null };
          }
          return { data: [], error: null };
        },
        onRpc: () => rpcRes,
      });

      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: async () => ({ allowed: true }) }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: async () => "alice@paayh.com",
        invalidateAuthStatusCache: async () => {},
      }));
      vi.doMock("@/lib/security/walletPinHelper", () => ({
        resolveStoredWalletPinHash: () => "pin:v2:salt:hash",
        verifyTransactionPin: async () => ({ valid: true }),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: fake.client }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          del: async (k: string) => {
            redisOps.push(["DEL", k]);
            return 1;
          },
          set: async (k: string, v: string, ...rest: any[]) => {
            redisOps.push(["SET", k, v, ...rest]);
            return "OK";
          },
          incr: async (k: string) => {
            redisOps.push(["INCR", k]);
            return 1;
          },
          sadd: async (k: string, v: string) => {
            redisOps.push(["SADD", k, v]);
            return 1;
          },
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: async () => {},
        invalidateAllHighlights: async () => {},
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: async () => {},
      }));
      vi.doMock("@/lib/agent/agentCache", () => ({
        purgeDeletedUserFromAgentCaches: async () => {},
      }));
      vi.doMock("@/lib/security/auth0Management", () => ({
        deleteAuth0IdentitiesByEmail: async () => true,
      }));
      vi.doMock("@/lib/admin/timeseriesBuffer", () => ({
        recordLiveTimeseriesTick: async () => {},
      }));
      vi.doMock("@/lib/utils/storageCleaner", () => ({
        purgeStorageMedia: async () => {},
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        evictUserIdCache: async () => {},
        primeUserIdCache: () => {},
        resolveUserIdByEmail: async () => "u-forfeit",
        resolveUserIdsByEmails: async () => new Map(),
      }));

      const { POST } = await import("@/app/api/profile/deactivate/route");
      const req = new NextRequest("http://localhost/api/profile/deactivate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmText: "DEACTIVATE", forfeitConfirmed: true, pin: "1234" }),
      });
      const res = await POST(req);
      return { res, fake, redisOps };
    };

    // 1. ADMIN_PROTECTED -> 403 and ZERO forfeiture / reconciliation / notification inserts
    const blocked = await runDeact({ data: { success: false, code: "ADMIN_PROTECTED" }, error: null });
    expect(blocked.res.status).toBe(403);
    expect(blocked.fake.ops.some((o) => o.table === "forfeited_balances")).toBe(false);
    expect(blocked.fake.ops.some((o) => o.table === "system_reconciliation_logs")).toBe(false);
    expect(blocked.fake.ops.some((o) => o.table === "notifications")).toBe(false);

    // 2. Success -> uses previous_balance (750) from locked RPC snapshot, FLAGGED -75000 kobo, notifies admin_roles + env, clears user:profile: & wallet_unlock_revoked_before:
    const ok = await runDeact({
      data: {
        success: true,
        ledger_pseudonym: `deleted_hmac_${"f".repeat(64)}`,
        previous_balance: 750,
      },
      error: null,
    });
    expect(ok.res.status).toBe(200);
    const pendingPay = ok.fake.ops.find((o) => o.table === "payments" && o.action === "select");
    expect(
      pendingPay?.filters.some(
        (f) => f[0] === "or" && String(f[1]).includes("metadata->>security_status.in.(hold_review,pending_recon)")
      )
    ).toBe(true);
    const forfeit = ok.fake.ops.find((o) => o.table === "forfeited_balances" && o.action === "insert");
    expect(forfeit?.payload?.[0]?.amount).toBe(750);
    expect(forfeit?.payload?.[0]?.user_email).toBe(`deleted_hmac_${"f".repeat(64)}`);
    const recon = ok.fake.ops.find((o) => o.table === "system_reconciliation_logs" && o.action === "insert");
    expect(recon?.payload?.[0]).toMatchObject({
      status: "FLAGGED",
      total_credits_kobo: 0,
      total_debits_kobo: 75000,
      variance_kobo: -75000,
    });
    const notifs = ok.fake.ops.find((o) => o.table === "notifications" && o.action === "insert");
    const notifEmails = (notifs?.payload || []).map((n: any) => n.user_email);
    expect(notifEmails).toEqual(expect.arrayContaining(["admin1@paayh.com", "rbac-admin@paayh.com"]));
    expect(ok.redisOps.some((r) => r[0] === "DEL" && r[1] === "user:profile:alice@paayh.com")).toBe(true);
    expect(ok.redisOps.some((r) => r[0] === "SET" && r[1] === "wallet_unlock_revoked_before:alice@paayh.com")).toBe(true);
  });

  it("Edge deactivation.ts guards if(!user) against admin/perm_banned, notifies ALL admin_roles, matches FLAGGED -variance, and uses 30d TTL", async () => {
    const upstashPipeline = vi.fn<
      (cmds: Array<Array<string | number>>, timeoutMs?: number) => Promise<unknown[]>
    >(async () => []);
    const deactMod = transpileEdgeModule("supabase/functions/user-action/deactivation.ts", {
      env: { ADMIN_EMAIL: "admin1@paayh.com", PSEUDONYM_SALT: "test-salt-1234567890" },
      moduleExports: {
        "../_shared/auth.ts": { invalidateEdgeAuthCacheForUser: vi.fn() },
        "../_shared/categoryPool.ts": { invalidateHighlightsPoolCacheEdge: async () => {} },
        "../_shared/cors.ts": {
          errorResponse: (msg: string, status = 400, extra = {}) =>
            new Response(JSON.stringify({ error: msg, ...extra }), { status }),
          jsonResponse: (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s }),
        },
        "../_shared/rateLimit.ts": { upstashPipeline },
        "../_shared/walletPin.ts": { verifyTransactionPinEdge: async () => ({ valid: true }) },
        "../_shared/userIdResolver.ts": {
          evictUserIdCacheEdge: async () => {},
          primeUserIdCacheEdge: () => {},
          resolveUserIdByEmailEdge: async () => null,
        },
      },
    }) as { handleDeactivateAccount: (sb: any, email: string, body: any, req?: Request) => Promise<Response> };

    // 1. Missing `users` row for permanent-banned email -> 403 without writing tombstone
    const sbPerm = makeFakeSupabase({
      onSelect: (table) => {
        if (table === "users") return { data: null, error: null };
        if (table === "deactivated_users") return { data: { email: "perm@paayh.com", reason: "admin_perm_banned" }, error: null };
        return { data: [], error: null };
      },
    });
    const permRes = await deactMod.handleDeactivateAccount(sbPerm.client, "perm@paayh.com", {
      confirmText: "DEACTIVATE",
    });
    expect(permRes.status).toBe(403);
    expect(sbPerm.ops.some((o) => o.table === "deactivated_users" && o.action === "insert")).toBe(false);

    // 2. Forfeited balance notifies ALL admin_roles + configured ADMIN_EMAIL, logs FLAGGED -variance, 30d TTL
    const sbOk = makeFakeSupabase({
      onSelect: (table, state) => {
        if (table === "users") {
          if (state.filters.some((f) => f[0] === "contains")) {
            return { data: [], error: null };
          }
          return {
            data: {
              id: "u-edge-1",
              email: "edge@paayh.com",
              username: "edgeu",
              balance: 250,
              wallet_pin_hash: "pin:v2:s:h",
            },
            error: null,
          };
        }
        if (table === "admin_roles") {
          return { data: [{ email: "rbac1@paayh.com" }, { email: "rbac2@paayh.com" }], error: null };
        }
        return { data: [], error: null };
      },
      onRpc: (name) =>
        name === "deactivate_user_atomic"
          ? { data: { success: true, ledger_pseudonym: `deleted_hmac_${"c".repeat(64)}`, previous_balance: 250 }, error: null }
          : { data: null, error: null },
    });
    const okRes = await deactMod.handleDeactivateAccount(sbOk.client, "edge@paayh.com", {
      confirmText: "DEACTIVATE",
      forfeitConfirmed: true,
      pin: "1234",
    });
    expect(okRes.status).toBe(200);
    const recon = sbOk.ops.find((o) => o.table === "system_reconciliation_logs" && o.action === "insert");
    expect(recon?.payload).toMatchObject({
      status: "FLAGGED",
      total_credits_kobo: 0,
      total_debits_kobo: 25000,
      variance_kobo: -25000,
    });
    const notifs = sbOk.ops.find((o) => o.table === "notifications" && o.action === "insert");
    expect((notifs?.payload || []).map((n: any) => n.user_email)).toEqual(
      expect.arrayContaining(["admin1@paayh.com", "rbac1@paayh.com", "rbac2@paayh.com"])
    );
    const pipeCmds = upstashPipeline.mock.calls.flatMap((c) => c[0] as Array<Array<string | number>>);
    expect(pipeCmds).toEqual(
      expect.arrayContaining([
        ["SET", "deactivated:edge@paayh.com", "1", "EX", 2592000],
        ["DEL", "user:profile:edge@paayh.com"],
        ["DEL", "profile:edge@paayh.com"],
        ["DEL", "agent:net_cache:edge@paayh.com"],
        ["DEL", "seen:ads:edge@paayh.com"],
        ["DEL", "auth:status:edge@paayh.com"],
      ])
    );
  });

  it("Cron forfeitDormantAccountsTask handles NULL status, skips raw PII recovery_trash, checks ADMIN_PROTECTED JSONB before zeroing balance", async () => {
    const archiveRows = vi.fn(async () => {});
    const fake = makeFakeSupabase({
      onSelect: (table) => {
        if (table === "users") {
          return {
            data: [
              { id: "u-null", email: "nullstatus@paayh.com", username: "nulls", balance: 400, ad_account_status: null },
              { id: "u-admin", email: "racedadmin@paayh.com", username: "radm", balance: 999, ad_account_status: "active" },
            ],
            error: null,
          };
        }
        return { data: [], error: null };
      },
      onRpc: (name, params) => {
        if (name === "forfeit_dormant_user_balances_60_days") {
          return { data: null, error: { message: "force fallback" } };
        }
        if (name === "deactivate_user_atomic") {
          if (params.p_email === "racedadmin@paayh.com") {
            return { data: { success: false, code: "ADMIN_PROTECTED" }, error: null };
          }
          return { data: { success: true, ledger_pseudonym: `deleted_hmac_${"d".repeat(64)}`, previous_balance: 400 }, error: null };
        }
        return { data: null, error: null };
      },
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: fake.client }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      isProtectedAdminAccount: vi.fn(async () => false),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      deleteClickHouseUserData: vi.fn(async () => true),
      hashUserEmailForClickHouse: () => "u_hash",
      recordClickHouseUserErasureTombstone: async () => true,
      enqueuePendingClickHouseErasure: async () => true,
    }));

    const { forfeitDormantAccountsTask } = await import("@/lib/cron/databaseCleanupTasks");
    await forfeitDormantAccountsTask({ cronBatchId: "b1", archiveRows });

    // 1. Uses .or() so NULL ad_account_status rows are included
    const userSel = fake.ops.find((o) => o.table === "users" && o.action === "select");
    expect(userSel?.filters.some((f) => f[0] === "or" && String(f[1]).includes("ad_account_status.is.null"))).toBe(true);
    // 2. Zero raw PII archived into recovery_trash
    expect(archiveRows).not.toHaveBeenCalled();
    // 3. ADMIN_PROTECTED skipped with ZERO forfeited_balances insert or balance zeroing
    const forfeits = fake.ops.filter((o) => o.table === "forfeited_balances" && o.action === "insert");
    expect(forfeits.length).toBe(1);
    expect(forfeits[0].payload.amount).toBe(400);
    expect(fake.ops.some((o) => o.table === "users" && o.action === "update")).toBe(false);
  });

  it("Dashboard reconcileDashboardUserStatus detects banned and enforceDormantInactivityForfeiture guards admin/pending withdrawals & uses conditional balance zeroing", async () => {
    const fake = makeFakeSupabase({
      onSelect: (table) =>
        table === "payments" ? { data: [], error: null } : { data: null, error: null },
      onMutate: (op) =>
        op.table === "users" && op.action === "update"
          ? { data: [], error: null } // simulate balance changed concurrently (0 rows updated)
          : { data: [], error: null },
      onRpc: () => ({ data: null, error: { message: "rpc unavailable" } }),
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: fake.client }));
    vi.doMock("@/lib/security/adminRbac", () => ({ isProtectedAdminAccount: async () => false }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
      setCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/authHelper", () => ({
      invalidateAuthStatusCache: vi.fn(async () => {}),
      getAccountAccessStatus: vi.fn(async () => ({ state: "active", blocked: false })),
    }));

    const { reconcileDashboardUserStatus, enforceDormantInactivityForfeiture } = await import(
      "@/lib/dashboard/dashboardAccountAndProfile"
    );

    const bannedRes = await reconcileDashboardUserStatus({
      email: "ban@paayh.com",
      user: { ad_account_status: "banned", balance: 0 },
      prefetchedLiveClicksStr: null,
      prefetchedCooldownStr: null,
      dbFetchedProfile: true,
    });
    expect(bannedRes?.redirectUrl).toBe("/auth/logout?reason=perm_banned");

    const staleUser = {
      email: "dorm@paayh.com",
      balance: 300,
      last_active_at: new Date(Date.now() - 90 * 86400_000).toISOString(),
    };
    await enforceDormantInactivityForfeiture("dorm@paayh.com", staleUser);
    // Conditional update returned 0 rows -> must NOT insert forfeited_balances or zero local balance
    expect(fake.ops.some((o) => o.table === "forfeited_balances" && o.action === "insert")).toBe(false);
    expect(staleUser.balance).toBe(300);
    const upd = fake.ops.find((o) => o.table === "users" && o.action === "update");
    expect(upd?.filters).toEqual(
      expect.arrayContaining([
        ["eq", "balance", 300],
        ["gt", "balance", 0],
      ])
    );
  });

  it("Migration 20261227150000 preserves Step 1/Step 4 fixes, protects perm_banned tombstones, and updates all deactivated_users readers", () => {
    const sql = fs.readFileSync(
      path.join(
        process.cwd(),
        "supabase/migrations/20261227150000_preserve_tombstone_rejoin_and_forfeiture_step6.sql"
      ),
      "utf8"
    );
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS rejoined_at TIMESTAMPTZ DEFAULT NULL");
    expect(sql).toContain("CREATE TRIGGER trg_protect_perm_banned_deactivated_users");
    expect(sql).toContain("BEFORE UPDATE OR DELETE ON public.deactivated_users");
    expect(sql).toContain("PERM_BAN_TOMBSTONE_PROTECTED");
    expect(sql).toContain("unblock_perm_ban_tombstone");
    expect(sql).toContain("DROP FUNCTION IF EXISTS public.deactivate_user_atomic(TEXT, TEXT);");
    expect(sql).toContain("p_enforce_self_service_guards BOOLEAN DEFAULT FALSE");
    expect(sql).toContain("'previous_balance', COALESCE(v_user_row.balance, 0)");
    expect(sql).toContain("ad_bookmark_messages");
    expect(sql).toContain("advertiser_email");
    expect(sql).toContain("user_monetization_daily");
    expect(sql).toContain("IF v_skip_progress AND to_regclass('public.completed_ads') IS NOT NULL THEN");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.cleanup_orphaned_referrals_batch");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.credit_affiliate_platform_share_atomic");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.get_ads_reserved_slots");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.evaluate_withdrawal_security_gate");
    expect(sql).toContain("('banned', 'perm_banned', 'temp_blocked', 'temp_banned', 'suspended', 'deactivated')");
    expect(sql).toContain("FROM public.platform_affiliates pa");
    // Balanced dollar-quote tags across the entire migration
    expect((sql.match(/\$\$/g) || []).length % 2).toBe(0);
    expect((sql.match(/\$function\$/g) || []).length % 2).toBe(0);
  });

  it("upgrades soft reason -> perm_ban on conflict, catches NULL reason & concurrent perm-ban race in markTombstoneRejoined, and shares Edge quota circuit breaker", async () => {
    const { recordDeactivatedTombstonePreservingReason, markTombstoneRejoined } = await import(
      "@/lib/security/deactivatedTombstone"
    );

    // 1. Soft -> perm_ban upgrades reason while preserving pseudonym
    const sbUpgrade = makeFakeSupabase({
      onSelect: () => ({
        data: { reason: "voluntary_deactivation", pseudonym: "deleted_hmac_keep" },
        error: null,
      }),
      onMutate: (op) =>
        op.action === "insert"
          ? { error: { code: "23505", message: "duplicate key" } }
          : { data: [], error: null },
    });
    const upgRes = await recordDeactivatedTombstonePreservingReason(sbUpgrade.client, {
      email: "u@test.com",
      reason: "admin_perm_banned",
      pseudonym: "deleted_hmac_new",
    });
    expect(upgRes).toEqual({ ok: true, existingReason: "admin_perm_banned" });
    const upgOp = sbUpgrade.ops.find((o) => o.action === "update");
    expect(upgOp?.payload).toMatchObject({ reason: "admin_perm_banned", rejoined_at: null });
    expect(upgOp?.payload).not.toHaveProperty("pseudonym");

    // 2. Soft -> another soft reason preserves original reason
    const sbSoft = makeFakeSupabase({
      onSelect: () => ({
        data: { reason: "voluntary_deactivation", pseudonym: null },
        error: null,
      }),
      onMutate: (op) =>
        op.action === "insert"
          ? { error: { code: "23505", message: "duplicate key" } }
          : { data: [], error: null },
    });
    const softRes = await recordDeactivatedTombstonePreservingReason(sbSoft.client, {
      email: "u@test.com",
      reason: "60_day_inactivity",
    });
    expect(softRes).toEqual({ ok: true, existingReason: "voluntary_deactivation" });
    expect(sbSoft.ops.find((o) => o.action === "update")?.payload).not.toHaveProperty("reason");

    // 3. markTombstoneRejoined catches concurrent perm-ban when UPDATE returns 0 rows
    let selCount = 0;
    const sbRace = makeFakeSupabase({
      onSelect: () => {
        selCount++;
        if (selCount === 1) {
          return { data: { email: "race@test.com", reason: null, rejoined_at: null, rejoined_count: 0 }, error: null };
        }
        return { data: { email: "race@test.com", reason: "admin_perm_banned", rejoined_at: null }, error: null };
      },
      onMutate: () => ({ data: [], error: null }),
    });
    const raceRes = await markTombstoneRejoined(sbRace.client, "race@test.com");
    expect(raceRes).toEqual({ ok: false, permanentlyBanned: true });
    const raceUpd = sbRace.ops.find((o) => o.action === "update");
    expect(
      raceUpd?.filters.some(
        (f) => f[0] === "or" && String(f[1]).includes("reason.is.null")
      )
    ).toBe(true);

    // 4. Shared quota cooldown between auth.ts and rateLimit.ts
    delete (globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil;
    const rlMod = transpileEdgeModule("supabase/functions/_shared/rateLimit.ts") as {
      isUpstashQuotaCircuitOpen: () => boolean;
      tripUpstashQuotaCircuit: (reason?: unknown) => void;
    };
    expect(rlMod.isUpstashQuotaCircuitOpen()).toBe(false);
    (globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil = Date.now() + 60_000;
    expect(rlMod.isUpstashQuotaCircuitOpen()).toBe(true);
    delete (globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil;
    rlMod.tripUpstashQuotaCircuit("HTTP 402");
    expect(Number((globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil)).toBeGreaterThan(
      Date.now()
    );
    delete (globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil;
  });

  it("handles Edge profileRead concurrent perm-ban race, deactivation if(!user) Redis invalidation & HMAC fallback, Cron fallback race, Dashboard predicates, Admin legacy banned unblock, and publisherBlockStatus banned", async () => {
    // 1. Edge profileRead: concurrent perm-ban race -> 403 ACCOUNT_PERM_BANNED (no Redis DEL)
    const profPipe = vi.fn(async () => []);
    const invAuth = vi.fn();
    const profileMod = transpileEdgeModule("supabase/functions/user-action/profileRead.ts", {
      moduleExports: {
        "../_shared/auth.ts": {
          getVerifiedUserEmail: async () => "race@test.com",
          invalidateEdgeAuthCacheForUser: invAuth,
        },
        "../_shared/atwEngine.ts": {
          computeAtwTierDetails: () => ({ tier: "ATW1", tierLevel: 1, isUnlimited: false, holdingCap: 10000, score: 0.1 }),
        },
        "../_shared/cors.ts": {
          errorResponse: (msg: string, status = 400, extra = {}) =>
            new Response(JSON.stringify({ error: msg, ...extra }), { status }),
          isAdminEmail: () => false,
          jsonResponse: (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s }),
          RESERVED_USERNAMES: new Set(["admin"]),
        },
        "../_shared/crypto.ts": { decryptProfilePIIEdge: async (u: any) => u },
        "../_shared/phoneFormat.ts": { maskPhoneNumberUnifiedEdge: (p: string) => p },
        "../_shared/adCreditCache.ts": { invalidateUserAdCreditEdge: vi.fn(async () => {}) },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
          upstashPipeline: profPipe,
        },
      },
    }) as { fetchProfileData: (sb: any, email: string, req?: Request) => Promise<any> };

    let deactSel = 0;
    const sbProfRace = makeFakeSupabase({
      onSelect: (table) => {
        if (table === "deactivated_users") {
          deactSel++;
          return deactSel === 1
            ? {
                data: {
                  email: "race@test.com",
                  reason: "voluntary_deactivation",
                  deactivated_at: new Date(Date.now() - 60_000).toISOString(),
                  rejoined_at: null,
                  rejoined_count: 0,
                },
                error: null,
              }
            : { data: { email: "race@test.com", reason: "admin_perm_banned", rejoined_at: null }, error: null };
        }
        return { data: null, error: null };
      },
      onMutate: () => ({ data: [], error: null }),
    });
    const freshJwt = `Bearer ${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(
      JSON.stringify({ iat: Math.floor(Date.now() / 1000) })
    ).toString("base64url")}.sig`;
    const profRaceRes = await profileMod.fetchProfileData(
      sbProfRace.client,
      "race@test.com",
      new Request("https://edge.test", { headers: { Authorization: freshJwt } })
    );
    expect(profRaceRes.ok).toBe(false);
    expect(profRaceRes.response.status).toBe(403);
    expect(profPipe).not.toHaveBeenCalled();

    // 2. Expired temp_blocked auto-clear in profileRead invalidates auth:status:
    const sbExpTemp = makeFakeSupabase({
      onSelect: (table) =>
        table === "deactivated_users"
          ? { data: null, error: null }
          : {
              data: {
                id: "u-exp",
                email: "exp@test.com",
                ad_account_status: "temp_blocked",
                suspended_until: "2020-01-01T00:00:00Z",
              },
              error: null,
            },
    });
    const expRes = await profileMod.fetchProfileData(sbExpTemp.client, "exp@test.com");
    expect(expRes.ok).toBe(true);
    expect(invAuth).toHaveBeenCalledWith("exp@test.com");
    expect(profPipe).toHaveBeenCalledWith([["DEL", "auth:status:exp@test.com"]], expect.any(Number));

    // 3. Edge deactivation.ts if(!user) invalidates Redis + RPC success without ledger_pseudonym hashes email
    const deactPipe = vi.fn<(cmds: Array<Array<string | number>>) => Promise<unknown[]>>(async () => []);
    const deactMod = transpileEdgeModule("supabase/functions/user-action/deactivation.ts", {
      env: { PSEUDONYM_SALT: "test-salt-1234567890-abcdef" },
      moduleExports: {
        "../_shared/auth.ts": { invalidateEdgeAuthCacheForUser: vi.fn() },
        "../_shared/categoryPool.ts": { invalidateHighlightsPoolCacheEdge: async () => {} },
        "../_shared/cors.ts": {
          errorResponse: (msg: string, status = 400, extra = {}) =>
            new Response(JSON.stringify({ error: msg, ...extra }), { status }),
          jsonResponse: (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s }),
        },
        "../_shared/rateLimit.ts": { upstashPipeline: deactPipe },
        "../_shared/walletPin.ts": { verifyTransactionPinEdge: async () => ({ valid: true }) },
        "../_shared/userIdResolver.ts": {
          evictUserIdCacheEdge: async () => {},
          primeUserIdCacheEdge: () => {},
          resolveUserIdByEmailEdge: async () => null,
        },
      },
    }) as { handleDeactivateAccount: (sb: any, email: string, body: any) => Promise<Response> };

    const sbOrphan = makeFakeSupabase({
      onSelect: () => ({ data: null, error: null }),
    });
    const orphanRes = await deactMod.handleDeactivateAccount(sbOrphan.client, "orphan@paayh.com", {
      confirmText: "DEACTIVATE",
    });
    expect(orphanRes.status).toBe(200);
    const orphanCmds = deactPipe.mock.calls.flatMap((c) => c[0]);
    expect(orphanCmds).toEqual(
      expect.arrayContaining([
        ["SET", "deactivated:orphan@paayh.com", "1", "EX", 2592000],
        ["SADD", "deactivated:users", "orphan@paayh.com"],
        ["DEL", "auth:status:orphan@paayh.com"],
      ])
    );

    const sbNoPseudo = makeFakeSupabase({
      onSelect: (table, state) => {
        if (table === "users") {
          if (state.filters.some((f) => f[0] === "contains")) return { data: [], error: null };
          return {
            data: { id: "u-np", email: "nopseudo@paayh.com", username: "nop", balance: 150, wallet_pin_hash: "pin:v2:s:h" },
            error: null,
          };
        }
        return { data: [], error: null };
      },
      onRpc: (name) =>
        name === "deactivate_user_atomic" ? { data: { success: true, previous_balance: 150 }, error: null } : { data: null, error: null },
    });
    const npRes = await deactMod.handleDeactivateAccount(sbNoPseudo.client, "nopseudo@paayh.com", {
      confirmText: "DEACTIVATE",
      forfeitConfirmed: true,
      pin: "1234",
    });
    expect(npRes.status).toBe(200);
    const fbInsert = sbNoPseudo.ops.find((o) => o.table === "forfeited_balances" && o.action === "insert");
    expect(fbInsert?.payload?.user_email).toMatch(/^deleted_[0-9a-f]{32}@pseudonym\.paayh\.invalid$/);
    expect(fbInsert?.payload?.username).toBeNull();

    // 4. Cron forfeitDormantAccountsTask RPC-unavailable fallback runs conditional update FIRST and skips on 0 rows
    vi.resetModules();
    const cronFake = makeFakeSupabase({
      onSelect: (table) =>
        table === "users"
          ? {
              data: [
                { id: "u-race", email: "cr@paayh.com", username: "cr", balance: 200, ad_account_status: null },
              ],
              error: null,
            }
          : { data: [], error: null },
      onMutate: (op) =>
        op.table === "users" && op.action === "update" ? { data: [], error: null } : { data: [], error: null },
      onRpc: () => ({ data: null, error: { message: "rpc unavailable" } }),
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: cronFake.client }));
    vi.doMock("@/lib/security/adminRbac", () => ({ isProtectedAdminAccount: async () => false }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      deleteClickHouseUserData: vi.fn(async () => true),
      hashUserEmailForClickHouse: () => "u_hash",
      recordClickHouseUserErasureTombstone: async () => true,
      enqueuePendingClickHouseErasure: async () => true,
    }));
    const { forfeitDormantAccountsTask } = await import("@/lib/cron/databaseCleanupTasks");
    await forfeitDormantAccountsTask({ cronBatchId: "b2", archiveRows: vi.fn() });
    const cronUpd = cronFake.ops.find((o) => o.table === "users" && o.action === "update");
    expect(cronUpd?.filters).toEqual(
      expect.arrayContaining([
        ["eq", "balance", 200],
        expect.arrayContaining(["lt", "last_active_at"]),
        ["or", "ad_account_status.is.null,ad_account_status.not.in.(perm_banned,banned,deactivated)"],
      ])
    );
    expect(cronFake.ops.some((o) => o.table === "deactivated_users")).toBe(false);
    expect(cronFake.ops.some((o) => o.table === "forfeited_balances")).toBe(false);

    // 5. Dashboard enforceDormantInactivityForfeiture includes last_active_at & status exclusion
    vi.resetModules();
    const dashFake = makeFakeSupabase({
      onSelect: () => ({ data: [], error: null }),
      onMutate: () => ({ data: [], error: null }),
      onRpc: () => ({ data: null, error: { message: "rpc unavailable" } }),
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: dashFake.client }));
    vi.doMock("@/lib/security/adminRbac", () => ({ isProtectedAdminAccount: async () => false }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: async () => {}, setCachedProfile: async () => {} }));
    vi.doMock("@/lib/authHelper", () => ({ invalidateAuthStatusCache: async () => {}, getAccountAccessStatus: async () => ({ state: "active", blocked: false }) }));
    const { enforceDormantInactivityForfeiture } = await import("@/lib/dashboard/dashboardAccountAndProfile");
    await enforceDormantInactivityForfeiture("Dorm@Paayh.com", {
      email: "Dorm@Paayh.com",
      balance: 300,
      last_active_at: new Date(Date.now() - 90 * 86400_000).toISOString(),
    });
    const dashUpd = dashFake.ops.find((o) => o.table === "users" && o.action === "update");
    expect(dashUpd?.filters).toEqual(
      expect.arrayContaining([
        ["eq", "email", "dorm@paayh.com"],
        ["eq", "balance", 300],
        expect.arrayContaining(["lt", "last_active_at"]),
        ["or", "ad_account_status.is.null,ad_account_status.not.in.(perm_banned,banned,deactivated)"],
      ])
    );

    // 6. Admin unblock of legacy `banned` user invokes unblock_perm_ban_tombstone, srems deactivated:users, and returns warning on RPC failure
    vi.resetModules();
    const sremSpy = vi.fn(async () => 1);
    const adminFake = makeFakeSupabase({
      onSelect: (table) =>
        table === "users"
          ? { data: { email: "legacyban@paayh.com", username: "lb", balance: 0, ad_account_status: "banned" }, error: null }
          : { data: [], error: null },
      onRpc: (name) =>
        name === "unblock_perm_ban_tombstone"
          ? { data: null, error: { message: "function missing" } }
          : { data: null, error: null },
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: adminFake.client }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      invalidateAdminRbacCache: async () => {},
      isProtectedAdminAccount: async () => false,
    }));
    vi.doMock("@/lib/authHelper", () => ({ invalidateAuthStatusCache: async () => {} }));
    vi.doMock("@/lib/admin/adminAudit", () => ({ recordAdminAudit: async () => {} }));
    vi.doMock("@/lib/redis", () => ({
      redisConnection: { set: async () => "OK", del: async () => 1, srem: sremSpy, sadd: async () => 1 },
      default: { set: async () => "OK", del: async () => 1, srem: sremSpy, sadd: async () => 1 },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: async () => {},
      evictAdFromL1FeedCaches: () => {},
      invalidateCachedUserCampaigns: async () => {},
    }));
    const { handleUnblockUser } = await import("@/lib/admin/adminUserBanActions");
    const unblockRes = await handleUnblockUser("owner@paayh.com", "u-lb", {});
    const unblockJson = await unblockRes.json();
    expect(adminFake.rpcs.some((r) => r.name === "unblock_perm_ban_tombstone")).toBe(true);
    expect(sremSpy).toHaveBeenCalledWith("deactivated:users", "legacyban@paayh.com");
    expect(String(unblockJson.warning || "")).toContain("unblock_perm_ban_tombstone");

    // 7. publisherBlockStatus detects `banned`
    const { isAdvertiserAccountBlocked } = await import("@/lib/ads/publisherBlockStatus");
    expect(isAdvertiserAccountBlocked({ ad_account_status: "banned" })).toBe(true);

    // 8. authHelper.getAuthenticatedEmailWithBlockInfo self-heals stale Redis `deactivated:` + `deactivated:users`
    //    when deactivated_users row is already marked rejoined (prevents 30d Redis re-poisoning loop).
    vi.resetModules();
    vi.doUnmock("@/lib/authHelper");
    const ahDel = vi.fn(async () => 1);
    const ahSrem = vi.fn(async () => 1);
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => (k === "deactivated:rejoined@paayh.com" ? "1" : null)),
        set: vi.fn(async () => "OK"),
        del: ahDel,
        srem: ahSrem,
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/auth/bearerAndAdminVerifier", () => ({
      MAX_CACHE_SIZE: 1000,
      tokenCache: new Map(),
      verifyAdminUserCore: vi.fn(),
      resolveAuthenticatedEmailCore: async (
        _req: NextRequest,
        _dom: string,
        evalFn: (email: string, iatMs?: number) => Promise<{ allowed: boolean }>
      ) => {
        const res = await evalFn("rejoined@paayh.com", Date.now());
        return { email: res.allowed ? "rejoined@paayh.com" : null };
      },
    }));
    vi.doMock("@/lib/security/deviceSessions", () => ({
      getDeviceIdCandidatesFromRequest: () => ({ deviceIds: [], invalidCookie: false }),
      isDeviceSessionRevoked: async () => false,
      recordActiveDeviceSession: async () => {},
      invalidateDeviceRevocationCache: () => {},
    }));
    const ahFake = makeFakeSupabase({
      onSelect: (table) =>
        table === "deactivated_users"
          ? {
              data: {
                deactivated_at: new Date(Date.now() - 120_000).toISOString(),
                reason: "voluntary_deactivation",
                rejoined_at: new Date(Date.now() - 60_000).toISOString(),
              },
              error: null,
            }
          : { data: null, error: null },
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: ahFake.client }));
    const { getAuthenticatedEmailWithBlockInfo } = await import("@/lib/authHelper");
    const ahRes = await getAuthenticatedEmailWithBlockInfo(
      new NextRequest("http://localhost/api/profile")
    );
    expect(ahRes.email).toBe("rejoined@paayh.com");
    expect(ahDel).toHaveBeenCalledWith("deactivated:rejoined@paayh.com");
    expect(ahSrem).toHaveBeenCalledWith("deactivated:users", "rejoined@paayh.com");
    expect(ahDel).toHaveBeenCalledWith("auth:status:rejoined@paayh.com");
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import fs from "node:fs";
import path from "node:path";

describe("Become an Agent Button Fixes (Web Backend, Edge Auth, Web UI)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/agentSystem");
    vi.doUnmock("@/lib/agent/agentCore");
    vi.doUnmock("@/lib/agent/agentNetwork");
    vi.doUnmock("@/lib/agent/agentCache");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/cache");
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/edgeRateLimit");
    vi.doUnmock("@/lib/agent/agentOptOut");
    vi.doUnmock("@/lib/utils/db");
    vi.doUnmock("@/lib/hooks/useBookmarks");
    vi.doUnmock("react");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function createStatefulUsersMock(initialRow: Record<string, any> | null, opts?: { updateError?: any; forceZeroRowsOnUpdate?: boolean }) {
    let row = initialRow ? { ...initialRow } : null;
    const updatePayloads: Array<Record<string, any>> = [];

    const db = {
      rpc: vi.fn(async () => ({ data: { credited: 0 }, error: null })),
      from: vi.fn((table: string) => {
        if (table === "users") {
          return {
            select: vi.fn(() => {
              const chain: any = {
                eq: vi.fn(() => chain),
                in: vi.fn(() => Promise.resolve({ data: row ? [row] : [], error: null })),
                maybeSingle: vi.fn(async () => ({ data: row ? { ...row } : null, error: null })),
              };
              return chain;
            }),
            update: vi.fn((payload: Record<string, any>) => {
              updatePayloads.push(payload);
              const chain: any = {
                eq: vi.fn(() => chain),
                select: vi.fn(() => chain),
                maybeSingle: vi.fn(async () => {
                  if (opts?.updateError) {
                    return { data: null, error: opts.updateError };
                  }
                  if (opts?.forceZeroRowsOnUpdate || !row) {
                    return { data: null, error: null };
                  }
                  row = { ...row, ...payload };
                  return { data: { ...row }, error: null };
                }),
                then: (resolve: any) => {
                  if (!opts?.updateError && row && !opts?.forceZeroRowsOnUpdate) {
                    row = { ...row, ...payload };
                  }
                  return Promise.resolve({ data: row, error: opts?.updateError || null }).then(resolve);
                },
              };
              return chain;
            }),
          };
        }
        if (table === "referrals") {
          const chain: any = {
            select: vi.fn(() => chain),
            update: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            neq: vi.fn(() => chain),
            or: vi.fn(() => chain),
            order: vi.fn(() => chain),
            limit: vi.fn(async () => ({ data: [], error: null })),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          };
          return chain;
        }
        return {
          insert: vi.fn(async () => ({ error: null })),
          select: vi.fn(() => ({ eq: vi.fn(() => ({ maybeSingle: vi.fn(async () => ({ data: null, error: null })) })) })),
        };
      }),
    };

    return {
      db,
      getRow: () => row,
      updatePayloads,
    };
  }

  it("1. POST /api/agent registers user in DB even when Redis agent:status & L1 memoryAgentFlags are stale isAgent:true", async () => {
    const email = "staleuser@paayh.com";
    const redisStore = new Map<string, string>([
      [`agent:status:${email}`, JSON.stringify({ isAgent: true, registeredAt: "2026-01-01T00:00:00.000Z" })],
      [`agent:net_cache:${email}`, JSON.stringify({ isAgent: false, referralCode: "OLD12345", invites: [] })],
    ]);

    const mockRedis: any = {
      status: "ready",
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      mget: vi.fn(async (keys: string[]) => keys.map((k) => redisStore.get(k) ?? null)),
      set: vi.fn(async (k: string, v: string) => {
        redisStore.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (...keys: string[]) => {
        for (const k of keys) redisStore.delete(k);
        return keys.length;
      }),
      zremrangebyscore: vi.fn(async () => 0),
      zrangebyscore: vi.fn(async () => []),
      zadd: vi.fn(async () => 1),
      expire: vi.fn(async () => 1),
    };

    const { db, getRow, updatePayloads } = createStatefulUsersMock({
      id: "u-stale-1",
      email,
      username: "staleuser",
      is_agent: false,
      agent_registered_at: null,
      referral_code: "KEEPME12",
      agent_banned_until: null,
      agent_ban_reason: null,
      mutual_count: 0,
      mutuals: [],
      agent_invites_count: 0,
      agent_total_earned: 0,
    });

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 19, reset: 60 })),
      getTrustedClientIp: vi.fn(() => "127.0.0.1"),
    }));

    const cacheMod = await import("../agent/agentCache");
    cacheMod.memoryAgentFlags.set(email, { isAgent: true, registeredAt: "2026-01-01T00:00:00.000Z" });
    cacheMod.l1NetworkCache.set(email, {
      expiresAt: Date.now() + 60_000,
      data: {
        isAgent: false,
        agentRegisteredAt: null,
        referralCode: "KEEPME12",
        totalAgentEarned: 0,
        invitesCount: 0,
        uplineAgentsCount: 0,
        mutualsCount: 0,
        pendingOptOutRequestsCount: 0,
        invites: [],
        uplineAgent: null,
        mutuals: [],
      },
    });

    const { POST } = await import("../../app/api/agent/route");
    const req = new NextRequest("http://localhost/api/agent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "register" }),
    });
    const res = await POST(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.isAgent).toBe(true);
    expect(json.alreadyAgent).toBeUndefined();
    expect(json.referralCode).toBe("KEEPME12");
    expect(getRow()?.is_agent).toBe(true);
    expect(updatePayloads.some((p) => p.is_agent === true)).toBe(true);
  });

  it("2. POST /api/agent short-circuit bypasses stale l1NetworkCache (isAgent:false) for an already-active DB agent", async () => {
    const email = "alreadyactive@paayh.com";
    const { db, updatePayloads } = createStatefulUsersMock({
      id: "u-active-1",
      email,
      username: "alreadyactive",
      is_agent: true,
      agent_registered_at: "2026-10-01T00:00:00.000Z",
      referral_code: "ACTIVE99",
      agent_banned_until: null,
      agent_ban_reason: null,
      mutual_count: 0,
      mutuals: [],
      agent_invites_count: 0,
      agent_total_earned: 0,
    });

    vi.doMock("@/lib/redis", () => ({ default: { status: "wait" }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 19, reset: 60 })),
      getTrustedClientIp: vi.fn(() => "127.0.0.1"),
    }));

    const cacheMod = await import("../agent/agentCache");
    cacheMod.l1NetworkCache.set(email, {
      expiresAt: Date.now() + 60_000,
      data: {
        isAgent: false,
        agentRegisteredAt: null,
        referralCode: "ACTIVE99",
        totalAgentEarned: 0,
        invitesCount: 0,
        uplineAgentsCount: 0,
        mutualsCount: 0,
        pendingOptOutRequestsCount: 0,
        invites: [],
        uplineAgent: null,
        mutuals: [],
      },
    });

    const { POST } = await import("../../app/api/agent/route");
    const req = new NextRequest("http://localhost/api/agent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "register" }),
    });
    const res = await POST(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.alreadyAgent).toBe(true);
    expect(json.isAgent).toBe(true);
    expect(updatePayloads).toHaveLength(0);
  });

  it("3. POST /api/agent returns 404 on 0-row update and 500 on DB error without poisoning caches", async () => {
    const emailMissing = "missing@paayh.com";
    const redisSetSpy = vi.fn(async () => "OK");
    const mockRedis: any = {
      status: "ready",
      get: vi.fn(async () => null),
      set: redisSetSpy,
      del: vi.fn(async () => 1),
      zremrangebyscore: vi.fn(async () => 0),
      zrangebyscore: vi.fn(async () => []),
      zadd: vi.fn(async () => 1),
      expire: vi.fn(async () => 1),
    };

    const { db: missingDb } = createStatefulUsersMock(null, { forceZeroRowsOnUpdate: true });

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: missingDb, supabaseReadOnly: missingDb }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => emailMissing),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 19, reset: 60 })),
      getTrustedClientIp: vi.fn(() => "127.0.0.1"),
    }));

    const cacheMod = await import("../agent/agentCache");
    cacheMod.memoryAgentFlags.clear();

    const { POST } = await import("../../app/api/agent/route");
    const missingRes = await POST(
      new NextRequest("http://localhost/api/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "register" }),
      })
    );
    expect(missingRes.status).toBe(404);
    expect(cacheMod.memoryAgentFlags.get(emailMissing)?.isAgent).not.toBe(true);
    expect(redisSetSpy).not.toHaveBeenCalledWith(
      `agent:status:${emailMissing}`,
      expect.stringContaining('"isAgent":true'),
      expect.anything(),
      expect.anything()
    );

    // Now test DB error -> must return 500 so mobile failover triggers
    vi.resetModules();
    const emailErr = "dberr@paayh.com";
    const { db: errDb } = createStatefulUsersMock(
      { id: "u-err", email: emailErr, is_agent: false, referral_code: "ERR12345" },
      { updateError: { message: "connection terminated unexpectedly" } }
    );
    vi.doMock("@/lib/redis", () => ({ default: { status: "wait" }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: errDb, supabaseReadOnly: errDb }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => emailErr),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 19, reset: 60 })),
      getTrustedClientIp: vi.fn(() => "127.0.0.1"),
    }));

    const { POST: PostErr } = await import("../../app/api/agent/route");
    const errRes = await PostErr(
      new NextRequest("http://localhost/api/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "register" }),
      })
    );
    expect(errRes.status).toBe(500);
  });

  it("4. POST /api/agent returns 403 for banned agent without modifying DB", async () => {
    const email = "banned@paayh.com";
    const { db, updatePayloads } = createStatefulUsersMock({
      id: "u-ban",
      email,
      is_agent: false,
      agent_banned_until: new Date(Date.now() + 86_400_000).toISOString(),
      agent_ban_reason: "Policy breach",
    });

    vi.doMock("@/lib/redis", () => ({ default: { status: "wait" }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 19, reset: 60 })),
      getTrustedClientIp: vi.fn(() => "127.0.0.1"),
    }));

    const { POST } = await import("../../app/api/agent/route");
    const res = await POST(
      new NextRequest("http://localhost/api/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "register" }),
      })
    );
    expect(res.status).toBe(403);
    expect(updatePayloads).toHaveLength(0);
  });

  it("5. Admin handleToggleAgent(makeAgent:false) clears memoryAgentFlags, l1NetworkCache, and Redis agent:net_cache", async () => {
    const email = "revoked@paayh.com";
    const delCalls: string[][] = [];
    const mockRedis: any = {
      status: "ready",
      set: vi.fn(async () => "OK"),
      del: vi.fn(async (...keys: string[]) => {
        delCalls.push(keys);
        return keys.length;
      }),
    };

    const { db } = createStatefulUsersMock({
      id: "u-rev-1",
      email,
      username: "revokeduser",
      is_agent: true,
    });

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/admin/adminAuditLogger", () => ({ recordAdminAudit: vi.fn(async () => {}) }));

    const cacheMod = await import("../agent/agentCache");
    cacheMod.memoryAgentFlags.set(email, { isAgent: true, registeredAt: "2026-01-01T00:00:00.000Z" });
    cacheMod.l1NetworkCache.set(email, {
      expiresAt: Date.now() + 60_000,
      data: {
        isAgent: true,
        agentRegisteredAt: "2026-01-01T00:00:00.000Z",
        referralCode: "REV12345",
        totalAgentEarned: 0,
        invitesCount: 0,
        uplineAgentsCount: 0,
        mutualsCount: 0,
        pendingOptOutRequestsCount: 0,
        invites: [],
        uplineAgent: null,
        mutuals: [],
      },
    });

    const { handleToggleAgent } = await import("../admin/adminUserRoleActions");
    const res = await handleToggleAgent("admin@paayh.com", "u-rev-1", { makeAgent: false });

    expect(res.status).toBe(200);
    expect(cacheMod.memoryAgentFlags.get(email)?.isAgent).toBe(false);
    expect(cacheMod.l1NetworkCache.get(email)).toBeUndefined();
    const flatDeleted = delCalls.flat();
    expect(flatDeleted).toContain(`agent:net_cache:${email}`);
    expect(flatDeleted).not.toContain(`agent:network:${email}`);
  });

  it("6. Edge _shared/auth.ts degrades on Upstash 400 quota-exceeded (5m cooldown) while still failing closed on 500 errors", async () => {
    const authSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/_shared/auth.ts"),
      "utf8"
    );
    expect(authSrc).toContain("isUpstashQuotaErrorEdge");
    expect(authSrc).toContain("edgeRedisQuotaCooldownUntil");

    // Runtime verification by executing the actual Edge auth module under mocked Deno.env + fetch
    const ts = await import("typescript");
    const transpiled = ts.transpileModule(authSrc, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText;

    const loadEdgeAuth = () => {
      const mod: { exports: Record<string, any> } = { exports: {} };
      const reqStub = (id: string) => {
        if (id === "./accountBlock.ts") {
          return { evaluateAccountBlockRows: () => ({}), checkAccountBlockedEdge: async () => ({ blocked: false }) };
        }
        throw new Error(`Unexpected import: ${id}`);
      };
      const fn = new Function("exports", "require", "module", transpiled);
      fn(mod.exports, reqStub, mod);
      return mod.exports;
    };

    const envMap: Record<string, string> = {
      AUTH0_DOMAIN: "auth.paayh.com",
      UPSTASH_REDIS_REST_URL: "https://mock-upstash.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "mock-token",
      SUPABASE_URL: "https://mock-supa.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "mock-service-role-key",
    };
    vi.stubGlobal("Deno", { env: { get: (k: string) => envMap[k] || "" } });

    // Case A: Upstash returns 400 ERR max requests limit exceeded on Step 3 GET -> trips cooldown immediately (0 /pipeline calls) and falls back to Postgres sessions_revoked_at
    let upstashHits = 0;
    let pgFallbackHits = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/userinfo")) {
          return new Response(
            JSON.stringify({ sub: "auth0|123", email: "quota@paayh.com", email_verified: true }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes("/rest/v1/users")) {
          pgFallbackHits += 1;
          return new Response(JSON.stringify([{ sessions_revoked_at: null }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        upstashHits += 1;
        return new Response(
          JSON.stringify({ error: "ERR max requests limit exceeded. Limit: 500000, Usage: 500001." }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      })
    );

    const edgeAuthQuota = loadEdgeAuth();
    const email1 = await edgeAuthQuota.getVerifiedUserEmail(
      new Request("https://edge.test/user-action", {
        headers: { "x-user-authorization": "Bearer opaque-token-quota-1" },
      })
    );
    expect(email1).toBe("quota@paayh.com");
    expect(upstashHits).toBe(1);
    expect(pgFallbackHits).toBe(1);

    // Second call with different token hits cooldown -> 0 additional Upstash requests
    const email2 = await edgeAuthQuota.getVerifiedUserEmail(
      new Request("https://edge.test/user-action", {
        headers: { "x-user-authorization": "Bearer opaque-token-quota-2" },
      })
    );
    expect(email2).toBe("quota@paayh.com");
    expect(upstashHits).toBe(1);
    expect(pgFallbackHits).toBe(2);

    // Case A2: Step 3 returns 200 cache miss, then /pipeline returns 400 quota exceeded -> degrades to Postgres + trips cooldown
    delete (globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil;
    let upstashPipelineHits = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/userinfo")) {
          return new Response(
            JSON.stringify({ sub: "auth0|123", email: "quota2@paayh.com", email_verified: true }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes("/rest/v1/users")) {
          return new Response(JSON.stringify([{ sessions_revoked_at: null }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/pipeline")) {
          upstashPipelineHits += 1;
          return new Response(
            JSON.stringify({ error: "ERR max requests limit exceeded. Limit: 500000, Usage: 500001." }),
            { status: 400, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ result: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      })
    );
    const edgeAuthPipeQuota = loadEdgeAuth();
    const emailPipe = await edgeAuthPipeQuota.getVerifiedUserEmail(
      new Request("https://edge.test/user-action", {
        headers: { "x-user-authorization": "Bearer opaque-token-pipe-1" },
      })
    );
    expect(emailPipe).toBe("quota2@paayh.com");
    expect(upstashPipelineHits).toBe(1);

    // Case B: Upstash returns 500 Server Error and Postgres fallback fails -> MUST fail closed (returns null -> 401)
    delete (globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/userinfo")) {
          return new Response(
            JSON.stringify({ sub: "auth0|123", email: "failclosed@paayh.com", email_verified: true }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes("/rest/v1/users")) {
          return new Response("Postgres Error", { status: 500 });
        }
        if (url.includes("/pipeline")) {
          return new Response("Internal Server Error", { status: 500 });
        }
        return new Response("", { status: 500 });
      })
    );

    const edgeAuth500 = loadEdgeAuth();
    const emailOn500 = await edgeAuth500.getVerifiedUserEmail(
      new Request("https://edge.test/user-action", {
        headers: { "x-user-authorization": "Bearer opaque-token-500" },
      })
    );
    expect(emailOn500).toBeNull();
  });

  it("7. Web useAgentNetwork ignores stale in-flight GET /api/agent after registerAgent() succeeds and rejects isAgent:false", async () => {
    let latestData: any = null;
    let latestFeedback: string | null = null;
    let stateIdx = 0;
    const cleanups: Array<() => void> = [];

    vi.doMock("react", () => ({
      useState: (init: any) => {
        const idx = stateIdx++;
        let val = typeof init === "function" ? init() : init;
        return [
          val,
          (next: any) => {
            val = typeof next === "function" ? next(val) : next;
            if (idx === 0) latestData = val;
            if (idx === 5) latestFeedback = val;
          },
        ];
      },
      useEffect: (fn: () => void | (() => void)) => {
        const c = fn();
        if (typeof c === "function") cleanups.push(c);
      },
      useCallback: (fn: any) => fn,
      useRef: (init: any) => ({ current: init }),
    }));

    const listeners = new Map<string, Set<(e: any) => void>>();
    vi.stubGlobal("window", {
      addEventListener: (ev: string, fn: (e: any) => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: (e: any) => void) => {
        listeners.get(ev)?.delete(fn);
      },
      dispatchEvent: (e: any) => {
        listeners.get(e.type)?.forEach((fn) => fn(e));
        return true;
      },
    });
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      removeItem: () => {},
    });

    let resolveSlowGet!: (res: Response) => void;
    const slowGetPromise = new Promise<Response>((resolve) => {
      resolveSlowGet = resolve;
    });

    let postCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          postCount += 1;
          if (postCount === 1) {
            return new Response(
              JSON.stringify({
                success: true,
                isAgent: true,
                referralCode: "PAWEB1234567",
                invites: [],
                invitesCount: 0,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          // Second POST returns false-positive isAgent:false
          return new Response(
            JSON.stringify({
              success: true,
              isAgent: false,
              referralCode: "PAWEB1234567",
              invites: [],
              invitesCount: 0,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return slowGetPromise;
      })
    );

    const hookMod = await import("../../components/AgentSystem/useAgentNetwork");
    hookMod.clearAgentNetworkCache();
    const hook = hookMod.useAgentNetwork("webuser@paayh.com");

    // Mount triggered slow GET /api/agent; rapid double-click on Become an Agent must only fire 1 POST
    await Promise.all([hook.registerAgent(), hook.registerAgent()]);
    expect(postCount).toBe(1);
    expect(latestData?.isAgent).toBe(true);
    expect(latestFeedback).toBe("Agent status active.");

    // Now the older slow GET /api/agent finally resolves with stale isAgent: false
    resolveSlowGet(
      new Response(
        JSON.stringify({
          success: true,
          isAgent: false,
          referralCode: "PAWEB1234567",
          invites: [],
          invitesCount: 0,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    await new Promise((r) => setTimeout(r, 15));

    // Must remain isAgent: true — late GET must NEVER revert registration!
    expect(latestData?.isAgent).toBe(true);

    // False-positive POST response with isAgent: false must NOT show "Agent status active."
    await hook.registerAgent();
    expect(latestFeedback).not.toBe("Agent status active.");
    expect(String(latestFeedback || "")).toMatch(/could not confirm/i);

    for (const fn of cleanups) fn();
    hookMod.clearAgentNetworkCache();
  });

  it("8. Web AgentNetworkModal relies on actual URL (not stale sessionStorage) and useLoggedInNavigation syncs sessionStorage", () => {
    const modalSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AgentSystem/AgentNetworkModal.tsx"),
      "utf8"
    );
    const navSrc = fs.readFileSync(
      path.join(process.cwd(), "app/user/logged-in/_components/useLoggedInNavigation.ts"),
      "utf8"
    );
    const containerSrc = fs.readFileSync(
      path.join(process.cwd(), "app/user/logged-in/LoggedInClientContainer.tsx"),
      "utf8"
    );

    expect(modalSrc).not.toContain('sessionStorage.getItem("paayh_active_tab") === "agent"');
    expect(modalSrc).toContain("btnSpinnerInline");
    expect(navSrc).toContain("window.sessionStorage.setItem(key, value)");
    expect(navSrc).toMatch(/setActiveTab\(targetTab as TabKey\);\s*safeSessionSet\("paayh_active_tab", targetTab\);/);
    expect(containerSrc).toContain("userEmail={email || session?.user?.email}");
  });

  it("9. GET /api/agent?fresh=1 reads primary DB instead of lagging read replica", async () => {
    const email = "freshprimary@paayh.com";
    const { db: primaryDb } = createStatefulUsersMock({
      id: "u-prim-1",
      email,
      username: "freshprimary",
      is_agent: true,
      agent_registered_at: "2026-12-14T00:00:00.000Z",
      referral_code: "PAPRIM1234",
      agent_banned_until: null,
      agent_ban_reason: null,
      mutual_count: 0,
      mutuals: [],
      agent_invites_count: 0,
      agent_total_earned: 0,
    });
    const { db: laggingReplicaDb } = createStatefulUsersMock({
      id: "u-prim-1",
      email,
      username: "freshprimary",
      is_agent: false,
      agent_registered_at: null,
      referral_code: "PAPRIM1234",
      agent_banned_until: null,
      agent_ban_reason: null,
      mutual_count: 0,
      mutuals: [],
      agent_invites_count: 0,
      agent_total_earned: 0,
    });

    vi.doMock("@/lib/redis", () => ({ default: { status: "wait" }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: primaryDb, supabaseReadOnly: laggingReplicaDb }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 59, reset: 60 })),
      getTrustedClientIp: vi.fn(() => "127.0.0.1"),
    }));

    const { GET } = await import("../../app/api/agent/route");
    const res = await GET(new NextRequest("http://localhost/api/agent?fresh=1"));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.isAgent).toBe(true);
  });

  it("10. setAgentBan falls back cleanly when agent_banned_at column is absent in Postgres", async () => {
    const email = "sanction@paayh.com";
    const recordedUpdates: Array<Record<string, any>> = [];
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === "users") {
          return {
            update: vi.fn((payload: Record<string, any>) => {
              recordedUpdates.push(payload);
              return {
                eq: vi.fn(async () => {
                  if ("agent_banned_at" in payload) {
                    return { error: { code: "PGRST204", message: "Could not find the 'agent_banned_at' column of 'users'" } };
                  }
                  return { error: null };
                }),
              };
            }),
          };
        }
        return { insert: vi.fn(async () => ({ error: null })) };
      }),
    };

    vi.doMock("@/lib/redis", () => ({ default: { status: "wait" }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));

    const { setAgentBan } = await import("../agent/agentStatusAndSanctions");
    await setAgentBan({ email, banType: "perm", reason: "Abuse" });
    await setAgentBan({ email, banType: "unban" });

    expect(recordedUpdates.some((u) => !("agent_banned_at" in u) && u.is_agent === false && u.agent_ban_reason === "Abuse")).toBe(true);
    expect(recordedUpdates.some((u) => !("agent_banned_at" in u) && u.agent_banned_until === null)).toBe(true);
  });

  it("11. Edge user-action handleAgentRegister & handleAgentOptOut verify post-write DB truth and return 500 on write mismatch", async () => {
    const agentActionsSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/user-action/agentActions.ts"),
      "utf8"
    );
    const ts = await import("typescript");
    const transpiled = ts.transpileModule(agentActionsSrc, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText;

    let dbIsAgent = false;
    let simulateWriteFailure = false;
    let simulateStaleRead = false;

    const loadEdgeAgentActions = () => {
      const mod: { exports: Record<string, any> } = { exports: {} };
      const reqStub = (id: string) => {
        if (id === "../_shared/cors.ts") {
          return {
            errorResponse: (msg: string, status = 400) =>
              new Response(JSON.stringify({ error: msg }), { status, headers: { "Content-Type": "application/json" } }),
            jsonResponse: (data: any, status = 200) =>
              new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
          };
        }
        if (id === "../_shared/crypto.ts") {
          return {
            isEncryptedFieldValueEdge: (v: string) => v.startsWith("enc:v2:"),
            decryptSensitiveFieldEdge: async (v: string) => (v === "enc:v2:ref" ? "referee@paayh.com" : v),
          };
        }
        if (id === "../_shared/rateLimit.ts") {
          return {
            checkEdgeRateLimit: async () => ({ allowed: true, remaining: 19, retryAfter: 0 }),
            delEdgeRedisKeys: async () => {},
            upstashPipeline: async (cmds: unknown[][] = []) =>
              cmds.map((cmd) => {
                const op = String(cmd?.[0] || "").toUpperCase();
                if (op === "ZRANGEBYSCORE") return { result: [] };
                return { result: 1 };
              }),
          };
        }
        if (id === "./agentNetwork.ts") {
          return {
            buildAgentNetworkResponse: async () => ({
              success: true,
              isAgent: simulateStaleRead ? false : dbIsAgent,
              referralCode: "PAEDGE1234",
              invites: [],
              invitesCount: 0,
            }),
          };
        }
        throw new Error(`Unexpected import: ${id}`);
      };
      const fn = new Function("exports", "require", "module", transpiled);
      fn(mod.exports, reqStub, mod);
      return mod.exports;
    };

    const makeSb = () => ({
      rpc: vi.fn(async () => ({ data: 0, error: null })),
      from: (table: string) => ({
        select: () => {
          const selChain: any = {
            eq: () => selChain,
            neq: () => selChain,
            in: () => selChain,
            limit: async () => ({ data: [], error: null }),
            maybeSingle: async () => ({
              data: { id: "u-edge-1", is_agent: dbIsAgent, referral_code: "PAEDGE1234", username: "edgeuser", agent_banned_until: null, agent_ban_reason: null },
              error: null,
            }),
            then: (resolve: any) => Promise.resolve({ data: [], error: null }).then(resolve),
          };
          return selChain;
        },
        update: (payload: Record<string, any>) => {
          const chain: any = {
            eq: () => chain,
            neq: () => chain,
            then: (resolve: any) => {
              if (table === "users" && simulateWriteFailure) {
                return Promise.resolve({ error: { message: "db write failed" } }).then(resolve);
              }
              if (table === "users" && typeof payload.is_agent === "boolean") {
                dbIsAgent = payload.is_agent;
              }
              return Promise.resolve({ error: null }).then(resolve);
            },
          };
          return chain;
        },
      }),
    });

    const edgeMod = loadEdgeAgentActions();

    // 1) Post-write read mismatch (DB still shows is_agent:false) must return 500 instead of lying isAgent:true
    simulateStaleRead = true;
    const mismatchRes = await edgeMod.handleAgentRegister(makeSb(), "edge@paayh.com", { action: "agent_register" });
    expect(mismatchRes.status).toBe(500);

    // 2) Normal register verifies isAgent:true
    simulateStaleRead = false;
    dbIsAgent = false;
    const okRegRes = await edgeMod.handleAgentRegister(makeSb(), "edge@paayh.com", { action: "agent_register" });
    const okRegJson = await okRegRes.json();
    expect(okRegRes.status).toBe(200);
    expect(okRegJson.isAgent).toBe(true);

    // 3) Force opt-out DB error returns 500
    simulateWriteFailure = true;
    const failOptRes = await edgeMod.handleAgentOptOut(makeSb(), "edge@paayh.com", { action: "agent_opt_out", optOutAction: "force" });
    expect(failOptRes.status).toBe(500);

    // 4) Normal force opt-out returns 200 with isAgent:false
    simulateWriteFailure = false;
    const okOptRes = await edgeMod.handleAgentOptOut(makeSb(), "edge@paayh.com", { action: "agent_opt_out", optOutAction: "force" });
    const okOptJson = await okOptRes.json();
    expect(okOptRes.status).toBe(200);
    expect(okOptJson.isAgent).toBe(false);
  });

  it("12. POST /api/agent register records status-change quota ONLY after primary DB verification succeeds", async () => {
    const email = "quotareg@paayh.com";
    const callOrder: string[] = [];
    let verifiedIsAgent = false;
    let regAlreadyAgent = false;

    const recordAgencyStatusChangeMock = vi.fn(async () => {
      callOrder.push("recordAgencyStatusChange");
    });
    const getAgentNetworkDataMock = vi.fn(async () => {
      callOrder.push("getAgentNetworkData");
      return {
        isAgent: verifiedIsAgent,
        agentRegisteredAt: verifiedIsAgent ? "2026-12-14T00:00:00.000Z" : null,
        referralCode: "PAQUOTA123",
        totalAgentEarned: 0,
        invitesCount: 0,
        uplineAgentsCount: 0,
        mutualsCount: 0,
        pendingOptOutRequestsCount: 0,
        invites: [],
        uplineAgent: null,
        mutuals: [],
      };
    });

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 19, reset: 60 })),
      getTrustedClientIp: vi.fn(() => "127.0.0.1"),
    }));
    vi.doMock("@/lib/agentSystem", () => ({
      checkIsUserAgent: vi.fn(async () => ({
        isAgent: false,
        registeredAt: null,
        isBanned: false,
        bannedUntil: null,
        banReason: null,
      })),
      checkAgencyStatusChangeRateLimit: vi.fn(async () => ({ allowed: true })),
      registerUserAsAgent: vi.fn(async () => ({
        success: true,
        alreadyAgent: regAlreadyAgent,
        referralCode: "PAQUOTA123",
        registeredAt: "2026-12-14T00:00:00.000Z",
      })),
      getAgentNetworkData: getAgentNetworkDataMock,
      recordAgencyStatusChange: recordAgencyStatusChangeMock,
      bindUserToAgentByCode: vi.fn(),
      handleAgentOptOut: vi.fn(),
    }));

    const { POST } = await import("../../app/api/agent/route");

    // Case A: Primary DB verification fails (isAgent:false) -> 500 and MUST NOT burn quota
    verifiedIsAgent = false;
    regAlreadyAgent = false;
    callOrder.length = 0;
    const failRes = await POST(
      new NextRequest("http://localhost/api/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "register" }),
      })
    );
    const failJson = await failRes.json();
    expect(failRes.status).toBe(500);
    expect(String(failJson.error || "")).toMatch(/could not confirm agent activation/i);
    expect(recordAgencyStatusChangeMock).not.toHaveBeenCalled();

    // Case B: Primary DB verification succeeds (isAgent:true) -> 200 and records quota strictly AFTER verification
    verifiedIsAgent = true;
    regAlreadyAgent = false;
    callOrder.length = 0;
    const okRes = await POST(
      new NextRequest("http://localhost/api/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "register" }),
      })
    );
    const okJson = await okRes.json();
    expect(okRes.status).toBe(200);
    expect(okJson.success).toBe(true);
    expect(okJson.isAgent).toBe(true);
    expect(recordAgencyStatusChangeMock).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(["getAgentNetworkData", "recordAgencyStatusChange"]);

    // Case C: registerUserAsAgent reports alreadyAgent:true -> 200 without burning quota
    recordAgencyStatusChangeMock.mockClear();
    verifiedIsAgent = true;
    regAlreadyAgent = true;
    const alreadyRes = await POST(
      new NextRequest("http://localhost/api/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "register" }),
      })
    );
    const alreadyJson = await alreadyRes.json();
    expect(alreadyRes.status).toBe(200);
    expect(alreadyJson.alreadyAgent).toBe(true);
    expect(recordAgencyStatusChangeMock).not.toHaveBeenCalled();
  });

  it("13. Force opt-out checks users.update errors/exceptions without cache poisoning, verifies isAgent:false in primary DB, and only burns quota after verified opt-out", async () => {
    const email = "forceopt@paayh.com";
    const redisSetCalls: Array<[string, string]> = [];
    const redisZaddMock = vi.fn(async () => 1);
    const mockRedis = {
      status: "ready",
      get: vi.fn(async () => null),
      mget: vi.fn(async (keys: string[]) => keys.map(() => null)),
      set: vi.fn(async (k: string, v: string) => {
        redisSetCalls.push([k, v]);
        return "OK";
      }),
      del: vi.fn(async () => 1),
      srem: vi.fn(async () => 1),
      zremrangebyscore: vi.fn(async () => 0),
      zrangebyscore: vi.fn(async () => []),
      zadd: redisZaddMock,
      expire: vi.fn(async () => 1),
    };

    let usersUpdateMode: "error" | "throw" | "ok" = "error";
    let primaryDbIsAgent = true;

    const mockDb = {
      rpc: vi.fn(async (fn: string) => {
        if (fn === "remove_agent_followers_batch") {
          return { data: 0, error: null };
        }
        return { data: { credited: 0 }, error: null };
      }),
      from: vi.fn((table: string) => {
        if (table === "users") {
          return {
            select: vi.fn(() => {
              const chain: Record<string, unknown> = {
                eq: vi.fn(() => chain),
                in: vi.fn(async () => ({ data: [], error: null })),
                limit: vi.fn(async () => ({ data: [], error: null })),
                maybeSingle: vi.fn(async () => ({
                  data: {
                    id: "u-opt-1",
                    email,
                    username: "forceopt",
                    is_agent: primaryDbIsAgent,
                    agent_registered_at: primaryDbIsAgent ? "2026-10-01T00:00:00.000Z" : null,
                    referral_code: "PAOPT1234",
                    agent_banned_until: null,
                    agent_ban_reason: null,
                    mutual_count: 0,
                    mutuals: [],
                    agent_invites_count: 0,
                    agent_total_earned: 0,
                  },
                  error: null,
                })),
              };
              return chain;
            }),
            update: vi.fn((payload: Record<string, unknown>) => ({
              eq: vi.fn(async () => {
                if (usersUpdateMode === "throw") {
                  throw new Error("connection reset by peer");
                }
                if (usersUpdateMode === "error") {
                  return { data: null, error: { message: "deadlock detected" } };
                }
                if (typeof payload.is_agent === "boolean") {
                  primaryDbIsAgent = payload.is_agent;
                }
                return { data: null, error: null };
              }),
              in: vi.fn(async () => ({ data: null, error: null })),
            })),
          };
        }
        if (table === "referrals") {
          const chain: Record<string, unknown> = {
            select: vi.fn(() => chain),
            update: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            neq: vi.fn(() => chain),
            or: vi.fn(() => chain),
            order: vi.fn(() => chain),
            in: vi.fn(async () => ({ data: null, error: null })),
            limit: vi.fn(async () => ({ data: [], error: null })),
            maybeSingle: vi.fn(async () => ({
              data: { referrer_email: "upline@paayh.com", total_commission_earned: 5, created_at: "2026-01-01T00:00:00.000Z" },
              error: null,
            })),
          };
          return chain;
        }
        return {
          insert: vi.fn(async () => ({ error: null })),
          select: vi.fn(() => ({ eq: vi.fn(() => ({ maybeSingle: vi.fn(async () => ({ data: null, error: null })) })) })),
        };
      }),
    };

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 19, reset: 60 })),
      getTrustedClientIp: vi.fn(() => "127.0.0.1"),
    }));

    const cacheMod = await import("../agent/agentCache");
    cacheMod.memoryAgentFlags.set(email, { isAgent: true, registeredAt: "2026-10-01T00:00:00.000Z" });
    cacheMod.memoryReferralEdges.set(email, {
      referrerEmail: "upline@paayh.com",
      refereeEmail: email,
      commissionRate: 0.02,
      totalCommissionEarned: 5,
      optOutStatus: "none",
      optOutRequestedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    const { POST } = await import("../../app/api/agent/route");

    // Case A: users.update returns DB error -> 500, no cache poisoning, no quota burned
    usersUpdateMode = "error";
    primaryDbIsAgent = true;
    const errRes = await POST(
      new NextRequest("http://localhost/api/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "opt_out", optOutAction: "force" }),
      })
    );
    expect(errRes.status).toBe(500);
    expect(cacheMod.memoryAgentFlags.get(email)?.isAgent).toBe(true);
    expect(cacheMod.memoryReferralEdges.get(email)?.optOutStatus).toBe("none");
    expect(redisSetCalls.some(([k, v]) => k === `agent:status:${email}` && v.includes('"isAgent":false'))).toBe(false);
    expect(redisZaddMock).not.toHaveBeenCalled();

    // Case B: users.update throws exception -> 500, no cache poisoning, no quota burned
    usersUpdateMode = "throw";
    const throwRes = await POST(
      new NextRequest("http://localhost/api/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "opt_out", optOutAction: "force" }),
      })
    );
    expect(throwRes.status).toBe(500);
    expect(cacheMod.memoryAgentFlags.get(email)?.isAgent).toBe(true);
    expect(redisZaddMock).not.toHaveBeenCalled();

    // Case C: users.update succeeds, verified primary DB read shows isAgent:false -> 200 and records quota
    usersUpdateMode = "ok";
    primaryDbIsAgent = true;
    const okRes = await POST(
      new NextRequest("http://localhost/api/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "opt_out", optOutAction: "force" }),
      })
    );
    const okJson = await okRes.json();
    expect(okRes.status).toBe(200);
    expect(okJson.success).toBe(true);
    expect(okJson.isAgent).toBe(false);
    expect(cacheMod.memoryAgentFlags.get(email)?.isAgent).toBe(false);
    expect(cacheMod.memoryReferralEdges.get(email)?.optOutStatus).toBe("forced");
    expect(redisZaddMock).toHaveBeenCalledTimes(1);

    // Case D: handleAgentOptOut("force") succeeds, but primary DB verification still returns isAgent:true -> 500 without burning quota
    vi.resetModules();
    const recordQuotaSpy = vi.fn(async () => {});
    const callOrder: string[] = [];
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 19, reset: 60 })),
      getTrustedClientIp: vi.fn(() => "127.0.0.1"),
    }));
    vi.doMock("@/lib/agentSystem", () => ({
      checkIsUserAgent: vi.fn(),
      registerUserAsAgent: vi.fn(),
      bindUserToAgentByCode: vi.fn(),
      checkAgencyStatusChangeRateLimit: vi.fn(async () => ({ allowed: true })),
      handleAgentOptOut: vi.fn(async () => ({ success: true, message: "Opted out." })),
      getAgentNetworkData: vi.fn(async () => {
        callOrder.push("getAgentNetworkData");
        return {
          isAgent: true,
          agentRegisteredAt: "2026-10-01T00:00:00.000Z",
          referralCode: "PAOPT1234",
          totalAgentEarned: 0,
          invitesCount: 0,
          uplineAgentsCount: 0,
          mutualsCount: 0,
          pendingOptOutRequestsCount: 0,
          invites: [],
          uplineAgent: null,
          mutuals: [],
        };
      }),
      recordAgencyStatusChange: vi.fn(async () => {
        callOrder.push("recordAgencyStatusChange");
        await recordQuotaSpy();
      }),
    }));

    const { POST: PostMismatch } = await import("../../app/api/agent/route");
    const mismatchRes = await PostMismatch(
      new NextRequest("http://localhost/api/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "opt_out", optOutAction: "force" }),
      })
    );
    const mismatchJson = await mismatchRes.json();
    expect(mismatchRes.status).toBe(500);
    expect(String(mismatchJson.error || "")).toMatch(/could not confirm opt-out/i);
    expect(recordQuotaSpy).not.toHaveBeenCalled();
    expect(callOrder).toEqual(["getAgentNetworkData"]);
  });

  it("14. Web useDashboardSync keeps user.is_agent & user.referral_code synced via paayh:agent_network_loaded and useAgentNetwork rejects false-positive force opt-out", async () => {
    const email = "syncweb@paayh.com";
    let latestUser: Record<string, unknown> = {
      id: "u-sync-1",
      email,
      username: "syncweb",
      is_agent: false,
      referral_code: "INITIAL01",
      monetized: false,
      monetization_clicks: 0,
      balance: 0,
      withdrawal: 0,
      mutual_count: 0,
    };
    let stateIdx = 0;
    const cleanups: Array<() => void> = [];

    vi.doMock("react", () => ({
      useState: (init: unknown) => {
        const idx = stateIdx++;
        let val = typeof init === "function" ? (init as () => unknown)() : init;
        return [
          val,
          (next: unknown) => {
            val = typeof next === "function" ? (next as (prev: unknown) => unknown)(val) : next;
            if (idx === 0) latestUser = val as Record<string, unknown>;
          },
        ];
      },
      useEffect: (fn: () => void | (() => void)) => {
        const c = fn();
        if (typeof c === "function") cleanups.push(c);
      },
      useCallback: (fn: unknown) => fn,
      useRef: (init: unknown) => ({ current: init }),
    }));
    vi.doMock("@/lib/utils/db", () => ({
      default: {
        channel: () => {
          const ch = {
            on: () => ch,
            subscribe: () => ch,
          };
          return ch;
        },
        removeChannel: () => {},
      },
    }));
    vi.doMock("@/lib/hooks/useBookmarks", () => ({
      getNextBookmarkPollDelayMs: () => 0,
      refreshBookmarkSummaryShared: vi.fn(async () => {}),
      useBookmarkSummary: () => ({ unreadCount: 0, totalBookmarks: 0 }),
    }));

    const listeners = new Map<string, Set<(e: Event) => void>>();
    vi.stubGlobal("window", {
      addEventListener: (ev: string, fn: (e: Event) => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: (e: Event) => void) => {
        listeners.get(ev)?.delete(fn);
      },
      dispatchEvent: (e: Event) => {
        listeners.get(e.type)?.forEach((fn) => fn(e));
        return true;
      },
    });
    vi.stubGlobal("document", {
      visibilityState: "hidden",
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    });
    vi.stubGlobal("sessionStorage", {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } }))
    );

    const { useDashboardSync } = await import("../../components/DashboardClient/useDashboardSync");
    useDashboardSync(latestUser as never, email);

    // 1) Agent activation updates both is_agent and referral_code immediately
    window.dispatchEvent(
      new CustomEvent("paayh:agent_network_loaded", {
        detail: { isAgent: true, referralCode: "PANEW99999" },
      })
    );
    expect(latestUser.is_agent).toBe(true);
    expect(latestUser.referral_code).toBe("PANEW99999");

    // 2) Opt-out updates is_agent to false while preserving existing referral_code when payload referralCode is empty
    window.dispatchEvent(
      new CustomEvent("paayh:agent_network_loaded", {
        detail: { isAgent: false, referralCode: "" },
      })
    );
    expect(latestUser.is_agent).toBe(false);
    expect(latestUser.referral_code).toBe("PANEW99999");

    // 3) Malformed event without boolean isAgent is ignored
    window.dispatchEvent(
      new CustomEvent("paayh:agent_network_loaded", {
        detail: { referralCode: "SHOULD_IGNORE" },
      })
    );
    expect(latestUser.is_agent).toBe(false);
    expect(latestUser.referral_code).toBe("PANEW99999");

    for (const fn of cleanups) fn();
    expect(listeners.get("paayh:agent_network_loaded")?.size || 0).toBe(0);

    // 4) Web useAgentNetwork rejects false-positive 200 { success:true, isAgent:true } on force opt-out
    vi.resetModules();
    const hookState: { data: Record<string, unknown> | null; feedback: string | null } = {
      data: null,
      feedback: null,
    };
    let hookStateIdx = 0;
    const hookCleanups: Array<() => void> = [];
    vi.doMock("react", () => ({
      useState: (init: unknown) => {
        const idx = hookStateIdx++;
        let val = typeof init === "function" ? (init as () => unknown)() : init;
        return [
          val,
          (next: unknown) => {
            val = typeof next === "function" ? (next as (prev: unknown) => unknown)(val) : next;
            if (idx === 0) hookState.data = val as Record<string, unknown>;
            if (idx === 5) hookState.feedback = val as string | null;
          },
        ];
      },
      useEffect: (fn: () => void | (() => void)) => {
        const c = fn();
        if (typeof c === "function") hookCleanups.push(c);
      },
      useCallback: (fn: unknown) => fn,
      useRef: (init: unknown) => ({ current: init }),
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          return new Response(
            JSON.stringify({
              success: true,
              isAgent: true,
              referralCode: "PANEW99999",
              invites: [],
              invitesCount: 0,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            isAgent: true,
            referralCode: "PANEW99999",
            invites: [],
            invitesCount: 0,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      })
    );

    const hookMod = await import("../../components/AgentSystem/useAgentNetwork");
    hookMod.clearAgentNetworkCache();
    const hook = hookMod.useAgentNetwork(email);
    await hook.triggerOptOutAction("force");
    expect(String(hookState.feedback || "")).toMatch(/could not confirm opt-out/i);
    expect(hookState.data?.isAgent).toBe(true);

    for (const fn of hookCleanups) fn();
    hookMod.clearAgentNetworkCache();
  });
});

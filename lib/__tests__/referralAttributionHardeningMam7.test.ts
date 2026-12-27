import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { NextRequest } from "next/server";

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function makeHookTestEnv(initialRef: string | null, protocol = "https:") {
  let latestData: any = null;
  let stateIdx = 0;
  const cleanups: Array<() => void> = [];
  const store = new Map<string, string>();
  if (initialRef !== null) store.set("paayh_ref_code", initialRef);
  const cookiesWritten: string[] = [];

  vi.doMock("react", () => ({
    useState: (init: any) => {
      const idx = stateIdx++;
      let val = typeof init === "function" ? init() : init;
      return [
        val,
        (next: any) => {
          val = typeof next === "function" ? next(val) : next;
          if (idx === 0) latestData = val;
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
    location: { protocol },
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

  const localStorageMock = {
    getItem: vi.fn((k: string) => store.get(k) ?? null),
    setItem: vi.fn((k: string, v: string) => {
      store.set(k, v);
    }),
    removeItem: vi.fn((k: string) => {
      store.delete(k);
    }),
  };
  vi.stubGlobal("localStorage", localStorageMock);

  const docMock: any = {};
  Object.defineProperty(docMock, "cookie", {
    get: () => cookiesWritten[cookiesWritten.length - 1] || "",
    set: (val: string) => {
      cookiesWritten.push(val);
    },
  });
  vi.stubGlobal("document", docMock);

  return {
    getLatestData: () => latestData,
    store,
    localStorageMock,
    cookiesWritten,
    cleanup: () => cleanups.forEach((fn) => fn()),
  };
}

describe("MAM #7 (P1 #3): Referral attribution, agentBinding & referralEngine hardening", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("@/lib/referralEngine");
    vi.doUnmock("@/lib/agentSystem");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/utils/cache");
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/edgeRateLimit");
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("ModalLanding sanitizes ref param and sets Secure flag on HTTPS with SameSite=Lax", () => {
    const src = readRepoFile("components/ModalLanding/page.tsx");
    expect(src).toContain("/^[a-zA-Z0-9_.@-]{1,64}$/.test(refParam)");
    expect(src).toContain('window.location?.protocol === "https:" ? "; Secure" : ""');
    expect(src).toContain("SameSite=Lax${secureFlag}");
    expect(src).toContain('localStorage.removeItem("paayh_ref_code")');
  });

  it("Edge profileUpdate aligns referral upsert to pending/0 with reverse, active, opt-out reset & error guards", () => {
    const src = readRepoFile("supabase/functions/user-action/profileUpdate.ts");
    expect(src).not.toContain('status: "active"');
    expect(src).toContain('status: "pending"');
    expect(src).toContain("interactions_count: 0");
    expect(src).toContain("device_hash: refDeviceHash");
    expect(src).toContain("is_opted_out: false");
    expect(src).toContain('opt_out_status: "none"');
    expect(src).toContain("opt_out_requested_by: null");
    expect(src).toContain("opt_out_requested_at: null");
    expect(src).toContain("reverseEdge");
    expect(src).toContain("reverseErr");
    expect(src).toContain("existingEdgeErr");
    expect(src).toContain("hasActiveEdge");
    expect(src).toContain("if (!refUpsertErr)");
  });

  it("useAgentNetwork binds via POST /api/agent { action: 'bind', referralCode } (never GET ?bindRef=) and clears storage on 200 OK", async () => {
    const env = makeHookTestEnv("PAAGENT123", "https:");
    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(
          JSON.stringify({
            success: true,
            isAgent: false,
            referralCode: "PAMINE99",
            invites: [],
            invitesCount: 0,
            uplineAgent: { username: "agent", referralCode: "PAAGENT123" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ success: true, invites: [], invitesCount: 0 }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const hookMod = await import("../../components/AgentSystem/useAgentNetwork");
    hookMod.clearAgentNetworkCache();
    const hook = hookMod.useAgentNetwork("newuser@paayh.com");
    await hook.refreshNetwork(true);

    expect(fetchSpy).toHaveBeenCalled();
    for (const [url] of fetchSpy.mock.calls) {
      expect(String(url)).not.toContain("bindRef");
    }
    const postCall = fetchSpy.mock.calls.find(([, init]) => init?.method === "POST");
    expect(postCall).toBeDefined();
    expect(postCall![0]).toBe("/api/agent");
    expect(JSON.parse(String(postCall![1]?.body))).toEqual({
      action: "bind",
      referralCode: "PAAGENT123",
    });
    expect(env.store.has("paayh_ref_code")).toBe(false);
    expect(env.cookiesWritten.some((c) => c.includes("paayh_ref_code=;") && c.includes("max-age=0") && c.includes("Secure"))).toBe(true);
    env.cleanup();
  });

  it("useAgentNetwork clears localStorage on terminal 400 rejection and then fetches GET /api/agent without bindRef", async () => {
    const env = makeHookTestEnv("BADCODE99");
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method || "GET";
        calls.push({ url: String(url), method });
        if (method === "POST") {
          return new Response(JSON.stringify({ error: "Invalid referral code." }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ success: true, isAgent: false, invites: [], invitesCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      })
    );

    const hookMod = await import("../../components/AgentSystem/useAgentNetwork");
    hookMod.clearAgentNetworkCache();
    const hook = hookMod.useAgentNetwork("u@paayh.com");
    await hook.refreshNetwork(true);

    expect(calls.some((c) => c.method === "POST" && c.url === "/api/agent")).toBe(true);
    expect(calls.some((c) => c.method === "GET" && c.url.startsWith("/api/agent") && !c.url.includes("bindRef"))).toBe(true);
    expect(env.store.has("paayh_ref_code")).toBe(false);
    env.cleanup();
  });

  it.each([
    ["503 Service Unavailable", () => new Response(JSON.stringify({ error: "Temporary outage", retryable: true }), { status: 503 })],
    ["429 Too Many Requests", () => new Response(JSON.stringify({ error: "Slow down" }), { status: 429 })],
    ["401 Unauthorized", () => new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 })],
    ["400 retryable:true", () => new Response(JSON.stringify({ error: "Try again", retryable: true }), { status: 400 })],
    ["403 Forbidden (WAF/CSRF)", () => new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 })],
    ["404 Not Found (deploy skew)", () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 })],
    ["Network failure", () => Promise.reject(new Error("ECONNRESET"))],
  ])("useAgentNetwork preserves paayh_ref_code on transient failure (%s)", async (_label, makeResp) => {
    const env = makeHookTestEnv("PAKEEPME");
    vi.stubGlobal("fetch", vi.fn(async () => makeResp()));

    const hookMod = await import("../../components/AgentSystem/useAgentNetwork");
    hookMod.clearAgentNetworkCache();
    const hook = hookMod.useAgentNetwork("u@paayh.com");
    await hook.refreshNetwork(true);

    expect(env.store.get("paayh_ref_code")).toBe("PAKEEPME");
    expect(env.localStorageMock.removeItem).not.toHaveBeenCalledWith("paayh_ref_code");
    expect(env.cookiesWritten).toHaveLength(0);
    env.cleanup();
  });

  it("useAgentNetwork clears malformed ref codes without hitting POST /api/agent", async () => {
    const env = makeHookTestEnv("bad;code=1\r\n");
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ success: true, invites: [], invitesCount: 0 }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchSpy);

    const hookMod = await import("../../components/AgentSystem/useAgentNetwork");
    hookMod.clearAgentNetworkCache();
    const hook = hookMod.useAgentNetwork("u@paayh.com");
    await hook.refreshNetwork(true);

    expect(fetchSpy.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    expect(env.store.has("paayh_ref_code")).toBe(false);
    env.cleanup();
  });

  it("agentBinding inserts pending / 0 interactions / qualified_at null and NEVER fabricates sha256(email) deviceHash", async () => {
    const upserts: any[] = [];
    const notifications: any[] = [];

    const makeChain = (table: string) => {
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        in: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => {
          if (table === "users") {
            return { data: { email: "referrer@paayh.com", is_agent: true, username: "newbie" }, error: null };
          }
          return { data: null, error: null };
        }),
        upsert: vi.fn(async (payload: any) => {
          upserts.push(payload);
          return { error: null };
        }),
        update: vi.fn(() => chain),
        insert: vi.fn(async (payload: any) => {
          if (table === "notifications") notifications.push(payload);
          return { error: null };
        }),
      };
      return chain;
    };

    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn().mockResolvedValue(null),
        set: vi.fn().mockResolvedValue("OK"),
        del: vi.fn().mockResolvedValue(1),
        incr: vi.fn().mockResolvedValue(1),
        sadd: vi.fn().mockResolvedValue(1),
        expire: vi.fn().mockResolvedValue(1),
        smembers: vi.fn().mockResolvedValue([]),
        eval: vi.fn().mockResolvedValue([1, 86400]),
      },
      isRedisReady: vi.fn().mockReturnValue(true),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn((t: string) => makeChain(t)) },
    }));

    const { bindUserToAgentByCode } = await import("../agent/agentBinding");
    const refereeEmail = "newbie@paayh.com";
    const fakeEmailHash = `web_${crypto.createHash("sha256").update(refereeEmail).digest("hex").slice(0, 20)}`;

    const res = await bindUserToAgentByCode({
      refereeEmail,
      referralCode: "PAREF123",
      ipAddress: "203.0.113.10",
    });

    expect(res.success).toBe(true);
    expect(upserts).toHaveLength(1);
    expect(upserts[0].status).toBe("pending");
    expect(upserts[0].interactions_count).toBe(0);
    expect(upserts[0].qualified_at).toBeNull();
    expect(upserts[0].device_hash).toBeNull();
    expect(upserts[0].device_hash).not.toBe(fakeEmailHash);
    expect(notifications).toHaveLength(1);
  });

  it("agentBinding rejects duplicate device_hash with 409, handles 23505, returns 503 on transient DB error without leaking raw text, and avoids notification spam", async () => {
    let dupRow: any = { referee_email: "other@paayh.com" };
    let upsertError: any = null;
    let existingNotif: any = null;
    const notifications: any[] = [];
    const userUpdates: any[] = [];

    const makeChain = (table: string) => {
      const filters: Record<string, any> = {};
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn((k: string, v: any) => {
          filters[k] = v;
          return chain;
        }),
        in: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => {
          if (table === "users") {
            return { data: { email: "referrer@paayh.com", is_agent: false, username: "alice" }, error: null };
          }
          if (table === "referrals" && "device_hash" in filters) {
            return { data: dupRow, error: null };
          }
          if (table === "notifications") {
            return { data: existingNotif, error: null };
          }
          return { data: null, error: null };
        }),
        upsert: vi.fn(async () => ({ error: upsertError })),
        update: vi.fn((p: any) => {
          if (table === "users") userUpdates.push(p);
          return chain;
        }),
        insert: vi.fn(async (p: any) => {
          if (table === "notifications") notifications.push(p);
          return { error: null };
        }),
      };
      return chain;
    };

    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(), set: vi.fn().mockResolvedValue("OK"), del: vi.fn(), sadd: vi.fn(), expire: vi.fn(), smembers: vi.fn().mockResolvedValue([]) },
      isRedisReady: vi.fn().mockReturnValue(false),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn((t: string) => makeChain(t)) },
    }));

    const { bindUserToAgentByCode } = await import("../agent/agentBinding");

    // 1) Duplicate device owned by another account -> 409
    const dupRes = await bindUserToAgentByCode({
      refereeEmail: "alice@paayh.com",
      referralCode: "PAREF123",
      deviceHash: "real_dev_hash_abc",
    });
    expect(dupRes.success).toBe(false);
    expect(dupRes.statusCode).toBe(409);
    expect(userUpdates).toHaveLength(0);
    expect(notifications).toHaveLength(0);

    // 2) Non-schema DB error on upsert -> 503 retryable, NO raw error leak
    dupRow = null;
    upsertError = { code: "57014", message: "ERROR: canceling statement due to secret internal timeout" };
    const dbErrRes = await bindUserToAgentByCode({
      refereeEmail: "alice@paayh.com",
      referralCode: "PAREF123",
      deviceHash: "real_dev_hash_abc",
    });
    expect(dbErrRes.success).toBe(false);
    expect(dbErrRes.statusCode).toBe(503);
    expect(dbErrRes.retryable).toBe(true);
    expect(dbErrRes.error).not.toContain("secret internal timeout");
    expect(userUpdates).toHaveLength(0);

    // 3) 23505 race conflict -> 409 non-retryable
    upsertError = { code: "23505", message: "duplicate key value violates unique constraint idx_referrals_device_hash" };
    const conflictRes = await bindUserToAgentByCode({
      refereeEmail: "alice@paayh.com",
      referralCode: "PAREF123",
      deviceHash: "real_dev_hash_abc",
    });
    expect(conflictRes.success).toBe(false);
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.retryable).toBeUndefined();
    expect(conflictRes.error).not.toContain("idx_referrals_device_hash");

    // 4) Existing notification row -> does not insert duplicate notification
    upsertError = null;
    existingNotif = { id: "notif-1" };
    const okRes = await bindUserToAgentByCode({
      refereeEmail: "alice@paayh.com",
      referralCode: "PAREF123",
      deviceHash: "real_dev_hash_abc",
    });
    expect(okRes.success).toBe(true);
    expect(notifications).toHaveLength(0);
  });

  it("POST /api/agent passes real hashed x-device-id (never email), returns 503 and keeps cookie on retryable failure, clears cookie on 400", async () => {
    const bindSpy = vi.fn();
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("user@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      getTrustedClientIp: vi.fn().mockReturnValue("203.0.113.5"),
    }));
    vi.doMock("@/lib/agentSystem", () => ({
      getAgentNetworkData: vi.fn().mockResolvedValue({ invites: [], uplineAgent: null }),
      registerUserAsAgent: vi.fn(),
      bindUserToAgentByCode: bindSpy,
      handleAgentOptOut: vi.fn(),
      checkIsUserAgent: vi.fn(),
      checkAgencyStatusChangeRateLimit: vi.fn(),
      recordAgencyStatusChange: vi.fn(),
    }));

    const { POST } = await import("../../app/api/agent/route");
    const { hashDeviceId } = await import("../security/deviceSessions");

    bindSpy.mockResolvedValueOnce({
      success: false,
      statusCode: 503,
      retryable: true,
      error: "Something went wrong, please try again.",
    });
    const req503 = new NextRequest("https://paayh.com/api/agent", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-device-id": "device_1234567890_abcdef",
        cookie: "paayh_ref_code=PA12345",
      },
      body: JSON.stringify({ action: "bind", referralCode: "PA12345" }),
    });
    const res503 = await POST(req503);
    expect(res503.status).toBe(503);
    expect(await res503.json()).toMatchObject({ retryable: true });
    expect(bindSpy).toHaveBeenCalledWith({
      refereeEmail: "user@paayh.com",
      referralCode: "PA12345",
      ipAddress: "203.0.113.5",
      deviceHash: hashDeviceId("device_1234567890_abcdef"),
    });
    expect(res503.headers.get("set-cookie") || "").not.toContain("paayh_ref_code=;");

    bindSpy.mockResolvedValueOnce({
      success: false,
      statusCode: 400,
      error: "Invalid referral code.",
    });
    const req400 = new NextRequest("https://paayh.com/api/agent", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "paayh_ref_code=INVALID",
      },
      body: JSON.stringify({ action: "bind", referralCode: "INVALID" }),
    });
    const res400 = await POST(req400);
    expect(res400.status).toBe(400);
    expect(bindSpy.mock.calls[1][0].deviceHash).toBeNull();
    expect(res400.headers.get("set-cookie") || "").toContain("paayh_ref_code=;");
  });

  it("ipv6Subnet64 & getIpSubnetPrefix normalize IPv6 /64 and IPv4-mapped IPv6 /24 cleanly", async () => {
    const { ipv6Subnet64, getIpSubnetPrefix } = await import("../security/clientIp");
    expect(ipv6Subnet64("2001:db8::1")).toBe("2001:0db8:0000:0000::/64");
    expect(ipv6Subnet64("2001:0db8:0:0:aaaa:bbbb:cccc:dddd")).toBe("2001:0db8:0000:0000::/64");
    expect(ipv6Subnet64("2001:DB8:1:2::")).toBe("2001:0db8:0001:0002::/64");
    expect(ipv6Subnet64("2001:db8:0:1::1")).toBe("2001:0db8:0000:0001::/64");
    expect(ipv6Subnet64("::1")).toBe("0000:0000:0000:0000::/64");
    expect(ipv6Subnet64("203.0.113.5")).toBeNull();
    expect(getIpSubnetPrefix("::ffff:203.0.113.42")).toBe("203.0.113.0/24");
    expect(getIpSubnetPrefix("203.0.113.99")).toBe("203.0.113.0/24");
    expect(getIpSubnetPrefix("")).toBeNull();
  });

  it("referralEngine buckets two IPv6 addresses in the same /64 identically, fails closed on Redis error, and never leaks raw DB errors", async () => {
    const redisKeys: string[] = [];
    let redisFail = false;
    let insertErr: any = null;
    let refErr: any = null;

    vi.doMock("@/lib/redis", () => ({
      default: {
        incr: vi.fn(async (key: string) => {
          if (redisFail) throw new Error("Redis ECONNREFUSED internal-host:6379");
          redisKeys.push(key);
          return redisKeys.filter((k) => k === key).length;
        }),
        expire: vi.fn().mockResolvedValue(1),
      },
      isRedisReady: vi.fn().mockReturnValue(true),
    }));

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            is: vi.fn(() => Promise.resolve({ error: null })),
            update: vi.fn(() => chain),
            maybeSingle: vi.fn(async () => {
              if (table === "referrals") return { data: null, error: null };
              if (refErr) return { data: null, error: refErr };
              return { data: { email: "referrer@paayh.com", id: "u-ref" }, error: null };
            }),
            insert: vi.fn(async () => ({
              error: table === "referrals" ? insertErr : null,
            })),
          };
          return chain;
        }),
      },
    }));

    const {
      checkIpSubnetRateLimit,
      buildReferralIpRateLimitKey,
      registerReferralInvite,
    } = await import("../referralEngine");

    // 1) Same /64 prefix -> exact same Redis key
    const k1 = buildReferralIpRateLimitKey("2001:db8:abcd:0001::1");
    const k2 = buildReferralIpRateLimitKey("2001:0db8:abcd:1:9999:8888:7777:6666");
    const kOther = buildReferralIpRateLimitKey("2001:db8:abcd:0002::1");
    expect(k1).toBe(k2);
    expect(k1).not.toBe(kOther);

    const r1 = await checkIpSubnetRateLimit("2001:db8:abcd:0001::1");
    const r2 = await checkIpSubnetRateLimit("2001:0db8:abcd:1:dead:beef:cafe:1234");
    expect(r1).toMatchObject({ allowed: true, currentCount: 1 });
    expect(r2).toMatchObject({ allowed: true, currentCount: 2 });

    // 2) Redis outage -> FAIL CLOSED
    redisFail = true;
    const failCheck = await checkIpSubnetRateLimit("2001:db8:abcd:0001::5");
    expect(failCheck.allowed).toBe(false);
    expect(failCheck.unavailable).toBe(true);

    const failRegister = await registerReferralInvite({
      referrerCode: "PAREF123",
      refereeEmail: "bob@paayh.com",
      deviceHash: "dev_bob_1",
      ipAddress: "2001:db8:abcd:0001::5",
    });
    expect(failRegister.success).toBe(false);
    expect(failRegister.unavailable).toBe(true);
    expect(failRegister.statusCode).toBe(503);
    expect(failRegister.error).not.toContain("internal-host:6379");

    // 3) Raw DB error on insert -> sanitized message (no Postgres internals leaked)
    redisFail = false;
    insertErr = { code: "42P01", message: 'relation "public.secret_referrals" does not exist' };
    const dbFail = await registerReferralInvite({
      referrerCode: "PAREF123",
      refereeEmail: "bob@paayh.com",
      deviceHash: "dev_bob_2",
      ipAddress: "203.0.113.10",
    });
    expect(dbFail.success).toBe(false);
    expect(dbFail.statusCode).toBe(500);
    expect(dbFail.error).not.toContain("secret_referrals");

    // 4) Raw DB error on lookup -> sanitized 500
    insertErr = null;
    refErr = { code: "XX000", message: "FATAL: db password xyz expired" };
    const lookupFail = await registerReferralInvite({
      referrerCode: "PAREF123",
      refereeEmail: "bob@paayh.com",
      deviceHash: "dev_bob_3",
      ipAddress: "203.0.113.11",
    });
    expect(lookupFail.success).toBe(false);
    expect(lookupFail.statusCode).toBe(500);
    expect(lookupFail.error).not.toContain("password xyz");
  });

  it("POST /api/referrals/register returns 503 when rate limiter is unavailable", async () => {
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      getTrustedClientIp: vi.fn().mockReturnValue("2001:db8::1"),
    }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("bob@paayh.com"),
    }));
    vi.doMock("@/lib/referralEngine", () => ({
      registerReferralInvite: vi.fn().mockResolvedValue({
        success: false,
        unavailable: true,
        statusCode: 503,
        error: "Referral service is temporarily unavailable. Please try again shortly.",
      }),
    }));

    const { POST } = await import("../../app/api/referrals/register/route");
    const req = new NextRequest("https://paayh.com/api/referrals/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        referrerCode: "PAREF123",
        refereeEmail: "bob@paayh.com",
        deviceHash: "dev_bob_hash",
      }),
    });
    const res = await POST(req);
    expect(res.status).toBe(503);
  });

  it("useAgentNetwork degrades gracefully when localStorage.getItem throws SecurityError", async () => {
    const env = makeHookTestEnv("PA123");
    env.localStorageMock.getItem.mockImplementation(() => {
      throw new Error("SecurityError: storage disabled");
    });
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ success: true, invites: [], invitesCount: 0 }), { status: 200 })
    );
    vi.stubGlobal("fetch", fetchSpy);

    const hookMod = await import("../../components/AgentSystem/useAgentNetwork");
    hookMod.clearAgentNetworkCache();
    const hook = hookMod.useAgentNetwork("u@paayh.com");
    await expect(hook.refreshNetwork(true)).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledWith("/api/agent?fresh=1", { cache: "no-store" });
    env.cleanup();
  });

  it("checkIpSubnetRateLimit fails closed when Redis safe proxy returns 0 (offline/quota fallback) and registerReferralInvite validates types", async () => {
    let redisReady = false;
    let incrReturn = 0;

    vi.doMock("@/lib/redis", () => ({
      default: {
        incr: vi.fn(async () => incrReturn),
        expire: vi.fn().mockResolvedValue(1),
      },
      isRedisReady: vi.fn(() => redisReady),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn() },
    }));

    const { checkIpSubnetRateLimit, registerReferralInvite } = await import("../referralEngine");

    // 1) Redis not ready (safe proxy would return 0 without throwing) -> FAIL CLOSED
    redisReady = false;
    incrReturn = 0;
    const offlineRes = await checkIpSubnetRateLimit("2001:db8::1");
    expect(offlineRes.allowed).toBe(false);
    expect(offlineRes.unavailable).toBe(true);

    // 2) Mid-flight disconnect / quota limit: isRedisReady() was true, incr returns 0 sentinel -> FAIL CLOSED
    redisReady = true;
    incrReturn = 0;
    const midFlightRes = await checkIpSubnetRateLimit("2001:db8::2");
    expect(midFlightRes.allowed).toBe(false);
    expect(midFlightRes.unavailable).toBe(true);

    // 3) Invalid/non-string/malformed referrerCode -> 400 (never 500 TypeError or DB query)
    const badTypeRes = await registerReferralInvite({
      referrerCode: {} as any,
      refereeEmail: "bob@paayh.com",
      deviceHash: "dev_1",
      ipAddress: "203.0.113.10",
    });
    expect(badTypeRes.success).toBe(false);
    expect(badTypeRes.statusCode).toBe(400);

    incrReturn = 1;
    const badFmtRes = await registerReferralInvite({
      referrerCode: "BAD;CODE\nDROP",
      refereeEmail: "bob@paayh.com",
      deviceHash: "dev_1",
      ipAddress: "203.0.113.10",
    });
    expect(badFmtRes.success).toBe(false);
    expect(badFmtRes.statusCode).toBe(400);
  });

  it("agentBinding preserves opted-out rows with 409 (never resets to pending) and skips notification insert on dedupe select error", async () => {
    const upserts: any[] = [];
    const notifications: any[] = [];
    let existingEdge: any = {
      id: "r1",
      referrer_email: "referrer@paayh.com",
      status: "opted_out",
      opt_out_status: "accepted",
      is_opted_out: true,
      total_commission_earned: 425.5,
    };
    let notifSelectErr: any = { code: "57014", message: "timeout" };

    const makeChain = (table: string) => {
      const filters: Record<string, any> = {};
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn((k: string, v: any) => {
          filters[k] = v;
          return chain;
        }),
        limit: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => {
          if (table === "users") {
            return { data: { email: "referrer@paayh.com", is_agent: true, username: "alice" }, error: null };
          }
          if (table === "referrals" && "referee_email" in filters && !("referrer_email" in filters)) {
            return { data: existingEdge, error: null };
          }
          if (table === "notifications") {
            return { data: null, error: notifSelectErr };
          }
          return { data: null, error: null };
        }),
        upsert: vi.fn(async (p: any) => {
          upserts.push(p);
          return { error: null };
        }),
        update: vi.fn(() => chain),
        insert: vi.fn(async (p: any) => {
          if (table === "notifications") notifications.push(p);
          return { error: null };
        }),
      };
      return chain;
    };

    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(), set: vi.fn().mockResolvedValue("OK"), del: vi.fn(), sadd: vi.fn(), expire: vi.fn(), smembers: vi.fn().mockResolvedValue([]) },
      isRedisReady: vi.fn().mockReturnValue(false),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn((t: string) => makeChain(t)) },
    }));

    const { bindUserToAgentByCode } = await import("../agent/agentBinding");

    // 1) Re-bind attempt to same referrer after opt-out: preserved & rejected with 409 (never reset to pending)
    const sameRes = await bindUserToAgentByCode({
      refereeEmail: "alice@paayh.com",
      referralCode: "PAREF123",
    });
    expect(sameRes.success).toBe(false);
    expect(sameRes.statusCode).toBe(409);
    expect(upserts).toHaveLength(0);
    expect(notifications).toHaveLength(0);

    // 2) Re-bind attempt to different referrer after opt-out: preserved & rejected with 409
    existingEdge = {
      ...existingEdge,
      referrer_email: "oldagent@paayh.com",
      total_commission_earned: 900,
    };
    const diffRes = await bindUserToAgentByCode({
      refereeEmail: "alice@paayh.com",
      referralCode: "PAREF123",
    });
    expect(diffRes.success).toBe(false);
    expect(diffRes.statusCode).toBe(409);
    expect(upserts).toHaveLength(0);
    expect(notifications).toHaveLength(0);

    // 3) Fresh bind (no existing edge): skips notification on dedupe select error, inserts when no error
    existingEdge = null;
    await bindUserToAgentByCode({
      refereeEmail: "alice@paayh.com",
      referralCode: "PAREF123",
    });
    expect(upserts).toHaveLength(1);
    expect(upserts[0].status).toBe("pending");
    expect(notifications).toHaveLength(0);

    notifSelectErr = null;
    await bindUserToAgentByCode({
      refereeEmail: "alice@paayh.com",
      referralCode: "PAREF123",
    });
    expect(notifications).toHaveLength(1);
  });

  it("POST /api/referrals/register returns 400 on invalid JSON or non-string fields", async () => {
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      getTrustedClientIp: vi.fn().mockReturnValue("203.0.113.1"),
    }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("bob@paayh.com"),
    }));
    vi.doMock("@/lib/referralEngine", () => ({
      registerReferralInvite: vi.fn(),
    }));

    const { POST } = await import("../../app/api/referrals/register/route");
    const badJsonReq = new NextRequest("https://paayh.com/api/referrals/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });
    expect((await POST(badJsonReq)).status).toBe(400);

    const badTypeReq = new NextRequest("https://paayh.com/api/referrals/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        referrerCode: 12345,
        refereeEmail: "bob@paayh.com",
        deviceHash: ["arr"],
      }),
    });
    expect((await POST(badTypeReq)).status).toBe(400);
  });
});

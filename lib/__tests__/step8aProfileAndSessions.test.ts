import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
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
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    ...(mocks.env || {}),
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, {
    env: { get: (k: string) => envMap[k] },
  });
  return mod.exports;
}

describe("Step 8A: Profile, Deactivate UI, Sign Out & Sessions", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("Edge profileUpdate.ts fixes Boolean('no'), preserves lastUpdated on non-demographic edits, checks US/UK/NG geo, returns 404 on missing curUser, invalidates shared Redis caches, and hardens referral binding", async () => {
    const upstashCalls: Array<Array<Array<string | number>>> = [];
    const updatePayloads: Array<{ table: string; data: Record<string, unknown> }> = [];
    const orFilters: Array<{ table: string; expr: string }> = [];
    const upsertCalls: Array<{ table: string; data: Record<string, unknown> }> = [];

    let existingUserRow: Record<string, unknown> | null = {
      id: "u1",
      email: "alice@paayh.com",
      username: "old_alice",
      country: "Nigeria",
      state: "Lagos",
      location: "Ikeja",
      gender: "female",
      employment: "employed",
      industry: ["Tech"],
      interest: ["Design"],
      behavior: [],
      lifestyle: [],
      personality: [],
      intl_travel: false,
      local_travel: false,
      bio: "Old bio",
      business_name: "Old Biz",
      has_updated_profile: true,
      lastUpdated: "2026-12-20T00:00:00.000Z", // 7 days ago (within 15d and 30d cooldowns)
    };
    let addsRows: Array<Record<string, unknown>> = [];
    let addsErr: Record<string, unknown> | null = null;
    let referrerRow: Record<string, unknown> | null = {
      email: "banned@paayh.com",
      referral_code: "BAN123",
      username: "banned_agent",
      agent_banned_until: new Date(Date.now() + 86_400_000).toISOString(),
      ad_account_status: "active",
    };

    const makeSb = () => ({
      from: vi.fn((table: string) => {
        if (table === "adds" || table === "news") {
          const chain: Record<string, unknown> = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            is: vi.fn(() => chain),
            or: vi.fn((expr: string) => {
              orFilters.push({ table, expr });
              return chain;
            }),
            limit: vi.fn(async () => ({
              data: table === "adds" ? addsRows : [],
              error: table === "adds" ? addsErr : null,
            })),
          };
          return chain;
        }
        if (table === "referrals") {
          const chain: Record<string, unknown> = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            upsert: vi.fn(async (data: Record<string, unknown>) => {
              upsertCalls.push({ table, data });
              return { error: null };
            }),
          };
          return chain;
        }
        if (table === "notifications") {
          return {
            select: vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn(() => ({ limit: vi.fn(() => ({ maybeSingle: vi.fn(async () => ({ data: null })) })) })) })) })),
            insert: vi.fn(async () => ({ error: null })),
          };
        }
        // users
        const state = { isUpdate: false, eqCol: "", eqVal: "" };
        const chain: Record<string, unknown> = {
          select: vi.fn(() => chain),
          eq: vi.fn((col: string, val: string) => {
            state.eqCol = col;
            state.eqVal = val;
            return chain;
          }),
          in: vi.fn(() => chain),
          neq: vi.fn(() => chain),
          limit: vi.fn(() => chain),
          update: vi.fn((data: Record<string, unknown>) => {
            state.isUpdate = true;
            updatePayloads.push({ table, data });
            return chain;
          }),
          maybeSingle: vi.fn(async () => {
            if (state.isUpdate) {
              return { data: { ...(existingUserRow || {}), ...updatePayloads[updatePayloads.length - 1]?.data }, error: null };
            }
            if (state.eqCol === "referral_code") {
              return { data: referrerRow, error: null };
            }
            if (state.eqCol === "username") {
              return { data: null, error: null };
            }
            return { data: existingUserRow, error: null };
          }),
        };
        return chain;
      }),
    });

    const makeJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

    const mod = loadEdgeModule("supabase/functions/user-action/profileUpdate.ts", {
      moduleExports: {
        "../_shared/cors.ts": {
          computeEmailHash: vi.fn(async () => "ehash"),
          computePhoneHash: vi.fn(async () => "phash"),
          errorResponse: (error: string, status = 400, extra?: Record<string, unknown>) =>
            makeJson({ error, ...(extra || {}) }, status),
          isAdminEmail: vi.fn(() => false),
          jsonResponse: makeJson,
          RESERVED_USERNAMES: new Set(["admin", "paayh_support"]),
          sanitizeCsvArray: (v: unknown) => (Array.isArray(v) ? v.map(String) : []),
        },
        "../_shared/crypto.ts": {
          decryptProfilePIIEdge: vi.fn(async (u: Record<string, unknown>) => u),
          decryptSensitiveFieldEdge: vi.fn(async (s: string) => s),
          encryptSensitiveFieldEdge: vi.fn(async (s: string) => `enc:${s}`),
          getPhoneBlindHashCandidatesEdge: vi.fn(async () => []),
          matchesCandidatePhoneHashEdge: vi.fn(() => false),
        },
        "../_shared/adPricing.ts": {
          getUserCurrencyEdge: (c?: string | null) =>
            String(c || "").toLowerCase().includes("nigeria") || String(c || "").toUpperCase() === "NG"
              ? "NGN"
              : "USD",
        },
        "../_shared/locationHash.ts": {
          buildUserLocationHashesEdge: vi.fn(async () => ({})),
        },
        "../_shared/phoneFormat.ts": {
          isMaskedPhoneNumberEdge: vi.fn(() => true),
          validatePhoneNumberInputEdge: vi.fn(() => ({ ok: true, e164: "+2348012345678" })),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: vi.fn(async (cmds: Array<Array<string | number>>) => {
            upstashCalls.push(cmds);
            return cmds.map(() => ({ result: null }));
          }),
        },
        "../_shared/urlValidation.ts": {
          sanitizePostgrestValue: (v: string) => v,
          validateSafeMediaUrl: (v: unknown) => ({ valid: true, sanitized: v }),
        },
        "./profileRead.ts": {
          getDeactivationState: vi.fn(async () => ({ isDeactivated: false, isPermBanned: false })),
          isDeactivatedEmail: vi.fn(async () => false),
        },
        "../_shared/userIdResolver.ts": {
          primeUserIdCacheEdge: vi.fn(),
          resolveUserIdByEmailEdge: vi.fn(async () => "u1"),
        },
        "./sessions.ts": {
          extractDeviceIdEdge: vi.fn(() => "dev-1234567890abcdef"),
          hashDeviceIdEdge: vi.fn(async () => "devhash_abc"),
        },
      },
    });

    const handleUpdateProfile = mod.handleUpdateProfile as (
      sb: unknown,
      email: string,
      body: Record<string, unknown>,
      req?: Request,
    ) => Promise<Response>;
    const handleRecalibrateLocation = mod.handleRecalibrateLocation as (
      sb: unknown,
      email: string,
      body: Record<string, unknown>,
      req?: Request,
    ) => Promise<Response>;

    // 1. "no"/"false" travel flags must NOT trigger false 15d cooldown & must persist false,
    //    non-demographic edit must NOT overwrite lastUpdated, old+new username caches evicted,
    //    and banned referrer must NOT be bound.
    const updRes = await handleUpdateProfile(
      makeSb(),
      "alice@paayh.com",
      {
        username: "new_alice",
        bio: "Updated bio",
        intl_travel: "no",
        local_travel: "false",
        referralCode: "BAN123",
      },
      new Request("https://edge.test/user-action", {
        headers: { "cf-connecting-ip": "1.2.3.4", "x-device-id": "dev-1234567890abcdef" },
      }),
    );
    expect(updRes.status).toBe(200);
    expect(updatePayloads).toHaveLength(1);
    expect(updatePayloads[0].data.intl_travel).toBe(false);
    expect(updatePayloads[0].data.local_travel).toBe(false);
    expect("lastUpdated" in updatePayloads[0].data).toBe(false);
    expect(upsertCalls).toHaveLength(0); // banned referrer rejected
    const flatUpstash = upstashCalls.flat();
    expect(flatUpstash.some((c) => c[0] === "DEL" && c[1] === "user:profile:alice@paayh.com")).toBe(true);
    expect(flatUpstash.some((c) => c[0] === "DEL" && c[1] === "profile:alice@paayh.com")).toBe(true);
    expect(flatUpstash.some((c) => c[0] === "DEL" && c[1] === "user:recipient:username:old_alice")).toBe(true);
    expect(flatUpstash.some((c) => c[0] === "DEL" && c[1] === "user:recipient:username:new_alice")).toBe(true);

    // 2. handleRecalibrateLocation returns 404 when curUser is null
    existingUserRow = null;
    const missingRes = await handleRecalibrateLocation(makeSb(), "ghost@paayh.com", {
      country: "Nigeria",
      state: "Lagos",
      location: "Ikeja",
    });
    expect(missingRes.status).toBe(404);

    // 3. handleRecalibrateLocation blocks US/UK/NG geo mismatch (403)
    existingUserRow = {
      country: "Nigeria",
      state: "Lagos",
      location: "Ikeja",
      lastUpdated: "2020-01-01T00:00:00.000Z",
    };
    const spoofUk = await handleRecalibrateLocation(
      makeSb(),
      "alice@paayh.com",
      { country: "United Kingdom", state: "London", location: "London" },
      new Request("https://edge.test/user-action", { headers: { "cf-ipcountry": "NG" } }),
    );
    expect(spoofUk.status).toBe(403);

    const spoofNg = await handleRecalibrateLocation(
      makeSb(),
      "alice@paayh.com",
      { country: "Nigeria", state: "Lagos", location: "Ikeja" },
      new Request("https://edge.test/user-action", { headers: { "cf-ipcountry": "US" } }),
    );
    expect(spoofNg.status).toBe(403);

    // 4. Currency-tier switch checks unpaid drafts with NULL-safe payment_status filter (not .limit(10) raw slice)
    addsRows = [{ id: "a1", status: "pending", payment_status: "paid" }];
    addsErr = null;
    orFilters.length = 0;
    upstashCalls.length = 0;
    const switchRes = await handleRecalibrateLocation(
      makeSb(),
      "alice@paayh.com",
      { country: "United Kingdom", state: "London", location: "London" },
      new Request("https://edge.test/user-action", { headers: { "cf-ipcountry": "GB" } }),
    );
    expect(switchRes.status).toBe(200);
    expect(orFilters.some((f) => f.table === "adds" && f.expr.includes("payment_status.not.in.(paid,active_edit)"))).toBe(true);
    expect(upstashCalls.flat().some((c) => c[0] === "DEL" && c[1] === "feed:ad_ids:alice@paayh.com")).toBe(true);
    expect(upstashCalls.flat().some((c) => c[0] === "DEL" && c[1] === "user:profile:alice@paayh.com")).toBe(true);

    // Referrer row valid + clean device => binds with device_hash + ip_address
    existingUserRow = {
      id: "u1",
      email: "alice@paayh.com",
      username: "alice",
      country: "Nigeria",
      state: "Lagos",
      location: "Ikeja",
      bio: "",
      has_updated_profile: true,
      lastUpdated: "2020-01-01T00:00:00.000Z",
    };
    referrerRow = {
      email: "good@paayh.com",
      referral_code: "GOOD12",
      username: "good_agent",
      agent_banned_until: null,
      ad_account_status: "active",
    };
    const bindRes = await handleUpdateProfile(
      makeSb(),
      "alice@paayh.com",
      { referralCode: "GOOD12", bio: "hi" },
      new Request("https://edge.test/user-action", {
        headers: { "cf-connecting-ip": "1.2.3.4", "x-device-id": "dev-1234567890abcdef" },
      }),
    );
    expect(bindRes.status).toBe(200);
    expect(upsertCalls).toHaveLength(1);
    expect(upsertCalls[0].data.device_hash).toBe("devhash_abc");
    expect(upsertCalls[0].data.ip_address).toBe("1.2.3.4");
  });

  it("Web /api/update rejects invalid/out-of-range DOB, checks Postgres lastUpdated when Redis is down, preserves lastUpdated on non-demographic edits, compensates failed step 2, and invalidates old username", async () => {
    const updateCalls: Array<Record<string, unknown>> = [];
    const invRecipientSpy = vi.fn(async () => {});
    const rpcSpy = vi.fn(async () => ({ error: null }));
    let piiStepError: Record<string, unknown> | null = null;
    let existingUser: Record<string, unknown> = {
      id: "u1",
      username: "old_bob",
      lastUpdated: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(), // 10 days ago
      has_updated_profile: true,
      country: "Nigeria",
      state: "Lagos",
      location: "Ikeja",
      bio: "Old bio",
      business_name: "Old Biz",
      dob: "1990-01-01",
      gender: "male",
      employment: "employed",
      industry: ["Tech"],
      interest: ["Sports"],
      behavior: [],
      lifestyle: [],
      personality: [],
      intl_travel: false,
      local_travel: false,
      profileImage: "",
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "bob@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
      getTrustedClientIp: vi.fn(() => "127.0.0.1"),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
      isRedisReady: () => false, // simulate Redis outage
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateCachedRecipient: invRecipientSpy,
    }));
    vi.doMock("@/lib/security/consentLog", () => ({
      recordUserConsent: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcSpy,
        from: vi.fn((table: string) => {
          if (table === "notifications") {
            return {
              select: vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn(() => ({ limit: vi.fn(() => ({ maybeSingle: vi.fn(async () => ({ data: { id: "w1" } })) })) })) })) })),
              insert: vi.fn(async () => ({ error: null })),
            };
          }
          if (table === "users") {
            let isUniquenessCheck = false;
            const chain: Record<string, unknown> = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              in: vi.fn(() => {
                isUniquenessCheck = true;
                return chain;
              }),
              neq: vi.fn(() => {
                isUniquenessCheck = true;
                return chain;
              }),
              limit: vi.fn(() => chain),
              maybeSingle: vi.fn(async () => ({
                data: isUniquenessCheck ? null : existingUser,
                error: null,
              })),
              update: vi.fn((payload: Record<string, unknown>) => {
                updateCalls.push(payload);
                const callIdx = updateCalls.length;
                return {
                  eq: vi.fn(async () => ({
                    error: piiStepError && callIdx === 1 ? piiStepError : null,
                  })),
                };
              }),
            };
            return chain;
          }
          const emptyChain: Record<string, unknown> = {
            select: vi.fn(() => emptyChain),
            eq: vi.fn(() => emptyChain),
            is: vi.fn(() => emptyChain),
            or: vi.fn(() => emptyChain),
            limit: vi.fn(async () => ({ data: [], error: null })),
          };
          return emptyChain;
        }),
      },
    }));

    const { POST } = await import("../../app/api/update/route");

    // 1. Reject unparseable DOB with 400
    const badDobRes = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dob: "not-a-date" }),
      }),
    );
    expect(badDobRes.status).toBe(400);

    // 2. Reject invalid calendar date (Feb 31) with 400
    const feb31Res = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dob: "1995-02-31" }),
      }),
    );
    expect(feb31Res.status).toBe(400);

    // 3. Reject out-of-range DOB (>120 yrs) with 400
    const oldDobRes = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dob: "1850-01-01" }),
      }),
    );
    expect(oldDobRes.status).toBe(400);

    // 4. Reject currency-tier switch via Postgres lastUpdated even when Redis is offline
    const tierRes = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ country: "United States" }),
      }),
    );
    expect(tierRes.status).toBe(429);

    // 5. Non-demographic edit (clearing bio + business_name + renaming username) passes empty strings to RPC & invalidates old username
    existingUser = {
      ...existingUser,
      lastUpdated: "2020-01-01T00:00:00.000Z",
    };
    const clearRes = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "new_bob", bio: "", business_name: "" }),
      }),
    );
    expect(clearRes.status).toBe(200);
    expect(rpcSpy).toHaveBeenCalledWith(
      "update_user_profile",
      expect.objectContaining({ p_bio: "", p_business_name: "", p_username: "new_bob" }),
    );
    expect(invRecipientSpy).toHaveBeenCalledWith("bob@paayh.com", "new_bob");
    expect(invRecipientSpy).toHaveBeenCalledWith(null, "old_bob");

    // 6. Step 2 failure after RPC triggers compensating rollback restoring lastUpdated & has_updated_profile
    updateCalls.length = 0;
    piiStepError = { code: "XX000", message: "transient pii write error" };
    const failStep2Res = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bio: "rollback test", firstName: "Bob" }),
      }),
    );
    expect(failStep2Res.status).toBe(500);
    expect(updateCalls.length).toBeGreaterThanOrEqual(2);
    expect(updateCalls[1]).toMatchObject({
      lastUpdated: existingUser.lastUpdated,
      has_updated_profile: true,
      username: "old_bob",
      bio: "Old bio",
    });
  });

  it("Web GET /api/profile/check-username enforces RESERVED_USERNAMES parity and case-insensitive RPC with zero .ilike(", async () => {
    const src = readRepoFile("app/api/profile/check-username/route.ts");
    expect(src.toLowerCase()).not.toContain(".ilike(");

    const rpcSpy = vi.fn(async () => ({ data: false, error: null }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcSpy, from: vi.fn() },
      supabaseReadOnly: { rpc: rpcSpy, from: vi.fn() },
    }));

    const { GET } = await import("../../app/api/profile/check-username/route");

    const reservedRes = await GET(
      new NextRequest("https://paayh.com/api/profile/check-username?username=paayh_support"),
    );
    expect(reservedRes.status).toBe(200);
    const reservedJson = await reservedRes.json();
    expect(reservedJson.available).toBe(false);
    expect(reservedJson.reserved).toBe(true);
    expect(rpcSpy).not.toHaveBeenCalled();

    const mixedCaseRes = await GET(
      new NextRequest("https://paayh.com/api/profile/check-username?username=AliceName"),
    );
    expect(mixedCaseRes.status).toBe(200);
    const mixedCaseJson = await mixedCaseRes.json();
    expect(mixedCaseJson.available).toBe(false);
    expect(rpcSpy).toHaveBeenCalledWith("check_username_available", {
      p_username: "alicename",
      p_exclude_email: null,
    });
  });

  it("profileCache returns shallow clones and syncs profile:<email> on incrementCachedProfileBalance & incrementCachedMutualCount", async () => {
    const store = new Map<string, string>();
    const pipeSets: Array<[string, string]> = [];
    const mockPipe = {
      set: vi.fn((k: string, v: string) => {
        pipeSets.push([k, v]);
        store.set(k, v);
        return mockPipe;
      }),
      exec: vi.fn(async () => pipeSets.map(() => [null, "OK"])),
    };
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => store.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          store.set(k, v);
          return "OK";
        }),
        del: vi.fn(async (k: string) => {
          store.delete(k);
          return 1;
        }),
        pipeline: vi.fn(() => mockPipe),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: {} }));

    const cache = await import("../utils/cache/profileCache");
    await cache.setCachedProfile("clone@paayh.com", { email: "clone@paayh.com", balance: 100, mutual_count: 2 });

    const first = await cache.getCachedProfile<Record<string, unknown>>("clone@paayh.com");
    expect(first).not.toBeNull();
    first!.balance = 999999; // mutate returned object
    const second = await cache.getCachedProfile<Record<string, unknown>>("clone@paayh.com");
    expect(second?.balance).toBe(100); // L1 must remain untouched

    pipeSets.length = 0;
    await cache.incrementCachedProfileBalance("clone@paayh.com", 50);
    expect(JSON.parse(store.get("user:profile:clone@paayh.com")!).balance).toBe(150);
    expect(JSON.parse(store.get("profile:clone@paayh.com")!).balance).toBe(150);

    await cache.incrementCachedMutualCount("clone@paayh.com");
    expect(JSON.parse(store.get("user:profile:clone@paayh.com")!).mutual_count).toBe(3);
    expect(JSON.parse(store.get("profile:clone@paayh.com")!).mutual_count).toBe(3);
  });

  it("session-history POST uses atomic Lua drain on session:hb_buf:* without clobbering concurrent increments", async () => {
    const evalSpy = vi.fn(async () => [120, 4]);
    const delSpy = vi.fn(async () => 1);
    const rpcSpy = vi.fn(async () => ({
      data: { success: true, updated: true, sessionDurationSeconds: 120, sessionClicksCount: 4 },
      error: null,
    }));
    const mockPipe = {
      hincrby: vi.fn(() => mockPipe),
      expire: vi.fn(() => mockPipe),
      exec: vi.fn(async () => []),
    };
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "hb@paayh.com"),
      getAuthenticatedEmailWithBlockInfo: vi.fn(async () => ({ email: "hb@paayh.com", iatMs: Date.now() })),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/security/deviceSessions", () => ({
      attachDeviceIdCookie: vi.fn(),
      extractOrMintDeviceId: () => ({ rawDeviceId: "dev-1234567890abcdef", deviceIdHash: "hash1", needsCookie: false }),
      recordActiveDeviceSession: vi.fn(async () => ({ revoked: false })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        set: vi.fn(async () => "OK"),
        del: delSpy,
        hincrby: vi.fn(async () => 120),
        eval: evalSpy,
        pipeline: vi.fn(() => mockPipe),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcSpy },
    }));

    const { POST } = await import("../../app/api/profile/session-history/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/profile/session-history", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secondsDelta: 30, clicksDelta: 1 }),
      }),
    );
    expect(res.status).toBe(200);
    expect(evalSpy).toHaveBeenCalledTimes(1);
    expect(delSpy).not.toHaveBeenCalled();
    expect(rpcSpy).toHaveBeenCalledWith("increment_user_session_duration_atomic", {
      p_email: "hb@paayh.com",
      p_device_id: "hash1",
      p_seconds_delta: 120,
      p_clicks_delta: 4,
    });
  });

  it("Web POST /auth/logout passes null on global scope to close ALL device rows and returns logoutUrl when returnTo is supplied", async () => {
    const endDeviceSpy = vi.fn(async () => {});
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "glob@paayh.com"),
      revokeUserTokensLocally: vi.fn(),
      invalidateAuthStatusCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn(() => ({ update: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })) })) },
    }));
    vi.doMock("@/lib/security/auth0Management", () => ({
      revokeAuth0SessionsByEmail: vi.fn(async () => true),
    }));
    vi.doMock("@/lib/security/walletPinHelper", () => ({
      revokeWalletUnlockTokens: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/deviceSessions", () => ({
      endCurrentDeviceSession: endDeviceSpy,
      getRawDeviceIdFromRequest: () => "dev-1234567890abcdef",
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));

    const { POST } = await import("../../app/auth/logout/route");
    const res = await POST(
      new NextRequest("https://paayh.com/auth/logout", {
        method: "POST",
        headers: {
          Authorization: "Bearer tok-glob",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ scope: "global", reason: "signout", returnTo: "/" }),
      }),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(typeof json.logoutUrl).toBe("string");
    expect(endDeviceSpy).toHaveBeenCalledWith("glob@paayh.com", null, "signout", expect.any(Number));
  });

  it("verifies Step 8A SQL migration, Edge global logout TTL, clientLogout single-hit, Deactivate UI, and avatar upload hardening", () => {
    const sql = readRepoFile("supabase/migrations/20261227170000_profile_and_session_lifecycle_step8.sql");
    expect(sql).toContain("SET search_path = public, pg_temp");
    expect(sql).toContain("p_behavior IS NOT NULL");
    expect(sql).toContain("p_lifestyle IS NOT NULL");
    expect(sql).toContain("p_personality IS NOT NULL");
    expect(sql).toContain("p_intl_travel IS NOT NULL");
    expect(sql).toContain("p_local_travel IS NOT NULL");
    expect(sql).toContain("bio = CASE WHEN p_bio IS NULL THEN bio ELSE p_bio END");
    expect(sql).toContain("business_name = CASE WHEN p_business_name IS NULL THEN business_name ELSE p_business_name END");
    expect(sql).toContain("IF p_force_new THEN");
    expect(sql).not.toMatch(/OR\s*\(p_session_epoch IS NOT NULL AND v_active\.session_epoch IS NOT NULL AND p_session_epoch > v_active\.session_epoch\)/i);
    expect(sql).toContain("v_epoch_ts IS NULL AND v_latest_revoked.revoked_at >= now() - make_interval(secs => v_max_age)");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.check_username_available");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.check_username_available(TEXT, TEXT)");

    const edgeIdx = readRepoFile("supabase/functions/user-action/index.ts");
    expect(edgeIdx).toContain('p_device_id: scope === "global" ? null : deviceIdHash');
    expect(edgeIdx).toContain('cmds.push(["SET", `revoked_before:${cleanEmail}`, String(nowMs), "EX", 2592000])');

    const clientLogout = readRepoFile("lib/utils/clientLogout.ts");
    expect(clientLogout).toContain("directLogoutUrl");
    expect(clientLogout).toContain("window.location.replace(directLogoutUrl)");

    const deact = readRepoFile("components/Deactivate/page.tsx");
    expect(deact).not.toContain("forfeitConfirmed: true");
    expect(deact).not.toContain("localStorage.clear()");
    expect(deact).toContain("clearClientAuthCaches()");
    expect(deact).toContain("STEP_UP_AUTH_REQUIRED");
    expect(deact).toContain("PIN_REQUIRED");
    expect(deact).toContain("PIN_NOT_SET");
    expect(deact).toContain("deactivate-forfeit-confirm");
    expect(deact).toContain("deactivate-wallet-pin");

    const updHook = readRepoFile("components/Update/useUpdateProfile.ts");
    expect(updHook).not.toContain("storage.supabase");
    expect(updHook).toContain(".supabase.co/storage");
    expect(updHook).not.toContain("${Date.now()}-${dbProfile.email}");
    expect(updHook).toContain("ALLOWED_AVATAR_EXTS");
    // New avatar upload happens before /api/update, and old avatar deletion happens ONLY after /api/update succeeds
    expect(updHook.indexOf(".upload(filePath")).toBeLessThan(updHook.indexOf('fetch("/api/update"'));
    expect(updHook.indexOf('fetch("/api/update"')).toBeLessThan(updHook.indexOf(".remove([existingPath])"));

    // Verify Step 8A review fixes across SQL, Edge index, Edge sessionHistory, Deactivate UI
    expect(sql).toContain("FOR UPDATE;");
    expect(sql).toContain("EXTRACT(YEAR FROM v_parsed_dob) IS DISTINCT FROM EXTRACT(YEAR FROM v_existing.dob)");
    expect(sql).toContain("array_agg(DISTINCT lower(trim(x)) ORDER BY lower(trim(x)))");
    expect(sql).toContain("COALESCE(p_has_updated_profile, FALSE) = TRUE");
    expect(edgeIdx).toContain('cmds.push(["SET", `auth:revoked_token:${tokenDigest}`, "1", "EX", 2592000])');
    expect(deact).toContain('role="alert"');
    expect(deact).toContain("Accounts holding ₦10,000 or more must withdraw funds before deactivating.");

    const edgeHist = readRepoFile("supabase/functions/user-action/sessionHistory.ts");
    expect(edgeHist).toContain("HB_ATOMIC_DRAIN_LUA");
    expect(edgeHist).toContain('["EVAL", HB_ATOMIC_DRAIN_LUA, 1, bufKey, "300", "50"]');

    const profileRoute = readRepoFile("app/api/profile/route.ts");
    expect(profileRoute).toContain("security_hold_until");
    expect(profileRoute).toContain("is_admin, role");
  });

  it("Edge handleRecalibrateLocation returns 500 on DB failure without setting cooldown, short-circuits unchanged location, and rejects PLACEHOLDER + checks Redis agent ban", async () => {
    const upstashCalls: Array<Array<Array<string | number>>> = [];
    const upsertCalls: Array<Record<string, unknown>> = [];
    let recalUpdateErr: Record<string, unknown> | null = { code: "XX000", message: "write failed" };
    let redisBanPayload: string | null = null;
    const existingUserRow: Record<string, unknown> = {
      id: "u2",
      email: "eve@paayh.com",
      username: "eve",
      country: "Nigeria",
      state: "Lagos",
      location: "Ikeja",
      bio: "",
      has_updated_profile: true,
      is_agent: true,
      lastUpdated: "2020-01-01T00:00:00.000Z",
    };

    const makeSb = () => ({
      from: vi.fn((table: string) => {
        if (table === "referrals") {
          const chain: Record<string, unknown> = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            upsert: vi.fn(async (data: Record<string, unknown>) => {
              upsertCalls.push(data);
              return { error: null };
            }),
          };
          return chain;
        }
        if (table === "adds" || table === "news") {
          const chain: Record<string, unknown> = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            is: vi.fn(() => chain),
            or: vi.fn(() => chain),
            limit: vi.fn(async () => ({ data: [], error: null })),
          };
          return chain;
        }
        const state = { eqCol: "", isUpdate: false };
        const chain: Record<string, unknown> = {
          select: vi.fn(() => chain),
          eq: vi.fn((col: string) => {
            state.eqCol = col;
            if (state.isUpdate) {
              return {
                error: recalUpdateErr,
                select: vi.fn(() => ({ maybeSingle: vi.fn(async () => ({ data: existingUserRow, error: null })) })),
              };
            }
            return chain;
          }),
          in: vi.fn(() => chain),
          neq: vi.fn(() => chain),
          limit: vi.fn(() => chain),
          update: vi.fn(() => {
            state.isUpdate = true;
            return chain;
          }),
          maybeSingle: vi.fn(async () => {
            if (state.eqCol === "referral_code") {
              return {
                data: {
                  email: "agent@paayh.com",
                  referral_code: "AGNT01",
                  username: "agent01",
                  agent_banned_until: null,
                  ad_account_status: "active",
                },
                error: null,
              };
            }
            return { data: existingUserRow, error: null };
          }),
        };
        return chain;
      }),
    });

    const makeJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

    const mod = loadEdgeModule("supabase/functions/user-action/profileUpdate.ts", {
      moduleExports: {
        "../_shared/cors.ts": {
          computeEmailHash: vi.fn(async () => "ehash"),
          computePhoneHash: vi.fn(async () => "phash"),
          errorResponse: (error: string, status = 400, extra?: Record<string, unknown>) =>
            makeJson({ error, ...(extra || {}) }, status),
          isAdminEmail: vi.fn(() => false),
          jsonResponse: makeJson,
          RESERVED_USERNAMES: new Set(["admin"]),
          sanitizeCsvArray: (v: unknown) => (Array.isArray(v) ? v.map(String) : []),
        },
        "../_shared/crypto.ts": {
          decryptProfilePIIEdge: vi.fn(async (u: Record<string, unknown>) => u),
          decryptSensitiveFieldEdge: vi.fn(async (s: string) => s),
          encryptSensitiveFieldEdge: vi.fn(async (s: string) => `enc:${s}`),
          getPhoneBlindHashCandidatesEdge: vi.fn(async () => []),
          matchesCandidatePhoneHashEdge: vi.fn(() => false),
        },
        "../_shared/adPricing.ts": {
          getUserCurrencyEdge: (c?: string | null) =>
            String(c || "").toLowerCase().includes("nigeria") ? "NGN" : "USD",
        },
        "../_shared/locationHash.ts": {
          buildUserLocationHashesEdge: vi.fn(async () => ({})),
        },
        "../_shared/phoneFormat.ts": {
          isMaskedPhoneNumberEdge: vi.fn(() => true),
          validatePhoneNumberInputEdge: vi.fn(() => ({ ok: true, e164: "+2348012345678" })),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: vi.fn(async (cmds: Array<Array<string | number>>) => {
            upstashCalls.push(cmds);
            return cmds.map((c) => ({
              result: c[0] === "GET" && String(c[1]).startsWith("agent:ban:") ? redisBanPayload : null,
            }));
          }),
        },
        "../_shared/urlValidation.ts": {
          sanitizePostgrestValue: (v: string) => v,
          validateSafeMediaUrl: (v: unknown) => ({ valid: true, sanitized: v }),
        },
        "./profileRead.ts": {
          getDeactivationState: vi.fn(async () => ({ isDeactivated: false, isPermBanned: false })),
          isDeactivatedEmail: vi.fn(async () => false),
        },
        "../_shared/userIdResolver.ts": {
          primeUserIdCacheEdge: vi.fn(),
          resolveUserIdByEmailEdge: vi.fn(async () => "u2"),
        },
        "./sessions.ts": {
          extractDeviceIdEdge: vi.fn(() => "dev-1234567890abcdef"),
          hashDeviceIdEdge: vi.fn(async () => "devhash_eve"),
        },
      },
    });

    const handleUpdateProfile = mod.handleUpdateProfile as (
      sb: unknown,
      email: string,
      body: Record<string, unknown>,
      req?: Request,
    ) => Promise<Response>;
    const handleRecalibrateLocation = mod.handleRecalibrateLocation as (
      sb: unknown,
      email: string,
      body: Record<string, unknown>,
      req?: Request,
    ) => Promise<Response>;

    // 1. DB update error in handleRecalibrateLocation MUST return 500 and NOT set currency_tier_cooldown
    const dbErrRes = await handleRecalibrateLocation(
      makeSb(),
      "eve@paayh.com",
      { country: "United Kingdom", state: "London", location: "London" },
      new Request("https://edge.test/user-action", { headers: { "cf-ipcountry": "GB" } }),
    );
    expect(dbErrRes.status).toBe(500);
    expect(
      upstashCalls
        .flat()
        .some((c) => c[0] === "SET" && String(c[1]).includes("currency_tier_cooldown")),
    ).toBe(false);

    // 2. Unchanged location returns updated: false without DB update or feed:* invalidation
    upstashCalls.length = 0;
    const sameRes = await handleRecalibrateLocation(
      makeSb(),
      "eve@paayh.com",
      { country: "Nigeria", state: "Lagos", location: "Ikeja" },
      new Request("https://edge.test/user-action", { headers: { "cf-ipcountry": "NG" } }),
    );
    expect(sameRes.status).toBe(200);
    expect((await sameRes.json()).updated).toBe(false);
    expect(upstashCalls).toHaveLength(0);

    // 3. PLACEHOLDER country rejected with 400
    const placeholderRes = await handleUpdateProfile(makeSb(), "eve@paayh.com", {
      country: "PLACEHOLDER",
    });
    expect(placeholderRes.status).toBe(400);

    // 4. Redis-banned referrer blocked even when Postgres agent_banned_until is null
    redisBanPayload = JSON.stringify({
      banned: true,
      bannedUntil: new Date(Date.now() + 86_400_000).toISOString(),
    });
    recalUpdateErr = null;
    const bannedRefRes = await handleUpdateProfile(makeSb(), "eve@paayh.com", {
      referralCode: "AGNT01",
      bio: "hi",
    });
    expect(bannedRefRes.status).toBe(200);
    expect(upsertCalls).toHaveLength(0);

    // 5. Non-banned referrer binds with commission_rate: 0.02 for agent referee & sanitized IP
    redisBanPayload = null;
    const goodRefRes = await handleUpdateProfile(
      makeSb(),
      "eve@paayh.com",
      { referralCode: "AGNT01", bio: "hi" },
      new Request("https://edge.test/user-action", {
        headers: { "cf-connecting-ip": "not-an-ip", "x-device-id": "dev-1234567890abcdef" },
      }),
    );
    expect(goodRefRes.status).toBe(200);
    expect(upsertCalls).toHaveLength(1);
    expect(upsertCalls[0].commission_rate).toBe(0.02);
    expect(upsertCalls[0].ip_address).toBeNull();
  });

  it("Web /api/update fails closed with 500 when existingUser query errors and rejects non-ISO DOB rollover ('02/30/1990')", async () => {
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "failclosed@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
      getTrustedClientIp: vi.fn(() => "127.0.0.1"),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(),
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({ data: null, error: { code: "XX000", message: "db timeout" } })),
            })),
          })),
        })),
      },
    }));

    const { POST } = await import("../../app/api/update/route");

    const rolloverRes = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dob: "02/30/1990" }),
      }),
    );
    expect(rolloverRes.status).toBe(400);

    const dbFailRes = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ country: "United States" }),
      }),
    );
    expect(dbFailRes.status).toBe(500);
  });

  it("unpaidDraftCheck fails closed when filtered slice hits 200 REJECTED rows and preserves admin_statement on completed_at 42703", async () => {
    const selectedCols: string[] = [];
    let callCount = 0;
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          const chain: Record<string, unknown> = {
            select: vi.fn((cols: string) => {
              selectedCols.push(`${table}:${cols}`);
              return chain;
            }),
            eq: vi.fn(() => chain),
            is: vi.fn(() => chain),
            or: vi.fn(() => chain),
            limit: vi.fn(async () => {
              callCount += 1;
              if (table === "adds" && callCount === 1) {
                return { data: null, error: { code: "42703", message: 'column "completed_at" does not exist' } };
              }
              if (table === "adds") {
                return {
                  data: Array.from({ length: 200 }, (_, i) => ({
                    id: `r${i}`,
                    status: "pending",
                    payment_status: "unpaid",
                    admin_statement: "REJECTED: policy",
                  })),
                  error: null,
                };
              }
              return { data: [], error: null };
            }),
          };
          return chain;
        }),
      },
    }));

    const { hasUnpaidDraftsForCurrencySwitch } = await import("../utils/unpaidDraftCheck");
    const res = await hasUnpaidDraftsForCurrencySwitch("bulk@paayh.com");
    expect(res.checkFailed).toBe(false);
    expect(res.hasDrafts).toBe(true); // fail closed when 200 rows were all REJECTED:
    expect(selectedCols).toContain("adds:id, status, payment_status, admin_statement");
    // Retry after completed_at 42703 must keep admin_statement
    expect(selectedCols.filter((c) => c === "adds:id, status, payment_status, admin_statement").length).toBe(2);
  });
});

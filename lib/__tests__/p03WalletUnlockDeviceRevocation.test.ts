import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashWalletPinAsync } from "../security/piiCrypto";

const ORIG_ENV = { ...process.env };
const TEST_MASTER_KEY = "p03-test-master-secret-key-0123456789abcdef";
const UPSTASH_URL = "https://p03-upstash.test";
const UPSTASH_TOKEN = "p03-upstash-token";

type DenoEnvShim = { env: { get: (k: string) => string | undefined } };

function installDenoEnv(envMap: Record<string, string | undefined>) {
  (globalThis as unknown as { Deno: DenoEnvShim }).Deno = {
    env: {
      get: (k: string) => envMap[k],
    },
  };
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
    PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
    UPSTASH_REDIS_REST_URL: UPSTASH_URL,
    UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
    ...(mocks.env || {}),
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, {
    env: { get: (k: string) => envMap[k] },
  });
  return mod.exports;
}

function makeUserSessionsSupabaseMock(
  handler: () => Promise<{ data: unknown; error: unknown }>,
  userRow: Record<string, unknown> = {},
) {
  const sessionCalls: Array<{ filters: Array<unknown[]> }> = [];
  const from = vi.fn((table: string) => {
    if (table === "user_sessions") {
      const entry = { filters: [] as Array<unknown[]> };
      sessionCalls.push(entry);
      const chain: Record<string, unknown> = {
        select: vi.fn((...args: unknown[]) => {
          entry.filters.push(["select", ...args]);
          return chain;
        }),
        eq: vi.fn((...args: unknown[]) => {
          entry.filters.push(["eq", ...args]);
          return chain;
        }),
        not: vi.fn((...args: unknown[]) => {
          entry.filters.push(["not", ...args]);
          return chain;
        }),
        order: vi.fn((...args: unknown[]) => {
          entry.filters.push(["order", ...args]);
          return chain;
        }),
        limit: vi.fn(async (...args: unknown[]) => {
          entry.filters.push(["limit", ...args]);
          return await handler();
        }),
      };
      return chain;
    }
    const chain: Record<string, unknown> = {
      select: vi.fn(() => chain),
      eq: vi.fn(() => chain),
      update: vi.fn(() => chain),
      maybeSingle: vi.fn(async () => ({ data: { ...userRow }, error: null })),
    };
    return chain;
  });
  return { from, sessionCalls };
}

describe("P0-3: Device revocation revokes walletUnlockToken and closes Redis-outage bypass", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = {
      ...ORIG_ENV,
      PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
      UPSTASH_REDIS_REST_URL: UPSTASH_URL,
      UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
    };
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    process.env = { ...ORIG_ENV };
    delete (globalThis as unknown as { Deno?: unknown }).Deno;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("Web POST /api/profile/sessions revokes walletUnlockToken on single-device revoke and revokeAllOthers, rejects old token with 401 PIN_UNLOCK_EXPIRED, and allows fresh PIN re-unlock", async () => {
    const email = "p03-web@paayh.com";
    const pin = "7391";
    const storedPinHash = await hashWalletPinAsync(pin, email);
    const devA = "11111111-1111-4111-8111-111111111111";
    const devB = "22222222-2222-4222-8222-222222222222";
    const hashB = crypto.createHash("sha256").update(`paayh_dev_v1:${devB}`).digest("hex");
    const sessionBId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    const redisStore = new Map<string, string>();
    const setSpy = vi.fn(async (k: string, v: string) => {
      redisStore.set(k, v);
      return "OK";
    });
    const mockPipe = {
      set: vi.fn((k: string, v: string) => {
        redisStore.set(k, v);
        return mockPipe;
      }),
      exec: vi.fn(async () => [[null, "OK"]]),
    };

    let revokeReply: { success: boolean; revokedCount: number; revokedDeviceIds: string[] } = {
      success: true,
      revokedCount: 1,
      revokedDeviceIds: [hashB],
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      revokeUserTokensLocally: vi.fn(),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
        set: setSpy,
        del: vi.fn(async () => 1),
        ttl: vi.fn(async () => -2),
        pipeline: vi.fn(() => mockPipe),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({ data: revokeReply, error: null })),
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            })),
          })),
        })),
      },
    }));

    const pinHelper = await import("../security/walletPinHelper");
    const { POST } = await import("../../app/api/profile/sessions/route");

    const baseNow = Date.parse("2026-12-26T07:00:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow - 10_000);
    const oldToken = pinHelper.mintWalletUnlockToken(email, storedPinHash)!;
    expect(
      (await pinHelper.verifyTransactionPin({ email, walletUnlockToken: oldToken, storedPinHash }))
        .valid,
    ).toBe(true);

    // 1. Single-device revoke at baseNow
    nowSpy.mockReturnValue(baseNow);
    const singleRes = await POST(
      new NextRequest("https://paayh.com/api/profile/sessions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `paayh_device_id=${devA}`,
        },
        body: JSON.stringify({ sessionId: sessionBId }),
      }),
    );
    expect(singleRes.status).toBe(200);
    expect(redisStore.get(`session:revoked_dev:${email}:${hashB}`)).toBe(String(baseNow));
    expect(redisStore.get(`wallet_unlock_revoked_before:${email}`)).toBe(String(baseNow));
    expect(setSpy).toHaveBeenCalledWith(
      `wallet_unlock_revoked_before:${email}`,
      String(baseNow),
      "EX",
      600,
    );

    const rejectedOld = await pinHelper.verifyTransactionPin({
      email,
      walletUnlockToken: oldToken,
      storedPinHash,
    });
    expect(rejectedOld.valid).toBe(false);
    expect(rejectedOld.statusCode).toBe(401);
    expect(rejectedOld.code).toBe("PIN_UNLOCK_EXPIRED");

    // 2. Fresh PIN entry after revoke authorizes and mints a fresh valid token
    nowSpy.mockReturnValue(baseNow + 2_000);
    const pinOk = await pinHelper.verifyTransactionPin({
      email,
      pin,
      storedPinHash,
      dbLockState: { wallet_pin_failed_attempts: 0, wallet_pin_locked_until: null },
    });
    expect(pinOk.valid).toBe(true);
    const freshToken = pinHelper.mintWalletUnlockToken(email, storedPinHash)!;
    expect(
      (await pinHelper.verifyTransactionPin({ email, walletUnlockToken: freshToken, storedPinHash }))
        .valid,
    ).toBe(true);

    // 3. revokeAllOthers revokes the freshly minted pre-revoke token too
    const revokeAllMs = baseNow + 10_000;
    nowSpy.mockReturnValue(revokeAllMs);
    const allRes = await POST(
      new NextRequest("https://paayh.com/api/profile/sessions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `paayh_device_id=${devA}`,
        },
        body: JSON.stringify({ revokeAllOthers: true }),
      }),
    );
    expect(allRes.status).toBe(200);
    expect(redisStore.get(`wallet_unlock_revoked_before:${email}`)).toBe(String(revokeAllMs));
    const rejectedFresh = await pinHelper.verifyTransactionPin({
      email,
      walletUnlockToken: freshToken,
      storedPinHash,
    });
    expect(rejectedFresh.valid).toBe(false);
    expect(rejectedFresh.statusCode).toBe(401);
    expect(rejectedFresh.code).toBe("PIN_UNLOCK_EXPIRED");

    // 4. No-op revoke (revokedDeviceIds: []) does NOT advance wallet_unlock_revoked_before
    setSpy.mockClear();
    revokeReply = { success: true, revokedCount: 0, revokedDeviceIds: [] };
    nowSpy.mockReturnValue(revokeAllMs + 5_000);
    const noopToken = pinHelper.mintWalletUnlockToken(email, storedPinHash)!;
    const noopRes = await POST(
      new NextRequest("https://paayh.com/api/profile/sessions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `paayh_device_id=${devA}`,
        },
        body: JSON.stringify({ revokeAllOthers: true }),
      }),
    );
    expect(noopRes.status).toBe(200);
    expect(redisStore.get(`wallet_unlock_revoked_before:${email}`)).toBe(String(revokeAllMs));
    expect(setSpy).not.toHaveBeenCalled();
    expect(
      (await pinHelper.verifyTransactionPin({ email, walletUnlockToken: noopToken, storedPinHash }))
        .valid,
    ).toBe(true);
  });

  it("Edge user-action/sessions.ts revokes walletUnlockToken locally and in Upstash on single revoke, revokeAllOthers, and touch-revoked (not on no-op)", async () => {
    const email = "p03-edge@paayh.com";
    const pipelineCalls: Array<Array<Array<string | number>>> = [];
    const localRevokeCalls: Array<[string, number]> = [];

    const sessionsMod = loadEdgeModule("supabase/functions/user-action/sessions.ts", {
      moduleExports: {
        "../_shared/cors.ts": {
          jsonResponse: (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), {
              status,
              headers: { "Content-Type": "application/json" },
            }),
          errorResponse: (error: string, status = 400) =>
            new Response(JSON.stringify({ error }), {
              status,
              headers: { "Content-Type": "application/json" },
            }),
        },
        "../_shared/rateLimit.ts": {
          upstashPipeline: vi.fn(async (cmds: Array<Array<string | number>>) => {
            pipelineCalls.push(cmds);
            return cmds.map(() => ({ result: "OK" }));
          }),
        },
        "../_shared/auth.ts": {
          invalidateEdgeAuthCacheForUser: vi.fn(),
        },
        "../_shared/walletPin.ts": {
          recordLocalWalletRevocationEdge: vi.fn((e: string, ts: number) => {
            localRevokeCalls.push([e, ts]);
          }),
        },
      },
    });

    const handleRevokeSessionEdge = sessionsMod.handleRevokeSessionEdge as (
      supabase: unknown,
      cleanEmail: string,
      req: Request,
      body: Record<string, unknown>,
    ) => Promise<Response>;
    const handleListSessionsEdge = sessionsMod.handleListSessionsEdge as (
      supabase: unknown,
      cleanEmail: string,
      req: Request,
      body?: Record<string, unknown>,
    ) => Promise<Response>;

    const baseNow = Date.parse("2026-12-26T07:05:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const devA = "33333333-3333-4333-8333-333333333333";
    const targetHash = "deadbeef".repeat(8);
    const targetHash2 = "cafebabe".repeat(8);

    // 1. Single-device revoke
    const singleRes = await handleRevokeSessionEdge(
      {
        rpc: vi.fn(async () => ({
          data: { success: true, revokedCount: 1, revokedDeviceIds: [targetHash] },
          error: null,
        })),
      },
      email,
      new Request("https://edge.test/user-action", {
        method: "POST",
        headers: { "x-device-id": devA },
      }),
      { sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
    );
    expect(singleRes.status).toBe(200);
    expect(localRevokeCalls).toEqual([[email, baseNow]]);
    expect(pipelineCalls[0]).toEqual([
      ["SET", `session:revoked_dev:${email}:${targetHash}`, String(baseNow), "EX", 2592000],
      ["SET", `wallet_unlock_revoked_before:${email}`, String(baseNow), "EX", 600],
    ]);

    // 2. revokeAllOthers with 2 devices -> single pipeline with both device keys + wallet unlock key
    pipelineCalls.length = 0;
    localRevokeCalls.length = 0;
    nowSpy.mockReturnValue(baseNow + 1_000);
    const allRes = await handleRevokeSessionEdge(
      {
        rpc: vi.fn(async () => ({
          data: { success: true, revokedCount: 2, revokedDeviceIds: [targetHash, targetHash2] },
          error: null,
        })),
      },
      email,
      new Request("https://edge.test/user-action", {
        method: "POST",
        headers: { "x-device-id": devA },
      }),
      { revokeAllOthers: true },
    );
    expect(allRes.status).toBe(200);
    expect(localRevokeCalls).toEqual([[email, baseNow + 1_000]]);
    expect(pipelineCalls[0]).toHaveLength(3);
    expect(pipelineCalls[0][2]).toEqual([
      "SET",
      `wallet_unlock_revoked_before:${email}`,
      String(baseNow + 1_000),
      "EX",
      600,
    ]);

    // 3. No-op revoke does NOT revoke wallet unlock tokens
    pipelineCalls.length = 0;
    localRevokeCalls.length = 0;
    const noopRes = await handleRevokeSessionEdge(
      {
        rpc: vi.fn(async () => ({
          data: { success: true, revokedCount: 0, revokedDeviceIds: [] },
          error: null,
        })),
      },
      email,
      new Request("https://edge.test/user-action", {
        method: "POST",
        headers: { "x-device-id": devA },
      }),
      { revokeAllOthers: true },
    );
    expect(noopRes.status).toBe(200);
    expect(localRevokeCalls).toEqual([]);
    expect(pipelineCalls).toEqual([]);

    // 4. Touch discovering revoked session in Postgres also revokes walletUnlockToken
    pipelineCalls.length = 0;
    localRevokeCalls.length = 0;
    const pgRevMs = baseNow - 3_000;
    const touchRes = await handleListSessionsEdge(
      {
        rpc: vi.fn(async () => ({
          data: { success: true, revoked: true, reason: "revoked", revokedAt: new Date(pgRevMs).toISOString() },
          error: null,
        })),
      },
      email,
      new Request("https://edge.test/user-action", {
        method: "POST",
        headers: { "x-device-id": devA },
      }),
    );
    expect(touchRes.status).toBe(401);
    expect(localRevokeCalls).toEqual([[email, pgRevMs]]);
    expect(
      pipelineCalls.flat().some(
        (c) =>
          c[0] === "SET" &&
          c[1] === `wallet_unlock_revoked_before:${email}` &&
          c[2] === String(pgRevMs) &&
          c[3] === "EX" &&
          c[4] === 600,
      ),
    ).toBe(true);
  });

  it("Web isWalletUnlockTokenRevoked checks Postgres user_sessions.revoked_at when Redis is offline or throws, with singleflight, version guard, and Rec #6 non-revoked continuity", async () => {
    const email = "p03-web-pg@paayh.com";
    const pinHash = "pin:v2:00112233445566778899aabbccddeeff:deadbeef";
    const baseNow = Date.parse("2026-12-26T07:10:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow - 10_000);

    let redisReady = true;
    const redisGet = vi.fn(async () => null as string | null);
    let mode: "empty" | "revoked" | "db_error" | "missing_42p01" | "corrupt" | "defer" = "revoked";
    const revIso = new Date(baseNow).toISOString();
    const resolvers: Array<(v: { data: unknown; error: unknown }) => void> = [];

    const dbMock = makeUserSessionsSupabaseMock(() => {
      if (mode === "defer") {
        return new Promise((resolve) => resolvers.push(resolve));
      }
      if (mode === "empty") return Promise.resolve({ data: [], error: null });
      if (mode === "db_error") return Promise.resolve({ data: null, error: { message: "db down" } });
      if (mode === "missing_42p01") {
        return Promise.resolve({ data: null, error: { code: "42P01", message: 'relation "public.user_sessions" does not exist' } });
      }
      if (mode === "corrupt") {
        return Promise.resolve({ data: [{ revoked_at: "not-a-date" }], error: null });
      }
      return Promise.resolve({ data: [{ revoked_at: revIso }], error: null });
    });

    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: redisGet,
        set: vi.fn(async () => "OK"),
      },
      isRedisReady: () => redisReady,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: dbMock.from },
    }));

    const webHelper = await import("../security/walletPinHelper");
    const oldToken = webHelper.mintWalletUnlockToken(email, pinHash)!;
    nowSpy.mockReturnValue(baseNow + 2_000);
    const freshToken = webHelper.mintWalletUnlockToken(email, pinHash)!;

    // 1. Healthy Redis miss -> 0 Postgres reads
    expect(await webHelper.isWalletUnlockTokenRevoked(email, oldToken)).toBe(false);
    expect(dbMock.from).not.toHaveBeenCalled();

    // 2. Redis offline -> queries Postgres user_sessions, rejects pre-revoke token, allows fresh token
    redisReady = false;
    expect(await webHelper.isWalletUnlockTokenRevoked(email, oldToken)).toBe(true);
    expect(await webHelper.isWalletUnlockTokenRevoked(email, freshToken)).toBe(false);
    expect(dbMock.from).toHaveBeenCalledTimes(1);
    expect(dbMock.sessionCalls[0]?.filters).toContainEqual(["eq", "user_email", email]);
    expect(dbMock.sessionCalls[0]?.filters).toContainEqual(["not", "revoked_at", "is", null]);
    expect(dbMock.sessionCalls[0]?.filters).toContainEqual(["order", "revoked_at", { ascending: false }]);
    expect(dbMock.sessionCalls[0]?.filters).toContainEqual(["limit", 1]);

    // 3. Redis ready but .get() throws -> STILL falls back to Postgres on a fresh user
    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => {
          throw new Error("ECONNRESET");
        }),
        set: vi.fn(async () => "OK"),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: dbMock.from },
    }));
    dbMock.from.mockClear();
    const webHelperThrow = await import("../security/walletPinHelper");
    mode = "revoked";
    expect(await webHelperThrow.isWalletUnlockTokenRevoked(email, oldToken)).toBe(true);
    expect(dbMock.from).toHaveBeenCalledTimes(1);

    // 4. Non-revoked user (empty []) during Redis outage -> allowed (Rec #6 continuity)
    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(), set: vi.fn() },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: dbMock.from },
    }));
    dbMock.from.mockClear();
    mode = "empty";
    const webHelperClean = await import("../security/walletPinHelper");
    expect(await webHelperClean.isWalletUnlockTokenRevoked("clean@paayh.com", oldToken)).toBe(false);
    expect(dbMock.from).toHaveBeenCalledTimes(1);

    // 5. DB error, corrupt timestamp, and 42P01 degrade without crashing; errors are not cached
    mode = "db_error";
    expect(await webHelperClean.isWalletUnlockTokenRevoked("err@paayh.com", oldToken)).toBe(false);
    mode = "corrupt";
    expect(await webHelperClean.isWalletUnlockTokenRevoked("err@paayh.com", oldToken)).toBe(false);
    mode = "missing_42p01";
    expect(await webHelperClean.isWalletUnlockTokenRevoked("err@paayh.com", oldToken)).toBe(false);
    expect(dbMock.from).toHaveBeenCalledTimes(4);

    // 6. Singleflight + version guard on concurrent Redis-outage lookups
    mode = "defer";
    dbMock.from.mockClear();
    const sfEmail = "sf-p03@paayh.com";
    nowSpy.mockReturnValue(baseNow - 10_000);
    const sfOld = webHelperClean.mintWalletUnlockToken(sfEmail, pinHash)!;
    const p1 = webHelperClean.isWalletUnlockTokenRevoked(sfEmail, sfOld);
    const p2 = webHelperClean.isWalletUnlockTokenRevoked(sfEmail, sfOld);
    while (resolvers.length === 0) await new Promise((r) => setTimeout(r, 5));
    expect(dbMock.from).toHaveBeenCalledTimes(1);

    // Revoke locally while the stale `[]` lookup is in flight
    nowSpy.mockReturnValue(baseNow);
    await webHelperClean.revokeWalletUnlockTokens(sfEmail, baseNow);
    resolvers.shift()!({ data: [], error: null });
    await Promise.all([p1, p2]);
    // Subsequent check for sfOld MUST still return true (monotonic local revocation won)
    expect(await webHelperClean.isWalletUnlockTokenRevoked(sfEmail, sfOld)).toBe(true);
  });

  it("Edge verifyTransactionPinEdge checks Postgres user_sessions.revoked_at on Upstash outage / 402 circuit-open and rejects pre-revoke token with 401 PIN_UNLOCK_EXPIRED", async () => {
    const email = "p03-edge-pg@paayh.com";
    const storedPinHash = "pin:v2:00112233445566778899aabbccddeeff:cafebabe";
    const baseNow = Date.parse("2026-12-26T07:15:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow - 15_000);

    installDenoEnv({
      PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
      UPSTASH_REDIS_REST_URL: UPSTASH_URL,
      UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
    });

    const edgeSharedPath = "../../supabase/functions/_shared/walletPin.ts";
    const edgeShared = await import(/* @vite-ignore */ edgeSharedPath);
    const oldToken = (await edgeShared.mintWalletUnlockTokenEdge(email, storedPinHash))!;
    nowSpy.mockReturnValue(baseNow + 2_000);
    const freshToken = (await edgeShared.mintWalletUnlockTokenEdge(email, storedPinHash))!;

    let sessionsMode: "revoked" | "empty" | "db_error" | "corrupt" | "missing_42p01" = "revoked";
    const dbMock = makeUserSessionsSupabaseMock(
      async () => {
        if (sessionsMode === "empty") return { data: [], error: null };
        if (sessionsMode === "db_error") return { data: null, error: { message: "boom" } };
        if (sessionsMode === "corrupt") return { data: [{ revoked_at: "bad" }], error: null };
        if (sessionsMode === "missing_42p01") {
          return { data: null, error: { code: "42P01", message: "missing" } };
        }
        return { data: [{ revoked_at: new Date(baseNow).toISOString() }], error: null };
      },
      {
        wallet_pin_hash: storedPinHash,
        passphrase: null,
        wallet_pin_failed_attempts: 0,
        wallet_pin_locked_until: null,
      },
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // 1. Healthy Upstash miss -> 0 user_sessions reads
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    expect(
      (await edgeShared.verifyTransactionPinEdge(dbMock, email, undefined, oldToken)).valid,
    ).toBe(true);
    expect(dbMock.sessionCalls).toHaveLength(0);

    // 2. Upstash throws -> falls back to Postgres user_sessions, blocks oldToken with 401 PIN_UNLOCK_EXPIRED, allows freshToken
    globalThis.fetch = vi.fn(async () => {
      throw new Error("upstash down");
    });
    const revRes = await edgeShared.verifyTransactionPinEdge(dbMock, email, undefined, oldToken);
    expect(revRes.valid).toBe(false);
    expect(revRes.statusCode).toBe(401);
    expect(revRes.code).toBe("PIN_UNLOCK_EXPIRED");
    expect(dbMock.sessionCalls).toHaveLength(1);
    expect(
      (await edgeShared.verifyTransactionPinEdge(dbMock, email, undefined, freshToken)).valid,
    ).toBe(true);
    // Cached in L1 -> no second DB query
    expect(dbMock.sessionCalls).toHaveLength(1);

    // 3. Upstash 402 trips circuit breaker; fresh non-revoked user still transacts cleanly
    sessionsMode = "empty";
    const cleanEmail = "p03-edge-clean@paayh.com";
    nowSpy.mockReturnValue(baseNow - 5_000);
    const cleanTok = (await edgeShared.mintWalletUnlockTokenEdge(cleanEmail, storedPinHash))!;
    globalThis.fetch = vi.fn(async () => new Response("Max requests limit exceeded", { status: 402 }));
    expect(
      (await edgeShared.verifyTransactionPinEdge(dbMock, cleanEmail, undefined, cleanTok)).valid,
    ).toBe(true);

    // 4. Error / corrupt / 42P01 do not crash and preserve Rec #6 continuity
    for (const m of ["db_error", "corrupt", "missing_42p01"] as const) {
      sessionsMode = m;
      const e = `p03-edge-${m}@paayh.com`;
      const t = (await edgeShared.mintWalletUnlockTokenEdge(e, storedPinHash))!;
      expect((await edgeShared.verifyTransactionPinEdge(dbMock, e, undefined, t)).valid).toBe(true);
    }
  });

  it("Web /auth/logout updates local wallet unlock revocation cache even when Redis is offline", async () => {
    const email = "p03-logout@paayh.com";
    const pinHash = "pin:v2:00112233445566778899aabbccddeeff:11223344";
    const baseNow = Date.parse("2026-12-26T07:20:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow - 5_000);

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      revokeUserTokensLocally: vi.fn(),
      invalidateAuthStatusCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(), del: vi.fn() },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({ data: { success: true }, error: null })),
        from: vi.fn(() => ({
          update: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              not: vi.fn(() => ({
                order: vi.fn(() => ({
                  limit: vi.fn(async () => ({ data: [], error: null })),
                })),
              })),
            })),
          })),
        })),
      },
    }));
    vi.doMock("@/lib/security/auth0Management", () => ({
      revokeAuth0SessionsByEmail: vi.fn(async () => false),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));

    const pinHelper = await import("../security/walletPinHelper");
    const oldToken = pinHelper.mintWalletUnlockToken(email, pinHash)!;
    nowSpy.mockReturnValue(baseNow);

    const { POST } = await import("../../app/auth/logout/route");
    const logoutRes = await POST(
      new NextRequest("https://paayh.com/auth/logout", {
        method: "POST",
        headers: { Authorization: "Bearer fake-logout-bearer" },
      }),
    );
    expect(logoutRes.status).toBe(200);
    expect(await pinHelper.isWalletUnlockTokenRevoked(email, oldToken)).toBe(true);
  });

  it("ensures global revokeAuth0SessionsByEmail is NOT called by per-device session handlers and Edge logout updates local revocation cache", () => {
    const webSessionsSrc = fs.readFileSync(
      path.join(process.cwd(), "app/api/profile/sessions/route.ts"),
      "utf8",
    );
    const edgeSessionsSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/user-action/sessions.ts"),
      "utf8",
    );
    const edgeIndexSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/user-action/index.ts"),
      "utf8",
    );
    const auth0MgmtSrc = fs.readFileSync(
      path.join(process.cwd(), "lib/security/auth0Management.ts"),
      "utf8",
    );

    expect(webSessionsSrc).not.toContain("revokeAuth0SessionsByEmail");
    expect(edgeSessionsSrc).not.toContain("revokeAuth0SessionsByEmail");
    expect(edgeIndexSrc).toContain("recordLocalWalletRevocationEdge(cleanEmail, nowMs)");
    expect(auth0MgmtSrc).toContain("DELETE /api/v2/sessions/{id}");
    expect(auth0MgmtSrc).toContain("GLOBAL-only");
  });

  it("fails closed on corrupt / legacy '1' / negative-expMs wallet_unlock_revoked_before values and parses ISO timestamps on both Web and Edge", async () => {
    const email = "p03-corrupt@paayh.com";
    const storedPinHash = "pin:v2:00112233445566778899aabbccddeeff:aa55aa55";
    const baseNow = Date.parse("2026-12-26T07:30:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow - 5_000);

    let redisVal: string | null = null;
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => redisVal),
        set: vi.fn(async () => "OK"),
      },
      isRedisReady: () => true,
    }));

    const webHelper = await import("../security/walletPinHelper");
    const oldToken = webHelper.mintWalletUnlockToken(email, storedPinHash)!;
    nowSpy.mockReturnValue(baseNow + 2_000);
    const freshToken = webHelper.mintWalletUnlockToken(email, storedPinHash)!;

    // 1. Corrupt / non-numeric / legacy "1" / negative expMs FAIL CLOSED on Web
    for (const bad of ["1", "true", "corrupt", "NaN", "-1", "999999999999"]) {
      redisVal = bad;
      expect(await webHelper.isWalletUnlockTokenRevoked(email, freshToken), `web bad=${bad}`).toBe(true);
    }
    redisVal = null;
    expect(await webHelper.isWalletUnlockTokenRevoked(email, "wut:v1:-1000:abc")).toBe(true);
    expect(await webHelper.isWalletUnlockTokenRevoked(email, "wut:v1:0:abc")).toBe(true);

    // 2. ISO timestamp parses accurately on Web (blocks oldToken, allows freshToken, caches locally)
    redisVal = new Date(baseNow).toISOString();
    expect(await webHelper.isWalletUnlockTokenRevoked(email, oldToken)).toBe(true);
    expect(await webHelper.isWalletUnlockTokenRevoked(email, freshToken)).toBe(false);

    // 3. Same checks on Edge verifyTransactionPinEdge / isWalletUnlockTokenRevokedEdge
    installDenoEnv({
      PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
      UPSTASH_REDIS_REST_URL: UPSTASH_URL,
      UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
    });
    const edgeSharedPath = "../../supabase/functions/_shared/walletPin.ts";
    const edgeShared = await import(/* @vite-ignore */ edgeSharedPath);
    const edgeEmail = "p03-edge-corrupt@paayh.com";
    nowSpy.mockReturnValue(baseNow - 5_000);
    const edgeOld = (await edgeShared.mintWalletUnlockTokenEdge(edgeEmail, storedPinHash))!;
    nowSpy.mockReturnValue(baseNow + 2_000);
    const edgeFresh = (await edgeShared.mintWalletUnlockTokenEdge(edgeEmail, storedPinHash))!;
    const dbMock = makeUserSessionsSupabaseMock(
      async () => ({ data: [], error: null }),
      {
        wallet_pin_hash: storedPinHash,
        passphrase: null,
        wallet_pin_failed_attempts: 0,
        wallet_pin_locked_until: null,
      },
    );

    for (const bad of ["1", "true", "corrupt", "NaN", "-1", "999999999999"]) {
      globalThis.fetch = vi.fn(
        async () =>
          new Response(JSON.stringify({ result: bad }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
      );
      const res = await edgeShared.verifyTransactionPinEdge(dbMock, edgeEmail, undefined, edgeFresh);
      expect(res.valid, `edge bad=${bad}`).toBe(false);
      expect(res.statusCode).toBe(401);
      expect(res.code).toBe("PIN_UNLOCK_EXPIRED");
    }

    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: new Date(baseNow).toISOString() }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const edgeOldRes = await edgeShared.verifyTransactionPinEdge(dbMock, edgeEmail, undefined, edgeOld);
    expect(edgeOldRes.valid).toBe(false);
    expect(edgeOldRes.code).toBe("PIN_UNLOCK_EXPIRED");
    const edgeFreshRes = await edgeShared.verifyTransactionPinEdge(dbMock, edgeEmail, undefined, edgeFresh);
    expect(edgeFreshRes.valid).toBe(true);
  });

  it("Web recordActiveDeviceSession (touch-revoked) and markDevicesRevokedInRedis revoke walletUnlockToken locally and in Redis", async () => {
    const email = "p03-devicesessions@paayh.com";
    const storedPinHash = "pin:v2:00112233445566778899aabbccddeeff:55aa55aa";
    const rawDev = "44444444-4444-4444-8444-444444444444";
    const devHash = crypto.createHash("sha256").update(`paayh_dev_v1:${rawDev}`).digest("hex");
    const baseNow = Date.parse("2026-12-26T07:35:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow - 10_000);

    const redisStore = new Map<string, string>();
    let failRedisSet = false;
    const setSpy = vi.fn(async (k: string, v: string) => {
      if (failRedisSet && k.startsWith("wallet_unlock_revoked_before:")) {
        throw new Error("redis write failed");
      }
      redisStore.set(k, v);
      return "OK";
    });
    const mockPipe = {
      set: vi.fn((k: string, v: string) => {
        redisStore.set(k, v);
        return mockPipe;
      }),
      exec: vi.fn(async () => [[null, "OK"]]),
    };

    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
        set: setSpy,
        pipeline: vi.fn(() => mockPipe),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({
          data: {
            success: true,
            revoked: true,
            reason: "inactive_1h",
            revokedAt: new Date(baseNow).toISOString(),
          },
          error: null,
        })),
      },
    }));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pinHelper = await import("../security/walletPinHelper");
    const { recordActiveDeviceSession, markDevicesRevokedInRedis } = await import(
      "../security/deviceSessions"
    );

    const preTouchToken = pinHelper.mintWalletUnlockToken(email, storedPinHash)!;
    nowSpy.mockReturnValue(baseNow);

    // 1. Touch-revoked branch in recordActiveDeviceSession revokes walletUnlockToken
    const touchRes = await recordActiveDeviceSession(
      new NextRequest("https://paayh.com/api/profile/sessions", {
        headers: { cookie: `paayh_device_id=${rawDev}` },
      }),
      email,
      rawDev,
      { force: true },
    );
    expect(touchRes.revoked).toBe(true);
    expect(redisStore.get(`wallet_unlock_revoked_before:${email}`)).toBe(String(baseNow));
    expect(await pinHelper.isWalletUnlockTokenRevoked(email, preTouchToken)).toBe(true);

    // 2. Direct markDevicesRevokedInRedis call revokes newer pre-revoke token even if Redis SET fails (and logs warning)
    const directEmail = "p03-direct-mark@paayh.com";
    nowSpy.mockReturnValue(baseNow - 2_000);
    const directOldTok = pinHelper.mintWalletUnlockToken(directEmail, storedPinHash)!;
    nowSpy.mockReturnValue(baseNow + 5_000);
    failRedisSet = true;
    await markDevicesRevokedInRedis(directEmail, [devHash], baseNow + 5_000);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to persist wallet_unlock_revoked_before in Redis"),
      expect.any(String),
    );
    expect(await pinHelper.isWalletUnlockTokenRevoked(directEmail, directOldTok)).toBe(true);
  });
});

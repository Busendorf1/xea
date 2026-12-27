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
    AUTH0_DOMAIN: "auth.paayh.com",
    AUTH0_CLIENT_ID: "test-web-client-id",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    UPSTASH_REDIS_REST_URL: "https://fake-upstash.example.com",
    UPSTASH_REDIS_REST_TOKEN: "fake-token",
    ...(mocks.env || {}),
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, {
    env: { get: (k: string) => envMap[k] },
  });
  return mod.exports;
}

function makeSignedRs256Jwt(
  privateKey: crypto.KeyObject,
  kid: string,
  claims: Record<string, unknown>,
): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString(
    "base64url",
  );
  const payloadB64 = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${headerB64}.${payloadB64}`);
  const sigB64 = signer.sign(privateKey).toString("base64url");
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

function makeUserSessionsMock(
  handler: () => Promise<{ data: unknown; error: unknown }>,
) {
  const calls: Array<{ table: string; filters: Array<unknown[]> }> = [];
  const from = vi.fn((table: string) => {
    const entry = { table, filters: [] as Array<unknown[]> };
    calls.push(entry);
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
  });
  return { from, calls };
}

describe("P0-2: Per-device revocation cookie precedence & fail-closed DB fallback", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  describe("Web lib/security/deviceSessions.ts", () => {
    it("prefers HttpOnly paayh_device_id cookie over spoofed x-device-id header and allows header only when cookie is absent", async () => {
      const { getRawDeviceIdFromRequest } = await import("../security/deviceSessions");
      const cookieDev = "11111111-1111-4111-8111-111111111111";
      const spoofedHdr = "99999999-9999-4999-8999-999999999999";

      // Cookie + spoofed header -> cookie MUST win
      const reqBoth = new NextRequest("https://paayh.com/api/profile", {
        headers: {
          cookie: `paayh_device_id=${cookieDev}`,
          "x-device-id": spoofedHdr,
        },
      });
      expect(getRawDeviceIdFromRequest(reqBoth)).toBe(cookieDev);

      // Invalid/malformed cookie + spoofed header -> MUST NOT fall back to untrusted header
      const reqBadCookie = new NextRequest("https://paayh.com/api/profile", {
        headers: {
          cookie: "paayh_device_id=short",
          "x-device-id": spoofedHdr,
        },
      });
      expect(getRawDeviceIdFromRequest(reqBadCookie)).toBeNull();

      // Native Bearer client (no cookie) + valid header -> header allowed
      const reqMobile = new NextRequest("https://paayh.com/api/profile", {
        headers: {
          Authorization: "Bearer mobile-jwt",
          "x-device-id": spoofedHdr,
        },
      });
      expect(getRawDeviceIdFromRequest(reqMobile)).toBe(spoofedHdr);

      // Legacy request with neither cookie nor header -> null
      const reqLegacy = new NextRequest("https://paayh.com/api/profile");
      expect(getRawDeviceIdFromRequest(reqLegacy)).toBeNull();
    });

    it("incurs 0 DB reads on healthy Redis hits/misses while preserving P0-1 timestamp comparison", async () => {
      const redisStore = new Map<string, string>();
      const dbMock = makeUserSessionsMock(async () => ({ data: [], error: null }));

      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: dbMock.from },
      }));

      const { isDeviceSessionRevoked, hashDeviceId, deviceRevokedRedisKey } = await import(
        "../security/deviceSessions"
      );
      const rawDev = "22222222-2222-4222-8222-222222222222";
      const key = deviceRevokedRedisKey("user@paayh.com", hashDeviceId(rawDev));
      const revMs = Date.now() - 10_000;

      // Healthy miss -> false, 0 DB calls
      expect(await isDeviceSessionRevoked("user@paayh.com", rawDev, Date.now())).toBe(false);
      // Healthy hit (old JWT) -> true, 0 DB calls
      redisStore.set(key, String(revMs));
      expect(await isDeviceSessionRevoked("user@paayh.com", rawDev, revMs - 1000)).toBe(true);
      // Healthy hit (newer JWT per P0-1) -> false, 0 DB calls
      expect(await isDeviceSessionRevoked("user@paayh.com", rawDev, revMs + 1000)).toBe(false);

      expect(dbMock.from).not.toHaveBeenCalled();
    });

    it("falls back to user_sessions.revoked_at when Redis is offline or throws, preserving P0-1 and L1 caching", async () => {
      const revMs = Date.now() - 30_000;
      const revIso = new Date(revMs).toISOString();
      let redisReady = false;
      const redisGet = vi.fn(async () => {
        throw new Error("ECONNRESET");
      });
      const dbMock = makeUserSessionsMock(async () => ({
        data: [{ revoked_at: revIso }],
        error: null,
      }));
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({
        default: { get: redisGet },
        isRedisReady: () => redisReady,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: dbMock.from },
      }));

      const {
        isDeviceSessionRevoked,
        hashDeviceId,
        invalidateDeviceRevocationCache,
        resetDeviceRevocationCacheForTest,
      } = await import("../security/deviceSessions");
      resetDeviceRevocationCacheForTest();

      const rawDev = "33333333-3333-4333-8333-333333333333";
      const devHash = hashDeviceId(rawDev);

      // Redis offline -> queries user_sessions with exact filters
      expect(await isDeviceSessionRevoked("User@Paayh.com", rawDev, revMs - 5_000)).toBe(true);
      expect(dbMock.from).toHaveBeenCalledTimes(1);
      expect(dbMock.calls[0]?.table).toBe("user_sessions");
      expect(dbMock.calls[0]?.filters).toContainEqual(["eq", "user_email", "user@paayh.com"]);
      expect(dbMock.calls[0]?.filters).toContainEqual(["eq", "device_id", devHash]);
      expect(dbMock.calls[0]?.filters).toContainEqual(["not", "revoked_at", "is", null]);
      expect(dbMock.calls[0]?.filters).toContainEqual(["order", "revoked_at", { ascending: false }]);
      expect(dbMock.calls[0]?.filters).toContainEqual(["limit", 1]);

      // L1 cache hit: same-ms, missing iatMs blocked; strictly newer JWT allowed (P0-1!) — 0 extra DB calls
      expect(await isDeviceSessionRevoked("user@paayh.com", rawDev, revMs)).toBe(true);
      expect(await isDeviceSessionRevoked("user@paayh.com", rawDev, undefined)).toBe(true);
      expect(await isDeviceSessionRevoked("user@paayh.com", rawDev, revMs + 5_000)).toBe(false);
      expect(dbMock.from).toHaveBeenCalledTimes(1);

      // Invalidating cache forces fresh DB read
      invalidateDeviceRevocationCache("user@paayh.com", [devHash]);
      expect(await isDeviceSessionRevoked("user@paayh.com", rawDev, revMs - 1)).toBe(true);
      expect(dbMock.from).toHaveBeenCalledTimes(2);

      // Redis ready but .get() throws -> ALSO falls back to Postgres (never silently treats error as null)
      redisReady = true;
      invalidateDeviceRevocationCache("user@paayh.com", [devHash]);
      expect(await isDeviceSessionRevoked("user@paayh.com", rawDev, revMs - 1)).toBe(true);
      expect(redisGet).toHaveBeenCalledTimes(1);
      expect(dbMock.from).toHaveBeenCalledTimes(3);
      expect(warnSpy).toHaveBeenCalled();
    });

    it("fails closed when both Redis and Postgres fail, does not cache errors, and rejects 42703 / corrupt timestamps", async () => {
      let mode: "db_error" | "non_array" | "col_missing_42703" | "corrupt" | "table_missing_42p01" | "ok_empty" =
        "db_error";
      const dbMock = makeUserSessionsMock(async () => {
        if (mode === "db_error") return { data: null, error: { message: "connection lost" } };
        if (mode === "non_array") return { data: { unexpected: true }, error: null };
        if (mode === "col_missing_42703") {
          return { data: null, error: { code: "42703", message: 'column "revoked_at" does not exist' } };
        }
        if (mode === "corrupt") return { data: [{ revoked_at: "not-a-timestamp" }], error: null };
        if (mode === "table_missing_42p01") {
          return { data: null, error: { code: "42P01", message: 'relation "public.user_sessions" does not exist' } };
        }
        return { data: [], error: null };
      });
      vi.spyOn(console, "warn").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn() },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: dbMock.from },
      }));

      const { isDeviceSessionRevoked, resetDeviceRevocationCacheForTest } = await import(
        "../security/deviceSessions"
      );
      resetDeviceRevocationCacheForTest();
      const rawDev = "44444444-4444-4444-8444-444444444444";

      expect(await isDeviceSessionRevoked("u@paayh.com", rawDev, Date.now())).toBe(true);
      mode = "non_array";
      expect(await isDeviceSessionRevoked("u@paayh.com", rawDev, Date.now())).toBe(true);
      mode = "col_missing_42703";
      expect(await isDeviceSessionRevoked("u@paayh.com", rawDev, Date.now())).toBe(true);
      // Error was NOT cached -> next healthy DB read succeeds immediately
      mode = "ok_empty";
      expect(await isDeviceSessionRevoked("u@paayh.com", rawDev, Date.now())).toBe(false);
      expect(dbMock.from).toHaveBeenCalledTimes(4);

      // Corrupt revoked_at fails closed
      resetDeviceRevocationCacheForTest();
      mode = "corrupt";
      expect(await isDeviceSessionRevoked("u@paayh.com", rawDev, Date.now())).toBe(true);

      // Missing table (42P01) before migration avoids locking out users
      resetDeviceRevocationCacheForTest();
      mode = "table_missing_42p01";
      expect(await isDeviceSessionRevoked("u@paayh.com", rawDev, Date.now())).toBe(false);
    });

    it("coalesces concurrent outage DB lookups via singleflight and clears cache + warns on markDevicesRevokedInRedis failure", async () => {
      const resolvers: Array<(v: { data: unknown; error: unknown }) => void> = [];
      let resolveMode: "defer" | "immediate_revoked" = "defer";
      const revIso = new Date(Date.now() - 5_000).toISOString();
      const dbMock = makeUserSessionsMock(() => {
        if (resolveMode === "immediate_revoked") {
          return Promise.resolve({ data: [{ revoked_at: revIso }], error: null });
        }
        return new Promise<{ data: unknown; error: unknown }>((resolve) => {
          resolvers.push(resolve);
        });
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      let redisReady = false;
      const pipeExec = vi.fn(async () => [[new Error("READONLY"), null]]);

      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(),
          pipeline: vi.fn(() => ({
            set: vi.fn().mockReturnThis(),
            exec: pipeExec,
          })),
        },
        isRedisReady: () => redisReady,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: dbMock.from },
      }));

      const {
        isDeviceSessionRevoked,
        markDevicesRevokedInRedis,
        hashDeviceId,
        resetDeviceRevocationCacheForTest,
      } = await import("../security/deviceSessions");
      resetDeviceRevocationCacheForTest();

      const rawDev = "55555555-5555-4555-8555-555555555555";
      const devHash = hashDeviceId(rawDev);

      // 1. Singleflight: 3 concurrent outage calls coalesce onto exactly 1 DB query
      const p1 = isDeviceSessionRevoked("sf@paayh.com", rawDev, Date.now());
      const p2 = isDeviceSessionRevoked("sf@paayh.com", rawDev, Date.now());
      const p3 = isDeviceSessionRevoked("sf@paayh.com", rawDev, Date.now());

      while (resolvers.length === 0) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(dbMock.from).toHaveBeenCalledTimes(1);
      resolvers.shift()!({ data: [], error: null });
      expect(await Promise.all([p1, p2, p3])).toEqual([false, false, false]);
      expect(dbMock.from).toHaveBeenCalledTimes(1);

      // 2. Version guard: revoke during an in-flight stale DB lookup must prevent stale `[]` from caching
      resetDeviceRevocationCacheForTest();
      dbMock.from.mockClear();
      const staleP = isDeviceSessionRevoked("sf@paayh.com", rawDev, Date.now() - 10_000);
      while (resolvers.length === 0) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const offlineWriteOk = await markDevicesRevokedInRedis("sf@paayh.com", [devHash]);
      expect(offlineWriteOk).toBe(false);
      expect(warnSpy).toHaveBeenCalled();

      resolvers.shift()!({ data: [], error: null });
      expect(await staleP).toBe(false);

      // Next call MUST re-query Postgres (stale `[]` was NOT cached!) and see the revocation
      resolveMode = "immediate_revoked";
      expect(await isDeviceSessionRevoked("sf@paayh.com", rawDev, Date.now() - 10_000)).toBe(true);
      expect(dbMock.from).toHaveBeenCalledTimes(2);

      // 3. Pipeline error when Redis is ready also warns and returns false
      redisReady = true;
      warnSpy.mockClear();
      const pipeWriteOk = await markDevicesRevokedInRedis("sf@paayh.com", [devHash]);
      expect(pipeWriteOk).toBe(false);
      expect(warnSpy).toHaveBeenCalled();
    });

    it("end-to-end: authHelper rejects spoofed x-device-id header when HttpOnly paayh_device_id cookie is revoked during Redis outage", async () => {
      const revokedDev = "66666666-6666-4666-8666-666666666666";
      const spoofedDev = "77777777-7777-4777-8777-777777777777";
      const iatMs = Date.now() - 60_000;
      const revIso = new Date(Date.now() - 10_000).toISOString();

      const dbMock = makeUserSessionsMock(async () => ({
        data: [{ revoked_at: revIso }],
        error: null,
      }));
      vi.spyOn(console, "warn").mockImplementation(() => {});

      vi.doMock("../auth/bearerAndAdminVerifier", () => ({
        MAX_CACHE_SIZE: 5000,
        tokenCache: new Map(),
        verifyAdminUserCore: vi.fn(),
        resolveAuthenticatedEmailCore: vi.fn(async () => ({
          email: "victim@paayh.com",
          iatMs,
        })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn() },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: dbMock.from },
      }));
      vi.doMock("../security/securitySignals", () => ({
        markUserOnline: vi.fn(),
        recordSecuritySignal: vi.fn(),
      }));

      const { getAuthenticatedEmailWithBlockInfo } = await import("../authHelper");
      const req = new NextRequest("https://paayh.com/api/profile", {
        headers: {
          cookie: `paayh_device_id=${revokedDev}`,
          "x-device-id": spoofedDev,
        },
      });
      const out = await getAuthenticatedEmailWithBlockInfo(req);
      expect(out.email).toBeNull();
      expect(dbMock.calls[0]?.filters).toContainEqual([
        "eq",
        "device_id",
        crypto.createHash("sha256").update(`paayh_dev_v1:${revokedDev}`).digest("hex"),
      ]);
    });

    it("blocks duplicate cookie tossing, cookie flooding, malformed cookies, missing req.cookies mocks, truncated pipeline exec, and unexpected throws in authHelper", async () => {
      const spoofedDev = "88888888-8888-4888-8888-888888888888";
      const revokedDev = "99999999-9999-4999-8999-999999999999";
      const revokedHash = crypto
        .createHash("sha256")
        .update(`paayh_dev_v1:${revokedDev}`)
        .digest("hex");
      const revIso = new Date(Date.now() - 5_000).toISOString();
      const iatMs = Date.now() - 60_000;
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const {
        getDeviceIdCandidatesFromRequest,
        getRawDeviceIdFromRequest,
        markDevicesRevokedInRedis,
      } = await import("../security/deviceSessions");

      // Header-only request double (no req.cookies object) still prefers cookie over x-device-id
      const headerOnlyReq = {
        headers: new Headers({
          cookie: `paayh_device_id=${revokedDev}`,
          "x-device-id": spoofedDev,
        }),
      } as unknown as NextRequest;
      expect(getRawDeviceIdFromRequest(headerOnlyReq)).toBe(revokedDev);

      // Duplicate identical cookies deduplicate to 1 candidate
      const dupSameReq = new NextRequest("https://paayh.com/api/profile", {
        headers: { cookie: `paayh_device_id=${spoofedDev}; paayh_device_id=${spoofedDev}` },
      });
      expect(getDeviceIdCandidatesFromRequest(dupSameReq)).toEqual({
        deviceIds: [spoofedDev],
        invalidCookie: false,
      });

      // Cookie tossing returns both distinct cookies; flooding >5 fails closed
      const tossReq = new NextRequest("https://paayh.com/api/profile", {
        headers: { cookie: `paayh_device_id=${spoofedDev}; paayh_device_id=${revokedDev}` },
      });
      expect(getDeviceIdCandidatesFromRequest(tossReq)).toEqual({
        deviceIds: [spoofedDev, revokedDev],
        invalidCookie: false,
      });
      const floodCookie = [1, 2, 3, 4, 5, 6]
        .map((n) => `paayh_device_id=aaaaaaaa-aaaa-4aaa-8aaa-00000000000${n}`)
        .join("; ");
      const floodReq = new NextRequest("https://paayh.com/api/profile", {
        headers: { cookie: floodCookie },
      });
      expect(getDeviceIdCandidatesFromRequest(floodReq)).toEqual({
        deviceIds: [],
        invalidCookie: true,
      });

      // Truncated Redis pipeline result warns and returns false
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(),
          pipeline: vi.fn(() => ({
            set: vi.fn().mockReturnThis(),
            exec: vi.fn(async () => []),
          })),
        },
        isRedisReady: () => true,
      }));
      vi.resetModules();
      const { markDevicesRevokedInRedis: markTruncated } = await import("../security/deviceSessions");
      expect(await markTruncated("trunc@paayh.com", [revokedHash])).toBe(false);
      expect(warnSpy).toHaveBeenCalled();

      // Suppress unused warning check for earlier import
      expect(typeof markDevicesRevokedInRedis).toBe("function");

      // authHelper: cookie tossing catches revoked second cookie, malformed/flood fails closed,
      // and unexpected throw in isDeviceSessionRevoked fails closed (never swallowed!)
      vi.resetModules();
      vi.doMock("../auth/bearerAndAdminVerifier", () => ({
        MAX_CACHE_SIZE: 5000,
        tokenCache: new Map(),
        verifyAdminUserCore: vi.fn(),
        resolveAuthenticatedEmailCore: vi.fn(async () => ({
          email: "victim@paayh.com",
          iatMs,
        })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn() },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => {
            let currentDev = "";
            const chain: Record<string, unknown> = {
              select: () => chain,
              eq: (_col: string, val: string) => {
                if (_col === "device_id") currentDev = val;
                return chain;
              },
              not: () => chain,
              order: () => chain,
              limit: async () => {
                return currentDev === revokedHash
                  ? { data: [{ revoked_at: revIso }], error: null }
                  : { data: [], error: null };
              },
            };
            return chain;
          }),
        },
      }));
      vi.doMock("../security/securitySignals", () => ({
        markUserOnline: vi.fn(),
        recordSecuritySignal: vi.fn(),
      }));

      const { getAuthenticatedEmailWithBlockInfo } = await import("../authHelper");
      expect((await getAuthenticatedEmailWithBlockInfo(tossReq)).email).toBeNull();
      expect((await getAuthenticatedEmailWithBlockInfo(floodReq)).email).toBeNull();
      expect(
        (
          await getAuthenticatedEmailWithBlockInfo(
            new NextRequest("https://paayh.com/api/profile", {
              headers: { cookie: "paayh_device_id=short" },
            }),
          )
        ).email,
      ).toBeNull();

      // Unexpected throw in isDeviceSessionRevoked fails closed
      vi.resetModules();
      vi.doMock("../auth/bearerAndAdminVerifier", () => ({
        MAX_CACHE_SIZE: 5000,
        tokenCache: new Map(),
        verifyAdminUserCore: vi.fn(),
        resolveAuthenticatedEmailCore: vi.fn(async () => ({
          email: "victim@paayh.com",
          iatMs,
        })),
      }));
      vi.doMock("../security/deviceSessions", () => ({
        getDeviceIdCandidatesFromRequest: () => ({ deviceIds: [spoofedDev], invalidCookie: false }),
        isDeviceSessionRevoked: vi.fn(async () => {
          throw new Error("unexpected runtime failure");
        }),
        recordActiveDeviceSession: vi.fn(),
      }));
      vi.doMock("../security/securitySignals", () => ({
        markUserOnline: vi.fn(),
        recordSecuritySignal: vi.fn(),
      }));
      const { getAuthenticatedEmailWithBlockInfo: getEmailThrow } = await import("../authHelper");
      warnSpy.mockClear();
      expect(
        (
          await getEmailThrow(
            new NextRequest("https://paayh.com/api/profile", {
              headers: { cookie: `paayh_device_id=${spoofedDev}` },
            }),
          )
        ).email,
      ).toBeNull();
      expect(warnSpy).toHaveBeenCalled();
    });
  });

  describe("Edge _shared/auth.ts and user-action/sessions.ts", () => {
    it("prefers paayh_device_id cookie over x-device-id, checks user_sessions.revoked_at on Upstash outage, preserves P0-1, and fails closed", async () => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
      const pubJwk = { ...publicKey.export({ format: "jwk" }), kid: "k-p02", use: "sig" };

      const authMod = loadEdgeModule("supabase/functions/_shared/auth.ts", {
        moduleExports: {
          "./accountBlock.ts": {
            evaluateAccountBlockRows: vi.fn(),
            checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
          },
        },
      });
      const getVerifiedUserEmail = authMod.getVerifiedUserEmail as (req: Request) => Promise<string | null>;
      const invalidateEdgeAuthCacheForUser = authMod.invalidateEdgeAuthCacheForUser as (e: string) => void;

      const revokedCookieDev = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const spoofedHdrDev = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const revokedHash = crypto
        .createHash("sha256")
        .update(`paayh_dev_v1:${revokedCookieDev}`)
        .digest("hex");

      const nowSec = Math.floor(Date.now() / 1000);
      const revokedMs = nowSec * 1000 - 1500;
      const revokedIso = new Date(revokedMs).toISOString();

      let upstashMode: "healthy_null" | "down_500" | "quota_402" | "truncated_pipeline" = "down_500";
      let userSessionsMode:
        | "revoked"
        | "error_500"
        | "non_array"
        | "corrupt"
        | "not_found_42p01"
        | "plain_404"
        | "html_404_with_code"
        | "empty" = "revoked";
      let pgCalls = 0;
      let lastUserSessionsUrl = "";

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = typeof init?.body === "string" ? init.body : undefined;
        if (url.includes("/.well-known/jwks.json")) {
          return new Response(JSON.stringify({ keys: [pubJwk] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/get/")) {
          if (upstashMode === "quota_402") return new Response("quota exceeded", { status: 402 });
          if (upstashMode === "down_500") return new Response("err", { status: 500 });
          return new Response(JSON.stringify({ result: null }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/pipeline")) {
          if (upstashMode === "quota_402") return new Response("quota exceeded", { status: 402 });
          if (upstashMode === "down_500") return new Response("err", { status: 500 });
          if (upstashMode === "truncated_pipeline") {
            return new Response(JSON.stringify([{ result: null }]), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          const cmds = JSON.parse(body || "[]") as string[][];
          return new Response(JSON.stringify(cmds.map(() => ({ result: null }))), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/rest/v1/users")) {
          pgCalls += 1;
          return new Response(JSON.stringify([{ sessions_revoked_at: null }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/rest/v1/user_sessions")) {
          pgCalls += 1;
          lastUserSessionsUrl = url;
          if (userSessionsMode === "error_500") return new Response("db down", { status: 500 });
          if (userSessionsMode === "non_array") {
            return new Response(JSON.stringify({ bad: true }), { status: 200 });
          }
          if (userSessionsMode === "corrupt") {
            return new Response(JSON.stringify([{ revoked_at: "bad-date" }]), { status: 200 });
          }
          if (userSessionsMode === "not_found_42p01") {
            return new Response(JSON.stringify({ code: "42P01", message: "relation does not exist" }), {
              status: 404,
            });
          }
          if (userSessionsMode === "plain_404") {
            return new Response("Not found", { status: 404 });
          }
          if (userSessionsMode === "html_404_with_code") {
            return new Response("<html>Proxy error PGRST205 42P01</html>", { status: 404 });
          }
          if (userSessionsMode === "empty") {
            return new Response(JSON.stringify([]), { status: 200 });
          }
          if (url.includes(`device_id=eq.${revokedHash}`)) {
            return new Response(JSON.stringify([{ revoked_at: revokedIso }]), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch;

      const makeReq = (claims: Record<string, unknown>, headers: Record<string, string>) => {
        const jwt = makeSignedRs256Jwt(privateKey, "k-p02", {
          iss: "https://auth.paayh.com",
          aud: "test-web-client-id",
          sub: "auth0|p02",
          email: "user@test.com",
          email_verified: true,
          exp: nowSec + 3600,
          ...claims,
        });
        return new Request("https://example.supabase.co/functions/v1/user-action", {
          method: "POST",
          headers: { Authorization: `Bearer ${jwt}`, ...headers },
        });
      };

      // 1. Healthy Redis miss -> 0 PG calls
      upstashMode = "healthy_null";
      expect(
        await getVerifiedUserEmail(
          makeReq({ iat: nowSec - 10 }, { cookie: `paayh_device_id=${revokedCookieDev}` }),
        ),
      ).toBe("user@test.com");
      expect(pgCalls).toBe(0);

      // 2. Upstash outage + spoofed x-device-id header + revoked cookie (and decoy cookie prefix!) -> REJECTED!
      invalidateEdgeAuthCacheForUser("user@test.com");
      upstashMode = "down_500";
      userSessionsMode = "revoked";
      expect(
        await getVerifiedUserEmail(
          makeReq(
            { iat: nowSec - 5 },
            {
              cookie: `other_paayh_device_id=${spoofedHdrDev}; paayh_device_id=${revokedCookieDev}`,
              "x-device-id": spoofedHdrDev,
            },
          ),
        ),
      ).toBeNull();
      expect(lastUserSessionsUrl).toContain(`device_id=eq.${revokedHash}`);
      expect(lastUserSessionsUrl).toContain("revoked_at=not.is.null");
      expect(lastUserSessionsUrl).toContain("order=revoked_at.desc");
      expect(lastUserSessionsUrl).toContain("limit=1");

      // 3. Missing iat claim during Upstash outage -> REJECTED (fail closed)
      expect(
        await getVerifiedUserEmail(makeReq({}, { cookie: `paayh_device_id=${revokedCookieDev}` })),
      ).toBeNull();

      // 4. Strictly newer JWT during Upstash outage -> ALLOWED (P0-1 preserved!)
      expect(
        await getVerifiedUserEmail(
          makeReq({ iat: nowSec }, { cookie: `paayh_device_id=${revokedCookieDev}` }),
        ),
      ).toBe("user@test.com");

      // 5. Both Upstash and Postgres user_sessions fail -> fail closed (and never cache failure)
      invalidateEdgeAuthCacheForUser("user@test.com");
      for (const badMode of ["error_500", "non_array", "corrupt", "plain_404", "html_404_with_code"] as const) {
        userSessionsMode = badMode;
        expect(
          await getVerifiedUserEmail(
            makeReq({ iat: nowSec + 1 }, { "x-device-id": revokedCookieDev }),
          ),
          `mode=${badMode}`,
        ).toBeNull();
      }

      // 5b. Cookie tossing, malformed cookie, and cookie flood fail closed; truncated pipeline falls back to PG
      userSessionsMode = "revoked";
      expect(
        await getVerifiedUserEmail(
          makeReq(
            { iat: nowSec - 5 },
            { cookie: `paayh_device_id=${spoofedHdrDev}; paayh_device_id=${revokedCookieDev}` },
          ),
        ),
      ).toBeNull();
      expect(
        await getVerifiedUserEmail(
          makeReq({ iat: nowSec + 5 }, { cookie: "paayh_device_id=short" }),
        ),
      ).toBeNull();
      const edgeFloodCookie = [1, 2, 3, 4, 5, 6]
        .map((n) => `paayh_device_id=eeeeeeee-eeee-4eee-8eee-00000000000${n}`)
        .join("; ");
      expect(
        await getVerifiedUserEmail(
          makeReq({ iat: nowSec + 5 }, { cookie: edgeFloodCookie }),
        ),
      ).toBeNull();
      upstashMode = "truncated_pipeline";
      invalidateEdgeAuthCacheForUser("user@test.com");
      expect(
        await getVerifiedUserEmail(
          makeReq({ iat: nowSec - 5 }, { cookie: `paayh_device_id=${revokedCookieDev}` }),
        ),
      ).toBeNull();
      upstashMode = "down_500";

      // 6. Recovery after transient DB failure succeeds immediately
      userSessionsMode = "empty";
      expect(
        await getVerifiedUserEmail(
          makeReq({ iat: nowSec + 2 }, { "x-device-id": revokedCookieDev }),
        ),
      ).toBe("user@test.com");

      // 7. Missing table (404 + 42P01) does not lock out pre-migration deployments
      invalidateEdgeAuthCacheForUser("user@test.com");
      userSessionsMode = "not_found_42p01";
      expect(
        await getVerifiedUserEmail(
          makeReq({ iat: nowSec + 3 }, { "x-device-id": revokedCookieDev }),
        ),
      ).toBe("user@test.com");
    });

    it("Edge user-action/sessions.ts prefers cookie over header and warns + invalidates cache on Upstash write failure", async () => {
      const invalidateMock = vi.fn();
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      let pipeReturn: unknown = null;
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
            upstashPipeline: vi.fn(async () => pipeReturn),
          },
          "../_shared/auth.ts": {
            invalidateEdgeAuthCacheForUser: invalidateMock,
          },
          "../_shared/walletPin.ts": {
            recordLocalWalletRevocationEdge: vi.fn(),
          },
        },
      });

      const extractDeviceIdEdge = sessionsMod.extractDeviceIdEdge as (req: Request) => string;
      const handleRevokeSessionEdge = sessionsMod.handleRevokeSessionEdge as (
        supabase: unknown,
        cleanEmail: string,
        req: Request,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const cookieDev = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      const hdrDev = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      expect(
        extractDeviceIdEdge(
          new Request("https://example.test", {
            headers: { cookie: `paayh_device_id=${cookieDev}`, "x-device-id": hdrDev },
          }),
        ),
      ).toBe(cookieDev);
      expect(
        extractDeviceIdEdge(
          new Request("https://example.test", {
            headers: { cookie: "paayh_device_id=bad", "x-device-id": hdrDev },
          }),
        ),
      ).toBe("");
      expect(
        extractDeviceIdEdge(
          new Request("https://example.test", {
            headers: { cookie: `paayh_device_id=${cookieDev}; paayh_device_id=${hdrDev}` },
          }),
        ),
      ).toBe("");

      for (const badPipe of [null, [], { error: "malformed" }] as const) {
        pipeReturn = badPipe;
        warnSpy.mockClear();
        invalidateMock.mockClear();
        const res = await handleRevokeSessionEdge(
          {
            rpc: vi.fn(async () => ({
              data: { success: true, revokedCount: 1, revokedDeviceIds: ["a".repeat(64)] },
              error: null,
            })),
          },
          "user@test.com",
          new Request("https://example.test", {
            method: "POST",
            headers: { cookie: `paayh_device_id=${cookieDev}`, "x-device-id": hdrDev },
          }),
          { revokeAllOthers: true },
        );
        expect(res.status).toBe(200);
        expect(warnSpy).toHaveBeenCalled();
        expect(invalidateMock).toHaveBeenCalledWith("user@test.com");
      }
    });
  });
});

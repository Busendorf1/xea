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

describe("P0-1: Timestamped session:revoked_dev prevents 30-day self-lockout while keeping pre-revocation tokens rejected", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  describe("Web deviceSessions.ts", () => {
    it("isDeviceRevocationValueActive handles timestamps, legacy '1', corrupt values, and missing iatMs safely", async () => {
      const { isDeviceRevocationValueActive, MIN_REVOCATION_EPOCH_MS } = await import(
        "../security/deviceSessions"
      );

      expect(isDeviceRevocationValueActive(null, Date.now())).toBe(false);
      expect(isDeviceRevocationValueActive(undefined, Date.now())).toBe(false);
      expect(isDeviceRevocationValueActive("", Date.now())).toBe(false);
      expect(isDeviceRevocationValueActive("   ", Date.now())).toBe(false);

      // Legacy boolean "1" & corrupt/implausible values fail closed even with a brand-new JWT
      const nowMs = Date.now();
      for (const bad of ["1", "true", "revoked", "NaN", "-1", "0", "123abc", "999999999999", "1700000000.5"]) {
        expect(isDeviceRevocationValueActive(bad, nowMs), `raw=${bad}`).toBe(true);
      }

      const revokedMs = MIN_REVOCATION_EPOCH_MS + 500_000_000_000;
      // Missing/invalid iatMs fails closed
      expect(isDeviceRevocationValueActive(String(revokedMs), undefined)).toBe(true);
      expect(isDeviceRevocationValueActive(String(revokedMs), null)).toBe(true);
      expect(isDeviceRevocationValueActive(String(revokedMs), 0)).toBe(true);
      expect(isDeviceRevocationValueActive(String(revokedMs), -100)).toBe(true);
      expect(isDeviceRevocationValueActive(String(revokedMs), Number.NaN)).toBe(true);
      expect(isDeviceRevocationValueActive(String(revokedMs), Number.POSITIVE_INFINITY)).toBe(true);

      // Older or equal tokenIatMs stays rejected
      expect(isDeviceRevocationValueActive(String(revokedMs), revokedMs - 1000)).toBe(true);
      expect(isDeviceRevocationValueActive(String(revokedMs), revokedMs - 1)).toBe(true);
      expect(isDeviceRevocationValueActive(String(revokedMs), revokedMs)).toBe(true);

      // Strictly newer verified JWT is allowed
      expect(isDeviceRevocationValueActive(String(revokedMs), revokedMs + 1)).toBe(false);
      expect(isDeviceRevocationValueActive(String(revokedMs), revokedMs + 1000)).toBe(false);
    });

    it("stores numeric ms timestamp on endCurrentDeviceSession / markDevicesRevokedInRedis and compares tokenIatMs", async () => {
      const redisStore = new Map<string, string>();
      const delMock = vi.fn(async (k: string) => {
        redisStore.delete(k);
        return 1;
      });
      const setMock = vi.fn(async (k: string, v: string) => {
        redisStore.set(k, v);
        return "OK";
      });
      const mockPipe = {
        set: vi.fn((k: string, v: string) => {
          redisStore.set(k, v);
          return mockPipe;
        }),
        exec: vi.fn(async () => []),
      };

      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
          set: setMock,
          del: delMock,
          pipeline: vi.fn(() => mockPipe),
        },
        isRedisReady: () => true,
      }));
      const rpcMock = vi.fn(async () => ({ data: { success: true }, error: null }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcMock },
      }));

      const {
        endCurrentDeviceSession,
        hashDeviceId,
        isDeviceSessionRevoked,
        deviceRevokedRedisKey,
      } = await import("../security/deviceSessions");

      const rawDev = "11111111-1111-4111-8111-111111111111";
      const hash = hashDeviceId(rawDev);
      const logoutMs = Date.now();

      await endCurrentDeviceSession("user@paayh.com", rawDev, "signout", logoutMs);

      const stored = redisStore.get(deviceRevokedRedisKey("user@paayh.com", hash));
      expect(stored).toBe(String(Math.floor(logoutMs)));
      expect(stored).not.toBe("1");

      // Old JWT before logout -> rejected
      expect(await isDeviceSessionRevoked("user@paayh.com", rawDev, logoutMs - 2000)).toBe(true);
      // Same-ms JWT -> rejected
      expect(await isDeviceSessionRevoked("user@paayh.com", rawDev, logoutMs)).toBe(true);
      // Missing iatMs -> rejected (fail closed)
      expect(await isDeviceSessionRevoked("user@paayh.com", rawDev, undefined)).toBe(true);
      // New JWT issued strictly after logout -> ALLOWED!
      expect(await isDeviceSessionRevoked("user@paayh.com", rawDev, logoutMs + 1000)).toBe(false);

      // Legacy "1" key -> rejected even for newer JWT
      redisStore.set(deviceRevokedRedisKey("user@paayh.com", hash), "1");
      expect(await isDeviceSessionRevoked("user@paayh.com", rawDev, logoutMs + 10_000)).toBe(true);
    });

    it("recordActiveDeviceSession uses Postgres revokedAt timestamp and never blindly deletes session:revoked_dev on forceNew", async () => {
      const redisStore = new Map<string, string>();
      const delMock = vi.fn(async (k: string) => {
        redisStore.delete(k);
        return 1;
      });
      const setMock = vi.fn(async (k: string, v: string) => {
        redisStore.set(k, v);
        return "OK";
      });

      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
          set: setMock,
          del: delMock,
        },
        isRedisReady: () => true,
      }));

      const pgRevokedMs = Date.now() - 60_000;
      const pgRevokedIso = new Date(pgRevokedMs).toISOString();
      let mode: "revoked_with_ts" | "new_session" = "revoked_with_ts";

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => {
            if (mode === "revoked_with_ts") {
              return {
                data: { success: true, revoked: true, reason: "signout", revokedAt: pgRevokedIso },
                error: null,
              };
            }
            return {
              data: { success: true, revoked: false, isNew: true, sessionId: "sess-2" },
              error: null,
            };
          }),
        },
      }));

      const { recordActiveDeviceSession, hashDeviceId, deviceRevokedRedisKey } = await import(
        "../security/deviceSessions"
      );

      const rawDev = "22222222-2222-4222-8222-222222222222";
      const key = deviceRevokedRedisKey("user@paayh.com", hashDeviceId(rawDev));
      const req = new NextRequest("https://paayh.com/api/profile/sessions", {
        headers: { "x-device-id": rawDev },
      });

      const res1 = await recordActiveDeviceSession(req, "user@paayh.com", rawDev, { force: true });
      expect(res1.revoked).toBe(true);
      expect(redisStore.get(key)).toBe(String(pgRevokedMs));

      // Subsequent forceNew (x-session-start: 1) must NOT delete the timestamped revocation key
      mode = "new_session";
      const res2 = await recordActiveDeviceSession(req, "user@paayh.com", rawDev, {
        force: true,
        forceNew: true,
        sessionEpoch: Date.now(),
      });
      expect(res2.revoked).toBe(false);
      expect(delMock).not.toHaveBeenCalledWith(key);
      expect(redisStore.get(key)).toBe(String(pgRevokedMs));
    });

    it("authHelper forwards verified JWT iatMs to isDeviceSessionRevoked and recordActiveDeviceSession", async () => {
      const iatMs = Date.now() - 2_000;
      const isRevokedMock = vi.fn(async () => false);
      const recordMock = vi.fn(async () => ({ revoked: false }));

      vi.doMock("../auth/bearerAndAdminVerifier", () => ({
        MAX_CACHE_SIZE: 5000,
        tokenCache: new Map(),
        verifyAdminUserCore: vi.fn(),
        resolveAuthenticatedEmailCore: vi.fn(async () => ({
          email: "user@paayh.com",
          iatMs,
        })),
      }));
      vi.doMock("../security/deviceSessions", () => ({
        getRawDeviceIdFromRequest: () => "33333333-3333-4333-8333-333333333333",
        isDeviceSessionRevoked: isRevokedMock,
        recordActiveDeviceSession: recordMock,
      }));
      vi.doMock("../security/securitySignals", () => ({
        markUserOnline: vi.fn(),
        recordSecuritySignal: vi.fn(),
      }));

      const { getAuthenticatedEmailWithBlockInfo } = await import("../authHelper");
      const req = new NextRequest("https://paayh.com/api/profile", {
        headers: {
          Authorization: "Bearer fake-token",
          "x-device-id": "33333333-3333-4333-8333-333333333333",
        },
      });

      const out = await getAuthenticatedEmailWithBlockInfo(req);
      expect(out.email).toBe("user@paayh.com");
      expect(isRevokedMock).toHaveBeenCalledWith(
        "user@paayh.com",
        "33333333-3333-4333-8333-333333333333",
        iatMs,
      );
      expect(recordMock).toHaveBeenCalledWith(
        req,
        "user@paayh.com",
        "33333333-3333-4333-8333-333333333333",
        { sessionEpoch: iatMs },
      );
    });
  });

  describe("Edge _shared/auth.ts and user-action/sessions.ts", () => {
    it("allows a strictly newer RS256 JWT while rejecting old, same-second, missing-iat, and legacy '1' revocations", async () => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
      const pubJwk = { ...publicKey.export({ format: "jwk" }), kid: "k-p01", use: "sig" };

      const authMod = loadEdgeModule("supabase/functions/_shared/auth.ts", {
        moduleExports: {
          "./accountBlock.ts": {
            evaluateAccountBlockRows: vi.fn(),
            checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
          },
        },
      });
      const getVerifiedUserEmail = authMod.getVerifiedUserEmail as (
        req: Request,
      ) => Promise<string | null>;

      const deviceId = "44444444-4444-4444-8444-444444444444";
      const deviceHash = crypto.createHash("sha256").update(`paayh_dev_v1:${deviceId}`).digest("hex");
      const nowSec = Math.floor(Date.now() / 1000);
      const revokedMs = nowSec * 1000 - 1500; // e.g., logged out 1.5s ago
      let redisRevokedValue: string | null = String(revokedMs);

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
          return new Response(JSON.stringify({ result: null }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/pipeline")) {
          const cmds = JSON.parse(body || "[]") as string[][];
          return new Response(
            JSON.stringify(
              cmds.map((cmd) => ({
                result:
                  cmd[1] === `session:revoked_dev:user@test.com:${deviceHash}`
                    ? redisRevokedValue
                    : null,
              })),
            ),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch;

      const makeJwtReq = (claims: Record<string, unknown>) => {
        const jwt = makeSignedRs256Jwt(privateKey, "k-p01", {
          iss: "https://auth.paayh.com",
          aud: "test-web-client-id",
          sub: "auth0|p01",
          email: "user@test.com",
          email_verified: true,
          exp: nowSec + 3600,
          ...claims,
        });
        return new Request("https://example.supabase.co/functions/v1/user-action", {
          method: "POST",
          headers: { Authorization: `Bearer ${jwt}`, "x-device-id": deviceId },
        });
      };

      // 1. Old pre-revocation JWT (iat 5s before logout) -> REJECTED
      expect(await getVerifiedUserEmail(makeJwtReq({ iat: nowSec - 5 }))).toBeNull();

      // 2. Same-second JWT (iat*1000 < revokedMs when revoked mid-second) -> REJECTED
      redisRevokedValue = String(nowSec * 1000 + 500);
      expect(await getVerifiedUserEmail(makeJwtReq({ iat: nowSec }))).toBeNull();

      // 3. JWT missing `iat` claim -> REJECTED (fail closed)
      expect(await getVerifiedUserEmail(makeJwtReq({}))).toBeNull();

      // 4. Brand-new JWT issued strictly after revocation -> ALLOWED!
      redisRevokedValue = String(nowSec * 1000 - 1500);
      expect(await getVerifiedUserEmail(makeJwtReq({ iat: nowSec }))).toBe("user@test.com");

      // 5. Legacy boolean "1" key -> REJECTED even for a brand-new JWT (fail closed)
      redisRevokedValue = "1";
      expect(await getVerifiedUserEmail(makeJwtReq({ iat: nowSec + 10 }))).toBeNull();
    });

    it("Edge user-action/sessions.ts writes ms timestamps (not '1') and keeps session:revoked_dev intact on x-session-start", async () => {
      const pipelineCalls: Array<Array<Array<string | number>>> = [];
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
            recordLocalWalletRevocationEdge: vi.fn(),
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

      const rawDev = "55555555-5555-4555-8555-555555555555";
      const devHash = crypto.createHash("sha256").update(`paayh_dev_v1:${rawDev}`).digest("hex");
      const targetHash = "deadbeef".repeat(8);
      const pgRevokedMs = Date.now() - 120_000;
      const pgRevokedIso = new Date(pgRevokedMs).toISOString();

      const mockSupabaseRevoke = {
        rpc: vi.fn(async () => ({
          data: { success: true, revokedCount: 1, revokedDeviceIds: [targetHash] },
          error: null,
        })),
      };

      const beforeMs = Date.now();
      const revRes = await handleRevokeSessionEdge(
        mockSupabaseRevoke,
        "user@test.com",
        new Request("https://example.supabase.co/functions/v1/user-action", {
          method: "POST",
          headers: { "x-device-id": rawDev },
        }),
        { revokeAllOthers: true },
      );
      expect(revRes.status).toBe(200);
      const revCmd = pipelineCalls[0]?.[0];
      expect(revCmd?.[0]).toBe("SET");
      expect(revCmd?.[1]).toBe(`session:revoked_dev:user@test.com:${targetHash}`);
      expect(revCmd?.[2]).not.toBe("1");
      expect(Number(revCmd?.[2])).toBeGreaterThanOrEqual(beforeMs);

      // List sessions touch returning revoked: true with revokedAt -> writes exact pgRevokedMs
      pipelineCalls.length = 0;
      const mockSupabaseTouchRevoked = {
        rpc: vi.fn(async () => ({
          data: { success: true, revoked: true, reason: "signout", revokedAt: pgRevokedIso },
          error: null,
        })),
      };
      const touchRes = await handleListSessionsEdge(
        mockSupabaseTouchRevoked,
        "user@test.com",
        new Request("https://example.supabase.co/functions/v1/user-action", {
          method: "POST",
          headers: { "x-device-id": rawDev },
        }),
      );
      expect(touchRes.status).toBe(401);
      const setRevCmd = pipelineCalls.flat().find((c) => c[0] === "SET" && String(c[1]).startsWith("session:revoked_dev:"));
      expect(setRevCmd?.[1]).toBe(`session:revoked_dev:user@test.com:${devHash}`);
      expect(setRevCmd?.[2]).toBe(String(pgRevokedMs));

      // List sessions with x-session-start: 1 must NOT delete session:revoked_dev
      pipelineCalls.length = 0;
      const mockSupabaseForceNew = {
        rpc: vi.fn(async () => ({
          data: { success: true, revoked: false, isNew: true },
          error: null,
        })),
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              is: vi.fn(() => ({
                order: vi.fn(() => ({
                  limit: vi.fn(async () => ({ data: [], error: null })),
                })),
              })),
            })),
          })),
        })),
      };
      const startRes = await handleListSessionsEdge(
        mockSupabaseForceNew,
        "user@test.com",
        new Request("https://example.supabase.co/functions/v1/user-action", {
          method: "POST",
          headers: { "x-device-id": rawDev, "x-session-start": "1" },
        }),
      );
      expect(startRes.status).toBe(200);
      expect(pipelineCalls.flat().some((c) => c[0] === "DEL")).toBe(false);
    });

    it("Edge getVerifiedUserIdentity returns iatMs and handleListSessionsEdge forwards it as p_session_epoch on non-start polls", async () => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
      const pubJwk = { ...publicKey.export({ format: "jwk" }), kid: "k-id", use: "sig" };

      const authMod = loadEdgeModule("supabase/functions/_shared/auth.ts", {
        moduleExports: {
          "./accountBlock.ts": {
            evaluateAccountBlockRows: vi.fn(),
            checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
          },
        },
      });
      const getVerifiedUserIdentity = authMod.getVerifiedUserIdentity as (
        req: Request,
      ) => Promise<{ email: string; iatMs?: number } | null>;

      const nowSec = Math.floor(Date.now() / 1000);
      const jwt = makeSignedRs256Jwt(privateKey, "k-id", {
        iss: "https://auth.paayh.com",
        aud: "test-web-client-id",
        sub: "auth0|p01-id",
        email: "user@test.com",
        email_verified: true,
        iat: nowSec,
        exp: nowSec + 3600,
      });

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/.well-known/jwks.json")) {
          return new Response(JSON.stringify({ keys: [pubJwk] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/get/")) {
          return new Response(JSON.stringify({ result: null }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/pipeline")) {
          return new Response(JSON.stringify([{ result: null }, { result: null }]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch;

      const req = new Request("https://example.supabase.co/functions/v1/user-action", {
        method: "POST",
        headers: { Authorization: `Bearer ${jwt}` },
      });

      const id1 = await getVerifiedUserIdentity(req);
      expect(id1).toEqual({ email: "user@test.com", iatMs: nowSec * 1000 });
      // L1 cache hit also preserves iatMs
      const id2 = await getVerifiedUserIdentity(req);
      expect(id2).toEqual({ email: "user@test.com", iatMs: nowSec * 1000 });

      // handleListSessionsEdge forwards verified tokenIatMs as p_session_epoch on non-start poll
      const capturedParams: Array<Record<string, unknown>> = [];
      const sessionsMod = loadEdgeModule("supabase/functions/user-action/sessions.ts", {
        moduleExports: {
          "../_shared/cors.ts": {
            jsonResponse: (data: unknown, status = 200) =>
              new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
            errorResponse: (error: string, status = 400) =>
              new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } }),
          },
          "../_shared/rateLimit.ts": {
            upstashPipeline: vi.fn(async (cmds: Array<Array<string | number>>) =>
              cmds.map(() => ({ result: "OK" })),
            ),
          },
          "../_shared/auth.ts": { invalidateEdgeAuthCacheForUser: vi.fn() },
          "../_shared/walletPin.ts": { recordLocalWalletRevocationEdge: vi.fn() },
        },
      });
      const handleListSessionsEdge = sessionsMod.handleListSessionsEdge as (
        supabase: unknown,
        cleanEmail: string,
        req: Request,
        body?: Record<string, unknown>,
        tokenIatMs?: number,
      ) => Promise<Response>;

      const mockSupabase = {
        rpc: vi.fn(async (_fn: string, params: Record<string, unknown>) => {
          capturedParams.push(params);
          return { data: { success: true, revoked: false }, error: null };
        }),
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              is: vi.fn(() => ({
                order: vi.fn(() => ({
                  limit: vi.fn(async () => ({ data: [], error: null })),
                })),
              })),
            })),
          })),
        })),
      };

      const rawDev = "66666666-6666-4666-8666-666666666666";
      await handleListSessionsEdge(
        mockSupabase,
        "user@test.com",
        new Request("https://example.supabase.co/functions/v1/user-action", {
          method: "POST",
          headers: { "x-device-id": rawDev },
        }),
        {},
        nowSec * 1000,
      );
      expect(capturedParams[0]?.p_session_epoch).toBe(nowSec * 1000);

      // Missing tokenIatMs keeps p_session_epoch null (fails closed in Postgres)
      await handleListSessionsEdge(
        mockSupabase,
        "user@test.com",
        new Request("https://example.supabase.co/functions/v1/user-action", {
          method: "POST",
          headers: { "x-device-id": rawDev },
        }),
        {},
        undefined,
      );
      expect(capturedParams[1]?.p_session_epoch).toBeNull();
    });

    it("Web GET /api/profile/sessions and GET/POST /api/profile/session-history forward verified iatMs as sessionEpoch", async () => {
      const iatMs = Date.now() - 5_000;
      const recordMock = vi.fn(async () => ({ revoked: false }));

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "user@paayh.com"),
        getAuthenticatedEmailWithBlockInfo: vi.fn(async () => ({
          email: "user@paayh.com",
          iatMs,
        })),
        revokeUserTokensLocally: vi.fn(),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
          hincrby: vi.fn(async () => 1),
          expire: vi.fn(async () => 1),
          pipeline: vi.fn(() => {
            const p = {
              hincrby: vi.fn(() => p),
              expire: vi.fn(() => p),
              exec: vi.fn(async () => []),
            };
            return p;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/security/deviceSessions", async () => {
        const actual = await vi.importActual<typeof import("../security/deviceSessions")>(
          "../security/deviceSessions",
        );
        return {
          ...actual,
          recordActiveDeviceSession: recordMock,
        };
      });
      vi.doMock("@/lib/security/sessionHistoryService", () => ({
        getUserSessionHistory: vi.fn(async () => ({ items: [], nextCursor: null, hasMore: false })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ data: { success: true }, error: null })),
          from: vi.fn(() => ({
            select: vi.fn(() => ({
              eq: vi.fn(() => ({
                is: vi.fn(() => ({
                  order: vi.fn(() => ({
                    limit: vi.fn(async () => ({ data: [], error: null })),
                  })),
                })),
              })),
            })),
          })),
        },
      }));

      const rawDev = "77777777-7777-4777-8777-777777777777";
      const { GET: sessionsGet } = await import("../../app/api/profile/sessions/route");
      const sRes = await sessionsGet(
        new NextRequest("https://paayh.com/api/profile/sessions", {
          headers: { "x-device-id": rawDev },
        }),
      );
      expect(sRes.status).toBe(200);
      expect(recordMock).toHaveBeenLastCalledWith(
        expect.anything(),
        "user@paayh.com",
        rawDev,
        { force: false, forceNew: false, sessionEpoch: iatMs },
      );

      const { GET: histGet, POST: histPost } = await import(
        "../../app/api/profile/session-history/route"
      );
      const hgRes = await histGet(
        new NextRequest("https://paayh.com/api/profile/session-history?tab=sessions", {
          headers: { "x-device-id": rawDev },
        }),
      );
      expect(hgRes.status).toBe(200);
      expect(recordMock).toHaveBeenLastCalledWith(
        expect.anything(),
        "user@paayh.com",
        rawDev,
        { force: false, sessionEpoch: iatMs },
      );

      const hpRes = await histPost(
        new NextRequest("https://paayh.com/api/profile/session-history", {
          method: "POST",
          headers: { "x-device-id": rawDev, "content-type": "application/json" },
          body: JSON.stringify({ secondsDelta: 10, clicksDelta: 1 }),
        }),
      );
      expect(hpRes.status).toBe(200);
      expect(recordMock).toHaveBeenLastCalledWith(
        expect.anything(),
        "user@paayh.com",
        rawDev,
        { force: false, sessionEpoch: iatMs },
      );
    });
  });
});

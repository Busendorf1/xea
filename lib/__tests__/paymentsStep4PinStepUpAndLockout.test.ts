import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashWalletPinAsync } from "../security/piiCrypto";

const nodeRequire = createRequire(import.meta.url);
const yaml = nodeRequire("js-yaml") as { load: (input: string) => unknown };

const ORIG_ENV = { ...process.env };
const TEST_MASTER_KEY = "step4-test-master-secret-key-0123456789abcdef";
const TEST_OTP_SECRET = "step4-pin-reset-otp-hmac-secret-key-32chars!";
const REAUTH_URL = "/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in";
const UPSTASH_URL = "https://step4-upstash.test";
const UPSTASH_TOKEN = "step4-upstash-token";

function makeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.fakesig`;
}

function mintStepUpOtpToken(email: string, expMs: number, secret: string = TEST_OTP_SECRET): string {
  const expStr = String(expMs);
  const sigHex = crypto
    .createHmac("sha256", secret)
    .update(`pin_reset:${email.toLowerCase().trim()}:${expStr}`)
    .digest("hex");
  return `${expStr}:${sigHex}`;
}

function installDenoEnv(envMap: Record<string, string | undefined>) {
  (globalThis as unknown as { Deno: { env: { get: (k: string) => string | undefined } } }).Deno = {
    env: {
      get: (k: string) => envMap[k],
    },
  };
}

describe("Step 4 (P0-8, P0-9, P0-10) — Wallet PIN Step-Up Auth, Lockout Integrity & render.yaml", () => {
  const origFetch = globalThis.fetch;
  const fixedNowMs = Date.parse("2026-12-27T09:00:00.000Z");
  const fixedNowSec = Math.floor(fixedNowMs / 1000);

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = {
      ...ORIG_ENV,
      PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
      PIN_RESET_OTP_SECRET: TEST_OTP_SECRET,
      NEXT_PUBLIC_SUPABASE_URL: "https://step4-test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "step4-test-service-role-key",
    };
    vi.spyOn(Date, "now").mockReturnValue(fixedNowMs);
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    process.env = { ...ORIG_ENV };
    delete (globalThis as unknown as { Deno?: unknown }).Deno;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  describe("P0-8 — lib/auth0.ts beforeSessionSaved auth_time integrity", () => {
    it("does NOT fabricate loginAt = Date.now() when idTokenClaims.auth_time is absent, and records exact auth_time * 1000 when present", async () => {
      vi.doMock("@/lib/edgeRejoinHelper", () => ({
        clearSelfDeactivationForRejoinEdge: vi.fn().mockResolvedValue(undefined),
      }));
      const { beforeSessionSaved } = await import("../auth0");

      // 1. Missing auth_time (even with injected/forged loginAt or fresh iat) -> cleared, never Date.now()
      const missingAuthTime = {
        user: {
          sub: "auth0|no-auth-time",
          email: "stale@paayh.com",
          email_verified: true,
          iat: fixedNowSec,
          loginAt: fixedNowMs,
        } as Record<string, unknown>,
      };
      const savedMissing = await beforeSessionSaved(missingAuthTime);
      expect(savedMissing.user?.loginAt).toBeUndefined();
      expect(savedMissing.user?.authTime).toBeUndefined();

      // 2. Non-numeric auth_time -> ignored, never Date.now()
      const badAuthTime = {
        user: {
          sub: "auth0|bad-auth-time",
          email: "bad@paayh.com",
          email_verified: true,
          auth_time: String(fixedNowSec - 10),
        } as Record<string, unknown>,
      };
      const savedBad = await beforeSessionSaved(badAuthTime);
      expect(savedBad.user?.loginAt).toBeUndefined();
      expect(savedBad.user?.authTime).toBeUndefined();

      // 3. Stale SSO auth_time (2 hours ago) -> preserves exact auth_time * 1000 (NOT Date.now()!)
      const staleAuthTimeSec = fixedNowSec - 7200;
      const staleSession = {
        user: {
          sub: "auth0|stale-sso",
          email: "sso@paayh.com",
          email_verified: true,
          auth_time: staleAuthTimeSec,
          iat: fixedNowSec,
        } as Record<string, unknown>,
      };
      const savedStale = await beforeSessionSaved(staleSession);
      expect(savedStale.user?.loginAt).toBe(staleAuthTimeSec * 1000);
      expect(savedStale.user?.authTime).toBe(staleAuthTimeSec * 1000);
      expect(savedStale.user?.loginAt).not.toBe(fixedNowMs);

      // 4. auth_time supplied only in idToken JWT 2nd arg -> extracted accurately
      const freshAuthTimeSec = fixedNowSec - 45;
      const idTokOnlySession = {
        user: {
          sub: "auth0|idtok-only",
          email: "idtok@paayh.com",
          email_verified: true,
        } as Record<string, unknown>,
      };
      const savedFromIdTok = await beforeSessionSaved(
        idTokOnlySession,
        makeJwt({ auth_time: freshAuthTimeSec }),
      );
      expect(savedFromIdTok.user?.loginAt).toBe(freshAuthTimeSec * 1000);
      expect(savedFromIdTok.user?.authTime).toBe(freshAuthTimeSec * 1000);
    });
  });

  describe("P0-8 — Web pinStorageAndReset.ts strict auth_time step-up & fail-closed session errors", () => {
    async function setupWebReset(opts?: {
      sessionImpl?: () => Promise<unknown>;
      rpcImpl?: ReturnType<typeof vi.fn>;
      redisKv?: Map<string, string>;
    }) {
      const kv = opts?.redisKv ?? new Map<string, string>();
      const mockGetSession = vi.fn(opts?.sessionImpl ?? (async () => null));
      const mockRpc =
        opts?.rpcImpl ??
        vi.fn(async (fn: string) => {
          if (fn === "reset_wallet_pin_atomic") return { data: { success: true }, error: null };
          return { data: { is_locked: false, failed_attempts: 1, remaining_seconds: 0 }, error: null };
        });

      vi.doMock("@/lib/auth0", () => ({
        auth0: { getSession: mockGetSession },
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
        getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          pipeline: () => {
            const p: Record<string, unknown> = {
              set: () => p,
              del: () => p,
              exec: async () => [],
            };
            return p;
          },
          get: vi.fn(async (k: string) => kv.get(k) ?? null),
          set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
            if (args.includes("NX") && kv.has(k)) return null;
            kv.set(k, String(v));
            return "OK";
          }),
          del: vi.fn(async (...keys: string[]) => {
            for (const k of keys) kv.delete(k);
            return keys.length;
          }),
          eval: vi.fn(async () => [1, 2700]),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: mockRpc,
          from: vi.fn(() => ({
            insert: vi.fn().mockResolvedValue({ error: null }),
            update: vi.fn(() => ({
              eq: vi.fn().mockResolvedValue({ error: null }),
            })),
          })),
        },
      }));
      vi.doMock("@/lib/security/sessionHistoryService", () => ({
        recordUserSecurityEvent: vi.fn().mockResolvedValue(undefined),
      }));

      const { handleWalletPinReset } = await import("../../app/api/wallet/pin/pinStorageAndReset");
      return { handleWalletPinReset, mockRpc, mockGetSession, kv };
    }

    it("rejects Bearer JWT with recent iat and NO auth_time, stale auth_time (>5m), and future auth_time (>60s)", async () => {
      const email = "step4-web-reset@paayh.com";
      const { handleWalletPinReset, mockRpc } = await setupWebReset();

      const cases: Array<{ name: string; claims: Record<string, unknown> }> = [
        { name: "fresh iat only (no auth_time)", claims: { sub: "auth0|1", iat: fixedNowSec - 5 } },
        { name: "exact now iat only", claims: { sub: "auth0|2", iat: fixedNowSec } },
        { name: "stale auth_time 301s with fresh iat", claims: { auth_time: fixedNowSec - 301, iat: fixedNowSec - 5 } },
        { name: "future auth_time +61s", claims: { auth_time: fixedNowSec + 61 } },
      ];

      for (const c of cases) {
        const req = new NextRequest("https://paayh.com/api/wallet/pin", {
          method: "POST",
          headers: { Authorization: `Bearer ${makeJwt(c.claims)}` },
        });
        const res = await handleWalletPinReset({
          req,
          body: { confirmEmail: email, newPin: "8392", confirmPin: "8392" },
          emailLower: email,
          user: { id: "u-step4-1" },
          usePassphraseFallback: false,
          pinAttemptBucket: `wallet_pin_fail:${email}`,
          resetAttemptBucket: `wallet_pin_reset_fail:${email}`,
        });
        const json = await res.json();
        expect(res.status, c.name).toBe(403);
        expect(json.code, c.name).toBe("STEP_UP_AUTH_REQUIRED");
        expect(json.reauthUrl, c.name).toBe(REAUTH_URL);
      }
      expect(mockRpc).not.toHaveBeenCalledWith("reset_wallet_pin_atomic", expect.anything());
    });

    it("accepts Bearer JWT with fresh auth_time (<=300s) and rejects session with iat-only or throwing getSession() in non-prod", async () => {
      const email = "step4-web-ok@paayh.com";
      const { handleWalletPinReset, mockRpc, mockGetSession } = await setupWebReset({
        sessionImpl: async () => {
          throw new Error("cookie store unavailable");
        },
      });

      // 1. Non-prod fail-closed when auth0.getSession() throws (no dev bypass!)
      const throwReq = new NextRequest("https://paayh.com/api/wallet/pin", { method: "POST" });
      const throwRes = await handleWalletPinReset({
        req: throwReq,
        body: { confirmEmail: email, newPin: "8392", confirmPin: "8392" },
        emailLower: email,
        user: { id: "u-step4-2" },
        usePassphraseFallback: false,
        pinAttemptBucket: `wallet_pin_fail:${email}`,
        resetAttemptBucket: `wallet_pin_reset_fail:${email}`,
      });
      expect(throwRes.status).toBe(403);
      expect((await throwRes.json()).code).toBe("STEP_UP_AUTH_REQUIRED");

      // 2. Session with iat only (no auth_time / authTime / loginAt) -> rejected
      mockGetSession.mockResolvedValue({ user: { email, iat: fixedNowSec - 10 } });
      const iatSessionRes = await handleWalletPinReset({
        req: throwReq,
        body: { confirmEmail: email, newPin: "8392", confirmPin: "8392" },
        emailLower: email,
        user: { id: "u-step4-2" },
        usePassphraseFallback: false,
        pinAttemptBucket: `wallet_pin_fail:${email}`,
        resetAttemptBucket: `wallet_pin_reset_fail:${email}`,
      });
      expect(iatSessionRes.status).toBe(403);
      expect((await iatSessionRes.json()).code).toBe("STEP_UP_AUTH_REQUIRED");

      // 3. Session with fresh authTime (ms) -> accepted
      mockGetSession.mockResolvedValue({ user: { email, authTime: fixedNowMs - 30_000 } });
      const okSessionRes = await handleWalletPinReset({
        req: throwReq,
        body: { confirmEmail: email, newPin: "8392", confirmPin: "8392" },
        emailLower: email,
        user: { id: "u-step4-2" },
        usePassphraseFallback: false,
        pinAttemptBucket: `wallet_pin_fail:${email}`,
        resetAttemptBucket: `wallet_pin_reset_fail:${email}`,
      });
      expect(okSessionRes.status).toBe(200);
      expect((await okSessionRes.json()).success).toBe(true);

      // 4. Bearer JWT with exact 300s auth_time boundary -> accepted
      const okJwtReq = new NextRequest("https://paayh.com/api/wallet/pin", {
        method: "POST",
        headers: { Authorization: `Bearer ${makeJwt({ auth_time: fixedNowSec - 300 })}` },
      });
      const okJwtRes = await handleWalletPinReset({
        req: okJwtReq,
        body: { confirmEmail: email, newPin: "8392", confirmPin: "8392" },
        emailLower: email,
        user: { id: "u-step4-2" },
        usePassphraseFallback: false,
        pinAttemptBucket: `wallet_pin_fail:${email}`,
        resetAttemptBucket: `wallet_pin_reset_fail:${email}`,
      });
      expect(okJwtRes.status).toBe(200);
      expect(mockRpc).toHaveBeenCalledWith("reset_wallet_pin_atomic", expect.anything());
    });

    it("blocks stepUpOtpToken replay via Redis SET NX and returns 503 PIN_SERVICE_UNAVAILABLE on confirmEmail DB lock_timeout", async () => {
      const email = "step4-otp-replay@paayh.com";
      const otpToken = mintStepUpOtpToken(email, fixedNowMs + 120_000);
      const { handleWalletPinReset, mockRpc } = await setupWebReset();
      const req = new NextRequest("https://paayh.com/api/wallet/pin", { method: "POST" });

      const first = await handleWalletPinReset({
        req,
        body: { confirmEmail: email, newPin: "8392", confirmPin: "8392", stepUpOtpToken: otpToken },
        emailLower: email,
        user: { id: "u-step4-otp" },
        usePassphraseFallback: false,
        pinAttemptBucket: `wallet_pin_fail:${email}`,
        resetAttemptBucket: `wallet_pin_reset_fail:${email}`,
      });
      expect(first.status).toBe(200);

      // Replay of the exact same OTP token MUST be rejected
      const replay = await handleWalletPinReset({
        req,
        body: { confirmEmail: email, newPin: "7419", confirmPin: "7419", stepUpOtpToken: otpToken },
        emailLower: email,
        user: { id: "u-step4-otp" },
        usePassphraseFallback: false,
        pinAttemptBucket: `wallet_pin_fail:${email}`,
        resetAttemptBucket: `wallet_pin_reset_fail:${email}`,
      });
      expect(replay.status).toBe(403);
      expect((await replay.json()).code).toBe("STEP_UP_AUTH_REQUIRED");

      // DB lock_timeout on wrong confirmEmail -> 503 PIN_SERVICE_UNAVAILABLE
      mockRpc.mockImplementation(async (fn: string) => {
        if (fn === "record_wallet_pin_attempt") {
          return { data: null, error: { code: "55P03", message: "canceling statement due to lock timeout" } };
        }
        return { data: { success: true }, error: null };
      });
      const authReq = new NextRequest("https://paayh.com/api/wallet/pin", {
        method: "POST",
        headers: { Authorization: `Bearer ${makeJwt({ auth_time: fixedNowSec - 10 })}` },
      });
      const dbErrRes = await handleWalletPinReset({
        req: authReq,
        body: { confirmEmail: "wrong@paayh.com", newPin: "8392", confirmPin: "8392" },
        emailLower: email,
        user: { id: "u-step4-otp" },
        usePassphraseFallback: false,
        pinAttemptBucket: `wallet_pin_fail:${email}`,
        resetAttemptBucket: `wallet_pin_reset_fail:${email}`,
      });
      expect(dbErrRes.status).toBe(503);
      expect((await dbErrRes.json()).code).toBe("PIN_SERVICE_UNAVAILABLE");
    });

    it("rejects pre-deploy cookies with fabricated loginAt and fails closed on stepUpOtpToken when Redis is offline in production", async () => {
      const email = "step4-predeploy@paayh.com";
      const { handleWalletPinReset, mockGetSession } = await setupWebReset();
      const req = new NextRequest("https://paayh.com/api/wallet/pin", { method: "POST" });

      const staleCookieCases: Array<{ name: string; user: Record<string, unknown> }> = [
        { name: "fresh loginAt only (no auth_time/authTime)", user: { email, loginAt: fixedNowMs - 5_000 } },
        {
          name: "fresh loginAt with stale auth_time",
          user: { email, loginAt: fixedNowMs - 5_000, auth_time: fixedNowSec - 3600 },
        },
        {
          name: "fresh authTime with invalid auth_time string",
          user: { email, authTime: fixedNowMs - 5_000, auth_time: String(fixedNowSec - 5) },
        },
        {
          name: "fresh authTime with auth_time=0",
          user: { email, authTime: fixedNowMs - 5_000, auth_time: 0 },
        },
      ];

      for (const c of staleCookieCases) {
        mockGetSession.mockResolvedValue({ user: c.user });
        const res = await handleWalletPinReset({
          req,
          body: { confirmEmail: email, newPin: "8392", confirmPin: "8392" },
          emailLower: email,
          user: { id: "u-step4-predeploy" },
          usePassphraseFallback: false,
          pinAttemptBucket: `wallet_pin_fail:${email}`,
          resetAttemptBucket: `wallet_pin_reset_fail:${email}`,
        });
        expect(res.status, c.name).toBe(403);
        expect((await res.json()).code, c.name).toBe("STEP_UP_AUTH_REQUIRED");
      }

      // Offline Redis in production -> stepUpOtpToken MUST fail closed (no unlimited replay!)
      vi.resetModules();
      vi.stubEnv("NODE_ENV", "production");
      vi.doMock("@/lib/auth0", () => ({ auth0: { getSession: vi.fn().mockResolvedValue(null) } }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
        getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn().mockResolvedValue("OK"), del: vi.fn().mockResolvedValue(1) },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ data: { success: true }, error: null })),
          from: vi.fn(() => ({
            insert: vi.fn().mockResolvedValue({ error: null }),
            update: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ error: null }) })),
          })),
        },
      }));
      vi.doMock("@/lib/security/sessionHistoryService", () => ({
        recordUserSecurityEvent: vi.fn().mockResolvedValue(undefined),
      }));
      const { handleWalletPinReset: resetProdOffline } = await import(
        "../../app/api/wallet/pin/pinStorageAndReset"
      );
      const otpOfflineRes = await resetProdOffline({
        req,
        body: {
          confirmEmail: email,
          newPin: "8392",
          confirmPin: "8392",
          stepUpOtpToken: mintStepUpOtpToken(email, fixedNowMs + 60_000),
        },
        emailLower: email,
        user: { id: "u-step4-predeploy" },
        usePassphraseFallback: false,
        pinAttemptBucket: `wallet_pin_fail:${email}`,
        resetAttemptBucket: `wallet_pin_reset_fail:${email}`,
      });
      expect(otpOfflineRes.status).toBe(403);
      expect((await otpOfflineRes.json()).code).toBe("STEP_UP_AUTH_REQUIRED");
    });

    it("Web POST /api/wallet/pin falls back to DB (503 on error) when Redis pipeline returns a command error tuple", async () => {
      const email = "step4-pipe-err@paayh.com";
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue(email),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
        getClientIp: vi.fn().mockReturnValue("127.0.0.1"),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          pipeline: () => {
            const p: Record<string, unknown> = {
              get: () => p,
              ttl: () => p,
              exec: async () => [
                [new Error("READONLY You can't write against a read only replica."), null],
                [null, -1],
              ],
            };
            return p;
          },
          get: vi.fn().mockRejectedValue(new Error("redis command error")),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({
            data: null,
            error: { code: "55P03", message: "lock timeout" },
          })),
          from: vi.fn(() => {
            const chain: Record<string, unknown> = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              maybeSingle: vi.fn(async () => ({
                data: {
                  id: "u-pipe-err",
                  email,
                  wallet_pin_hash: "pin:v2:00112233445566778899aabbccddeeff:aa",
                  wallet_pin_failed_attempts: 0,
                  wallet_pin_locked_until: null,
                },
                error: null,
              })),
            };
            return chain;
          }),
        },
      }));
      const { POST } = await import("../../app/api/wallet/pin/route");
      const res = await POST(
        new NextRequest("https://paayh.com/api/wallet/pin", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "verify", pin: "4829" }),
        }),
      );
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("PIN_SERVICE_UNAVAILABLE");
    });
  });

  describe("P0-9 — Web walletPinHelper.ts full 1..5 Postgres sync, fail-closed DB errors & exact-id CAS", () => {
    it("syncs EVERY failed attempt (1, 2, 3, 4, AND 5) to Postgres via record_wallet_pin_attempt", async () => {
      const email = "step4-sync-all@paayh.com";
      const bucket = `wallet_pin_fail:${email}`;
      let evalCount = 0;
      let dbCount = 0;
      const kv = new Map<string, string>();
      const rpc = vi.fn(async (fn: string) => {
        if (fn === "record_wallet_pin_attempt") {
          dbCount += 1;
          const locked = dbCount >= 5;
          return {
            data: {
              success: false,
              is_locked: locked,
              failed_attempts: dbCount,
              remaining_seconds: locked ? 2700 : 0,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });

      vi.doMock("../redis", () => ({
        default: {
          get: vi.fn(async (k: string) => kv.get(k) ?? null),
          set: vi.fn(async (k: string, v: string) => {
            kv.set(k, v);
            return "OK";
          }),
          del: vi.fn(async (...keys: string[]) => {
            for (const k of keys) kv.delete(k);
            return keys.length;
          }),
          eval: vi.fn(async () => [evalCount, 2700]),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("../utils/dbAdmin", () => ({
        default: { rpc, from: vi.fn() },
      }));

      const { recordFailedPinAttempt } = await import("../security/walletPinHelper");

      for (const n of [1, 2, 3, 4]) {
        evalCount = n;
        const r = await recordFailedPinAttempt(bucket, { userId: "u-sync-all" });
        expect(r.locked).toBe(false);
        expect(r.attemptsRemaining).toBe(5 - n);
        expect(rpc).toHaveBeenCalledTimes(n);
      }

      evalCount = 5;
      const r5 = await recordFailedPinAttempt(bucket, { userId: "u-sync-all" });
      expect(r5.locked).toBe(true);
      expect(rpc).toHaveBeenCalledTimes(5);
      expect(dbCount).toBe(5);
    });

    it("uses exact .eq('id', userId) (zero .ilike) on attempt-5 CAS fallback for case-insensitive email safety", async () => {
      const email = "mixedcase@paayh.com";
      const bucket = `wallet_pin_fail:${email}`;
      const eqCalls: Array<[string, unknown]> = [];
      const gtCalls: Array<[string, unknown]> = [];
      const kv = new Map<string, string>();

      const rpc = vi.fn(async () => ({
        data: { success: false, is_locked: false, failed_attempts: 2, remaining_seconds: 0 },
        error: null,
      }));
      const from = vi.fn(() => ({
        update: vi.fn(() => {
          const chain: Record<string, unknown> = {
            eq: vi.fn((col: string, val: unknown) => {
              eqCalls.push([col, val]);
              return chain;
            }),
            gt: vi.fn((col: string, val: unknown) => {
              gtCalls.push([col, val]);
              return chain;
            }),
            select: vi.fn(async () => ({ data: [{ id: "uuid-mixed-123" }], error: null })),
          };
          return chain;
        }),
      }));

      vi.doMock("../redis", () => ({
        default: {
          get: vi.fn(async (k: string) => kv.get(k) ?? null),
          set: vi.fn(async (k: string, v: string) => {
            kv.set(k, v);
            return "OK";
          }),
          del: vi.fn(async () => 1),
          eval: vi.fn(async () => [5, 2700]),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("../utils/dbAdmin", () => ({
        default: { rpc, from },
      }));

      const { recordFailedPinAttempt } = await import("../security/walletPinHelper");
      const res = await recordFailedPinAttempt(bucket, { userId: "uuid-mixed-123" });
      expect(res.locked).toBe(true);
      expect(eqCalls).toEqual([["id", "uuid-mixed-123"]]);
      expect(gtCalls).toEqual([["wallet_pin_failed_attempts", 0]]);
      expect(kv.get(`pin_db_locked:${bucket}`)).toBe("1");
    });

    it("fails closed (503 PIN_SERVICE_UNAVAILABLE) when DB check/record fails with lock_timeout (Redis up or down)", async () => {
      const email = "step4-dbfail@paayh.com";
      const pinHash = await hashWalletPinAsync("4829", email);
      let redisReady = false;

      const rpc = vi.fn<
        () => Promise<{ data: unknown; error: { code: string; message: string } | null }>
      >(async () => ({
        data: null,
        error: { code: "55P03", message: "lock timeout" },
      }));

      vi.doMock("../redis", () => ({
        default: {
          get: vi.fn().mockResolvedValue(null),
          set: vi.fn().mockResolvedValue("OK"),
          del: vi.fn().mockResolvedValue(1),
          ttl: vi.fn().mockResolvedValue(2000),
          eval: vi.fn().mockResolvedValue([2, 2000]),
        },
        isRedisReady: () => redisReady,
      }));
      vi.doMock("../utils/dbAdmin", () => ({
        default: { rpc, from: vi.fn() },
      }));

      const {
        getPinLockoutStatus,
        recordFailedPinAttempt,
        verifyTransactionPin,
      } = await import("../security/walletPinHelper");

      // 1. Redis down + check_wallet_pin_lockout lock_timeout -> serviceUnavailable
      const st = await getPinLockoutStatus(`wallet_pin_fail:${email}`);
      expect(st.serviceUnavailable).toBe(true);

      const vt = await verifyTransactionPin({ email, pin: "4829", storedPinHash: pinHash });
      expect(vt.valid).toBe(false);
      expect(vt.statusCode).toBe(503);
      expect(vt.code).toBe("PIN_SERVICE_UNAVAILABLE");

      // 2. Redis down + record_wallet_pin_attempt lock_timeout -> NEVER falls back to memoryPinFailStore
      const rfDown = await recordFailedPinAttempt(`wallet_pin_fail:${email}`);
      expect(rfDown.serviceUnavailable).toBe(true);

      // 3. Redis up (count = 2 < 5) + record_wallet_pin_attempt lock_timeout -> fails closed!
      redisReady = true;
      const rfUp = await recordFailedPinAttempt(`wallet_pin_fail:${email}`);
      expect(rfUp.serviceUnavailable).toBe(true);

      // 4. Empty RPC response ({ data: null, error: null }) on non-placeholder DB -> fails closed!
      redisReady = false;
      rpc.mockResolvedValueOnce({ data: null, error: null });
      const emptyRpcStatus = await getPinLockoutStatus(`wallet_pin_fail:${email}`);
      expect(emptyRpcStatus.serviceUnavailable).toBe(true);
    });

    it("locks immediately when mixing 4 reset failures + 1 verify failure via Postgres sync", async () => {
      const email = "step4-mix@paayh.com";
      let dbAttempts = 0;
      const kv = new Map<string, string>();
      const rpc = vi.fn(async (fn: string) => {
        if (fn === "record_wallet_pin_attempt") {
          dbAttempts += 1;
          const locked = dbAttempts >= 5;
          return {
            data: {
              success: false,
              is_locked: locked,
              failed_attempts: dbAttempts,
              remaining_seconds: locked ? 2700 : 0,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });
      const redisCounts = new Map<string, number>();

      vi.doMock("../redis", () => ({
        default: {
          get: vi.fn(async (k: string) => kv.get(k) ?? null),
          set: vi.fn(async (k: string, v: string) => {
            kv.set(k, v);
            return "OK";
          }),
          del: vi.fn(async () => 1),
          eval: vi.fn(async (_lua: string, _n: number, key: string) => {
            const next = (redisCounts.get(key) ?? 0) + 1;
            redisCounts.set(key, next);
            return [next, 2700];
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("../utils/dbAdmin", () => ({
        default: { rpc, from: vi.fn() },
      }));

      const {
        getPinAttemptBucket,
        getPinResetAttemptBucket,
        recordFailedPinAttempt,
      } = await import("../security/walletPinHelper");

      for (let i = 0; i < 4; i++) {
        const res = await recordFailedPinAttempt(getPinResetAttemptBucket(email));
        expect(res.locked).toBe(false);
      }
      const mix5 = await recordFailedPinAttempt(getPinAttemptBucket(email));
      expect(mix5.locked).toBe(true);
      expect(mix5.attemptsRemaining).toBe(0);
      expect(dbAttempts).toBe(5);
    });
  });

  describe("P0-8 & P0-9 — Edge user-action/pin.ts & _shared/walletPin.ts", () => {
    it("Edge reset rejects Bearer JWT with recent iat and no auth_time, rejects stale auth_time, accepts fresh auth_time, and blocks OTP replay", async () => {
      const otpStore = new Map<string, string>();
      installDenoEnv({
        PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
        PIN_RESET_OTP_SECRET: TEST_OTP_SECRET,
        UPSTASH_REDIS_REST_URL: UPSTASH_URL,
        UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
      });

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (!url.endsWith("/pipeline")) return new Response(JSON.stringify({ result: null }), { status: 200 });
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        const out = cmds.map((cmd) => {
          if (cmd[0] === "EVAL" && String(cmd[3]).startsWith("rl:edge:")) return { result: [1, 900] };
          if (cmd[0] === "EVAL" && String(cmd[3]).startsWith("lock:pin_verify:")) {
            const lk = String(cmd[3]);
            if (otpStore.get(lk) === String(cmd[4])) {
              otpStore.delete(lk);
              return { result: 1 };
            }
            return { result: 0 };
          }
          if (cmd[0] === "GET") return { result: otpStore.get(String(cmd[1])) ?? null };
          if (cmd[0] === "TTL") return { result: 0 };
          if (cmd[0] === "SET") {
            const key = String(cmd[1]);
            const hasNx = cmd.includes("NX");
            if (hasNx && otpStore.has(key)) return { result: null };
            otpStore.set(key, String(cmd[2]));
            return { result: "OK" };
          }
          return { result: 1 };
        });
        return new Response(JSON.stringify(out), { status: 200, headers: { "Content-Type": "application/json" } });
      });

      const edgePinPath = "../../supabase/functions/user-action/pin.ts";
      const { handleWalletPinAction } = await import(/* @vite-ignore */ edgePinPath);
      const makeSb = () => ({
        rpc: vi.fn(async (fn: string) =>
          fn === "reset_wallet_pin_atomic" ? { data: { success: true }, error: null } : { data: null, error: null },
        ),
        from: vi.fn((table: string) => {
          if (table === "users") {
            const chain: Record<string, unknown> = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              maybeSingle: vi.fn(async () => ({
                data: {
                  id: "u-edge-step4",
                  email: "edge-step4@paayh.com",
                  wallet_pin_hash: "pin:v2:00112233445566778899aabbccddeeff:aa",
                  wallet_pin_failed_attempts: 0,
                  wallet_pin_locked_until: null,
                },
                error: null,
              })),
            };
            return chain;
          }
          return { insert: vi.fn(async () => ({ error: null })) };
        }),
      });

      // 1. Recent iat without auth_time -> 403 STEP_UP_AUTH_REQUIRED
      const iatOnlyRes = await handleWalletPinAction(
        makeSb(),
        "edge-step4@paayh.com",
        "reset",
        { confirmEmail: "edge-step4@paayh.com", newPin: "8392", confirmPin: "8392" },
        new Request("https://edge.test/user-action", {
          headers: { Authorization: `Bearer ${makeJwt({ iat: fixedNowSec - 5 })}` },
        }),
      );
      expect(iatOnlyRes.status).toBe(403);
      expect((await iatOnlyRes.json()).code).toBe("STEP_UP_AUTH_REQUIRED");

      // 2. Stale auth_time -> 403
      const staleRes = await handleWalletPinAction(
        makeSb(),
        "edge-step4@paayh.com",
        "reset",
        { confirmEmail: "edge-step4@paayh.com", newPin: "8392", confirmPin: "8392" },
        new Request("https://edge.test/user-action", {
          headers: { Authorization: `Bearer ${makeJwt({ auth_time: fixedNowSec - 301, iat: fixedNowSec - 5 })}` },
        }),
      );
      expect(staleRes.status).toBe(403);

      // 3. Fresh auth_time -> 200
      const freshRes = await handleWalletPinAction(
        makeSb(),
        "edge-step4@paayh.com",
        "reset",
        { confirmEmail: "edge-step4@paayh.com", newPin: "8392", confirmPin: "8392" },
        new Request("https://edge.test/user-action", {
          headers: { Authorization: `Bearer ${makeJwt({ auth_time: fixedNowSec - 30 })}` },
        }),
      );
      expect(freshRes.status).toBe(200);

      // 4. stepUpOtpToken replay blocked via Upstash SET NX
      const otp = mintStepUpOtpToken("edge-step4@paayh.com", fixedNowMs + 60_000);
      const otpFirst = await handleWalletPinAction(
        makeSb(),
        "edge-step4@paayh.com",
        "reset",
        { confirmEmail: "edge-step4@paayh.com", newPin: "8392", confirmPin: "8392", stepUpOtpToken: otp },
        new Request("https://edge.test/user-action"),
      );
      expect(otpFirst.status).toBe(200);

      const otpReplay = await handleWalletPinAction(
        makeSb(),
        "edge-step4@paayh.com",
        "reset",
        { confirmEmail: "edge-step4@paayh.com", newPin: "7419", confirmPin: "7419", stepUpOtpToken: otp },
        new Request("https://edge.test/user-action"),
      );
      expect(otpReplay.status).toBe(403);
      expect((await otpReplay.json()).code).toBe("STEP_UP_AUTH_REQUIRED");

      // 5. Non-base64url JWT payload characters (+, /, =, space) MUST be rejected
      const stdB64 = Buffer.from(
        JSON.stringify({ auth_time: fixedNowSec - 10, pad: "??>>\u00fb\u00ff" }),
      ).toString("base64");
      expect(stdB64).toMatch(/[+/]/);
      const b64url = Buffer.from(
        JSON.stringify({ auth_time: fixedNowSec - 10, pad: "??>>\u00fb\u00ff" }),
      ).toString("base64url");
      for (const badPayload of [
        stdB64,
        `${b64url}=`,
        `${b64url.slice(0, 4)} ${b64url.slice(4)}`,
      ]) {
        const badRes = await handleWalletPinAction(
          makeSb(),
          "edge-step4@paayh.com",
          "reset",
          { confirmEmail: "edge-step4@paayh.com", newPin: "8392", confirmPin: "8392" },
          new Request("https://edge.test/user-action", {
            headers: { Authorization: `Bearer hdr.${badPayload}.sig` },
          }),
        );
        expect(badRes.status, badPayload).toBe(403);
        expect((await badRes.json()).code, badPayload).toBe("STEP_UP_AUTH_REQUIRED");
      }

      // 6. Deployed Deno production without Upstash configured -> reset fails closed
      // (acquirePinVerifyLock runs first and rejects with 503 PIN_SERVICE_UNAVAILABLE).
      installDenoEnv({
        PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
        PIN_RESET_OTP_SECRET: TEST_OTP_SECRET,
        DENO_DEPLOYMENT_ID: "dep-step4-prod",
        UPSTASH_REDIS_REST_URL: "",
        UPSTASH_REDIS_REST_TOKEN: "",
      });
      const unconfOtpRes = await handleWalletPinAction(
        makeSb(),
        "edge-step4@paayh.com",
        "reset",
        {
          confirmEmail: "edge-step4@paayh.com",
          newPin: "8392",
          confirmPin: "8392",
          stepUpOtpToken: mintStepUpOtpToken("edge-step4@paayh.com", fixedNowMs + 60_000),
        },
        new Request("https://edge.test/user-action"),
      );
      expect(unconfOtpRes.status).toBe(503);
      expect((await unconfOtpRes.json()).code).toBe("PIN_SERVICE_UNAVAILABLE");
    });

    it("Edge _shared/walletPin.ts fails closed on DB lock_timeout and honors Redis wallet_pin_fail + wallet_pin_reset_fail with Math.max", async () => {
      const email = "edge-lockout-step4@paayh.com";
      const redisValues = new Map<string, { val: string; ttl: number }>();

      installDenoEnv({
        PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
        UPSTASH_REDIS_REST_URL: UPSTASH_URL,
        UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
      });

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (!url.endsWith("/pipeline")) return new Response(JSON.stringify({ result: null }), { status: 200 });
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        const out = cmds.map((cmd) => {
          if (cmd[0] === "GET") return { result: redisValues.get(String(cmd[1]))?.val ?? null };
          if (cmd[0] === "TTL") return { result: redisValues.get(String(cmd[1]))?.ttl ?? -2 };
          if (cmd[0] === "SET") return { result: "OK" };
          return { result: 1 };
        });
        return new Response(JSON.stringify(out), { status: 200, headers: { "Content-Type": "application/json" } });
      });

      const edgeSharedPath = "../../supabase/functions/_shared/walletPin.ts";
      const { getPinLockoutStatusDb, recordPinAttemptDb, verifyTransactionPinEdge } = await import(
        /* @vite-ignore */ edgeSharedPath
      );

      // 1. DB lock_timeout on check_wallet_pin_lockout & record_wallet_pin_attempt -> serviceUnavailable (never { locked: false, attempts: 1 })
      const dbTimeoutSb = {
        rpc: vi.fn(async () => ({
          data: null,
          error: { code: "55P03", message: "canceling statement due to lock timeout" },
        })),
        from: vi.fn(() => {
          const chain: Record<string, unknown> = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            maybeSingle: vi.fn(async () => ({
              data: null,
              error: { code: "55P03", message: "lock timeout" },
            })),
          };
          return chain;
        }),
      };

      const statusRes = await getPinLockoutStatusDb(dbTimeoutSb, email);
      expect(statusRes.serviceUnavailable).toBe(true);

      const recRes = await recordPinAttemptDb(dbTimeoutSb, email, false);
      expect(recRes.serviceUnavailable).toBe(true);
      expect(recRes.attempts).toBe(0);

      const vtErrRes = await verifyTransactionPinEdge(dbTimeoutSb, email, "4829");
      expect(vtErrRes.valid).toBe(false);
      expect(vtErrRes.statusCode).toBe(503);
      expect(vtErrRes.code).toBe("PIN_SERVICE_UNAVAILABLE");

      // 2. Redis wallet_pin_fail = 4 while DB shows 1 -> Math.max returns attempts=4, remainingAttempts=1
      redisValues.set(`wallet_pin_fail:${email}`, { val: "4", ttl: 1800 });
      const dbLagSb = {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "check_wallet_pin_lockout") {
            return { data: { is_locked: false, failed_attempts: 1, remaining_seconds: 0 }, error: null };
          }
          if (fn === "record_wallet_pin_attempt") {
            return { data: { is_locked: false, failed_attempts: 2, remaining_seconds: 0 }, error: null };
          }
          return { data: null, error: null };
        }),
        from: vi.fn(),
      };
      const mergedStatus = await getPinLockoutStatusDb(dbLagSb, email);
      expect(mergedStatus.locked).toBe(false);
      expect(mergedStatus.attempts).toBe(4);
      expect(mergedStatus.remainingAttempts).toBe(1);

      const mergedRec = await recordPinAttemptDb(dbLagSb, email, false);
      expect(mergedRec.attempts).toBe(4);
      expect(mergedRec.remainingAttempts).toBe(1);

      // 3. Redis wallet_pin_reset_fail = 5 while DB shows 0 -> locked immediately!
      redisValues.clear();
      redisValues.set(`wallet_pin_reset_fail:${email}`, { val: "5", ttl: 2400 });
      const resetLocked = await getPinLockoutStatusDb(dbLagSb, email);
      expect(resetLocked.locked).toBe(true);
      expect(resetLocked.attempts).toBe(5);
      expect(resetLocked.secondsLeft).toBe(2400);

      // 4. verifyTransactionPinEdge also blocks immediately when preFetchedUser has 0 attempts but Redis has 5
      const pinHash = await hashWalletPinAsync("4829", email);
      const blockedByRedis = await verifyTransactionPinEdge(dbLagSb, email, "4829", undefined, {
        preFetchedUser: {
          wallet_pin_hash: pinHash,
          passphrase: null,
          wallet_pin_failed_attempts: 0,
          wallet_pin_locked_until: null,
        },
        hasLockCols: true,
      });
      expect(blockedByRedis.valid).toBe(false);
      expect(blockedByRedis.statusCode).toBe(429);
      expect(blockedByRedis.code).toBe("PIN_LOCKED");

      // 5. Non-numeric Redis result ("OK") is safely ignored as 0
      redisValues.set(`wallet_pin_fail:${email}`, { val: "OK", ttl: -2 });
      redisValues.delete(`wallet_pin_reset_fail:${email}`);
      const cleanNonNum = await getPinLockoutStatusDb(dbLagSb, email);
      expect(cleanNonNum.locked).toBe(false);
      expect(cleanNonNum.attempts).toBe(1);

      // 6. Short remaining_seconds (120s) from DB is preserved (NOT inflated to 2700s)
      redisValues.clear();
      const shortLockSb = {
        rpc: vi.fn(async () => ({
          data: { is_locked: true, failed_attempts: 5, remaining_seconds: 120 },
          error: null,
        })),
        from: vi.fn(),
      };
      const shortStatus = await getPinLockoutStatusDb(shortLockSb, email);
      expect(shortStatus.locked).toBe(true);
      expect(shortStatus.secondsLeft).toBe(120);
      expect(shortStatus.minsLeft).toBe(2);
      const shortRec = await recordPinAttemptDb(shortLockSb, email, false);
      expect(shortRec.locked).toBe(true);
      expect(shortRec.secondsLeft).toBe(120);
      expect(shortRec.minsLeft).toBe(2);

      // 7. Equal Redis counts between wallet_pin_fail and wallet_pin_reset_fail pick the longer TTL
      redisValues.set(`wallet_pin_fail:${email}`, { val: "5", ttl: 100 });
      redisValues.set(`wallet_pin_reset_fail:${email}`, { val: "5", ttl: 2600 });
      const tiedTtlStatus = await getPinLockoutStatusDb(dbLagSb, email);
      expect(tiedTtlStatus.locked).toBe(true);
      expect(tiedTtlStatus.secondsLeft).toBe(2600);

      // 8. recordPinAttemptDb(success=true) does NOT emit Redis DEL when DB clear fails with 55P03
      const delCalls: Array<Array<string | number>> = [];
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        for (const cmd of cmds) {
          if (cmd[0] === "DEL") delCalls.push(cmd);
        }
        return new Response(JSON.stringify(cmds.map(() => ({ result: 1 }))), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });
      const failedClearRes = await recordPinAttemptDb(dbTimeoutSb, email, true);
      expect(failedClearRes.serviceUnavailable).toBe(true);
      expect(delCalls).toHaveLength(0);
    });
  });

  describe("P0-10 — render.yaml syntax & secret separation declarations", () => {
    it("parses cleanly with js-yaml and declares WITHDRAWAL_AUTH_SECRET, KORA_PUBLIC_KEY, LEDGER_HMAC_SECRET, and WALLET_UNLOCK_TOKEN_SECRET as sync: false", () => {
      const raw = fs.readFileSync(path.join(process.cwd(), "render.yaml"), "utf8");
      const doc = yaml.load(raw) as {
        services?: Array<{
          name: string;
          type: string;
          envVars?: Array<{ key: string; value?: string; sync?: boolean }>;
        }>;
      };
      expect(Array.isArray(doc?.services)).toBe(true);
      const web = doc.services!.find((s) => s.name === "xea-web");
      expect(web).toBeDefined();
      const envVars = web!.envVars || [];

      for (const requiredKey of [
        "WITHDRAWAL_AUTH_SECRET",
        "KORA_PUBLIC_KEY",
        "LEDGER_HMAC_SECRET",
        "WALLET_UNLOCK_TOKEN_SECRET",
      ]) {
        const entry = envVars.find((v) => v.key === requiredKey);
        expect(entry, `xea-web missing ${requiredKey}`).toBeDefined();
        expect(entry!.sync, `${requiredKey} must use sync: false`).toBe(false);
        expect(entry!.value, `${requiredKey} must not embed a value`).toBeUndefined();
      }
    });
  });
});

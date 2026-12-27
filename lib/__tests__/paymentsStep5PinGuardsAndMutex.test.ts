import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveWalletPinKeyId, hashWalletPinAsync, verifyWalletPinDetailedAsync } from "../security/piiCrypto";

const ORIG_ENV = { ...process.env };
const TEST_MASTER_KEY = "step5-primary-master-secret-key-0123456789abcdef";
const TEST_UNLOCK_KEY = "step5-dedicated-wallet-unlock-secret-9876543210";
const UPSTASH_URL = "https://step5-upstash.test";
const UPSTASH_TOKEN = "step5-upstash-token";
const REAUTH_URL = "/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in";

function makeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.fakesig`;
}

function installDenoEnv(envMap: Record<string, string | undefined>) {
  (globalThis as unknown as { Deno: { env: { get: (k: string) => string | undefined } } }).Deno = {
    env: { get: (k: string) => envMap[k] },
  };
}

describe("Step 5 — P1 Wallet PIN Guards, Mutexes, unknown_kid, CROSSSLOT, Holds & Ordering", () => {
  const origFetch = globalThis.fetch;
  const fixedNowMs = Date.parse("2026-12-27T10:00:00.000Z");
  const fixedNowSec = Math.floor(fixedNowMs / 1000);

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = {
      ...ORIG_ENV,
      PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
      NEXT_PUBLIC_SUPABASE_URL: "https://step5-test.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "step5-service-role-key",
    };
    delete process.env.WALLET_UNLOCK_TOKEN_SECRET;
    vi.spyOn(Date, "now").mockReturnValue(fixedNowMs);
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    process.env = { ...ORIG_ENV };
    delete (globalThis as unknown as { Deno?: unknown }).Deno;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  describe("1. Destructive actions require PIN or fresh auth_time step-up", () => {
    it("Web POST /api/monetize/cancel rejects missing PIN/token unconditionally (400 with PIN, 403 PIN_NOT_SET without PIN)", async () => {
      const email = "cancel-step5@paayh.com";
      const pinHash = await hashWalletPinAsync("4829", email);
      let storedHash: string | null = pinHash;
      const updateSpy = vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ error: null }) }));

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue(email),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn().mockResolvedValue(null),
          set: vi.fn().mockResolvedValue("OK"),
          del: vi.fn().mockResolvedValue(1),
          eval: vi.fn().mockResolvedValue(1),
          incr: vi.fn().mockResolvedValue(1),
          expire: vi.fn().mockResolvedValue(1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        clearMonetizationUnlockDedup: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ data: { is_locked: false, failed_attempts: 0 }, error: null })),
          from: vi.fn(() => ({
            select: vi.fn(() => ({
              eq: vi.fn(() => ({
                maybeSingle: vi.fn(async () => ({
                  data: {
                    id: "u-cancel-1",
                    wallet_pin_hash: storedHash,
                    passphrase: null,
                    wallet_pin_failed_attempts: 0,
                    wallet_pin_locked_until: null,
                  },
                  error: null,
                })),
              })),
            })),
            update: updateSpy,
          })),
        },
      }));

      const { POST } = await import("../../app/api/monetize/cancel/route");
      const req = () =>
        new NextRequest("https://paayh.com/api/monetize/cancel", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirmText: "DEACTIVATE" }),
        });

      const missingPinRes = await POST(req());
      expect(missingPinRes.status).toBe(400);
      expect(updateSpy).not.toHaveBeenCalled();

      storedHash = null;
      const noPinConfiguredRes = await POST(req());
      expect(noPinConfiguredRes.status).toBe(403);
      expect((await noPinConfiguredRes.json()).code).toBe("PIN_NOT_SET");
      expect(updateSpy).not.toHaveBeenCalled();
    });

    it("Edge handleCancelMonetization rejects missing PIN/token, malformed token, and accepts valid PIN", async () => {
      const email = "edge-cancel-step5@paayh.com";
      const pinHash = await hashWalletPinAsync("4829", email);
      installDenoEnv({
        PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
        UPSTASH_REDIS_REST_URL: UPSTASH_URL,
        UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
      });
      globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        return new Response(
          JSON.stringify(cmds.map((c) => ({ result: c[0] === "SET" ? "OK" : null }))),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      const updateSpy = vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ error: null }) }));
      const supabase = {
        rpc: vi.fn(async () => ({ data: { is_locked: false, failed_attempts: 0 }, error: null })),
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({
                data: {
                  wallet_pin_hash: pinHash,
                  passphrase: null,
                  wallet_pin_failed_attempts: 0,
                  wallet_pin_locked_until: null,
                },
                error: null,
              })),
            })),
          })),
          update: updateSpy,
        })),
      };

      const edgeMonPath = "../../supabase/functions/user-action/monetization.ts";
      const { handleCancelMonetization } = await import(/* @vite-ignore */ edgeMonPath);

      const missingRes = await handleCancelMonetization(supabase, email, { confirmText: "DEACTIVATE" });
      expect(missingRes.status).toBe(400);
      expect(updateSpy).not.toHaveBeenCalled();

      const badTokRes = await handleCancelMonetization(supabase, email, {
        confirmText: "DEACTIVATE",
        walletUnlockToken: 12345,
      });
      expect(badTokRes.status).toBe(400);
      expect(updateSpy).not.toHaveBeenCalled();

      const okRes = await handleCancelMonetization(supabase, email, {
        confirmText: "DEACTIVATE",
        pin: "4829",
      });
      expect(okRes.status).toBe(200);
      expect(updateSpy).toHaveBeenCalledTimes(1);
    });

    it("Web POST /api/profile/deactivate blocks PIN-less balance>0 (PIN_NOT_SET) and PIN-less balance=0 without fresh auth_time (STEP_UP_AUTH_REQUIRED)", async () => {
      const email = "deact-step5@paayh.com";
      let userBalance = 500;
      const storedHash: string | null = null;
      const rpcSpy = vi.fn(async (fn: string) =>
        fn === "deactivate_user_atomic"
          ? { data: { success: true, ledger_pseudonym: "deleted_hmac_" + "a".repeat(64) }, error: null }
          : { data: { is_locked: false, failed_attempts: 0 }, error: null },
      );

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue(email),
        invalidateAuthStatusCache: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn().mockResolvedValue(null),
          set: vi.fn().mockResolvedValue("OK"),
          del: vi.fn().mockResolvedValue(1),
          sadd: vi.fn().mockResolvedValue(1),
          incr: vi.fn().mockResolvedValue(1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
        invalidateAllHighlights: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/agent/agentCache", () => ({
        purgeDeletedUserFromAgentCaches: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/security/auth0Management", () => ({
        deleteAuth0IdentitiesByEmail: vi.fn().mockResolvedValue(true),
      }));
      vi.doMock("@/lib/admin/timeseriesBuffer", () => ({
        recordLiveTimeseriesTick: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/utils/storageCleaner", () => ({
        extractStoragePaths: vi.fn(() => []),
        purgeStorageMedia: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/auth0", () => ({
        auth0: { getSession: vi.fn().mockResolvedValue(null) },
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: rpcSpy,
          from: vi.fn((table: string) => {
            if (table === "users") {
              const chain: any = {
                select: vi.fn(() => chain),
                eq: vi.fn(() => chain),
                maybeSingle: vi.fn(async () => ({
                  data: {
                    id: "u-deact-1",
                    username: "deactuser",
                    balance: userBalance,
                    country: "Nigeria",
                    wallet_pin_hash: storedHash,
                    passphrase: null,
                    wallet_pin_failed_attempts: 0,
                    wallet_pin_locked_until: null,
                  },
                  error: null,
                })),
              };
              return chain;
            }
            if (table === "payments") {
              const pChain: any = {
                select: vi.fn(() => pChain),
                eq: vi.fn(() => pChain),
                in: vi.fn(() => ({ limit: vi.fn(async () => ({ data: [], error: null })) })),
              };
              return pChain;
            }
            return {
              select: vi.fn(() => ({ eq: vi.fn(async () => ({ data: [], error: null })) })),
              upsert: vi.fn(async () => ({ error: null })),
              insert: vi.fn(async () => ({ error: null })),
            };
          }),
        },
      }));

      const { POST } = await import("../../app/api/profile/deactivate/route");

      // 1. PIN-less with balance > 0 -> 403 PIN_NOT_SET
      const balRes = await POST(
        new NextRequest("https://paayh.com/api/profile/deactivate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${makeJwt({ auth_time: fixedNowSec - 10 })}`,
          },
          body: JSON.stringify({ confirmText: "DEACTIVATE", forfeitConfirmed: true }),
        }),
      );
      expect(balRes.status).toBe(403);
      expect((await balRes.json()).code).toBe("PIN_NOT_SET");

      // 2. PIN-less with balance = 0 and iat-only JWT -> 403 STEP_UP_AUTH_REQUIRED
      userBalance = 0;
      const staleRes = await POST(
        new NextRequest("https://paayh.com/api/profile/deactivate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${makeJwt({ iat: fixedNowSec - 10 })}`,
          },
          body: JSON.stringify({ confirmText: "DEACTIVATE" }),
        }),
      );
      expect(staleRes.status).toBe(403);
      const staleJson = await staleRes.json();
      expect(staleJson.code).toBe("STEP_UP_AUTH_REQUIRED");
      expect(staleJson.reauthUrl).toBe(REAUTH_URL);

      // 3. PIN-less with balance = 0 and fresh auth_time -> 200 (GDPR/App Store deletion works)
      const okRes = await POST(
        new NextRequest("https://paayh.com/api/profile/deactivate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${makeJwt({ auth_time: fixedNowSec - 60 })}`,
          },
          body: JSON.stringify({ confirmText: "DEACTIVATE" }),
        }),
      );
      expect(okRes.status).toBe(200);
      expect(rpcSpy).toHaveBeenCalledWith("deactivate_user_atomic", { p_email: email });
    });

    it("Edge handleDeactivateAccount enforces PIN_NOT_SET for balance>0 and STEP_UP_AUTH_REQUIRED for PIN-less balance=0", async () => {
      const email = "edge-deact-step5@paayh.com";
      installDenoEnv({ PII_ENCRYPTION_KEY: TEST_MASTER_KEY });
      let balance = 250;
      const rpcSpy = vi.fn(async () => ({
        data: { success: true, ledger_pseudonym: "deleted_hmac_" + "b".repeat(64) },
        error: null,
      }));
      const supabase = {
        rpc: rpcSpy,
        storage: { from: () => ({ remove: vi.fn(async () => ({ error: null })) }) },
        from: vi.fn((table: string) => {
          if (table === "users") {
            const c: any = {
              select: vi.fn(() => c),
              eq: vi.fn(() => c),
              contains: vi.fn(() => ({ limit: vi.fn(async () => ({ data: [], error: null })) })),
              maybeSingle: vi.fn(async () => ({
                data: {
                  id: "u-edge-deact",
                  email,
                  username: "edgedeact",
                  balance,
                  wallet_pin_hash: null,
                  passphrase: null,
                },
                error: null,
              })),
            };
            return c;
          }
          if (table === "payments") {
            const p: any = {
              select: vi.fn(() => p),
              eq: vi.fn(() => p),
              or: vi.fn(() => ({ limit: vi.fn(async () => ({ data: [], error: null })) })),
            };
            return p;
          }
          const g: any = {
            select: vi.fn(() => g),
            eq: vi.fn(() => g),
            limit: vi.fn(async () => ({ data: [], error: null })),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            insert: vi.fn(async () => ({ error: null })),
            then: (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(res),
          };
          return g;
        }),
      };

      const edgeDeactPath = "../../supabase/functions/user-action/deactivation.ts";
      const { handleDeactivateAccount } = await import(/* @vite-ignore */ edgeDeactPath);

      const balRes = await handleDeactivateAccount(
        supabase,
        email,
        { confirmText: "DEACTIVATE", forfeitConfirmed: true },
        new Request("https://edge.test/user-action", {
          headers: { Authorization: `Bearer ${makeJwt({ auth_time: fixedNowSec - 10 })}` },
        }),
      );
      expect(balRes.status).toBe(403);
      expect((await balRes.json()).code).toBe("PIN_NOT_SET");

      balance = 0;
      const staleRes = await handleDeactivateAccount(
        supabase,
        email,
        { confirmText: "DEACTIVATE" },
        new Request("https://edge.test/user-action", {
          headers: { Authorization: `Bearer ${makeJwt({ iat: fixedNowSec - 5 })}` },
        }),
      );
      expect(staleRes.status).toBe(403);
      expect((await staleRes.json()).code).toBe("STEP_UP_AUTH_REQUIRED");

      const okRes = await handleDeactivateAccount(
        supabase,
        email,
        { confirmText: "DEACTIVATE" },
        new Request("https://edge.test/user-action", {
          headers: { Authorization: `Bearer ${makeJwt({ auth_time: fixedNowSec - 120 })}` },
        }),
      );
      expect(okRes.status).toBe(200);
      expect(rpcSpy).toHaveBeenCalledWith("deactivate_user_atomic", { p_email: email });
    });
  });

  describe("2. Post-mutex lockout TOCTOU, durable lock & Edge->Web cache eviction", () => {
    it("Edge verifyTransactionPinEdge re-checks lockout INSIDE mutex before PBKDF2", async () => {
      const email = "edge-toctou@paayh.com";
      const pinHash = await hashWalletPinAsync("4829", email);
      installDenoEnv({
        PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
        UPSTASH_REDIS_REST_URL: UPSTASH_URL,
        UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
      });

      let mutexAcquired = false;
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        const out = cmds.map((c) => {
          if (c[0] === "SET") {
            mutexAcquired = true;
            return { result: "OK" };
          }
          if (c[0] === "EVAL") return { result: 1 };
          if (c[0] === "GET") return { result: null };
          if (c[0] === "TTL") return { result: -2 };
          return { result: 1 };
        });
        return new Response(JSON.stringify(out), { status: 200 });
      });

      const rpc = vi.fn(async (fn: string) => {
        if (fn === "check_wallet_pin_lockout") {
          expect(mutexAcquired).toBe(true);
          return {
            data: { is_locked: true, failed_attempts: 5, remaining_seconds: 2600 },
            error: null,
          };
        }
        return { data: null, error: null };
      });

      const edgePinPath = "../../supabase/functions/_shared/walletPin.ts";
      const { verifyTransactionPinEdge } = await import(/* @vite-ignore */ edgePinPath);
      const res = await verifyTransactionPinEdge({ rpc, from: vi.fn() }, email, "4829", null, {
        preFetchedUser: {
          wallet_pin_hash: pinHash,
          passphrase: null,
          wallet_pin_failed_attempts: 4,
          wallet_pin_locked_until: null,
        },
        hasLockCols: true,
      });
      expect(res.valid).toBe(false);
      expect(res.statusCode).toBe(429);
      expect(res.code).toBe("PIN_LOCKED");
      expect(rpc).toHaveBeenCalledWith("check_wallet_pin_lockout", { p_user_email: email });
    });

    it("Web verifyTransactionPin ignores stale pre-fetched dbLockState when Redis is down", async () => {
      const email = "web-toctou@paayh.com";
      const pinHash = await hashWalletPinAsync("4829", email);
      let calls = 0;
      const rpc = vi.fn(async (fn: string) => {
        if (fn === "check_wallet_pin_lockout") {
          calls += 1;
          return {
            data: { is_locked: true, failed_attempts: 5, remaining_seconds: 2500 },
            error: null,
          };
        }
        return { data: null, error: null };
      });

      vi.doMock("../redis", () => ({
        default: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
        isRedisReady: () => false,
      }));
      vi.doMock("../utils/dbAdmin", () => ({ default: { rpc, from: vi.fn() } }));

      const { verifyTransactionPin } = await import("../security/walletPinHelper");
      const res = await verifyTransactionPin({
        email,
        pin: "4829",
        storedPinHash: pinHash,
        dbLockState: { wallet_pin_failed_attempts: 4, wallet_pin_locked_until: null },
      });
      expect(res.valid).toBe(false);
      expect(res.statusCode).toBe(429);
      expect(res.code).toBe("PIN_LOCKED");
      expect(calls).toBe(1);
    });

    it("Web & Edge action:'lock' return 503 PIN_SERVICE_UNAVAILABLE when revocation write fails", async () => {
      const email = "lock-fail@paayh.com";

      // Web: Redis down -> 503
      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn().mockResolvedValue(email) }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }), getClientIp: () => "127.0.0.1" }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn().mockRejectedValue(new Error("redis down")) },
        isRedisReady: () => false,
      }));
      const { POST } = await import("../../app/api/wallet/pin/route");
      const webRes = await POST(
        new NextRequest("https://paayh.com/api/wallet/pin", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "lock" }),
        }),
      );
      expect(webRes.status).toBe(503);
      expect((await webRes.json()).code).toBe("PIN_SERVICE_UNAVAILABLE");

      // Edge: Upstash returns HTTP 500 -> 503
      installDenoEnv({
        PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
        UPSTASH_REDIS_REST_URL: UPSTASH_URL,
        UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
      });
      globalThis.fetch = vi.fn(async () => new Response("err", { status: 500 }));
      const edgePinPath = "../../supabase/functions/user-action/pin.ts";
      const { handleWalletPinAction } = await import(/* @vite-ignore */ edgePinPath);
      const edgeRes = await handleWalletPinAction({ rpc: vi.fn(), from: vi.fn() }, email, "lock", {});
      expect(edgeRes.status).toBe(503);
      expect((await edgeRes.json()).code).toBe("PIN_SERVICE_UNAVAILABLE");
    });

    it("Edge user-action/pin.ts setup evicts Web profile cache keys, uses CAS WHERE wallet_pin_hash IS NULL, and returns 409 on race", async () => {
      const email = "edge-setup-cas@paayh.com";
      installDenoEnv({
        PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
        UPSTASH_REDIS_REST_URL: UPSTASH_URL,
        UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
      });
      const pipelineCmds: Array<Array<string | number>> = [];
      globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        pipelineCmds.push(...cmds);
        return new Response(JSON.stringify(cmds.map((c) => ({ result: c[0] === "SET" ? "OK" : 1 }))), { status: 200 });
      });

      const isCalls: Array<[string, unknown]> = [];
      let returnRows: Array<{ id: string }> = [{ id: "u-setup-1" }];
      const supabase = {
        rpc: vi.fn(async () => ({ data: null, error: null })),
        from: vi.fn(() => {
          const c: any = {
            select: vi.fn(() => c),
            eq: vi.fn(() => c),
            is: vi.fn((col: string, val: unknown) => {
              isCalls.push([col, val]);
              return c;
            }),
            maybeSingle: vi.fn(async () => ({
              data: {
                id: "u-setup-1",
                email,
                wallet_pin_hash: null,
                passphrase: null,
                wallet_pin_failed_attempts: 0,
                wallet_pin_locked_until: null,
              },
              error: null,
            })),
            update: vi.fn(() => ({
              eq: vi.fn(() => ({
                is: vi.fn((col: string, val: unknown) => {
                  isCalls.push([col, val]);
                  return { select: vi.fn(async () => ({ data: returnRows, error: null })) };
                }),
              })),
            })),
          };
          return c;
        }),
      };

      const edgePinPath = "../../supabase/functions/user-action/pin.ts";
      const { handleWalletPinAction } = await import(/* @vite-ignore */ edgePinPath);
      const okRes = await handleWalletPinAction(supabase, email, "setup", { pin: "8392" });
      expect(okRes.status).toBe(200);
      expect(isCalls).toContainEqual(["wallet_pin_hash", null]);
      expect(pipelineCmds).toContainEqual(["DEL", `user:profile:${email}`]);
      expect(pipelineCmds).toContainEqual(["DEL", `profile:${email}`]);

      // Race loser: 0 rows updated by CAS -> 409 Conflict
      returnRows = [];
      const raceRes = await handleWalletPinAction(supabase, email, "setup", { pin: "8392" });
      expect(raceRes.status).toBe(409);
    });
  });

  describe("3. Owner-token Lua mutex, WALLET_UNLOCK_TOKEN_SECRET, unknown_kid -> 503, CROSSSLOT & narrowed fallback", () => {
    it("Web acquirePinVerificationMutex uses UUID owner-token Lua release and fails closed in production", async () => {
      let storedOwner = "";
      const evalCalls: unknown[][] = [];
      const setMock = vi.fn(async (_k: string, v: string) => {
        storedOwner = v;
        return "OK";
      });
      const evalMock = vi.fn(async (...args: unknown[]) => {
        evalCalls.push(args);
        return 1;
      });
      let ready = true;
      vi.doMock("../redis", () => ({
        default: { set: setMock, eval: evalMock, del: vi.fn() },
        isRedisReady: () => ready,
      }));
      const { acquirePinVerificationMutex } = await import("../security/walletPinHelper");

      const lock = await acquirePinVerificationMutex("mutex@paayh.com");
      expect(lock.acquired).toBe(true);
      expect(storedOwner).not.toBe("1");
      expect(storedOwner.length).toBeGreaterThanOrEqual(20);
      await lock.release();
      expect(evalCalls).toHaveLength(1);
      expect(evalCalls[0][2]).toBe("lock:pin_verify:mutex@paayh.com");
      expect(evalCalls[0][3]).toBe(storedOwner);

      // Fail closed when Redis is down in production
      vi.stubEnv("NODE_ENV", "production");
      ready = false;
      const prodLock = await acquirePinVerificationMutex("mutex@paayh.com");
      expect(prodLock.acquired).toBe(false);
      expect(prodLock.unavailable).toBe(true);
    });

    it("prefers WALLET_UNLOCK_TOKEN_SECRET (>= 16 chars), ignores short primary secrets, returns 503 on unknown_kid, and includes '3210' on Edge", async () => {
      process.env.WALLET_UNLOCK_TOKEN_SECRET = TEST_UNLOCK_KEY;
      process.env.PII_ENCRYPTION_KEY = TEST_MASTER_KEY;
      installDenoEnv({
        WALLET_UNLOCK_TOKEN_SECRET: TEST_UNLOCK_KEY,
        PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
      });

      const webHelper = await import("../security/walletPinHelper");
      const edgeSharedPinPath = "../../supabase/functions/_shared/walletPin.ts";
      const edgePinMod = await import(/* @vite-ignore */ edgeSharedPinPath);
      const tok = webHelper.mintWalletUnlockToken("u@paayh.com", "pin:v2:hash");
      expect(tok).toBeTruthy();
      expect(await edgePinMod.verifyWalletUnlockTokenEdge(tok, "u@paayh.com", "pin:v2:hash")).toBe(true);

      // Rejects token if dedicated secret is removed AND short primary key (<16) is ignored
      delete process.env.WALLET_UNLOCK_TOKEN_SECRET;
      process.env.PII_ENCRYPTION_KEY = "short";
      expect(webHelper.verifyWalletUnlockToken(tok, "u@paayh.com", "pin:v2:hash")).toBe(false);

      // unknown_kid returns configError: true -> 503 PIN_CONFIG_ERROR without burning an attempt
      process.env.PII_ENCRYPTION_KEY = TEST_MASTER_KEY;
      installDenoEnv({ PII_ENCRYPTION_KEY: TEST_MASTER_KEY });
      const unknownKid = deriveWalletPinKeyId("removed-secret-0123456789abcdef");
      const unknownHash = `pin:v2:${unknownKid}:${"11".repeat(16)}:${"22".repeat(48)}`;
      const details = await verifyWalletPinDetailedAsync("4829", "u@paayh.com", unknownHash);
      expect(details.configError).toBe(true);
      expect(details.matchedKid).toBe(false);

      const attemptRpc = vi.fn(async (fn: string) =>
        fn === "check_wallet_pin_lockout"
          ? { data: { is_locked: false, failed_attempts: 0 }, error: null }
          : { data: null, error: null },
      );
      vi.resetModules();
      vi.doMock("../redis", () => ({
        default: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK"), del: vi.fn() },
        isRedisReady: () => false,
      }));
      vi.doMock("../utils/dbAdmin", () => ({ default: { rpc: attemptRpc, from: vi.fn() } }));
      const webHelperReloaded = await import("../security/walletPinHelper");
      const webRes = await webHelperReloaded.verifyTransactionPin({
        email: "u@paayh.com",
        pin: "4829",
        storedPinHash: unknownHash,
      });
      expect(webRes.statusCode).toBe(503);
      expect(webRes.code).toBe("PIN_CONFIG_ERROR");
      expect(attemptRpc).not.toHaveBeenCalledWith("record_wallet_pin_attempt", expect.anything());

      // Edge WEAK_WALLET_PINS includes "3210"
      expect(edgePinMod.WEAK_WALLET_PINS.has("3210")).toBe(true);
      expect(edgePinMod.isWeakWalletPin("3210")).toBe(true);
    });

    it("emits strictly single-key DEL commands in pipeline and narrows missing wallet_pin_hash fallback", async () => {
      const email = "crossslot@paayh.com";
      const pipeDels: unknown[][] = [];
      vi.doMock("../redis", () => ({
        default: {
          pipeline: () => {
            const p: any = {
              set: () => p,
              del: (...keys: unknown[]) => {
                pipeDels.push(keys);
                return p;
              },
              exec: async () => [],
            };
            return p;
          },
          del: vi.fn(),
        },
        isRedisReady: () => true,
      }));

      const updatePayloads: Array<Record<string, unknown>> = [];
      vi.doMock("../utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ data: null, error: { message: "rpc unavailable" } })),
          from: vi.fn((table: string) => {
            if (table === "users") {
              return {
                update: vi.fn((payload: Record<string, unknown>) => {
                  updatePayloads.push(payload);
                  return {
                    eq: vi.fn(async () =>
                      updatePayloads.length === 1
                        ? { error: { code: "42703", message: 'column "wallet_pin_hash" does not exist' } }
                        : { error: null },
                    ),
                  };
                }),
              };
            }
            return { insert: vi.fn(async () => ({ error: null })) };
          }),
        },
      }));
      vi.doMock("../utils/cache", () => ({ invalidateCachedProfile: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock("../notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("../security/sessionHistoryService", () => ({
        recordUserSecurityEvent: vi.fn().mockResolvedValue(undefined),
      }));

      const { clearFailedPinAttempts } = await import("../security/walletPinHelper");
      await clearFailedPinAttempts(`wallet_pin_fail:${email}`, { skipDb: true });
      expect(pipeDels.length).toBeGreaterThanOrEqual(4);
      for (const call of pipeDels) {
        expect(call).toHaveLength(1);
      }

      pipeDels.length = 0;
      const { saveUserPinHashWithSecurityHold } = await import("../../app/api/wallet/pin/pinStorageAndReset");
      const saveRes = await saveUserPinHashWithSecurityHold({
        userId: "u-narrow-1",
        emailLower: email,
        hashedPin: "pin:v2:fake",
        usePassphraseFallback: false,
        pinAttemptBucket: `wallet_pin_fail:${email}`,
        resetAttemptBucket: `wallet_pin_reset_fail:${email}`,
        reason: "reset",
      });
      expect(saveRes.error).toBeNull();
      expect(updatePayloads).toHaveLength(2);
      // Fallback MUST preserve wallet_pin_failed_attempts: 0 and wallet_pin_locked_until: null!
      expect(updatePayloads[1].passphrase).toBe("pin:v2:fake");
      expect(updatePayloads[1].wallet_pin_failed_attempts).toBe(0);
      expect(updatePayloads[1].wallet_pin_locked_until).toBeNull();
      for (const call of pipeDels) {
        expect(call).toHaveLength(1);
      }
    });
  });

  describe("4. Edge ordering, Redis hold sync-clear, WalletPinField CTA & SQL migration", () => {
    it("Edge handleTransfer checks sender PIN BEFORE leaking recipient status/404", async () => {
      const senderEmail = "sender-ord@paayh.com";
      const pinHash = await hashWalletPinAsync("4829", senderEmail);
      installDenoEnv({
        PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
        UPSTASH_REDIS_REST_URL: UPSTASH_URL,
        UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
      });
      globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        return new Response(
          JSON.stringify(cmds.map((c) => ({ result: c[0] === "SET" ? "OK" : null }))),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      let recipientQueried = false;
      const supabase = {
        rpc: vi.fn(async () => ({ data: { is_locked: false, failed_attempts: 1, remaining_seconds: 0 }, error: null })),
        from: vi.fn((table: string) => {
          const c: any = {
            select: vi.fn(() => c),
            eq: vi.fn((col: string, val: unknown) => {
              if (col === "email" && val === "ghost@paayh.com") recipientQueried = true;
              return c;
            }),
            limit: vi.fn(() => c),
            maybeSingle: vi.fn(async () => {
              if (table === "deactivated_users") return { data: null, error: null };
              if (table === "users") {
                return {
                  data: {
                    id: "u-s1",
                    email: senderEmail,
                    username: "sender1",
                    balance: 5000,
                    ad_account_status: "active",
                    security_hold_until: null,
                    wallet_pin_hash: pinHash,
                    wallet_pin_failed_attempts: 0,
                    wallet_pin_locked_until: null,
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            }),
          };
          return c;
        }),
      };

      const walletHandlersPath = "../../supabase/functions/payments-action/walletHandlers.ts";
      const { handleTransfer } = await import(/* @vite-ignore */ walletHandlersPath);
      const res = await handleTransfer(supabase, senderEmail, {
        recipientEmail: "ghost@paayh.com",
        amount: 100,
        pin: "0000",
      });
      expect(res.status).toBe(401);
      expect((await res.json()).code).toBe("INVALID_PIN");
      expect(recipientQueried).toBe(false);
    });

    it("Edge handleWalletPay checks Redis security hold & PIN BEFORE validatePayableResource lookup", async () => {
      const email = "wpay-ord@paayh.com";
      const pinHash = await hashWalletPinAsync("4829", email);
      installDenoEnv({
        PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
        UPSTASH_REDIS_REST_URL: UPSTASH_URL,
        UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
      });

      const activeHold = new Date(fixedNowMs + 3600_000).toISOString();
      globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        const out = cmds.map((c) => {
          if (c[0] === "SET") return { result: "OK" };
          if (c[0] === "GET" && String(c[1]).startsWith("security:hold:")) {
            return { result: activeHold };
          }
          return { result: null };
        });
        return new Response(JSON.stringify(out), { status: 200 });
      });

      let addsQueried = false;
      const supabase = {
        rpc: vi.fn(async () => ({ data: { is_locked: false, failed_attempts: 0 }, error: null })),
        from: vi.fn((table: string) => {
          if (table === "adds" || table === "news") addsQueried = true;
          const c: any = {
            select: vi.fn(() => c),
            eq: vi.fn(() => c),
            maybeSingle: vi.fn(async () => {
              if (table === "deactivated_users") return { data: null, error: null };
              if (table === "users") {
                return {
                  data: {
                    id: "u-wp1",
                    wallet_pin_hash: pinHash,
                    wallet_pin_failed_attempts: 0,
                    wallet_pin_locked_until: null,
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            }),
          };
          return c;
        }),
      };

      const walletHandlersPath = "../../supabase/functions/payments-action/walletHandlers.ts";
      const { handleWalletPay } = await import(/* @vite-ignore */ walletHandlersPath);
      const res = await handleWalletPay(supabase, email, {
        type: "publish_ad",
        amount: 500,
        pin: "4829",
        metadata: { adId: "ad-123" },
      });
      expect(res.status).toBe(403);
      expect(addsQueried).toBe(false);
    });

    it("boostHelpers checkAccountSecurityHold sync-clears stale Redis hold when DB hold is explicitly cleared", async () => {
      const delSpy = vi.fn().mockResolvedValue(1);
      vi.doMock("../redis", () => ({
        default: {
          get: vi.fn().mockResolvedValue(new Date(fixedNowMs + 3600_000).toISOString()),
          del: delSpy,
        },
        isRedisReady: () => true,
      }));
      const { checkAccountSecurityHold } = await import("../ads/boostHelpers");
      const res = await checkAccountSecurityHold("clear@paayh.com", null, true);
      expect(res.active).toBe(false);
      expect(delSpy).toHaveBeenCalledWith("security:hold:clear@paayh.com");
    });

    it("WalletPinField handles STEP_UP_AUTH_REQUIRED safely, Edge boost forwards walletUnlockToken, and SQL migration preserves Step 1 + adds SECURITY_HOLD", () => {
      const root = path.resolve(__dirname, "../..");
      const fieldSrc = fs.readFileSync(path.join(root, "components/ui/WalletPinField.tsx"), "utf8");
      expect(fieldSrc).toContain("isStepUpAuthError");
      expect(fieldSrc).toContain("sanitizeStepUpReauthUrl");
      expect(fieldSrc).toContain("Sign in again to reset PIN");

      const edgeBoostSrc = fs.readFileSync(
        path.join(root, "supabase/functions/campaigns-action/manageBoostAndList.ts"),
        "utf8",
      );
      expect(edgeBoostSrc).toContain("checkEdgeRedisSecurityHold");
      expect(edgeBoostSrc).toContain("walletUnlockToken");

      const sql = fs.readFileSync(
        path.join(root, "supabase/migrations/20261227040000_security_hold_defense_in_depth_step5.sql"),
        "utf8",
      );
      const sqlStripped = sql
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/--.*$/gm, "");
      expect(sql).toContain("SECURITY_HOLD");
      expect(sql).toContain("IDEMPOTENCY_CONFLICT");
      expect(sql).toContain("security_hold_until > NOW()");
      expect(sql).toContain("SET search_path = public, pg_temp");
      expect(sql).toContain("SET statement_timeout = '5s'");
      expect(sql).toContain("SET lock_timeout = '2s'");
      expect(sqlStripped).not.toMatch(/\bSET\s+LOCAL\b/i);
      expect(sql).toContain("public.deduct_wallet_atomic");
      expect(sql).toContain("public.initiate_atomic_withdrawal");
      expect(sql).toContain("REVOKE ALL ON FUNCTION public.deduct_wallet_atomic");
      expect(sql).toContain("REVOKE ALL ON FUNCTION public.initiate_atomic_withdrawal");
    });

    it("Review fixes: deactivation fails closed (503) on DB error, 404 on missing Web profile, 2-tier column fallback preserves wallet_pin_hash", async () => {
      const email = "deact-failclosed@paayh.com";
      installDenoEnv({ PII_ENCRYPTION_KEY: TEST_MASTER_KEY });

      // 1. Edge handleDeactivateAccount DB error MUST return 503 and NEVER delete auth identities or write tombstone
      const deleteAuthSpy = vi.fn(async () => ({ error: null }));
      const upsertSpy = vi.fn(async () => ({ error: null }));
      const edgeErrSupabase = {
        rpc: deleteAuthSpy,
        from: vi.fn((table: string) => {
          if (table === "deactivated_users") return { upsert: upsertSpy };
          const c: any = {
            select: vi.fn(() => c),
            eq: vi.fn(() => c),
            maybeSingle: vi.fn(async () => ({
              data: null,
              error: { code: "08006", message: "connection failure" },
            })),
          };
          return c;
        }),
      };
      const edgeDeactPath = "../../supabase/functions/user-action/deactivation.ts";
      const { handleDeactivateAccount } = await import(/* @vite-ignore */ edgeDeactPath);
      const edgeDbErrRes = await handleDeactivateAccount(
        edgeErrSupabase,
        email,
        { confirmText: "DEACTIVATE" },
        new Request("https://edge.test/user-action", {
          headers: { Authorization: `Bearer ${makeJwt({ auth_time: fixedNowSec - 10 })}` },
        }),
      );
      expect(edgeDbErrRes.status).toBe(503);
      expect(deleteAuthSpy).not.toHaveBeenCalled();
      expect(upsertSpy).not.toHaveBeenCalled();

      // 2. Web POST /api/profile/deactivate DB error -> 503, missing profile -> 404
      let nextUserRes: { data: any; error: any } = {
        data: null,
        error: { code: "08006", message: "connection failure" },
      };
      const webRpcSpy = vi.fn(async () => ({ data: { success: true }, error: null }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue(email),
        invalidateAuthStatusCache: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK"), del: vi.fn() },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: webRpcSpy,
          from: vi.fn(() => {
            const c: any = {
              select: vi.fn(() => c),
              eq: vi.fn(() => c),
              maybeSingle: vi.fn(async () => nextUserRes),
            };
            return c;
          }),
        },
      }));
      const { POST } = await import("../../app/api/profile/deactivate/route");
      const webErrRes = await POST(
        new NextRequest("https://paayh.com/api/profile/deactivate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${makeJwt({ auth_time: fixedNowSec - 10 })}`,
          },
          body: JSON.stringify({ confirmText: "DEACTIVATE" }),
        }),
      );
      expect(webErrRes.status).toBe(503);
      expect(webRpcSpy).not.toHaveBeenCalled();

      nextUserRes = { data: null, error: null };
      const web404Res = await POST(
        new NextRequest("https://paayh.com/api/profile/deactivate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${makeJwt({ auth_time: fixedNowSec - 10 })}`,
          },
          body: JSON.stringify({ confirmText: "DEACTIVATE" }),
        }),
      );
      expect(web404Res.status).toBe(404);
      expect(webRpcSpy).not.toHaveBeenCalled();
    });

    it("Review fixes: Web ignores stale dbLockState when Redis get throws, uses owner-safe local mutex, and passphrase-fallback setup enforces CAS", async () => {
      const email = "redis-throw-toctou@paayh.com";
      const pinHash = await hashWalletPinAsync("4829", email);
      const rpc = vi.fn(async (fn: string) => {
        if (fn === "check_wallet_pin_lockout") {
          return {
            data: { is_locked: true, failed_attempts: 5, remaining_seconds: 2400 },
            error: null,
          };
        }
        return { data: null, error: null };
      });
      const getMock = vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error("ECONNRESET"));
      vi.doMock("../redis", () => ({
        default: {
          get: getMock,
          set: vi.fn().mockResolvedValue("OK"),
          eval: vi.fn().mockResolvedValue(1),
          del: vi.fn(),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("../utils/dbAdmin", () => ({
        default: {
          rpc,
          from: vi.fn(() => ({
            update: vi.fn(() => ({
              eq: vi.fn(() => ({
                eq: vi.fn(() => ({ select: vi.fn(async () => ({ data: [], error: null })) })),
                is: vi.fn(() => ({ select: vi.fn(async () => ({ data: [], error: null })) })),
              })),
            })),
          })),
        },
      }));

      const { acquirePinVerificationMutex, verifyTransactionPin } = await import(
        "../security/walletPinHelper"
      );
      const res = await verifyTransactionPin({
        email,
        pin: "4829",
        storedPinHash: pinHash,
        dbLockState: { wallet_pin_failed_attempts: 4, wallet_pin_locked_until: null },
      });
      expect(res.valid).toBe(false);
      expect(res.statusCode).toBe(429);
      expect(res.code).toBe("PIN_LOCKED");
      expect(getMock).toHaveBeenCalledTimes(2);
      expect(rpc).toHaveBeenCalledWith("check_wallet_pin_lockout", { p_user_email: email });

      // Owner-safe localPinVerifyLocks: stale release from lock A must not delete lock B after TTL expiry
      const lockA = await acquirePinVerificationMutex("owner-race@paayh.com");
      expect(lockA.acquired).toBe(true);
      vi.spyOn(Date, "now").mockReturnValue(fixedNowMs + 11_000);
      const lockB = await acquirePinVerificationMutex("owner-race@paayh.com");
      expect(lockB.acquired).toBe(true);
      await lockA.release();
      const lockC = await acquirePinVerificationMutex("owner-race@paayh.com");
      expect(lockC.acquired).toBe(false);
      await lockB.release();

      // Web saveUserPinHash enforces CAS on passphrase fallback when requireNullPinHash is true
      const { saveUserPinHash } = await import("../../app/api/wallet/pin/pinStorageAndReset");
      const fbCasRes = await saveUserPinHash("u-fb-1", "pin:v2:fake", true, undefined, {
        requireNullPinHash: true,
        expectedPassphrase: "legacy-non-pin-value",
      });
      expect(fbCasRes.error).toBeNull();
      expect(fbCasRes.updated).toBe(false);
    });

    it("Review fixes: Edge resetWalletPinEdge ignores non-missing-column errors mentioning wallet_pin_hash, setup fallback uses CAS, and manageBoostAndList splits DEL", async () => {
      installDenoEnv({
        PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
        UPSTASH_REDIS_REST_URL: UPSTASH_URL,
        UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
      });
      const updatePayloads: Array<Record<string, unknown>> = [];
      const triggerErrSb = {
        rpc: vi.fn(async () => ({ data: null, error: { message: "rpc unavailable" } })),
        from: vi.fn(() => ({
          update: vi.fn((payload: Record<string, unknown>) => {
            updatePayloads.push(payload);
            return {
              eq: vi.fn(async () => ({
                error: { code: "P0001", message: "wallet_pin_hash format rejected by trigger" },
              })),
            };
          }),
        })),
      };
      const edgeSharedPinPath = "../../supabase/functions/_shared/walletPin.ts";
      const { resetWalletPinEdge } = await import(/* @vite-ignore */ edgeSharedPinPath);
      const resetRes = await resetWalletPinEdge(
        triggerErrSb,
        "u-trig-1",
        "trig@paayh.com",
        "bad-hash",
        new Date(fixedNowMs + 86400_000).toISOString(),
      );
      expect(resetRes.ok).toBe(false);
      // MUST NOT fall back to writing passphrase on a trigger/constraint error!
      expect(updatePayloads).toHaveLength(1);
      expect("passphrase" in updatePayloads[0]).toBe(false);

      // Edge user-action/pin.ts setup fallback returns 409 on 0-row CAS race
      globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        return new Response(JSON.stringify(cmds.map((c) => ({ result: c[0] === "SET" ? "OK" : 1 }))), { status: 200 });
      });
      let updateCall = 0;
      const setupFbSb = {
        rpc: vi.fn(async () => ({ data: null, error: null })),
        from: vi.fn(() => {
          const c: any = {
            select: vi.fn(() => c),
            eq: vi.fn(() => c),
            maybeSingle: vi.fn(async () => ({
              data: {
                id: "u-edge-fb-1",
                email: "edgefb@paayh.com",
                wallet_pin_hash: null,
                passphrase: null,
                wallet_pin_failed_attempts: 0,
                wallet_pin_locked_until: null,
              },
              error: null,
            })),
            update: vi.fn(() => {
              updateCall += 1;
              return {
                eq: vi.fn(() => ({
                  is: vi.fn(() => ({
                    select: vi.fn(async () =>
                      updateCall === 1
                        ? { data: null, error: { code: "42703", message: 'column "wallet_pin_hash" does not exist' } }
                        : { data: [], error: null },
                    ),
                  })),
                })),
              };
            }),
          };
          return c;
        }),
      };
      const edgePinPath = "../../supabase/functions/user-action/pin.ts";
      const { handleWalletPinAction } = await import(/* @vite-ignore */ edgePinPath);
      const raceFbRes = await handleWalletPinAction(setupFbSb, "edgefb@paayh.com", "setup", { pin: "8392" });
      expect(raceFbRes.status).toBe(409);

      // manageBoostAndList.ts must not bundle user:profile and profile into a single DEL
      const root = path.resolve(__dirname, "../..");
      const boostSrc = fs.readFileSync(
        path.join(root, "supabase/functions/campaigns-action/manageBoostAndList.ts"),
        "utf8",
      );
      expect(boostSrc).not.toContain('["DEL", `user:profile:${cleanEmail}`, `profile:${cleanEmail}`]');
      expect(boostSrc).toContain('["DEL", `user:profile:${cleanEmail}`]');
      expect(boostSrc).toContain('["DEL", `profile:${cleanEmail}`]');
    });

    it("Review fixes: transfer/wallet-pay/boost/withdrawals 2-tier fallbacks preserve wallet_pin_hash & map SECURITY_HOLD to 403", () => {
      const root = path.resolve(__dirname, "../..");
      for (const rel of [
        "app/api/payments/transfer/route.ts",
        "app/api/payments/wallet-pay/route.ts",
        "lib/withdrawals/initiateGuards.ts",
        "lib/ads/boostHelpers.ts",
        "supabase/functions/payments-action/walletHandlers.ts",
        "supabase/functions/campaigns-action/manageBoostAndList.ts",
        "supabase/functions/withdrawals-action/index.ts",
      ]) {
        const src = fs.readFileSync(path.join(root, rel), "utf8");
        expect(src).toContain('missingPinHash ? [] : ["wallet_pin_hash"]');
      }
      for (const rel of [
        "app/api/payments/wallet-pay/route.ts",
        "app/api/withdrawals/initiate/route.ts",
        "supabase/functions/payments-action/walletHandlers.ts",
        "supabase/functions/campaigns-action/manageBoostAndList.ts",
      ]) {
        const src = fs.readFileSync(path.join(root, rel), "utf8");
        expect(src).toContain('"SECURITY_HOLD"');
      }
    });
  });
});

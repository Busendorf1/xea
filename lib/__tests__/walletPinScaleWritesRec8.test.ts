import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ORIG_ENV = { ...process.env };
const TEST_PRIMARY_KEY = "rec8-primary-master-secret-key-0123456789abcd";
const TEST_PREV_KEY = "rec8-previous-master-secret-key-9876543210fedc";

function installDenoEnv(envMap: Record<string, string | undefined>) {
  (globalThis as unknown as { Deno: { env: { get: (k: string) => string | undefined } } }).Deno = {
    env: {
      get: (k: string) => envMap[k],
    },
  };
}

function createUpdateCaptureMock(opts?: {
  rpcImpl?: ReturnType<typeof vi.fn>;
  selectRow?: Record<string, unknown> | null;
  updateRows?: Array<{ id: string }>;
}) {
  const updates: Array<{
    payload: Record<string, unknown>;
    eqs: Array<[string, unknown]>;
    gts: Array<[string, unknown]>;
    selected?: string;
  }> = [];
  const rpc = opts?.rpcImpl ?? vi.fn(async () => ({ data: null, error: null }));

  const supabase = {
    rpc,
    from: vi.fn(() => {
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => ({
          data: opts?.selectRow ? { ...opts.selectRow } : null,
          error: null,
        })),
        update: vi.fn((payload: Record<string, unknown>) => {
          const rec: {
            payload: Record<string, unknown>;
            eqs: Array<[string, unknown]>;
            gts: Array<[string, unknown]>;
            selected?: string;
          } = {
            payload,
            eqs: [],
            gts: [],
          };
          updates.push(rec);
          const resolveUpdate = () =>
            rec.selected
              ? { data: opts?.updateRows ?? [{ id: "u-1" }], error: null }
              : { error: null };
          const uChain: Record<string, unknown> = {
            eq: vi.fn((col: string, val: unknown) => {
              rec.eqs.push([col, val]);
              return uChain;
            }),
            gt: vi.fn((col: string, val: unknown) => {
              rec.gts.push([col, val]);
              return uChain;
            }),
            select: vi.fn((cols: string) => {
              rec.selected = cols;
              return uChain;
            }),
            then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
              Promise.resolve(resolveUpdate()).then(onFulfilled, onRejected),
          };
          return uChain;
        }),
      };
      return chain;
    }),
  };

  return { supabase, rpc, updates };
}

describe("Recommendation #8 — Wallet & PIN 500M+ DB write pressure & passphrase-fallback upgrade safety", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = {
      ...ORIG_ENV,
      PII_ENCRYPTION_KEY: TEST_PRIMARY_KEY,
      PII_ENCRYPTION_KEY_PREVIOUS: TEST_PREV_KEY,
    };
    delete process.env.DISABLE_LEGACY_PIN_HASH_V1;
  });

  afterEach(() => {
    process.env = { ...ORIG_ENV };
    delete (globalThis as unknown as { Deno?: unknown }).Deno;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("Web verifyTransactionPin CAS-upgrades passphrase when usePassphraseFallback is true and wallet_pin_hash when false", async () => {
    const email = "fallback-rec8@paayh.com";
    const { hashWalletPinAsync } = await import("../security/piiCrypto");
    // Mint hash under previous secret so primary verification sets needsUpgrade: true
    process.env.PII_ENCRYPTION_KEY = TEST_PREV_KEY;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    const oldHash = await hashWalletPinAsync("4829", email);

    process.env.PII_ENCRYPTION_KEY = TEST_PRIMARY_KEY;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = TEST_PREV_KEY;

    const { supabase, updates } = createUpdateCaptureMock({
      rpcImpl: vi.fn(async (fn: string) => {
        if (fn === "check_wallet_pin_lockout") {
          return { data: { is_locked: false, failed_attempts: 0 }, error: null };
        }
        return { data: null, error: null };
      }),
    });

    vi.doMock("../redis", () => ({
      default: {
        get: vi.fn().mockResolvedValue(null),
        set: vi.fn().mockResolvedValue("OK"),
        del: vi.fn().mockResolvedValue(1),
        ttl: vi.fn().mockResolvedValue(-2),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("../utils/dbAdmin", () => ({ default: supabase }));

    const { verifyTransactionPin } = await import("../security/walletPinHelper");

    // 1. Passphrase-fallback user -> updates `passphrase` with CAS, NOT `wallet_pin_hash`
    const fbRes = await verifyTransactionPin({
      email,
      pin: "4829",
      storedPinHash: oldHash,
      usePassphraseFallback: true,
      dbLockState: { wallet_pin_failed_attempts: 0, wallet_pin_locked_until: null },
    });
    expect(fbRes.valid).toBe(true);
    expect(updates).toHaveLength(1);
    expect(typeof updates[0].payload.passphrase).toBe("string");
    expect(String(updates[0].payload.passphrase).startsWith("pin:v2:")).toBe(true);
    expect(updates[0].payload.wallet_pin_hash).toBeUndefined();
    expect(updates[0].eqs).toEqual([
      ["email", email],
      ["passphrase", oldHash],
    ]);

    // 2. Direct wallet_pin_hash user -> updates `wallet_pin_hash` with CAS
    updates.length = 0;
    const directEmail = "direct-rec8@paayh.com";
    process.env.PII_ENCRYPTION_KEY = TEST_PREV_KEY;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    const oldDirectHash = await hashWalletPinAsync("7391", directEmail);
    process.env.PII_ENCRYPTION_KEY = TEST_PRIMARY_KEY;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = TEST_PREV_KEY;

    const directRes = await verifyTransactionPin({
      email: directEmail,
      pin: "7391",
      storedPinHash: oldDirectHash,
      usePassphraseFallback: false,
      dbLockState: { wallet_pin_failed_attempts: 0, wallet_pin_locked_until: null },
    });
    expect(directRes.valid).toBe(true);
    expect(updates).toHaveLength(1);
    expect(typeof updates[0].payload.wallet_pin_hash).toBe("string");
    expect(updates[0].payload.passphrase).toBeUndefined();
    expect(updates[0].eqs).toEqual([
      ["email", directEmail],
      ["wallet_pin_hash", oldDirectHash],
    ]);
  });

  it("Web verifyTransactionPin skips clearFailedPinAttempts on clean accounts and clears selectively when Redis or DB has failures", async () => {
    const email = "noclear-rec8@paayh.com";
    const { hashWalletPinAsync } = await import("../security/piiCrypto");
    const pinHash = await hashWalletPinAsync("4829", email);

    let redisFailVal: string | null = null;
    const redisDel = vi.fn().mockResolvedValue(1);
    const rpcDbAttempts = 0;
    const rpc = vi.fn(async (fn: string, args?: Record<string, unknown>) => {
      if (fn === "check_wallet_pin_lockout") {
        return { data: { is_locked: false, failed_attempts: rpcDbAttempts }, error: null };
      }
      if (fn === "record_wallet_pin_attempt") {
        return {
          data: { is_locked: false, failed_attempts: args?.p_success ? 0 : 1, remaining_seconds: 0 },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    vi.doMock("../redis", () => ({
      default: {
        get: vi.fn(async (k: string) => (k.startsWith("wallet_pin_fail:") ? redisFailVal : null)),
        set: vi.fn().mockResolvedValue("OK"),
        del: redisDel,
        ttl: vi.fn().mockResolvedValue(120),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("../utils/dbAdmin", () => ({
      default: { rpc, from: vi.fn() },
    }));

    const { verifyTransactionPin } = await import("../security/walletPinHelper");

    // 1. Clean Redis (null) + clean dbLockState (0, null) -> ZERO DELs, ZERO clear RPCs
    expect(
      (
        await verifyTransactionPin({
          email,
          pin: "4829",
          storedPinHash: pinHash,
          dbLockState: { wallet_pin_failed_attempts: 0, wallet_pin_locked_until: null },
        })
      ).valid,
    ).toBe(true);
    expect(redisDel).not.toHaveBeenCalledWith(
      `wallet_pin_fail:${email}`,
      `wallet_pin_reset_fail:${email}`,
    );
    expect(rpc).not.toHaveBeenCalledWith("record_wallet_pin_attempt", expect.anything());

    // 2. Clean Redis + no dbLockState, check_wallet_pin_lockout reports 0 -> ZERO DELs, ZERO clear RPCs
    rpc.mockClear();
    redisDel.mockClear();
    expect((await verifyTransactionPin({ email, pin: "4829", storedPinHash: pinHash })).valid).toBe(
      true,
    );
    expect(redisDel).not.toHaveBeenCalledWith(
      `wallet_pin_fail:${email}`,
      `wallet_pin_reset_fail:${email}`,
    );
    expect(rpc).not.toHaveBeenCalledWith("record_wallet_pin_attempt", expect.anything());

    // 3. Redis has 2 failures, DB has 0 -> clears Redis ONLY (skipDb: true)
    redisFailVal = "2";
    rpc.mockClear();
    redisDel.mockClear();
    expect(
      (
        await verifyTransactionPin({
          email,
          pin: "4829",
          storedPinHash: pinHash,
          dbLockState: { wallet_pin_failed_attempts: 0, wallet_pin_locked_until: null },
        })
      ).valid,
    ).toBe(true);
    expect(redisDel).toHaveBeenCalledWith(`wallet_pin_fail:${email}`);
    expect(redisDel).toHaveBeenCalledWith(`wallet_pin_reset_fail:${email}`);
    expect(rpc).not.toHaveBeenCalledWith("record_wallet_pin_attempt", expect.anything());

    // 4. Redis clean, DB has expired wallet_pin_locked_until -> clears BOTH Redis and Postgres
    redisFailVal = null;
    rpc.mockClear();
    redisDel.mockClear();
    expect(
      (
        await verifyTransactionPin({
          email,
          pin: "4829",
          storedPinHash: pinHash,
          dbLockState: {
            wallet_pin_failed_attempts: 0,
            wallet_pin_locked_until: new Date(Date.now() - 60_000).toISOString(),
          },
        })
      ).valid,
    ).toBe(true);
    expect(redisDel).toHaveBeenCalledWith(`wallet_pin_fail:${email}`);
    expect(redisDel).toHaveBeenCalledWith(`wallet_pin_reset_fail:${email}`);
    expect(rpc).toHaveBeenCalledWith(
      "record_wallet_pin_attempt",
      expect.objectContaining({ p_user_email: email, p_success: true }),
    );
  });

  it("Web recordFailedPinAttempt syncs attempts 1..5 (with durable force-persist fallback) and skips already-locked floods", async () => {
    const email = "burst-rec8@paayh.com";
    const bucket = `wallet_pin_fail:${email}`;
    const kv = new Map<string, string>();
    let evalCount = 0;
    const evalTtl = 2700;
    let dbCount = 0;
    let simulateDbLag = true;
    let rpcShouldFail = false;

    const redisSet = vi.fn(async (k: string, v: string) => {
      kv.set(k, v);
      return "OK";
    });
    const redisGet = vi.fn(async (k: string) => kv.get(k) ?? null);
    const redisEval = vi.fn(async () => [evalCount, evalTtl]);

    const { supabase, rpc, updates } = createUpdateCaptureMock({
      rpcImpl: vi.fn(async (fn: string) => {
        if (fn === "record_wallet_pin_attempt") {
          if (rpcShouldFail) {
            return { data: null, error: { message: "transient db error" } };
          }
          // Simulate DB lagging behind Redis so attempt 5 exercises the durable force-persist UPDATE fallback
          dbCount = simulateDbLag ? Math.min(2, dbCount + 1) : dbCount + 1;
          const locked = !simulateDbLag || dbCount >= 5;
          return {
            data: {
              success: true,
              is_locked: locked,
              failed_attempts: simulateDbLag ? dbCount : 5,
              remaining_seconds: locked ? 2700 : 0,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      }),
    });

    vi.doMock("../redis", () => ({
      default: {
        get: redisGet,
        set: redisSet,
        del: vi.fn(async (...keys: string[]) => {
          for (const k of keys) kv.delete(k);
          return keys.length;
        }),
        eval: redisEval,
      },
      isRedisReady: () => true,
    }));
    vi.doMock("../utils/dbAdmin", () => ({ default: supabase }));

    const { recordFailedPinAttempt } = await import("../security/walletPinHelper");

    // Attempts 1..4: ALL sync to Postgres RPC so cross-runtime Web->Edge transitions cannot exceed 5 total attempts
    for (const c of [1, 2, 3, 4]) {
      evalCount = c;
      const r = await recordFailedPinAttempt(bucket);
      expect(r.locked).toBe(false);
      expect(r.attemptsRemaining).toBe(5 - c);
    }
    expect(rpc).toHaveBeenCalledTimes(4);

    // Attempt 5 (threshold): syncs to Postgres RPC (dbCount=2, is_locked: false),
    // so force-persists durable lockout timestamp via direct UPDATE and caches marker in Redis.
    evalCount = 5;
    const r5 = await recordFailedPinAttempt(bucket);
    expect(r5.locked).toBe(true);
    expect(r5.secondsLeft).toBe(2700);
    expect(rpc).toHaveBeenCalledTimes(5);
    expect(updates).toHaveLength(1);
    expect(updates[0].payload.wallet_pin_failed_attempts).toBe(5);
    expect(typeof updates[0].payload.wallet_pin_locked_until).toBe("string");
    expect(updates[0].eqs).toEqual([["email", email]]);
    expect(updates[0].gts).toEqual([["wallet_pin_failed_attempts", 0]]);
    expect(updates[0].selected).toBe("id");
    expect(kv.get(`pin_db_locked:${bucket}`)).toBe("1");

    // Attempts 6, 7 (already-locked flood): SKIP Postgres RPC while marker is present
    evalCount = 6;
    expect((await recordFailedPinAttempt(bucket)).locked).toBe(true);
    evalCount = 7;
    expect((await recordFailedPinAttempt(bucket)).locked).toBe(true);
    expect(rpc).toHaveBeenCalledTimes(5);

    // Self-healing: if marker is absent (e.g., attempt 5 DB write failed transiently), attempt 6 retries RPC
    kv.delete(`pin_db_locked:${bucket}`);
    simulateDbLag = false;
    rpcShouldFail = false;
    evalCount = 6;
    expect((await recordFailedPinAttempt(bucket)).locked).toBe(true);
    expect(rpc).toHaveBeenCalledTimes(6);
  });

  it("Web recordFailedPinAttempt catches Redis up when Postgres is ahead after a Redis eviction", async () => {
    const email = "evict-rec8@paayh.com";
    const bucket = `wallet_pin_fail:${email}`;
    const redisSet = vi.fn().mockResolvedValue("OK");

    const { supabase } = createUpdateCaptureMock({
      rpcImpl: vi.fn(async (fn: string) => {
        if (fn === "record_wallet_pin_attempt") {
          return {
            data: { success: true, is_locked: false, failed_attempts: 4, remaining_seconds: 0 },
            error: null,
          };
        }
        return { data: null, error: null };
      }),
    });

    vi.doMock("../redis", () => ({
      default: {
        get: vi.fn().mockResolvedValue(null),
        set: redisSet,
        del: vi.fn().mockResolvedValue(1),
        eval: vi.fn().mockResolvedValue([1, 2700]),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("../utils/dbAdmin", () => ({ default: supabase }));

    const { recordFailedPinAttempt } = await import("../security/walletPinHelper");
    const r = await recordFailedPinAttempt(bucket);
    expect(r.locked).toBe(false);
    expect(r.attemptsRemaining).toBe(1);
    expect(redisSet).toHaveBeenCalledWith(bucket, "4", "EX", 2700);
  });

  it("Edge verifyTransactionPinEdge CAS-upgrades passphrase fallback and fails safe when preFetchedUser omits lock columns", async () => {
    const email = "edge-rec8@paayh.com";
    const { hashWalletPinAsync } = await import("../security/piiCrypto");

    // Hash with previous secret -> needsUpgrade: true
    process.env.PII_ENCRYPTION_KEY = TEST_PREV_KEY;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    const oldHash = await hashWalletPinAsync("4829", email);

    process.env.PII_ENCRYPTION_KEY = TEST_PRIMARY_KEY;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = TEST_PREV_KEY;
    installDenoEnv({
      PII_ENCRYPTION_KEY: TEST_PRIMARY_KEY,
      PII_ENCRYPTION_KEY_PREVIOUS: TEST_PREV_KEY,
      UPSTASH_REDIS_REST_URL: "https://mock.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "mock-upstash-token",
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
      return new Response(
        JSON.stringify(cmds.map((c) => ({ result: c[0] === "SET" ? "OK" : null }))),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const edgePath = "../../supabase/functions/_shared/walletPin.ts";
    const { verifyTransactionPinEdge } = await import(/* @vite-ignore */ edgePath);

    try {
      // 1. Passphrase-fallback user: upgrades `passphrase` via CAS, never `wallet_pin_hash`
      const { supabase: sbFb, updates: updFb, rpc: rpcFb } = createUpdateCaptureMock({
        rpcImpl: vi.fn(async (fn: string) => {
          if (fn === "check_wallet_pin_lockout") {
            return { data: { is_locked: false, failed_attempts: 0 }, error: null };
          }
          return { data: null, error: null };
        }),
      });
      const resFb = await verifyTransactionPinEdge(sbFb, email, "4829", undefined, {
        // Deliberately omit wallet_pin_failed_attempts / wallet_pin_locked_until and hasLockCols
        preFetchedUser: { wallet_pin_hash: null, passphrase: oldHash },
      });
      expect(resFb.valid).toBe(true);
      // Must have checked DB lockout instead of assuming 0 failures
      expect(rpcFb).toHaveBeenCalledWith("check_wallet_pin_lockout", { p_user_email: email });
      // Must NOT have called record_wallet_pin_attempt(p_success=true) since attempts === 0
      expect(rpcFb).not.toHaveBeenCalledWith("record_wallet_pin_attempt", expect.anything());
      // Must have CAS-updated `passphrase`, NOT `wallet_pin_hash`
      expect(updFb).toHaveLength(1);
      expect(typeof updFb[0].payload.passphrase).toBe("string");
      expect(updFb[0].payload.wallet_pin_hash).toBeUndefined();
      expect(updFb[0].eqs).toEqual([
        ["email", email],
        ["passphrase", oldHash],
      ]);

      // 2. Direct user with lock columns = 0: Step 5 re-checks lockout inside mutex (zero clear RPC)
      const { supabase: sbDir, updates: updDir, rpc: rpcDir } = createUpdateCaptureMock({
        rpcImpl: vi.fn(async (fn: string) =>
          fn === "check_wallet_pin_lockout"
            ? { data: { is_locked: false, failed_attempts: 0 }, error: null }
            : { data: null, error: null },
        ),
      });
      const resDir = await verifyTransactionPinEdge(sbDir, email, "4829", undefined, {
        preFetchedUser: {
          wallet_pin_hash: oldHash,
          passphrase: null,
          wallet_pin_failed_attempts: 0,
          wallet_pin_locked_until: null,
        },
        hasLockCols: true,
      });
      expect(resDir.valid).toBe(true);
      expect(rpcDir).toHaveBeenCalledWith("check_wallet_pin_lockout", { p_user_email: email });
      expect(rpcDir).not.toHaveBeenCalledWith("record_wallet_pin_attempt", expect.anything());
      expect(updDir).toHaveLength(1);
      expect(typeof updDir[0].payload.wallet_pin_hash).toBe("string");
      expect(updDir[0].eqs).toEqual([
        ["email", email],
        ["wallet_pin_hash", oldHash],
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("all 6 web callers pass usePassphraseFallback to verifyTransactionPin", () => {
    const callers = [
      "app/api/campaigns/boost/route.ts",
      "app/api/monetize/cancel/route.ts",
      "app/api/payments/transfer/route.ts",
      "app/api/payments/wallet-pay/route.ts",
      "app/api/profile/deactivate/route.ts",
      "app/api/withdrawals/initiate/route.ts",
    ];
    for (const rel of callers) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(src, `${rel} must pass usePassphraseFallback`).toContain("usePassphraseFallback:");
    }
  });

  it("Web recordFailedPinAttempt avoids re-locking concurrently reset accounts and retries after real transient RPC error on attempt 5", async () => {
    const email = "race-rec8@paayh.com";
    const bucket = `wallet_pin_fail:${email}`;
    const kv = new Map<string, string>();
    let evalCount = 5;
    let rpcShouldFail = true;

    const { supabase, rpc, updates } = createUpdateCaptureMock({
      // Simulate concurrent PIN reset/success clearing wallet_pin_failed_attempts to 0 before fallback UPDATE
      updateRows: [],
      rpcImpl: vi.fn(async (fn: string) => {
        if (fn === "record_wallet_pin_attempt") {
          if (rpcShouldFail) {
            return { data: null, error: { message: "transient db error" } };
          }
          return {
            data: { success: false, is_locked: false, failed_attempts: 2, remaining_seconds: 0 },
            error: null,
          };
        }
        return { data: null, error: null };
      }),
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
    vi.doMock("../utils/dbAdmin", () => ({ default: supabase }));

    const { recordFailedPinAttempt } = await import("../security/walletPinHelper");

    // Attempt 5 fails transiently in Postgres: MUST NOT set pin_db_locked marker or run fallback UPDATE
    const r5 = await recordFailedPinAttempt(bucket);
    expect(r5.locked).toBe(true);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(updates).toHaveLength(0);
    expect(kv.get(`pin_db_locked:${bucket}`)).toBeUndefined();

    // Attempt 6 retries RPC (no marker present); fallback UPDATE matches 0 rows due to .gt(0) CAS guard,
    // so pin_db_locked marker MUST NOT be set and the freshly reset account stays unlocked.
    rpcShouldFail = false;
    evalCount = 6;
    const r6 = await recordFailedPinAttempt(bucket);
    expect(r6.locked).toBe(true);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(updates).toHaveLength(1);
    expect(updates[0].gts).toEqual([["wallet_pin_failed_attempts", 0]]);
    expect(updates[0].selected).toBe("id");
    expect(kv.get(`pin_db_locked:${bucket}`)).toBeUndefined();
  });

  it("Web and Edge clear expired locked_until even when failed_attempts=0, and Edge fails safe on partial lock columns and clears pin_db_locked markers", async () => {
    const email = "expired-rec8@paayh.com";
    const { hashWalletPinAsync } = await import("../security/piiCrypto");
    const pinHash = await hashWalletPinAsync("4829", email);
    const expiredIso = new Date(Date.now() - 60_000).toISOString();

    // 1. Web: check_wallet_pin_lockout returns expired locked_until with failed_attempts=0 -> MUST clear DB
    const webRpc = vi.fn(async (fn: string) => {
      if (fn === "check_wallet_pin_lockout") {
        return {
          data: { is_locked: false, failed_attempts: 0, locked_until: expiredIso },
          error: null,
        };
      }
      return { data: { is_locked: false, failed_attempts: 0, remaining_seconds: 0 }, error: null };
    });
    vi.doMock("../redis", () => ({
      default: {
        get: vi.fn().mockResolvedValue(null),
        set: vi.fn().mockResolvedValue("OK"),
        del: vi.fn().mockResolvedValue(1),
        ttl: vi.fn().mockResolvedValue(-2),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("../utils/dbAdmin", () => ({ default: { rpc: webRpc, from: vi.fn() } }));

    const { verifyTransactionPin } = await import("../security/walletPinHelper");
    expect((await verifyTransactionPin({ email, pin: "4829", storedPinHash: pinHash })).valid).toBe(
      true,
    );
    expect(webRpc).toHaveBeenCalledWith(
      "record_wallet_pin_attempt",
      expect.objectContaining({ p_user_email: email, p_success: true }),
    );

    // 2. Edge: partial preFetchedUser (only wallet_pin_locked_until, missing wallet_pin_failed_attempts)
    // must call check_wallet_pin_lockout and clear expired locked_until + delete pin_db_locked markers in Upstash
    installDenoEnv({
      PII_ENCRYPTION_KEY: TEST_PRIMARY_KEY,
      PII_ENCRYPTION_KEY_PREVIOUS: TEST_PREV_KEY,
      UPSTASH_REDIS_REST_URL: "https://redis.test.local",
      UPSTASH_REDIS_REST_TOKEN: "test-token",
    });
    const fetchBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.body) {
          fetchBodies.push(JSON.parse(String(init.body)));
        }
        return new Response(JSON.stringify([{ result: "OK" }]), { status: 200 });
      }),
    );

    const edgePath = "../../supabase/functions/_shared/walletPin.ts";
    const { verifyTransactionPinEdge } = await import(/* @vite-ignore */ edgePath);
    const { supabase: sbEdge, rpc: rpcEdge } = createUpdateCaptureMock({
      rpcImpl: vi.fn(async (fn: string) => {
        if (fn === "check_wallet_pin_lockout") {
          return {
            data: { is_locked: false, failed_attempts: 0, locked_until: expiredIso },
            error: null,
          };
        }
        return { data: { is_locked: false, failed_attempts: 0, remaining_seconds: 0 }, error: null };
      }),
    });

    const edgeRes = await verifyTransactionPinEdge(sbEdge, email, "4829", undefined, {
      preFetchedUser: { wallet_pin_hash: pinHash, wallet_pin_locked_until: null },
      hasLockCols: true,
    });
    expect(edgeRes.valid).toBe(true);
    expect(rpcEdge).toHaveBeenCalledWith("check_wallet_pin_lockout", { p_user_email: email });
    expect(rpcEdge).toHaveBeenCalledWith(
      "record_wallet_pin_attempt",
      expect.objectContaining({ p_user_email: email, p_success: true }),
    );
    const delPipeline = fetchBodies.find(
      (b) => Array.isArray(b) && Array.isArray(b[0]) && b[0][0] === "DEL",
    ) as string[][] | undefined;
    expect(delPipeline).toBeDefined();
    for (const cmd of delPipeline!) {
      expect(cmd).toHaveLength(2);
    }
    expect(delPipeline).toContainEqual(["DEL", `pin_db_locked:wallet_pin_fail:${email}`]);
    expect(delPipeline).toContainEqual(["DEL", `pin_db_locked:wallet_pin_reset_fail:${email}`]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { hashWalletPinAsync } from "../security/piiCrypto";
import {
  PIN_VERIFY_MUTEX_TTL_SECONDS as WEB_MUTEX_TTL_SECONDS,
  mintWalletUnlockToken,
  isWalletUnlockTokenRevoked,
} from "../security/walletPinHelper";

const ORIG_ENV = { ...process.env };
const TEST_MASTER_KEY = "rec6-test-master-secret-key-0123456789abcdef";
const UPSTASH_URL = "https://rec6-upstash.test";
const UPSTASH_TOKEN = "rec6-upstash-token";

type DenoEnvShim = { env: { get: (k: string) => string | undefined } };

function installDenoEnv(envMap: Record<string, string | undefined>) {
  (globalThis as unknown as { Deno: DenoEnvShim }).Deno = {
    env: {
      get: (k: string) => envMap[k],
    },
  };
}

function makeSupabaseMock(userRow: Record<string, unknown>, rpcImpl?: ReturnType<typeof vi.fn>) {
  const rpc =
    rpcImpl ??
    vi.fn(async (fnName: string) => {
      if (fnName === "record_wallet_pin_attempt") {
        return {
          data: { failed_attempts: 1, is_locked: false, remaining_seconds: 0 },
          error: null,
        };
      }
      return { data: null, error: null };
    });

  return {
    rpc,
    from: vi.fn(() => {
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        update: vi.fn(() => chain),
        insert: vi.fn(async () => ({ error: null })),
        maybeSingle: vi.fn(async () => ({ data: { ...userRow }, error: null })),
      };
      return chain;
    }),
  };
}

function extractLuaBody(source: string): string {
  const match = source.match(/const ATOMIC_PIN_FAIL_LUA = `([\s\S]*?)`;/);
  if (!match) {
    throw new Error("ATOMIC_PIN_FAIL_LUA not found");
  }
  return match[1].trim();
}

/**
 * Evaluates the exact behavior of ATOMIC_PIN_FAIL_LUA against an in-memory map of count+ttl.
 */
function evalAtomicPinFailLua(
  store: Map<string, { count: number; ttl: number }>,
  lua: string,
  key: string,
  maxAttemptsArg: string,
  lockoutSecsArg: string,
): [number, number] {
  expect(lua).toContain('redis.call("INCR", KEYS[1])');
  expect(lua).toContain('if current == 1 or current == maxAttempts then');
  expect(lua).toContain('redis.call("EXPIRE", KEYS[1], lockoutSecs)');
  expect(lua).toContain('local ttl = redis.call("TTL", KEYS[1])');
  expect(lua).toContain('if ttl < 0 then');
  expect(lua).toContain("return { current, ttl }");

  const maxAttempts = Number(maxAttemptsArg);
  const lockoutSecs = Number(lockoutSecsArg);
  const prev = store.get(key) ?? { count: 0, ttl: -1 };
  const current = prev.count + 1;
  let ttl = prev.ttl;
  if (current === 1 || current === maxAttempts) {
    ttl = lockoutSecs;
  }
  if (ttl < 0) {
    ttl = lockoutSecs;
  }
  store.set(key, { count: current, ttl });
  return [current, ttl];
}

function makeFreshJwt(nowSec: number): string {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify({ auth_time: nowSec - 10 })).toString("base64url");
  return `${h}.${p}.sig`;
}

describe("Recommendation #6 — Edge reset lockout atomicity, mutex TTL parity, and revocation outage behavior", () => {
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
    delete process.env.DISABLE_LEGACY_PIN_HASH_V1;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    process.env = { ...ORIG_ENV };
    delete (globalThis as unknown as { Deno?: unknown }).Deno;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("keeps ATOMIC_PIN_FAIL_LUA identical between Web and Edge and avoids indefinite TTL extension on attempts > maxAttempts", () => {
    const webSrc = fs.readFileSync(
      path.join(process.cwd(), "lib/security/walletPinHelper.ts"),
      "utf8",
    );
    const edgeSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/user-action/pin.ts"),
      "utf8",
    );
    const webLua = extractLuaBody(webSrc);
    const edgeLua = extractLuaBody(edgeSrc);

    expect(edgeLua.replace(/\r\n/g, "\n")).toBe(webLua.replace(/\r\n/g, "\n"));
    expect(edgeSrc).not.toContain('["INCR", bucketKey]');
    expect(edgeSrc).not.toContain('["EXPIRE", bucketKey, PIN_LOCKOUT_MINUTES * 60]');

    const store = new Map<string, { count: number; ttl: number }>();
    const key = "wallet_pin_reset_fail:lua@paayh.com";

    // Attempt 1 sets full 2700s window
    expect(evalAtomicPinFailLua(store, edgeLua, key, "5", "2700")).toEqual([1, 2700]);
    // Time passes; attempts 2–4 MUST NOT reset TTL
    store.set(key, { count: 1, ttl: 1500 });
    expect(evalAtomicPinFailLua(store, edgeLua, key, "5", "2700")).toEqual([2, 1500]);
    expect(evalAtomicPinFailLua(store, edgeLua, key, "5", "2700")).toEqual([3, 1500]);
    expect(evalAtomicPinFailLua(store, edgeLua, key, "5", "2700")).toEqual([4, 1500]);
    // Attempt 5 (== maxAttempts) starts full 2700s lockout
    expect(evalAtomicPinFailLua(store, edgeLua, key, "5", "2700")).toEqual([5, 2700]);
    // Time passes; attempts 6+ MUST NOT extend the 45-min lockout
    store.set(key, { count: 5, ttl: 900 });
    expect(evalAtomicPinFailLua(store, edgeLua, key, "5", "2700")).toEqual([6, 900]);
    expect(evalAtomicPinFailLua(store, edgeLua, key, "5", "2700")).toEqual([7, 900]);
    // Orphan key with missing TTL (-1) is repaired
    store.set(key, { count: 3, ttl: -1 });
    expect(evalAtomicPinFailLua(store, edgeLua, key, "5", "2700")).toEqual([4, 2700]);
  });

  it("persistResetFailLockout sends a single atomic EVAL command and degrades cleanly if Upstash is unreachable", async () => {
    const email = "reset-atomic-rec6@paayh.com";
    const nowMs = Date.parse("2026-12-26T04:00:00.000Z");
    vi.spyOn(Date, "now").mockReturnValue(nowMs);
    installDenoEnv({
      PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
      UPSTASH_REDIS_REST_URL: UPSTASH_URL,
      UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
    });

    const pipelineCalls: Array<Array<Array<string | number>>> = [];
    const redisStore = new Map<string, { count: number; ttl: number }>();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.endsWith("/pipeline")) {
        throw new Error(`Unexpected fetch: ${url}`);
      }
      const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
      pipelineCalls.push(cmds);
      const out = cmds.map((cmd) => {
        if (cmd[0] === "SET" && String(cmd[1]).startsWith("lock:pin_verify:")) {
          return { result: "OK" };
        }
        if (cmd[0] === "EVAL") {
          const lua = String(cmd[1]);
          const key = String(cmd[3]);
          if (key.startsWith("rl:edge:")) {
            return { result: [1, 900] };
          }
          if (key.startsWith("lock:pin_verify:")) {
            return { result: 1 };
          }
          if (key.startsWith("wallet_pin_reset_fail:")) {
            return {
              result: evalAtomicPinFailLua(
                redisStore,
                lua,
                key,
                String(cmd[4]),
                String(cmd[5]),
              ),
            };
          }
        }
        return { result: null };
      });
      return new Response(JSON.stringify(out), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const edgePinPath = "../../supabase/functions/user-action/pin.ts";
    const { handleWalletPinAction } = await import(/* @vite-ignore */ edgePinPath);
    const sb = makeSupabaseMock({
      id: "u-rec6-reset",
      email,
      wallet_pin_hash: "pin:v2:00112233445566778899aabbccddeeff:aa",
      wallet_pin_failed_attempts: 0,
      wallet_pin_locked_until: null,
    });

    const res = await handleWalletPinAction(
      sb,
      email,
      "reset",
      {
        confirmEmail: "wrong@paayh.com",
        newPin: "8392",
        confirmPin: "8392",
      },
      new Request("https://edge.test/user-action", {
        headers: { Authorization: `Bearer ${makeFreshJwt(Math.floor(nowMs / 1000))}` },
      }),
    );

    expect(res.status).toBe(403);
    const resetEvalCall = pipelineCalls.find((cmds) =>
      cmds.some((c) => c[0] === "EVAL" && c[3] === `wallet_pin_reset_fail:${email}`),
    );
    expect(resetEvalCall).toBeDefined();
    expect(resetEvalCall).toHaveLength(1);
    expect(resetEvalCall![0][0]).toBe("EVAL");
    expect(resetEvalCall![0][2]).toBe(1);
    expect(resetEvalCall![0][3]).toBe(`wallet_pin_reset_fail:${email}`);
    expect(resetEvalCall![0][4]).toBe("5");
    expect(resetEvalCall![0][5]).toBe("2700");

    // Ensure no separate INCR or EXPIRE commands were emitted for PIN lockout buckets
    // (Admin Security Watch secsig:v1:* counters are non-lockout telemetry).
    for (const cmds of pipelineCalls) {
      for (const cmd of cmds) {
        if (String(cmd[1] || "").startsWith("secsig:v1:")) continue;
        expect(cmd[0]).not.toBe("INCR");
        expect(cmd[0]).not.toBe("EXPIRE");
      }
    }

    // Outage on reset-fail mirror EVAL: still returns 403 from Postgres recordPinAttemptDb without crashing
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
      if (cmds.some((c) => c[0] === "EVAL" && String(c[3]).startsWith("wallet_pin_reset_fail:"))) {
        throw new Error("network down");
      }
      return new Response(
        JSON.stringify(
          cmds.map((c) => {
            if (c[0] === "SET") return { result: "OK" };
            if (c[0] === "EVAL" && String(c[3]).startsWith("rl:edge:")) return { result: [1, 900] };
            return { result: 1 };
          }),
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    const resOutage = await handleWalletPinAction(
      sb,
      email,
      "reset",
      {
        confirmEmail: "wrong@paayh.com",
        newPin: "8392",
        confirmPin: "8392",
      },
      new Request("https://edge.test/user-action", {
        headers: { Authorization: `Bearer ${makeFreshJwt(Math.floor(nowMs / 1000))}` },
      }),
    );
    expect(resOutage.status).toBe(403);
    expect((await resOutage.json()).attemptsLeft).toBe(4);
  });

  it("aligns PIN verify mutex TTL to 10s across Web, Edge user-action/pin.ts, and Edge _shared/walletPin.ts", async () => {
    const email = "mutex-ttl-rec6@paayh.com";
    const storedPinHash = await hashWalletPinAsync("7391", email);

    expect(WEB_MUTEX_TTL_SECONDS).toBe(10);

    // 1. Verify Web acquirePinVerificationMutex sends EX 10 NX
    const webRedisSet = vi.fn(async () => "OK");
    const webRedisDel = vi.fn(async () => 1);
    vi.doMock("../redis", () => ({
      default: { set: webRedisSet, del: webRedisDel },
      isRedisReady: () => true,
    }));
    const webHelper = await import("../security/walletPinHelper");
    expect(webHelper.PIN_VERIFY_MUTEX_TTL_SECONDS).toBe(10);
    const webMutex = await webHelper.acquirePinVerificationMutex(email);
    expect(webMutex.acquired).toBe(true);
    expect(webRedisSet).toHaveBeenCalledWith(
      `lock:pin_verify:${email}`,
      expect.stringMatching(/^[0-9a-f-]{20,}$/i),
      "EX",
      10,
      "NX",
    );
    await webMutex.release();

    // 2. Verify Edge _shared/walletPin.ts exported constant & SET command use EX 10 NX
    installDenoEnv({
      PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
      UPSTASH_REDIS_REST_URL: UPSTASH_URL,
      UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
    });
    const sharedSetCommands: Array<Array<string | number>> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/pipeline")) {
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        for (const cmd of cmds) {
          if (cmd[0] === "SET") sharedSetCommands.push(cmd);
        }
        return new Response(
          JSON.stringify(cmds.map((c) => ({ result: c[0] === "SET" ? "OK" : 1 }))),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ result: null }), { status: 200 });
    });

    const edgeSharedPath = "../../supabase/functions/_shared/walletPin.ts";
    const edgeShared = await import(/* @vite-ignore */ edgeSharedPath);
    expect(edgeShared.PIN_VERIFY_MUTEX_TTL_SECONDS).toBe(10);

    const sb = makeSupabaseMock({
      id: "u-mutex-1",
      email,
      wallet_pin_hash: storedPinHash,
      wallet_pin_failed_attempts: 0,
      wallet_pin_locked_until: null,
    });
    const sharedVerifyRes = await edgeShared.verifyTransactionPinEdge(sb, email, "7391");
    expect(sharedVerifyRes.valid).toBe(true);
    expect(sharedSetCommands).toHaveLength(1);
    expect(sharedSetCommands[0][0]).toBe("SET");
    expect(sharedSetCommands[0][1]).toBe(`lock:pin_verify:${email}`);
    expect(sharedSetCommands[0].slice(3)).toEqual(["EX", 10, "NX"]);

    // 3. Verify Edge user-action/pin.ts SET command uses NX EX 10
    const pinSetCommands: Array<Array<string | number>> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/pipeline")) {
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        for (const cmd of cmds) {
          if (cmd[0] === "SET") pinSetCommands.push(cmd);
        }
        return new Response(
          JSON.stringify(
            cmds.map((c) => {
              if (c[0] === "EVAL" && String(c[3]).startsWith("rl:edge:")) {
                return { result: [1, 60] };
              }
              return { result: c[0] === "SET" ? "OK" : 1 };
            }),
          ),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ result: null }), { status: 200 });
    });

    const edgePinPath = "../../supabase/functions/user-action/pin.ts";
    const edgePin = await import(/* @vite-ignore */ edgePinPath);
    const pinVerifyResp = await edgePin.handleWalletPinAction(sb, email, "verify", { pin: "7391" });
    expect(pinVerifyResp.status).toBe(200);
    expect(pinSetCommands).toHaveLength(1);
    expect(pinSetCommands[0][0]).toBe("SET");
    expect(pinSetCommands[0][1]).toBe(`lock:pin_verify:${email}`);
    expect(pinSetCommands[0].slice(3)).toEqual(["NX", "EX", 10]);
  });

  it("matches Web revocation behavior on Edge: honors local & remote revocations, allows valid non-revoked tokens during transient Upstash outage", async () => {
    const email = "revoke-parity-rec6@paayh.com";
    const storedPinHash = "pin:v2:00112233445566778899aabbccddeeff:deadbeef";
    const rotatedPinHash = "pin:v2:ffeeddccbbaa99887766554433221100:cafebabe";
    const baseNow = Date.parse("2026-12-26T04:10:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow - 5_000);
    const oldToken = mintWalletUnlockToken(email, storedPinHash)!;

    nowSpy.mockReturnValue(baseNow);
    const freshToken = mintWalletUnlockToken(email, storedPinHash)!;

    installDenoEnv({
      PII_ENCRYPTION_KEY: TEST_MASTER_KEY,
      UPSTASH_REDIS_REST_URL: UPSTASH_URL,
      UPSTASH_REDIS_REST_TOKEN: UPSTASH_TOKEN,
    });

    const edgeSharedPath = "../../supabase/functions/_shared/walletPin.ts";
    const edgeShared = await import(/* @vite-ignore */ edgeSharedPath);
    const sb = makeSupabaseMock({
      wallet_pin_hash: storedPinHash,
      passphrase: null,
      wallet_pin_failed_attempts: 0,
      wallet_pin_locked_until: null,
    });

    // 1. Healthy Upstash with no revocation -> valid
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    expect((await edgeShared.verifyTransactionPinEdge(sb, email, undefined, freshToken)).valid).toBe(
      true,
    );

    // 2. Transient Upstash failures (throw, HTTP 503, JSON error, malformed body) -> valid non-revoked token still accepted (Web parity)
    globalThis.fetch = vi.fn(async () => {
      throw new Error("timeout");
    });
    expect((await edgeShared.verifyTransactionPinEdge(sb, email, undefined, freshToken)).valid).toBe(
      true,
    );
    expect(await isWalletUnlockTokenRevoked(email, freshToken)).toBe(false);

    globalThis.fetch = vi.fn(
      async () => new Response("Service Unavailable", { status: 503 }),
    );
    expect((await edgeShared.verifyTransactionPinEdge(sb, email, undefined, freshToken)).valid).toBe(
      true,
    );

    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "ERR transient" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    expect((await edgeShared.verifyTransactionPinEdge(sb, email, undefined, freshToken)).valid).toBe(
      true,
    );

    globalThis.fetch = vi.fn(
      async () => new Response("not-json", { status: 200 }),
    );
    expect((await edgeShared.verifyTransactionPinEdge(sb, email, undefined, freshToken)).valid).toBe(
      true,
    );

    // 3. Remote revocation rejects oldToken, keeps same-ms freshToken valid, and caches revocation locally for subsequent outages
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: String(baseNow) }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const oldRevokedRes = await edgeShared.verifyTransactionPinEdge(sb, email, undefined, oldToken);
    expect(oldRevokedRes.valid).toBe(false);
    expect(oldRevokedRes.statusCode).toBe(401);
    expect(oldRevokedRes.code).toBe("PIN_UNLOCK_EXPIRED");
    // Same-ms re-unlock token is NOT falsely rejected
    expect((await edgeShared.verifyTransactionPinEdge(sb, email, undefined, freshToken)).valid).toBe(
      true,
    );

    // Now Upstash throws, yet locally cached revocation STILL rejects oldToken while allowing freshToken
    globalThis.fetch = vi.fn(async () => {
      throw new Error("outage");
    });
    expect(
      (await edgeShared.verifyTransactionPinEdge(sb, email, undefined, oldToken)).code,
    ).toBe("PIN_UNLOCK_EXPIRED");
    expect((await edgeShared.verifyTransactionPinEdge(sb, email, undefined, freshToken)).valid).toBe(
      true,
    );

    // 4. Stale older Upstash value does NOT downgrade a newer local revocation (even after fetch runs)
    const newerEmail = "stale-remote-rec6@paayh.com";
    nowSpy.mockReturnValue(baseNow - 10_000);
    const inBetweenTok = mintWalletUnlockToken(newerEmail, storedPinHash)!;
    nowSpy.mockReturnValue(baseNow);
    const newerValidTok = mintWalletUnlockToken(newerEmail, storedPinHash)!;
    edgeShared.recordLocalWalletRevocationEdge(newerEmail, baseNow);
    // Direct monotonic guard: older or invalid timestamps are ignored
    edgeShared.recordLocalWalletRevocationEdge(newerEmail, baseNow - 60_000);
    edgeShared.recordLocalWalletRevocationEdge(newerEmail, Number.NaN);
    edgeShared.recordLocalWalletRevocationEdge(newerEmail, -5);

    const staleFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: String(baseNow - 60_000) }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    globalThis.fetch = staleFetch;
    // Trigger actual Upstash GET with a token >= localTs, returning a stale older timestamp
    expect(
      (await edgeShared.verifyTransactionPinEdge(sb, newerEmail, undefined, newerValidTok)).valid,
    ).toBe(true);
    expect(staleFetch).toHaveBeenCalledTimes(1);
    // Token minted at baseNow - 10_000 (between stale remote -60s and local baseNow) stays rejected
    expect(
      (await edgeShared.verifyTransactionPinEdge(sb, newerEmail, undefined, inBetweenTok)).code,
    ).toBe("PIN_UNLOCK_EXPIRED");

    // 4b. Fresh token seeing a valid remote revokedMs caches it locally for later outages (Edge)
    const warmEmail = "warm-cache-rec6@paayh.com";
    nowSpy.mockReturnValue(baseNow - 5_000);
    const warmOldTok = mintWalletUnlockToken(warmEmail, storedPinHash)!;
    nowSpy.mockReturnValue(baseNow + 1_000);
    const warmFreshTok = mintWalletUnlockToken(warmEmail, storedPinHash)!;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: String(baseNow) }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    expect(
      (await edgeShared.verifyTransactionPinEdge(sb, warmEmail, undefined, warmFreshTok)).valid,
    ).toBe(true);
    // Now Upstash goes down; pre-revocation token MUST still be rejected from local cache
    globalThis.fetch = vi.fn(async () => {
      throw new Error("outage");
    });
    expect(
      (await edgeShared.verifyTransactionPinEdge(sb, warmEmail, undefined, warmOldTok)).code,
    ).toBe("PIN_UNLOCK_EXPIRED");
    expect(
      (await edgeShared.verifyTransactionPinEdge(sb, warmEmail, undefined, warmFreshTok)).valid,
    ).toBe(true);

    // 5. PIN rotation always invalidates old token even when Upstash is offline
    const rotatedSb = makeSupabaseMock({
      wallet_pin_hash: rotatedPinHash,
      passphrase: null,
      wallet_pin_failed_attempts: 0,
      wallet_pin_locked_until: null,
    });
    globalThis.fetch = vi.fn(async () => {
      throw new Error("outage");
    });
    const rotatedRes = await edgeShared.verifyTransactionPinEdge(
      rotatedSb,
      email,
      undefined,
      freshToken,
    );
    expect(rotatedRes.valid).toBe(false);
    expect(rotatedRes.statusCode).toBe(401);
    expect(rotatedRes.code).toBe("PIN_UNLOCK_EXPIRED");

    // 6. HTTP 402 trips quota circuit-breaker, keeps valid non-revoked token working while still honoring local revocation
    const quotaFetch = vi.fn(
      async () => new Response("Max requests limit exceeded", { status: 402 }),
    );
    globalThis.fetch = quotaFetch;
    const quotaRes = await edgeShared.verifyTransactionPinEdge(sb, email, undefined, freshToken);
    expect(quotaRes.valid).toBe(true);
    expect(quotaFetch).toHaveBeenCalledTimes(1);

    // Subsequent check with circuit OPEN skips fetch, still accepts valid freshToken and still rejects oldToken
    quotaFetch.mockClear();
    expect((await edgeShared.verifyTransactionPinEdge(sb, email, undefined, freshToken)).valid).toBe(
      true,
    );
    expect(
      (await edgeShared.verifyTransactionPinEdge(sb, email, undefined, oldToken)).code,
    ).toBe("PIN_UNLOCK_EXPIRED");
    expect(quotaFetch).not.toHaveBeenCalled();

    // Wait past 5m cooldown check? Verify local revocation on brand new token works with circuit open
    const localLockEmail = "circuit-lock-rec6@paayh.com";
    nowSpy.mockReturnValue(baseNow - 1_000);
    const tokBeforeLock = mintWalletUnlockToken(localLockEmail, storedPinHash)!;
    nowSpy.mockReturnValue(baseNow);
    edgeShared.recordLocalWalletRevocationEdge(localLockEmail, baseNow);
    expect(
      (await edgeShared.verifyTransactionPinEdge(sb, localLockEmail, undefined, tokBeforeLock))
        .code,
    ).toBe("PIN_UNLOCK_EXPIRED");
  });

  it("Web helper caches remote revocation seen on fresh tokens and repairs orphan TTL < 0 in non-eval Redis fallback", async () => {
    const email = "web-rec6-edge@paayh.com";
    const storedPinHash = "pin:v2:00112233445566778899aabbccddeeff:deadbeef";
    const baseNow = Date.parse("2026-12-26T04:20:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow - 5_000);
    const oldTok = mintWalletUnlockToken(email, storedPinHash)!;
    nowSpy.mockReturnValue(baseNow + 1_000);
    const freshTok = mintWalletUnlockToken(email, storedPinHash)!;

    let redisReady = true;
    const kv = new Map<string, { val: number; ttl: number }>();
    const redisGet = vi.fn(async (k: string) => {
      if (k === `wallet_unlock_revoked_before:${email}`) return String(baseNow);
      return null;
    });
    const redisIncr = vi.fn(async (k: string) => {
      const prev = kv.get(k) ?? { val: 0, ttl: -1 };
      const next = { val: prev.val + 1, ttl: prev.ttl };
      kv.set(k, next);
      return next.val;
    });
    const redisExpire = vi.fn(async (k: string, secs: number) => {
      const prev = kv.get(k);
      if (prev) kv.set(k, { ...prev, ttl: secs });
      return 1;
    });
    const redisTtl = vi.fn(async (k: string) => kv.get(k)?.ttl ?? -2);

    vi.doMock("../redis", () => ({
      default: {
        get: redisGet,
        incr: redisIncr,
        expire: redisExpire,
        ttl: redisTtl,
      },
      isRedisReady: () => redisReady,
    }));

    const webHelper = await import("../security/walletPinHelper");

    // 1. Fresh token sees remote revokedMs=baseNow while Redis is up
    expect(await webHelper.isWalletUnlockTokenRevoked(email, freshTok)).toBe(false);
    // Redis drops out; pre-revocation token MUST still be rejected locally
    redisReady = false;
    expect(await webHelper.isWalletUnlockTokenRevoked(email, oldTok)).toBe(true);
    expect(await webHelper.isWalletUnlockTokenRevoked(email, freshTok)).toBe(false);

    // 2. Non-eval fallback repairs orphan key (ttl < 0) on attempt 2..4 and 6+, without extending positive TTL on attempt 6+
    redisReady = true;
    const bucket = "wallet_pin_fail:orphan-rec6@paayh.com";
    kv.set(bucket, { val: 1, ttl: -1 });
    redisExpire.mockClear();
    const r2 = await webHelper.recordFailedPinAttempt(bucket);
    expect(r2.locked).toBe(false);
    expect(r2.attemptsRemaining).toBe(3);
    expect(redisExpire).toHaveBeenCalledWith(bucket, 2700);
    expect(kv.get(bucket)).toEqual({ val: 2, ttl: 2700 });

    // Orphan locked key (count=5, ttl=-1) -> attempt 6 repairs TTL to 2700
    kv.set(bucket, { val: 5, ttl: -1 });
    redisExpire.mockClear();
    const r6Orphan = await webHelper.recordFailedPinAttempt(bucket);
    expect(r6Orphan.locked).toBe(true);
    expect(r6Orphan.secondsLeft).toBe(2700);
    expect(redisExpire).toHaveBeenCalledWith(bucket, 2700);

    // Healthy locked key (count=6, ttl=900) -> attempt 7 MUST NOT extend TTL back to 2700
    kv.set(bucket, { val: 6, ttl: 900 });
    redisExpire.mockClear();
    const r7 = await webHelper.recordFailedPinAttempt(bucket);
    expect(r7.locked).toBe(true);
    expect(r7.secondsLeft).toBe(900);
    expect(redisExpire).not.toHaveBeenCalled();
  });
});

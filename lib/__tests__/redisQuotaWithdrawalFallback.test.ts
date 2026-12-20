import { afterEach, describe, expect, it, vi } from "vitest";

const redisState = vi.hoisted(() => ({
  ready: false,
  quotaExceeded: false,
  set: vi.fn(async () => "OK"),
  del: vi.fn(async () => 1),
  eval: vi.fn(async () => 1),
  get: vi.fn(async () => null),
}));

vi.mock("@/lib/redis", () => ({
  default: redisState,
  redisConnection: redisState,
  isRedisReady: () => redisState.ready,
  isRedisQuotaExceeded: () => redisState.quotaExceeded,
}));

import {
  acquireWithdrawalIdempotency,
  acquireWithdrawalMutex,
  releaseWithdrawalIdempotency,
  releaseWithdrawalMutex,
} from "../withdrawals/initiateGuards";

const ORIG_NODE_ENV = process.env.NODE_ENV;
const ORIG_VITEST = process.env.VITEST;

afterEach(() => {
  (process.env as any).NODE_ENV = ORIG_NODE_ENV;
  if (ORIG_VITEST === undefined) delete process.env.VITEST;
  else process.env.VITEST = ORIG_VITEST;
  redisState.ready = false;
  redisState.quotaExceeded = false;
  redisState.set.mockReset().mockResolvedValue("OK");
});

describe("Withdrawal Redis quota fallback (Postgres-backed)", () => {
  it("keeps failing closed with 503 when Redis is offline for non-quota reasons in production", async () => {
    (process.env as any).NODE_ENV = "production";
    delete process.env.VITEST;
    redisState.ready = false;
    redisState.quotaExceeded = false;

    const mutex = await acquireWithdrawalMutex("offline@paayh.com", Date.now());
    expect(mutex.l1Acquired).toBe(false);
    expect(mutex.errorResponse?.status).toBe(503);

    const idem = await acquireWithdrawalIdempotency({
      emailClean: "offline@paayh.com",
      bankCode: "058",
      accountNumber: "0123456789",
      withdrawAmount: 5000,
      nowMs: Date.now(),
      rawHeaderKey: "idem_offline_key_1",
      rawBodyKey: null,
    });
    expect(idem.errorResponse?.status).toBe(503);
  });

  it("falls back to L1 mutex + idempotency when Upstash quota is exceeded, still blocks duplicates, and resumes Redis when recovered", async () => {
    (process.env as any).NODE_ENV = "production";
    delete process.env.VITEST;
    redisState.ready = false;
    redisState.quotaExceeded = true;

    const email = "quota@paayh.com";
    const now = Date.now();
    const firstMutex = await acquireWithdrawalMutex(email, now);
    expect(firstMutex.l1Acquired).toBe(true);
    expect(firstMutex.errorResponse).toBeUndefined();
    expect(firstMutex.redisMutexKey).toBe("");

    // Concurrent second request on same isolate is still blocked with 429
    const dupMutex = await acquireWithdrawalMutex(email, now + 10);
    expect(dupMutex.errorResponse?.status).toBe(429);

    const firstIdem = await acquireWithdrawalIdempotency({
      emailClean: email,
      bankCode: "305",
      accountNumber: "8012345678",
      withdrawAmount: 1000,
      nowMs: now,
      rawHeaderKey: "idem_quota_key_123",
      rawBodyKey: null,
    });
    expect(firstIdem.errorResponse).toBeUndefined();

    // Duplicate idempotency key on same isolate is still blocked with 409
    const dupIdem = await acquireWithdrawalIdempotency({
      emailClean: email,
      bankCode: "305",
      accountNumber: "8012345678",
      withdrawAmount: 1000,
      nowMs: now + 10,
      rawHeaderKey: "idem_quota_key_123",
      rawBodyKey: null,
    });
    expect(dupIdem.errorResponse?.status).toBe(409);

    await releaseWithdrawalIdempotency(firstIdem.l1IdempotencyKey, firstIdem.redisIdempotencyKey);
    await releaseWithdrawalMutex(email, firstMutex.l1Acquired, firstMutex.redisMutexKey, firstMutex.redisMutexToken);

    // Mid-flight quota trip (SET NX returns null right as quota breaker opens) also falls back cleanly
    redisState.ready = true;
    redisState.quotaExceeded = false;
    redisState.set.mockImplementationOnce(async () => {
      redisState.ready = false;
      redisState.quotaExceeded = true;
      return null as any;
    });
    const midflight = await acquireWithdrawalMutex(email, now + 20);
    expect(midflight.l1Acquired).toBe(true);
    expect(midflight.errorResponse).toBeUndefined();
    await releaseWithdrawalMutex(email, midflight.l1Acquired, midflight.redisMutexKey, midflight.redisMutexToken);

    // Once Redis recovers (upgraded), distributed Redis locking resumes automatically
    redisState.ready = true;
    redisState.quotaExceeded = false;
    redisState.set.mockResolvedValue("OK");
    const recovered = await acquireWithdrawalMutex(email, now + 30);
    expect(recovered.l1Acquired).toBe(true);
    expect(recovered.redisMutexKey).toBe(`withdrawal:mutex:${email}`);
    expect(recovered.errorResponse).toBeUndefined();
    await releaseWithdrawalMutex(email, recovered.l1Acquired, recovered.redisMutexKey, recovered.redisMutexToken);
  });
});

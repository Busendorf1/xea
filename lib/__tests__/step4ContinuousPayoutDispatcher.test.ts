import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

function createFakeRedis() {
  const strings = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const lists = new Map<string, string[]>();
  const state = { ready: true, evalOverride: null as null | ((lua: string, numKeys: number, ...args: any[]) => any) };

  const redis: any = {
    status: "ready",
    strings,
    hashes,
    lists,
    get: vi.fn(async (k: string) => strings.get(k) ?? null),
    set: vi.fn(async (k: string, v: string, ...args: any[]) => {
      if (args.includes("NX") && strings.has(k)) return null;
      strings.set(k, String(v));
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => {
      let c = 0;
      for (const k of keys) {
        if (strings.delete(k)) c++;
        if (hashes.delete(k)) c++;
        if (lists.delete(k)) c++;
      }
      return c;
    }),
    lrange: vi.fn(async (k: string) => lists.get(k) ?? []),
    pipeline: vi.fn(() => ({ lrem: vi.fn(), exec: vi.fn(async () => []) })),
    eval: vi.fn(async (lua: string, numKeys: number, ...args: any[]) => {
      if (state.evalOverride) return state.evalOverride(lua, numKeys, ...args);
      const key = String(args[0]);
      // Fenced lock release LUA
      if (lua.includes('redis.call("DEL", KEYS[1])')) {
        if (strings.get(key) === String(args[1])) {
          strings.delete(key);
          return 1;
        }
        return 0;
      }
      // Fenced lock renew LUA
      if (lua.includes('redis.call("PEXPIRE", KEYS[1]')) {
        return strings.get(key) === String(args[1]) ? 1 : 0;
      }
      // Token bucket LUA
      if (lua.includes("HMGET")) {
        const capacity = Number(args[1]);
        const refillPerMs = Number(args[2]);
        const nowMs = Number(args[3]);
        const requested = Number(args[4]);
        let h = hashes.get(key);
        if (!h) {
          h = new Map();
          hashes.set(key, h);
        }
        let tokens = h.has("tokens") ? Number(h.get("tokens")) : capacity;
        let lastTs = h.has("ts") ? Number(h.get("ts")) : nowMs;
        if (nowMs > lastTs) {
          tokens = Math.min(capacity, tokens + (nowMs - lastTs) * refillPerMs);
          lastTs = nowMs;
        }
        if (tokens >= requested) {
          tokens -= requested;
          h.set("tokens", String(tokens));
          h.set("ts", String(lastTs));
          return [1, 0, String(tokens)];
        }
        const waitMs = Math.ceil((requested - tokens) / refillPerMs);
        h.set("tokens", String(tokens));
        h.set("ts", String(lastTs));
        return [0, waitMs, String(tokens)];
      }
      return 1;
    }),
  };

  return { redis, state };
}

function makePayment(overrides: Record<string, any> = {}) {
  return {
    id: overrides.id ?? "pay-1",
    reference: overrides.reference ?? "wd_ref_1",
    user_email: overrides.user_email ?? "user@paayh.com",
    type: "withdrawal",
    status: overrides.status ?? "queued",
    amount: overrides.amount ?? 5_000,
    created_at: overrides.created_at ?? new Date().toISOString(),
    metadata: {
      bankCode: "058",
      bankName: "GTBank",
      accountNumber: "0123456789",
      accountName: "Test User",
      net_amount: 4_900,
      ...(overrides.metadata || {}),
    },
  };
}

function makeMockDb(rows: any[], updateRecords: Array<{ id?: string; payload: any; inStatuses?: string[] }> = []) {
  return {
    rpc: vi.fn(async (name: string) => {
      if (name === "evaluate_withdrawal_security_gate") {
        return {
          data: {
            decision: "allow",
            risk_score: 0,
            reasons: [],
            code: "ALLOW",
            ledger_verified: true,
          },
          error: null,
        };
      }
      if (name === "consume_withdrawal_clearance_nonce") {
        return { data: true, error: null };
      }
      return { data: null, error: null };
    }),
    from: vi.fn((table: string) => ({
      select: vi.fn(() => {
        const q: any = {
          eq: vi.fn(() => q),
          in: vi.fn(() =>
            table === "payments"
              ? {
                  order: vi.fn(() => ({
                    limit: vi.fn(async () => ({ data: rows, error: null })),
                  })),
                  then: (onF: any) => Promise.resolve({ data: rows, error: null }).then(onF),
                }
              : Promise.resolve({ data: [], error: null })
          ),
          maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          then: (onF: any) => Promise.resolve({ data: table === "payments" ? rows : [], error: null }).then(onF),
        };
        return q;
      }),
      insert: vi.fn(async () => ({ data: null, error: null })),
      update: vi.fn((payload: any) => {
        const rec: { id?: string; payload: any; inStatuses?: string[] } = { payload };
        updateRecords.push(rec);
        const chain: any = {
          eq: vi.fn((col: string, val: any) => {
            if (col === "id") rec.id = String(val);
            return chain;
          }),
          in: vi.fn((col: string, vals: any[]) => {
            if (col === "status") rec.inStatuses = vals.map(String);
            const afterIn: any = {
              select: vi.fn(() => ({
                maybeSingle: vi.fn(async () => ({ data: { id: rec.id || "claimed" }, error: null })),
              })),
              then: (onF: any) => Promise.resolve({ data: { id: rec.id }, error: null }).then(onF),
            };
            return afterIn;
          }),
          then: (onF: any) => Promise.resolve({ error: null }).then(onF),
        };
        return chain;
      }),
    })),
  };
}

describe("Step 4 — Continuous Rate-Limited Withdrawals Dispatcher", () => {
  const origCronSecret = process.env.CRON_SECRET;
  const origWorkerEnabled = process.env.PAYOUT_WORKER_ENABLED;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    vi.doUnmock("@/lib/services/payoutDispatcherService");
    vi.doUnmock("@/lib/services/payoutAutoRestoreService");
    vi.doUnmock("@/lib/services/payoutSettlementService");
    vi.doUnmock("@/lib/admin/adminPayoutHelpers");
    vi.doUnmock("@/lib/payment/kora");
    vi.doUnmock("@/lib/payment/koraFetch");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/dbAdmin");
    process.env.CRON_SECRET = "test-cron-secret-step4";
    delete process.env.PAYOUT_WORKER_ENABLED;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = origFetch;
    if (origCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = origCronSecret;
    if (origWorkerEnabled === undefined) delete process.env.PAYOUT_WORKER_ENABLED;
    else process.env.PAYOUT_WORKER_ENABLED = origWorkerEnabled;
  });

  it("orders small instant payouts before fresh large payouts while aging older large payouts to prevent starvation", async () => {
    const { sortPayoutsByPriorityWithAging } = await import("@/lib/services/payoutDispatcherService");
    const now = Date.parse("2026-12-28T12:00:00.000Z");
    const min = 60_000;

    const sorted = sortPayoutsByPriorityWithAging(
      [
        makePayment({ id: "large-fresh", amount: 250_000, created_at: new Date(now - 5 * min).toISOString() }),
        makePayment({ id: "small-newer", amount: 10_000, created_at: new Date(now - 1 * min).toISOString() }),
        makePayment({ id: "small-older", amount: 10_000, created_at: new Date(now - 3 * min).toISOString() }),
        makePayment({ id: "large-aged", amount: 500_000, created_at: new Date(now - 20 * min).toISOString() }),
        makePayment({ id: "small-tie-b", amount: 5_000, created_at: new Date(now - 2 * min).toISOString() }),
        makePayment({ id: "small-tie-a", amount: 5_000, created_at: new Date(now - 2 * min).toISOString() }),
      ],
      {
        fastLaneMaxNgn: 50_000,
        antiStarvationAgeMs: 15 * min,
        nowMs: now,
      }
    );

    expect(sorted.map((p) => p.id)).toEqual([
      "large-aged",   // Lane 0: aged >= 15m jumps ahead so large payouts never starve
      "small-older",  // Lane 1: fast lane, oldest first
      "small-tie-a",  // Lane 1: deterministic id tie-break
      "small-tie-b",  // Lane 1: deterministic id tie-break
      "small-newer",  // Lane 1: fast lane, newer
      "large-fresh",  // Lane 2: fresh large payout
    ]);
  });

  it("computes exponential backoff with jitter and honors Retry-After header floor", async () => {
    const { computeRetryBackoffMs, extractRetryAfterMs, executeWithReadRetry } = await import(
      "@/lib/services/payoutDispatcherService"
    );

    expect(computeRetryBackoffMs(0, { baseMs: 1000, maxMs: 30_000, randomFn: () => 0 })).toBe(500);
    expect(computeRetryBackoffMs(0, { baseMs: 1000, maxMs: 30_000, randomFn: () => 1 })).toBe(1000);
    expect(computeRetryBackoffMs(3, { baseMs: 1000, maxMs: 30_000, randomFn: () => 1 })).toBe(8000);
    expect(computeRetryBackoffMs(10, { baseMs: 1000, maxMs: 30_000, randomFn: () => 1 })).toBe(30_000);
    expect(
      computeRetryBackoffMs(0, { baseMs: 1000, maxMs: 30_000, retryAfterMs: 12_000, randomFn: () => 0 })
    ).toBe(12_000);

    expect(extractRetryAfterMs({ retryAfterMs: 7_500 })).toBe(7_500);
    expect(
      extractRetryAfterMs({ response: { headers: new Headers({ "retry-after": "9" }) } })
    ).toBe(9_000);

    // Read-only retry retries 429 then succeeds, never retries 404
    const sleeps: number[] = [];
    let calls = 0;
    const val = await executeWithReadRetry(
      async () => {
        calls++;
        if (calls === 1) {
          const err: any = new Error("Too Many Requests");
          err.status = 429;
          err.retryAfterMs = 1500;
          throw err;
        }
        return "ok";
      },
      { maxAttempts: 3, baseMs: 100, sleepFn: async (ms) => { sleeps.push(ms); }, randomFn: () => 0.5 }
    );
    expect(val).toBe("ok");
    expect(calls).toBe(2);
    expect(sleeps).toEqual([1500]);

    let notFoundCalls = 0;
    await expect(
      executeWithReadRetry(
        async () => {
          notFoundCalls++;
          const err: any = new Error("404 not found");
          err.status = 404;
          throw err;
        },
        { maxAttempts: 3, sleepFn: async () => {} }
      )
    ).rejects.toThrow("404");
    expect(notFoundCalls).toBe(1);
  });

  it("KoraService attaches Retry-After ms metadata on HTTP 429 errors", async () => {
    const { redis } = createFakeRedis();
    vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => true }));
    vi.doMock("@/lib/payment/koraFetch", () => ({
      koraFetch: vi.fn(
        async () =>
          new Response(JSON.stringify({ status: false, message: "Rate limit exceeded" }), {
            status: 429,
            headers: { "Retry-After": "12" },
          })
      ),
    }));
    const prevKey = process.env.KORA_SECRET_KEY;
    process.env.KORA_SECRET_KEY = "sk_live_test_key_step4";
    try {
      const { KoraService } = await import("@/lib/payment/kora");
      await expect(KoraService.verifyPayout("wd_ref_429")).rejects.toMatchObject({
        status: 429,
        retryAfterMs: 12_000,
      });
    } finally {
      if (prevKey === undefined) delete process.env.KORA_SECRET_KEY;
      else process.env.KORA_SECRET_KEY = prevKey;
    }
  });

  it("prevents cron/worker overlap via shared fenced Redis lock", async () => {
    const { redis, state } = createFakeRedis();
    const payments = [makePayment({ id: "p-lock", reference: "wd_lock" })];
    const db = makeMockDb(payments);
    const initiateSinglePayout = vi.fn(async () => ({ status: "processing", reference: "wd_lock" }));

    vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => state.ready }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      sweepExpiredWithdrawalsForAutoRestore: vi.fn(async () => ({ restoredCount: 0 })),
    }));
    vi.doMock("@/lib/admin/adminPayoutHelpers", () => ({
      resolveDecryptedAccountNumber: () => "0123456789",
      runPreDispatchSecurityGateForPayment: vi.fn(async () => ({
        outcome: "cleared",
        resolvedAccountName: "Test User",
        accountNumber: "0123456789",
        riskScore: 0,
      })),
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        getNairaBalance: vi.fn(async () => 1_000_000),
        verifyPayout: vi.fn(async () => { throw new Error("404 not found"); }),
        initiateSinglePayout,
        initiateBulkPayout: vi.fn(),
      },
    }));

    // Simulate worker already holding the shared lock
    redis.strings.set("REDIS_LOCK:cron:process_payouts", "worker-owner-token");

    const { POST } = await import("@/app/api/cron/process-payouts/route");
    const res = await POST(
      new NextRequest("http://localhost:3000/api/cron/process-payouts", {
        method: "POST",
        headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
      })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.message).toContain("already running".replace("already", "currently"));
    expect(initiateSinglePayout).not.toHaveBeenCalled();

    const { runPayoutDispatchCycle } = await import("@/lib/services/payoutDispatcherService");
    const workerRes = await runPayoutDispatchCycle({ source: "worker_auto" });
    expect(workerRes.status).toBe("lock_held");
    expect(initiateSinglePayout).not.toHaveBeenCalled();
  });

  it("rate-limits via distributed Redis token bucket and reverts un-dispatched claimed rows to queued", async () => {
    const { redis, state } = createFakeRedis();
    const updates: Array<{ id?: string; payload: any; inStatuses?: string[] }> = [];
    const payments = [makePayment({ id: "p-rl-1", reference: "wd_rl_1" })];
    const db = makeMockDb(payments, updates);
    const initiateSinglePayout = vi.fn(async () => ({ status: "processing", reference: "wd_rl_1" }));

    vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => state.ready }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      sweepExpiredWithdrawalsForAutoRestore: vi.fn(async () => ({ restoredCount: 0 })),
    }));
    vi.doMock("@/lib/admin/adminPayoutHelpers", () => ({
      resolveDecryptedAccountNumber: () => "0123456789",
      runPreDispatchSecurityGateForPayment: vi.fn(async () => ({
        outcome: "cleared",
        resolvedAccountName: "Test User",
        accountNumber: "0123456789",
        riskScore: 0,
      })),
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        getNairaBalance: vi.fn(async () => 1_000_000),
        verifyPayout: vi.fn(async () => { throw new Error("404 not found"); }),
        initiateSinglePayout,
        initiateBulkPayout: vi.fn(),
      },
    }));

    // Pre-exhaust distributed bucket to 0 tokens
    redis.hashes.set(
      "kora:payout:token_bucket",
      new Map([
        ["tokens", "0"],
        ["ts", String(Date.now())],
      ])
    );

    const { runPayoutDispatchCycle, resetPayoutDispatcherStateForTest } = await import(
      "@/lib/services/payoutDispatcherService"
    );
    resetPayoutDispatcherStateForTest();

    const res = await runPayoutDispatchCycle({
      source: "worker_auto",
      rateLimitPerMin: 12,
      bucketCapacity: 1,
    });

    expect(res.rateLimited).toBe(true);
    expect(res.status).toBe("rate_limited");
    expect(res.processedCount).toBe(0);
    expect(initiateSinglePayout).not.toHaveBeenCalled();

    // Claimed row that was NEVER dispatched must be reverted safely to 'queued' with status guard
    const revert = updates.find((u) => u.id === "p-rl-1" && u.payload.status === "queued");
    expect(revert).toBeDefined();
    expect(revert?.inStatuses).toEqual(["processing"]);
  });

  it("holds ambiguous 429/timeout payout in processing (never reverts to queued) and trips shared exponential backoff", async () => {
    const { redis, state } = createFakeRedis();
    const updates: Array<{ id?: string; payload: any; inStatuses?: string[] }> = [];
    const payments = [makePayment({ id: "p-429", reference: "wd_429" })];
    const db = makeMockDb(payments, updates);
    const initiateSinglePayout = vi.fn(async () => {
      const err: any = new Error("Too Many Requests");
      err.status = 429;
      err.retryAfterMs = 15_000;
      throw err;
    });

    vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => state.ready }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      sweepExpiredWithdrawalsForAutoRestore: vi.fn(async () => ({ restoredCount: 0 })),
    }));
    vi.doMock("@/lib/admin/adminPayoutHelpers", () => ({
      resolveDecryptedAccountNumber: () => "0123456789",
      runPreDispatchSecurityGateForPayment: vi.fn(async () => ({
        outcome: "cleared",
        resolvedAccountName: "Test User",
        accountNumber: "0123456789",
        riskScore: 0,
      })),
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        getNairaBalance: vi.fn(async () => 1_000_000),
        verifyPayout: vi.fn(async () => { throw new Error("404 not found"); }),
        initiateSinglePayout,
        initiateBulkPayout: vi.fn(),
      },
    }));

    const { runPayoutDispatchCycle, resetPayoutDispatcherStateForTest } = await import(
      "@/lib/services/payoutDispatcherService"
    );
    resetPayoutDispatcherStateForTest();

    const first = await runPayoutDispatchCycle({ source: "worker_auto" });
    expect(first.rateLimited).toBe(true);
    expect(first.reconciliationHoldCount).toBe(1);
    expect(first.backoffMs).toBeGreaterThanOrEqual(15_000);
    expect(initiateSinglePayout).toHaveBeenCalledTimes(1);

    // NEVER reverted to queued — held in processing with needs_reconciliation=true & optimistic guard
    const queuedRevert = updates.find((u) => u.payload.status === "queued");
    expect(queuedRevert).toBeUndefined();
    const reconHold = updates.find(
      (u) => u.payload.status === "processing" && u.payload.metadata?.needs_reconciliation === true
    );
    expect(reconHold).toBeDefined();
    expect(reconHold?.inStatuses).toEqual(["processing"]);

    // Subsequent tick skips DB queries entirely while backoff cooldown is active
    db.from.mockClear();
    const second = await runPayoutDispatchCycle({ source: "worker_auto" });
    expect(second.status).toBe("rate_limited");
    expect(second.backoffMs).toBeGreaterThan(0);
    expect(db.from).not.toHaveBeenCalled();
    expect(initiateSinglePayout).toHaveBeenCalledTimes(1);
  });

  it("preserves out_of_order_success_after_refund critical alerts across dispatch and auto-restore paths", async () => {
    const { redis, state } = createFakeRedis();
    const payments = [
      makePayment({ id: "p-ooo-1", reference: "wd_ooo_1", status: "pending" }),
      makePayment({ id: "p-ooo-2", reference: "wd_ooo_2", status: "queued" }),
    ];
    const db = makeMockDb(payments);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const settleMock = vi.fn(async (ref: string) => {
      if (ref === "wd_ooo_1" || ref === "wd_ooo_2") {
        return {
          success: true,
          alreadySettled: true,
          status: "failed",
          userEmail: "user@paayh.com",
          grossAmount: 5000,
          outOfOrderSuccessAfterRefund: true,
          needsReconciliation: true,
        };
      }
      return { success: true, alreadySettled: false, status: "success" };
    });

    vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => state.ready }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: settleMock,
    }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      sweepExpiredWithdrawalsForAutoRestore: vi.fn(async () => ({ restoredCount: 0 })),
    }));
    vi.doMock("@/lib/admin/adminPayoutHelpers", () => ({
      resolveDecryptedAccountNumber: () => "0123456789",
      runPreDispatchSecurityGateForPayment: vi.fn(async () => ({
        outcome: "cleared",
        resolvedAccountName: "Test User",
        accountNumber: "0123456789",
        riskScore: 0,
      })),
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        getNairaBalance: vi.fn(async () => 1_000_000),
        verifyPayout: vi.fn(async () => ({ status: "success", fee: 53.75 })),
        initiateSinglePayout: vi.fn(async () => ({ status: "success", reference: "wd_ooo_2" })),
        initiateBulkPayout: vi.fn(),
      },
    }));

    const { runPayoutDispatchCycle, resetPayoutDispatcherStateForTest } = await import(
      "@/lib/services/payoutDispatcherService"
    );
    resetPayoutDispatcherStateForTest();

    // Test 1: pre-dispatch verify path (wd_ooo_1) + single dispatch path (wd_ooo_2)
    const res = await runPayoutDispatchCycle({ source: "worker_auto", maxBatchesPerTick: 1 });
    expect(res.outOfOrderAlertCount).toBe(2);
    expect(res.reconciliationHoldCount).toBe(2);
    expect(
      errSpy.mock.calls.some((args) =>
        String(args[0]).includes("payout_dispatcher_out_of_order_success_after_refund")
      )
    ).toBe(true);

    // Test 2: payoutAutoRestoreService handles outOfOrderSuccessAfterRefund cleanly
    vi.resetModules();
    vi.doUnmock("@/lib/services/payoutAutoRestoreService");
    const { redis: redis2, state: state2 } = createFakeRedis();
    const expiredPayment = makePayment({
      id: "p-ooo-ar",
      reference: "wd_ooo_ar",
      status: "processing",
      created_at: new Date(Date.now() - 30 * 3_600_000).toISOString(),
    });
    vi.doMock("@/lib/redis", () => ({ default: redis2, isRedisReady: () => state2.ready, scanDeletePattern: vi.fn(async () => {}) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: makeMockDb([expiredPayment]) }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: vi.fn(async () => ({
        success: true,
        alreadySettled: true,
        status: "failed",
        outOfOrderSuccessAfterRefund: true,
        needsReconciliation: true,
      })),
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        hasLiveKey: () => true,
        invalidateBalanceCache: vi.fn(async () => {}),
        verifyPayout: vi.fn(async () => ({ status: "success", reference: "wd_ooo_ar" })),
      },
    }));

    const { restoreSingleExpiredWithdrawal } = await import("@/lib/services/payoutAutoRestoreService");
    const arRes = await restoreSingleExpiredWithdrawal(expiredPayment);
    expect(arRes.outcome).toBe("kept_processing");
    expect(arRes.reason).toContain("OUT_OF_ORDER_SUCCESS_AFTER_REFUND");
  });

  it("lifecycle adaptive payout drain backs off when idle, speeds up on hasMore, and shutdownWorkers awaits in-flight batch", async () => {
    const dispatchMock = vi.fn();
    let resolveInFlight!: (val: any) => void;
    let inFlightStarted = false;

    vi.doMock("@/lib/services/payoutDispatcherService", () => ({
      runPayoutDispatchCycle: dispatchMock,
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { status: "ready", set: vi.fn(async () => "OK"), eval: vi.fn(async () => 1) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/queue", () => ({ closeAllQueues: vi.fn(async () => {}) }));
    vi.doMock("@/lib/clickhouse", () => ({
      flushAllClickHouseQueues: vi.fn(async () => {}),
      getClickHouseClient: () => null,
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ flushAtwScoreBufferToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
      BOOKMARK_MSG_SHARD_COUNT: 16,
      flushBookmarkMessageQueueToDB: vi.fn(async () => {}),
      flushBookmarkMessageShardToDB: vi.fn(async () => ({ flushed: 0, skipped: 0, batches: 0 })),
      flushBookmarkStateBuffersToDB: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/bookmarks/bookmarkCostGuard", () => ({
      isBookmarkDbCircuitOpen: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ data: null, error: null })) },
    }));
    vi.doMock("@/lib/workers/feedWorker", () => ({
      feedWorker: { close: vi.fn(async () => {}) },
      flushBatch: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/workers/paymentRatingWorkers", () => ({
      paymentWorker: { close: vi.fn(async () => {}) },
      adRatingWorker: { close: vi.fn(async () => {}) },
    }));
    vi.doMock("@/lib/workers/campaignHlsWorkers", () => ({
      campaignsWorker: { close: vi.fn(async () => {}) },
      hlsWorker: { close: vi.fn(async () => {}), pause: vi.fn(async () => {}) },
    }));

    const lifecycle = await import("@/lib/workers/lifecycle");
    lifecycle.resetPayoutDrainStateForTest();

    // 1. Disabled by default when PAYOUT_WORKER_ENABLED is not "true"
    const disabledRes = await lifecycle.runPayoutAdaptiveDrainCycle();
    expect(disabledRes.enabled).toBe(false);
    expect(dispatchMock).not.toHaveBeenCalled();

    // 2. Enabled: idle progressive backoff -> hasMore fast drain -> rate_limited backoff
    process.env.PAYOUT_WORKER_ENABLED = "true";
    dispatchMock
      .mockResolvedValueOnce({ status: "idle", processedCount: 0, failedCount: 0, autoRestoredCount: 0, reconciliationHoldCount: 0, outOfOrderAlertCount: 0, rateLimited: false, hasMore: false, backoffMs: 0, nextDelayMs: 10_000 })
      .mockResolvedValueOnce({ status: "idle", processedCount: 0, failedCount: 0, autoRestoredCount: 0, reconciliationHoldCount: 0, outOfOrderAlertCount: 0, rateLimited: false, hasMore: false, backoffMs: 0, nextDelayMs: 10_000 })
      .mockResolvedValueOnce({ status: "completed", processedCount: 45, failedCount: 0, autoRestoredCount: 0, reconciliationHoldCount: 0, outOfOrderAlertCount: 0, rateLimited: false, hasMore: true, backoffMs: 0, nextDelayMs: 1_000 })
      .mockResolvedValueOnce({ status: "rate_limited", processedCount: 0, failedCount: 0, autoRestoredCount: 0, reconciliationHoldCount: 0, outOfOrderAlertCount: 0, rateLimited: true, hasMore: true, backoffMs: 22_000, nextDelayMs: 22_000 });

    const r1 = await lifecycle.runPayoutAdaptiveDrainCycle();
    const r2 = await lifecycle.runPayoutAdaptiveDrainCycle();
    const r3 = await lifecycle.runPayoutAdaptiveDrainCycle();
    const r4 = await lifecycle.runPayoutAdaptiveDrainCycle();
    expect(r1.nextDelayMs).toBe(10_000);
    expect(r2.nextDelayMs).toBe(20_000);
    expect(r3.nextDelayMs).toBe(1_000);
    expect(r4.nextDelayMs).toBe(22_000);

    // 3. Graceful shutdown awaits an in-flight payout batch before resolving
    vi.useFakeTimers();
    const prevNodeEnv = process.env.NODE_ENV;
    (process.env as any).NODE_ENV = "development";
    try {
      dispatchMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            inFlightStarted = true;
            resolveInFlight = resolve;
          })
      );
      await lifecycle.startWorkers("core");
      lifecycle.kickPayoutDrainLoop();
      await vi.advanceTimersByTimeAsync(1);
      expect(inFlightStarted).toBe(true);

      let shutdownDone = false;
      const shutdownPromise = lifecycle.shutdownWorkers().then(() => {
        shutdownDone = true;
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(shutdownDone).toBe(false);

      resolveInFlight({
        status: "completed",
        processedCount: 2,
        failedCount: 0,
        autoRestoredCount: 0,
        reconciliationHoldCount: 0,
        outOfOrderAlertCount: 0,
        rateLimited: false,
        hasMore: false,
        backoffMs: 0,
        nextDelayMs: 5_000,
      });
      await shutdownPromise;
      expect(shutdownDone).toBe(true);
    } finally {
      (process.env as any).NODE_ENV = prevNodeEnv;
    }
  });

  it("aborts batch dispatch and reverts un-dispatched claimed rows if fenced lock is lost mid-flight", async () => {
    const { redis, state } = createFakeRedis();
    const updates: Array<{ id?: string; payload: any; inStatuses?: string[] }> = [];
    const payments = [makePayment({ id: "p-loss-1", reference: "wd_loss_1" })];
    const db = makeMockDb(payments, updates);
    const initiateSinglePayout = vi.fn(async () => ({ status: "processing", reference: "wd_loss_1" }));

    vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => state.ready }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      sweepExpiredWithdrawalsForAutoRestore: vi.fn(async () => ({ restoredCount: 0 })),
    }));
    vi.doMock("@/lib/admin/adminPayoutHelpers", () => ({
      resolveDecryptedAccountNumber: () => "0123456789",
      runPreDispatchSecurityGateForPayment: vi.fn(async () => ({
        outcome: "cleared",
        resolvedAccountName: "Test User",
        accountNumber: "0123456789",
        riskScore: 0,
      })),
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        getNairaBalance: vi.fn(async () => 1_000_000),
        verifyPayout: vi.fn(async () => { throw new Error("404 not found"); }),
        initiateSinglePayout,
        initiateBulkPayout: vi.fn(),
      },
    }));

    const { runPayoutDispatchCycle, resetPayoutDispatcherStateForTest } = await import(
      "@/lib/services/payoutDispatcherService"
    );
    resetPayoutDispatcherStateForTest();

    let abortFlag = false;
    // Flip shouldAbort immediately after pre-dispatch claim, before Kora call
    const origUpdate = db.from;
    db.from = vi.fn((table: string) => {
      const tbl = origUpdate(table);
      if (table === "payments") {
        const origUpd = tbl.update;
        tbl.update = vi.fn((payload: any) => {
          if (payload?.status === "processing" && payload?.metadata?.claimed_at) {
            abortFlag = true;
          }
          return origUpd(payload);
        });
      }
      return tbl;
    });

    const res = await runPayoutDispatchCycle({
      source: "worker_auto",
      shouldAbort: () => abortFlag,
    });
    expect(initiateSinglePayout).not.toHaveBeenCalled();
    expect(res.processedCount).toBe(0);
    const reverted = updates.find((u) => u.id === "p-loss-1" && u.payload.status === "queued");
    expect(reverted).toBeDefined();
    expect(reverted?.inStatuses).toEqual(["processing"]);
  });

  it("holds ambiguous bulk 502 payout in processing with needs_reconciliation=true and trips backoff", async () => {
    const { redis, state } = createFakeRedis();
    const updates: Array<{ id?: string; payload: any; inStatuses?: string[] }> = [];
    const payments = [
      makePayment({ id: "p-b1", reference: "wd_b1" }),
      makePayment({ id: "p-b2", reference: "wd_b2" }),
    ];
    const db = makeMockDb(payments, updates);
    const initiateBulkPayout = vi.fn(async () => {
      const err: any = new Error("502 Bad Gateway");
      err.status = 502;
      throw err;
    });

    vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => state.ready }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      sweepExpiredWithdrawalsForAutoRestore: vi.fn(async () => ({ restoredCount: 0 })),
    }));
    vi.doMock("@/lib/admin/adminPayoutHelpers", () => ({
      resolveDecryptedAccountNumber: () => "0123456789",
      runPreDispatchSecurityGateForPayment: vi.fn(async () => ({
        outcome: "cleared",
        resolvedAccountName: "Test User",
        accountNumber: "0123456789",
        riskScore: 0,
      })),
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        getNairaBalance: vi.fn(async () => 1_000_000),
        verifyPayout: vi.fn(async () => { throw new Error("404 not found"); }),
        initiateSinglePayout: vi.fn(),
        initiateBulkPayout,
      },
    }));

    const { runPayoutDispatchCycle, resetPayoutDispatcherStateForTest } = await import(
      "@/lib/services/payoutDispatcherService"
    );
    resetPayoutDispatcherStateForTest();

    const res = await runPayoutDispatchCycle({ source: "worker_auto" });
    expect(initiateBulkPayout).toHaveBeenCalledTimes(1);
    expect(res.reconciliationHoldCount).toBe(2);
    expect(res.backoffMs).toBeGreaterThan(0);
    expect(updates.some((u) => u.payload.status === "queued")).toBe(false);
    expect(
      updates.filter(
        (u) => u.payload.status === "processing" && u.payload.metadata?.needs_reconciliation === true
      ).length
    ).toBe(2);
  });

  it("stops subsequent chunks immediately on token-bucket throttle instead of churning security gates", async () => {
    const { redis, state } = createFakeRedis();
    const updates: Array<{ id?: string; payload: any; inStatuses?: string[] }> = [];
    // 46 payouts -> 2 chunks (45 + 1)
    const payments = Array.from({ length: 46 }, (_, i) =>
      makePayment({ id: `p-tb-${i}`, reference: `wd_tb_${i}` })
    );
    const db = makeMockDb(payments, updates);
    const gateMock = vi.fn(async () => ({
      outcome: "cleared",
      resolvedAccountName: "Verified Name",
      accountNumber: "0123456789",
      riskScore: 17,
    }));
    const initiateBulkPayout = vi.fn();
    const initiateSinglePayout = vi.fn();

    vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => state.ready }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      sweepExpiredWithdrawalsForAutoRestore: vi.fn(async () => ({ restoredCount: 0 })),
    }));
    vi.doMock("@/lib/admin/adminPayoutHelpers", () => ({
      resolveDecryptedAccountNumber: () => "0123456789",
      runPreDispatchSecurityGateForPayment: gateMock,
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        getNairaBalance: vi.fn(async () => 10_000_000),
        verifyPayout: vi.fn(async () => { throw new Error("404 not found"); }),
        initiateSinglePayout,
        initiateBulkPayout,
      },
    }));

    redis.hashes.set(
      "kora:payout:token_bucket",
      new Map([
        ["tokens", "0"],
        ["ts", String(Date.now())],
      ])
    );

    const { runPayoutDispatchCycle, resetPayoutDispatcherStateForTest } = await import(
      "@/lib/services/payoutDispatcherService"
    );
    resetPayoutDispatcherStateForTest();

    const res = await runPayoutDispatchCycle({
      source: "worker_auto",
      rateLimitPerMin: 10,
      bucketCapacity: 1,
      concurrency: 1,
    });

    expect(res.rateLimited).toBe(true);
    expect(initiateBulkPayout).not.toHaveBeenCalled();
    expect(initiateSinglePayout).not.toHaveBeenCalled();
    // Chunk 2 (item #46) must NOT run security gate after chunk 1 tripped the token bucket
    expect(gateMock).toHaveBeenCalledTimes(45);
    // Claim metadata (claimed_at, security_status, risk_score, resolved accountName) preserved on revert
    const reverted = updates.find((u) => u.id === "p-tb-0" && u.payload.status === "queued");
    expect(reverted?.payload.metadata?.security_status).toBe("cleared");
    expect(reverted?.payload.metadata?.risk_score).toBe(17);
    expect(reverted?.payload.metadata?.claimed_at).toBeTruthy();
    expect(reverted?.payload.metadata?.accountName).toBe("Verified Name");
  });

  it("skips Kora dispatch when pre-dispatch dispatched_at guard matches 0 rows and downgrades 2->1 bulk to single", async () => {
    const { redis, state } = createFakeRedis();
    const payments = [
      makePayment({ id: "p-race-1", reference: "wd_race_1" }),
      makePayment({ id: "p-race-2", reference: "wd_race_2" }),
    ];
    const db = makeMockDb(payments);
    const origFrom = db.from;
    db.from = vi.fn((table: string) => {
      const tbl = origFrom(table);
      if (table === "payments") {
        const origUpd = tbl.update;
        tbl.update = vi.fn((payload: any) => {
          const chain = origUpd(payload);
          if (payload?.metadata?.dispatched_at) {
            const origEq = chain.eq;
            let rowId = "";
            chain.eq = vi.fn((col: string, val: any) => {
              if (col === "id") rowId = String(val);
              return origEq(col, val);
            });
            chain.in = vi.fn(() => ({
              select: vi.fn(() => ({
                // Simulate concurrent webhook settling p-race-1 before dispatch
                maybeSingle: vi.fn(async () => ({
                  data: rowId === "p-race-1" ? null : { id: rowId },
                  error: null,
                })),
              })),
            }));
          }
          return chain;
        });
      }
      return tbl;
    });

    const initiateSinglePayout = vi.fn(async () => ({ status: "processing", reference: "wd_race_2" }));
    const initiateBulkPayout = vi.fn();

    vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => state.ready }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      sweepExpiredWithdrawalsForAutoRestore: vi.fn(async () => ({ restoredCount: 0 })),
    }));
    vi.doMock("@/lib/admin/adminPayoutHelpers", () => ({
      resolveDecryptedAccountNumber: () => "0123456789",
      runPreDispatchSecurityGateForPayment: vi.fn(async () => ({
        outcome: "cleared",
        resolvedAccountName: "Test User",
        accountNumber: "0123456789",
        riskScore: 0,
      })),
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        getNairaBalance: vi.fn(async () => 1_000_000),
        verifyPayout: vi.fn(async () => { throw new Error("404 not found"); }),
        initiateSinglePayout,
        initiateBulkPayout,
      },
    }));

    const { runPayoutDispatchCycle, resetPayoutDispatcherStateForTest } = await import(
      "@/lib/services/payoutDispatcherService"
    );
    resetPayoutDispatcherStateForTest();

    const res = await runPayoutDispatchCycle({ source: "worker_auto" });
    expect(res.processedCount).toBe(1);
    expect(initiateBulkPayout).not.toHaveBeenCalled();
    expect(initiateSinglePayout).toHaveBeenCalledTimes(1);
    expect(initiateSinglePayout).toHaveBeenCalledWith(
      expect.objectContaining({ reference: "wd_race_2" })
    );
  });

  it("syncs and clears cross-instance Redis backoff step after cooldown elapses and Kora recovers", async () => {
    const { redis, state } = createFakeRedis();
    redis.mget = vi.fn(async (...keys: string[]) => keys.map((k) => redis.strings.get(k) ?? null));
    // Simulate another instance having left a stale backoff_step in Redis after backoff_until expired
    redis.strings.set("kora:payout:backoff_until", String(Date.now() - 10_000));
    redis.strings.set("kora:payout:backoff_step", "7");

    vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => state.ready }));
    const {
      getKoraGatewayBackoffRemainingMs,
      clearKoraGatewayBackoff,
      resetPayoutDispatcherStateForTest,
    } = await import("@/lib/services/payoutDispatcherService");
    resetPayoutDispatcherStateForTest();

    const rem = await getKoraGatewayBackoffRemainingMs();
    expect(rem).toBe(0);
    expect(redis.mget).toHaveBeenCalledWith("kora:payout:backoff_until", "kora:payout:backoff_step");

    await clearKoraGatewayBackoff();
    expect(redis.strings.has("kora:payout:backoff_step")).toBe(false);
    expect(redis.strings.has("kora:payout:backoff_until")).toBe(false);
  });

  it("trips backoff on pre-dispatch verifyPayout 503 and halts remaining items in chunk", async () => {
    const { redis, state } = createFakeRedis();
    const payments = [
      makePayment({ id: "p-v1", reference: "wd_v1", status: "pending" }),
      makePayment({ id: "p-v2", reference: "wd_v2", status: "pending" }),
    ];
    const db = makeMockDb(payments);
    const verifyPayout = vi.fn(async () => {
      const err: any = new Error("503 Service Unavailable");
      err.status = 503;
      throw err;
    });

    vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => state.ready }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      sweepExpiredWithdrawalsForAutoRestore: vi.fn(async () => ({ restoredCount: 0 })),
    }));
    vi.doMock("@/lib/admin/adminPayoutHelpers", () => ({
      resolveDecryptedAccountNumber: () => "0123456789",
      runPreDispatchSecurityGateForPayment: vi.fn(async () => ({
        outcome: "cleared",
        resolvedAccountName: "Test User",
        accountNumber: "0123456789",
        riskScore: 0,
      })),
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        getNairaBalance: vi.fn(async () => 1_000_000),
        verifyPayout,
        initiateSinglePayout: vi.fn(),
        initiateBulkPayout: vi.fn(),
      },
    }));

    const { runPayoutDispatchCycle, resetPayoutDispatcherStateForTest } = await import(
      "@/lib/services/payoutDispatcherService"
    );
    resetPayoutDispatcherStateForTest();

    const res = await runPayoutDispatchCycle({ source: "worker_auto" });
    expect(verifyPayout).toHaveBeenCalledTimes(1);
    expect(res.reconciliationHoldCount).toBe(1);
    expect(res.backoffMs).toBeGreaterThan(0);
    expect(res.hasMore).toBe(false);
  });

  it("throttles worker auto-restore sweeps during fast consecutive drain ticks", async () => {
    const dispatchMock = vi.fn().mockResolvedValue({
      status: "completed",
      processedCount: 45,
      failedCount: 0,
      autoRestoredCount: 0,
      reconciliationHoldCount: 0,
      outOfOrderAlertCount: 0,
      rateLimited: false,
      hasMore: true,
      backoffMs: 0,
      nextDelayMs: 1_000,
    });
    vi.doMock("@/lib/services/payoutDispatcherService", () => ({
      runPayoutDispatchCycle: dispatchMock,
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { status: "ready", set: vi.fn(async () => "OK"), eval: vi.fn(async () => 1) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/queue", () => ({ closeAllQueues: vi.fn(async () => {}) }));
    vi.doMock("@/lib/clickhouse", () => ({
      flushAllClickHouseQueues: vi.fn(async () => {}),
      getClickHouseClient: () => null,
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ flushAtwScoreBufferToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
      BOOKMARK_MSG_SHARD_COUNT: 16,
      flushBookmarkMessageQueueToDB: vi.fn(async () => {}),
      flushBookmarkMessageShardToDB: vi.fn(async () => ({ flushed: 0, skipped: 0, batches: 0 })),
      flushBookmarkStateBuffersToDB: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/bookmarks/bookmarkCostGuard", () => ({
      isBookmarkDbCircuitOpen: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ data: null, error: null })) },
    }));

    process.env.PAYOUT_WORKER_ENABLED = "true";
    const lifecycle = await import("@/lib/workers/lifecycle");
    lifecycle.resetPayoutDrainStateForTest();

    await lifecycle.runPayoutAdaptiveDrainCycle();
    await lifecycle.runPayoutAdaptiveDrainCycle();

    expect(dispatchMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ skipAutoRestoreSweep: false })
    );
    expect(dispatchMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ skipAutoRestoreSweep: true })
    );
  });
});

import fs from "fs";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REPO_ROOT = process.cwd();

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function createFakeRedisQueue(initialItems: string[] = []) {
  const list = [...initialItems];
  const locks = new Map<string, string>();
  let failLpushOnce = false;

  const client = {
    status: "ready",
    llen: vi.fn(async (key: string) => (key === "reconciliation:missing_boost_payments" ? list.length : 0)),
    rpop: vi.fn(async (key: string) => {
      if (key !== "reconciliation:missing_boost_payments") return null;
      return list.length > 0 ? list.pop()! : null;
    }),
    lpush: vi.fn(async (key: string, value: string) => {
      if (failLpushOnce) {
        failLpushOnce = false;
        throw new Error("Redis LPUSH transient error");
      }
      if (key === "reconciliation:missing_boost_payments") {
        list.unshift(value);
        return list.length;
      }
      return 0;
    }),
    set: vi.fn(async (key: string, val: string, ...args: any[]) => {
      if (args.includes("NX") && locks.has(key)) return null;
      locks.set(key, val);
      return "OK";
    }),
    get: vi.fn(async (key: string) => locks.get(key) ?? null),
    del: vi.fn(async (key: string) => {
      locks.delete(key);
      return 1;
    }),
    eval: vi.fn(async (script: string, _numKeys: number, key: string, owner: string) => {
      if (script.includes("PEXPIRE")) {
        return locks.get(key) === owner ? 1 : 0;
      }
      if (locks.get(key) === owner) {
        locks.delete(key);
        return 1;
      }
      return 0;
    }),
  };

  return {
    client,
    list,
    locks,
    setFailLpushOnce: (v: boolean) => {
      failLpushOnce = v;
    },
  };
}

describe("Step 5: Missing boost payments reconciler, replica routing, runbooks & concurrent shutdown", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("skips immediately with zero lock/DB calls when Redis is offline or queue is empty", async () => {
    const fakeRedis = createFakeRedisQueue([]);
    const fromMock = vi.fn();

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis.client,
      isRedisReady: () => false,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { from: fromMock, rpc: vi.fn() } }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => null) }));

    const { drainMissingBoostPaymentsQueue } = await import("@/lib/ads/missingBoostPaymentReconciler");
    const offlineRes = await drainMissingBoostPaymentsQueue();
    expect(offlineRes).toMatchObject({ skipped: true, reason: "redis_unavailable" });
    expect(fakeRedis.client.llen).not.toHaveBeenCalled();
    expect(fromMock).not.toHaveBeenCalled();

    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis.client,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { from: fromMock, rpc: vi.fn() } }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => null) }));

    const { drainMissingBoostPaymentsQueue: drainEmpty } = await import(
      "@/lib/ads/missingBoostPaymentReconciler"
    );
    const emptyRes = await drainEmpty();
    expect(emptyRes).toMatchObject({ skipped: true, reason: "queue_empty" });
    expect(fakeRedis.client.set).not.toHaveBeenCalled();
    expect(fromMock).not.toHaveBeenCalled();
  });

  it("replays both Web (adId) and Edge (targetId) producer payloads idempotently without touching wallet RPCs", async () => {
    const webPayload = JSON.stringify({
      reference: "BOOST-WEB-001",
      adId: "11111111-1111-4111-8111-111111111111",
      userEmail: "Buyer@Example.com",
      amount: 2500.5,
      type: "boost_campaign",
      createdAt: "2026-12-28T10:00:00.000Z",
    });
    const edgePayload = JSON.stringify({
      reference: "BOOST-EDGE-002",
      targetId: "22222222-2222-4222-8222-222222222222",
      userEmail: "creator@example.com",
      amount: 1000,
      type: "boost_highlight",
      createdAt: "2026-12-28T11:00:00.000Z",
    });
    const fakeRedis = createFakeRedisQueue([edgePayload, webPayload]); // LPUSH order -> web popped first via RPOP
    const upserts: Array<{ rows: any[]; opts: any }> = [];
    const alerts: any[] = [];
    const rpcMock = vi.fn();

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis.client,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      resolveUserIdByEmail: vi.fn(async (email: string) =>
        email === "buyer@example.com" ? "uid-buyer" : "uid-creator"
      ),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcMock,
        from: (table: string) => {
          if (table === "payments") {
            return {
              upsert: vi.fn(async (rows: any[], opts: any) => {
                upserts.push({ rows, opts });
                return { error: null };
              }),
            };
          }
          if (table === "system_reconciliation_logs") {
            return {
              insert: vi.fn(async (rows: any[]) => {
                alerts.push(...rows);
                return { error: null };
              }),
            };
          }
          throw new Error(`Unexpected table ${table}`);
        },
      },
    }));

    const { drainMissingBoostPaymentsQueue } = await import("@/lib/ads/missingBoostPaymentReconciler");
    const res = await drainMissingBoostPaymentsQueue({ maxItems: 10 });

    expect(res).toMatchObject({
      skipped: false,
      inspected: 2,
      replayed: 2,
      deduped: 0,
      requeued: 0,
      poisoned: 0,
      alerted: 0,
      remainingEstimate: 0,
    });
    expect(rpcMock).not.toHaveBeenCalled();
    expect(alerts).toHaveLength(0);
    expect(upserts).toHaveLength(2);

    expect(upserts[0].opts).toEqual({ onConflict: "reference", ignoreDuplicates: true });
    expect(upserts[0].rows[0]).toMatchObject({
      user_email: "buyer@example.com",
      user_id: "uid-buyer",
      reference: "BOOST-WEB-001",
      amount: 2500.5,
      status: "success",
      type: "boost_campaign",
      created_at: "2026-12-28T10:00:00.000Z",
      metadata: expect.objectContaining({
        ad_id: "11111111-1111-4111-8111-111111111111",
        is_highlight: false,
        reconciled_from_queue: true,
      }),
    });
    expect(upserts[1].rows[0]).toMatchObject({
      user_email: "creator@example.com",
      user_id: "uid-creator",
      reference: "BOOST-EDGE-002",
      amount: 1000,
      status: "success",
      type: "boost_highlight",
      created_at: "2026-12-28T11:00:00.000Z",
      metadata: expect.objectContaining({
        ad_id: "22222222-2222-4222-8222-222222222222",
        highlight_id: "22222222-2222-4222-8222-222222222222",
        is_highlight: true,
        reconciled_from_queue: true,
      }),
    });
    expect(fakeRedis.locks.size).toBe(0);
  });

  it("deduplicates 23505 duplicates and handles 42P10 partitioned-table fallback safely", async () => {
    const items = [
      JSON.stringify({
        reference: "BOOST-DUP-23505",
        adId: "ad-1",
        userEmail: "a@example.com",
        amount: 500,
        type: "boost_campaign",
      }),
      JSON.stringify({
        reference: "BOOST-PART-EXISTS",
        adId: "ad-2",
        userEmail: "b@example.com",
        amount: 600,
        type: "boost_campaign",
      }),
      JSON.stringify({
        reference: "BOOST-PART-NEW",
        adId: "ad-3",
        userEmail: "c@example.com",
        amount: 700,
        type: "boost_campaign",
      }),
    ].reverse();

    const fakeRedis = createFakeRedisQueue(items);
    const insertedRefs: string[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis.client,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => null) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: (table: string) => {
          if (table !== "payments") throw new Error(`Unexpected table ${table}`);
          return {
            upsert: vi.fn(async (rows: any[]) => {
              const ref = rows[0].reference;
              if (ref === "BOOST-DUP-23505") return { error: { code: "23505", message: "duplicate key" } };
              return { error: { code: "42P10", message: "no unique or exclusion constraint" } };
            }),
            select: () => ({
              eq: (_col: string, val: string) => ({
                maybeSingle: async () => ({
                  data: val === "BOOST-PART-EXISTS" ? { id: "existing-id" } : null,
                  error: null,
                }),
              }),
            }),
            insert: vi.fn(async (rows: any[]) => {
              insertedRefs.push(rows[0].reference);
              return { error: null };
            }),
          };
        },
      },
    }));

    const { drainMissingBoostPaymentsQueue } = await import("@/lib/ads/missingBoostPaymentReconciler");
    const res = await drainMissingBoostPaymentsQueue({ maxItems: 10 });

    expect(res).toMatchObject({
      skipped: false,
      inspected: 3,
      replayed: 1,
      deduped: 2,
      requeued: 0,
      poisoned: 0,
      alerted: 0,
    });
    expect(insertedRefs).toEqual(["BOOST-PART-NEW"]);
  });

  it("alerts system_reconciliation_logs on malformed, permanent DB error, and retry-exhausted entries while requeueing transient DB errors", async () => {
    const items = [
      "{not-json",
      JSON.stringify({ reference: "BAD-TYPE", adId: "ad-x", userEmail: "u@example.com", amount: 100, type: "transfer_sent" }),
      JSON.stringify({ reference: "PERM-ERR", adId: "ad-p", userEmail: "p@example.com", amount: 200, type: "boost_campaign" }),
      JSON.stringify({ reference: "TRANS-ERR", adId: "ad-t", userEmail: "t@example.com", amount: 300, type: "boost_campaign" }),
      JSON.stringify({
        reference: "EXHAUSTED-ERR",
        adId: "ad-e",
        userEmail: "e@example.com",
        amount: 400,
        type: "boost_campaign",
        _reconcileRetries: 10,
      }),
      JSON.stringify({ reference: "HEALTHY-OK", adId: "ad-ok", userEmail: "ok@example.com", amount: 500, type: "boost_campaign" }),
    ].reverse();

    const fakeRedis = createFakeRedisQueue(items);
    const alerts: any[] = [];
    const replayedRefs: string[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis.client,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => null) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: (table: string) => {
          if (table === "payments") {
            return {
              upsert: vi.fn(async (rows: any[]) => {
                const ref = rows[0].reference;
                if (ref === "PERM-ERR") return { error: { code: "22P02", message: "invalid uuid" } };
                if (ref === "TRANS-ERR" || ref === "EXHAUSTED-ERR") {
                  return { error: { code: "57014", message: "statement timeout" } };
                }
                replayedRefs.push(ref);
                return { error: null };
              }),
            };
          }
          if (table === "system_reconciliation_logs") {
            return {
              insert: vi.fn(async (rows: any[]) => {
                alerts.push(...rows);
                return { error: null };
              }),
            };
          }
          throw new Error(`Unexpected table ${table}`);
        },
      },
    }));

    const { drainMissingBoostPaymentsQueue } = await import("@/lib/ads/missingBoostPaymentReconciler");
    const res = await drainMissingBoostPaymentsQueue({ maxItems: 20 });

    expect(res).toMatchObject({
      skipped: false,
      inspected: 6,
      replayed: 1,
      deduped: 0,
      requeued: 1,
      poisoned: 4,
      alerted: 4,
      remainingEstimate: 1,
    });
    expect(replayedRefs).toEqual(["HEALTHY-OK"]);
    expect(alerts).toHaveLength(4);
    expect(alerts.every((a) => a.status === "FLAGGED")).toBe(true);
    expect(alerts.some((a) => String(a.notes).includes("malformed_json"))).toBe(true);
    expect(alerts.some((a) => String(a.notes).includes("unsupported_type:transfer_sent"))).toBe(true);
    expect(alerts.some((a) => String(a.notes).includes("permanent_db_error:22P02"))).toBe(true);
    expect(alerts.some((a) => String(a.notes).includes("max_retries_exceeded"))).toBe(true);

    // Transient item was safely requeued with incremented retry counter
    expect(fakeRedis.list).toHaveLength(1);
    const requeued = JSON.parse(fakeRedis.list[0]);
    expect(requeued.reference).toBe("TRANS-ERR");
    expect(requeued._reconcileRetries).toBe(1);
  });

  it("alerts system_reconciliation_logs if requeue LPUSH fails so no payment is lost silently", async () => {
    const fakeRedis = createFakeRedisQueue([
      JSON.stringify({ reference: "REQUEUE-FAIL", adId: "ad-r", userEmail: "r@example.com", amount: 900, type: "boost_campaign" }),
    ]);
    fakeRedis.setFailLpushOnce(true);
    const alerts: any[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis.client,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => null) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: (table: string) => {
          if (table === "payments") {
            return {
              upsert: vi.fn(async () => ({ error: { code: "08006", message: "connection failure" } })),
            };
          }
          return {
            insert: vi.fn(async (rows: any[]) => {
              alerts.push(...rows);
              return { error: null };
            }),
          };
        },
      },
    }));

    const { drainMissingBoostPaymentsQueue } = await import("@/lib/ads/missingBoostPaymentReconciler");
    const res = await drainMissingBoostPaymentsQueue({ maxItems: 5 });

    expect(res).toMatchObject({ requeued: 0, poisoned: 1, alerted: 1 });
    expect(alerts).toHaveLength(1);
    expect(String(alerts[0].notes)).toContain("requeue_failed");
    expect(String(alerts[0].notes)).toContain("REQUEUE-FAIL");
  });

  it("rejects non-numeric coerced amounts (null, '', false, []) and whitespace emails as poisoned alerts", async () => {
    const items = [
      JSON.stringify({ reference: "NULL-AMT", adId: "ad-1", userEmail: "a@example.com", amount: null, type: "boost_campaign" }),
      JSON.stringify({ reference: "EMPTY-AMT", adId: "ad-2", userEmail: "a@example.com", amount: "", type: "boost_campaign" }),
      JSON.stringify({ reference: "BOOL-AMT", adId: "ad-3", userEmail: "a@example.com", amount: false, type: "boost_campaign" }),
      JSON.stringify({ reference: "ARR-AMT", adId: "ad-4", userEmail: "a@example.com", amount: [], type: "boost_campaign" }),
      JSON.stringify({ reference: "BAD-EMAIL", adId: "ad-5", userEmail: "a b@example.com", amount: 500, type: "boost_campaign" }),
    ].reverse();

    const fakeRedis = createFakeRedisQueue(items);
    const upsertMock = vi.fn();
    const alerts: any[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis.client,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => null) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: (table: string) => {
          if (table === "payments") return { upsert: upsertMock };
          return {
            insert: vi.fn(async (rows: any[]) => {
              alerts.push(...rows);
              return { error: null };
            }),
          };
        },
      },
    }));

    const { drainMissingBoostPaymentsQueue } = await import("@/lib/ads/missingBoostPaymentReconciler");
    const res = await drainMissingBoostPaymentsQueue({ maxItems: 10 });

    expect(res).toMatchObject({ inspected: 5, replayed: 0, poisoned: 5, alerted: 5 });
    expect(upsertMock).not.toHaveBeenCalled();
    expect(alerts.filter((a) => String(a.notes).includes("invalid_amount"))).toHaveLength(4);
    expect(alerts.filter((a) => String(a.notes).includes("invalid_user_email"))).toHaveLength(1);
  });

  it("retries 23502 not_null_violation on user_id when resolveUserIdByEmail returned null instead of poisoning immediately", async () => {
    const fakeRedis = createFakeRedisQueue([
      JSON.stringify({ reference: "UID-NULL-TEMP", adId: "ad-uid", userEmail: "temp@example.com", amount: 1500, type: "boost_campaign" }),
    ]);
    const alerts: any[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis.client,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => null) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: (table: string) => {
          if (table === "payments") {
            return {
              upsert: vi.fn(async () => ({
                error: { code: "23502", message: 'null value in column "user_id" of relation "payments" violates not-null constraint' },
              })),
            };
          }
          return {
            insert: vi.fn(async (rows: any[]) => {
              alerts.push(...rows);
              return { error: null };
            }),
          };
        },
      },
    }));

    const { drainMissingBoostPaymentsQueue } = await import("@/lib/ads/missingBoostPaymentReconciler");
    const res = await drainMissingBoostPaymentsQueue({ maxItems: 5 });

    expect(res).toMatchObject({ inspected: 1, replayed: 0, requeued: 1, poisoned: 0, alerted: 0 });
    expect(alerts).toHaveLength(0);
    expect(JSON.parse(fakeRedis.list[0])).toMatchObject({
      reference: "UID-NULL-TEMP",
      _reconcileRetries: 1,
    });
  });

  it("stops popping remaining entries when fenced lock is lost mid-loop while still requeueing failed transient items", async () => {
    const items = [
      JSON.stringify({ reference: "ITEM-1-TRANS", adId: "ad-1", userEmail: "a@example.com", amount: 100, type: "boost_campaign" }),
      JSON.stringify({ reference: "ITEM-2-UNTOUCHED", adId: "ad-2", userEmail: "b@example.com", amount: 200, type: "boost_campaign" }),
    ].reverse();

    const fakeRedis = createFakeRedisQueue(items);
    let lost = false;

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis.client,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/redis/fencedLock", () => ({
      runWithFencedDistributedLock: async (_key: string, fn: any) => ({
        acquired: true,
        lockLost: true,
        value: await fn({ isLockLost: () => lost }),
      }),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => "uid-1") }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: (table: string) => {
          if (table !== "payments") throw new Error(`Unexpected table ${table}`);
          return {
            upsert: vi.fn(async () => {
              lost = true; // Simulate fenced lock loss occurring during DB call
              return { error: { code: "57014", message: "statement timeout" } };
            }),
          };
        },
      },
    }));

    const { drainMissingBoostPaymentsQueue } = await import("@/lib/ads/missingBoostPaymentReconciler");
    const res = await drainMissingBoostPaymentsQueue({ maxItems: 10 });

    expect(res).toMatchObject({
      skipped: false,
      inspected: 1,
      requeued: 1,
      poisoned: 0,
      lockLost: true,
      remainingEstimate: 2,
    });
    const refs = fakeRedis.list.map((s) => JSON.parse(s).reference);
    expect(refs).toContain("ITEM-1-TRANS");
    expect(refs).toContain("ITEM-2-UNTOUCHED");
  });

  it("cronOrchestrator does not advance last_run when reconcile-missing-boost-payments skips on contention or has healthy backlog", async () => {
    const redisSetCalls: Array<{ key: string; val: string }> = [];
    const drainMock = vi
      .fn()
      .mockResolvedValueOnce({ skipped: true, reason: "lock_held", remainingEstimate: 5 });

    vi.doMock("next/server", () => ({
      after: (fn: () => Promise<void>) => {
        void fn();
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        get: vi.fn(async () => "0"),
        set: vi.fn(async (key: string, val: string, ...args: any[]) => {
          redisSetCalls.push({ key, val });
          if (args.includes("NX")) return "OK";
          return "OK";
        }),
        del: vi.fn(async () => 1),
        eval: vi.fn(async () => 1),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/ads/missingBoostPaymentReconciler", () => ({
      drainMissingBoostPaymentsQueue: drainMock,
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: vi.fn(async () => ({})) }));
    vi.doMock("@/lib/atwBuffer", () => ({ flushAtwScoreBufferToDB: vi.fn(async () => ({})) }));
    vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({ flushBookmarkBuffersToDB: vi.fn(async () => ({})) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ data: {}, error: null })) },
    }));
    vi.doMock("@/lib/services/cleanupService", () => ({
      cleanupExpiredApprovedCampaigns: vi.fn(async () => ({})),
    }));
    vi.doMock("@/lib/services/rolloverService", () => ({
      runRolloverSweep: vi.fn(async () => ({})),
    }));

    const { triggerSelfHealingJobsIfDue } = await import("@/lib/services/cronOrchestrator");
    await triggerSelfHealingJobsIfDue();
    await new Promise((r) => setTimeout(r, 30));

    expect(drainMock).toHaveBeenCalledTimes(1);
    expect(
      redisSetCalls.some((c) => c.key === "cron:last_run:reconcile-missing-boost-payments")
    ).toBe(false);
  });

  it("shutdownWorkers() concurrently awaits BOTH mid-flight bookmark msg drain and payout drain before final flush", async () => {
    vi.useFakeTimers();
    const prevNodeEnv = process.env.NODE_ENV;
    (process.env as any).NODE_ENV = "development";
    vi.stubEnv("PAYOUT_WORKER_ENABLED", "true");

    let resolvePayout!: (val: any) => void;
    let resolveBookmark!: (val: any) => void;
    let payoutStarted = false;
    let bookmarkStarted = false;
    const events: string[] = [];

    const closeWorker = vi.fn(async () => {});
    const fakeWorker = { close: closeWorker, pause: vi.fn(async () => {}) };

    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        set: vi.fn(async () => "OK"),
        get: vi.fn(async () => null),
        del: vi.fn(async () => 1),
        eval: vi.fn(async () => 1),
      },
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      flushAllClickHouseQueues: vi.fn(async () => {}),
      getClickHouseClient: () => null,
      closeClickHouseClient: vi.fn(async () => {}),
      isClickHouseCircuitOpen: () => false,
      wasLastClickHouseFlushActive: () => false,
    }));
    vi.doMock("@/lib/queue", () => ({ closeAllQueues: vi.fn(async () => {}) }));
    vi.doMock("@/lib/atwBuffer", () => ({ flushAtwScoreBufferToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ data: {}, error: null })) },
    }));
    vi.doMock("@/lib/workers/feedWorker", () => ({
      feedWorker: fakeWorker,
      flushBatch: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/workers/paymentRatingWorkers", () => ({
      paymentWorker: fakeWorker,
      adRatingWorker: fakeWorker,
    }));
    vi.doMock("@/lib/workers/campaignHlsWorkers", () => ({
      campaignsWorker: fakeWorker,
      hlsWorker: fakeWorker,
    }));
    vi.doMock("@/lib/bookmarks/bookmarkCostGuard", () => ({
      isBookmarkDbCircuitOpen: () => false,
    }));
    vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
      BOOKMARK_MSG_SHARD_COUNT: 2,
      getBookmarkMsgQueueMetrics: vi.fn(async () => ({
        activeShards: [0],
        redisOffline: false,
        usedFallback: false,
      })),
      getBookmarkMsgFlushConcurrency: () => 2,
      getBookmarkMsgFlushTimeBudgetMs: () => 8_000,
      getBookmarkMsgFlushLockTTLMs: () => 30_000,
      runWithBookmarkMsgShardLock: async (_shard: any, fn: any) => ({
        acquired: true,
        value: await fn({ isLockLost: () => false }),
      }),
      flushBookmarkMessageShardDetailed: vi.fn(
        () =>
          new Promise((resolve) => {
            bookmarkStarted = true;
            events.push("bookmark_start");
            resolveBookmark = resolve;
          })
      ),
      flushBookmarkMessageShardToDB: vi.fn(async () => ({ flushed: 0, skipped: 0, batches: 0 })),
      flushBookmarkMessageQueueToDB: vi.fn(async () => {
        events.push("final_bookmark_flush");
      }),
      flushBookmarkStateBuffersToDB: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/services/payoutDispatcherService", () => ({
      runPayoutDispatchCycle: vi.fn(
        () =>
          new Promise((resolve) => {
            payoutStarted = true;
            events.push("payout_start");
            resolvePayout = resolve;
          })
      ),
    }));

    try {
      const lifecycle = await import("@/lib/workers/lifecycle");
      lifecycle.resetBookmarkMsgDrainStateForTest();
      lifecycle.resetPayoutDrainStateForTest();

      await lifecycle.startWorkers("core");
      lifecycle.kickBookmarkMsgDrainLoop();
      lifecycle.kickPayoutDrainLoop();
      await vi.advanceTimersByTimeAsync(1);

      expect(bookmarkStarted).toBe(true);
      expect(payoutStarted).toBe(true);

      let shutdownDone = false;
      const shutdownPromise = lifecycle.shutdownWorkers().then(() => {
        shutdownDone = true;
      });

      await vi.advanceTimersByTimeAsync(50);
      expect(shutdownDone).toBe(false);
      expect(events).not.toContain("final_bookmark_flush");

      // Resolve ONLY bookmark drain first — shutdown must still wait for payout drain
      events.push("bookmark_resolve");
      resolveBookmark({ flushed: 1, skipped: 0, batches: 1, hasMore: false, dbError: false, circuitOpen: false });
      await vi.advanceTimersByTimeAsync(10);
      expect(shutdownDone).toBe(false);
      expect(events).not.toContain("final_bookmark_flush");

      // Now resolve payout drain — shutdown proceeds to final flush and finishes
      events.push("payout_resolve");
      resolvePayout({
        status: "completed",
        processedCount: 1,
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
      expect(events.indexOf("bookmark_resolve")).toBeLessThan(events.indexOf("final_bookmark_flush"));
      expect(events.indexOf("payout_resolve")).toBeLessThan(events.indexOf("final_bookmark_flush"));
    } finally {
      (process.env as any).NODE_ENV = prevNodeEnv;
    }
  });

  it("verifies replica routing invariants, cron wiring, bookmarks.ts lint fix, render.yaml defaults, and aligned partition runbooks", () => {
    // 1. Replica routing invariants (preserve Step 1's usePrimary: true snapshot pairing)
    expect(readRepo("app/api/campaigns/details/route.ts")).toContain(
      "getPendingPitchShardDeltas([String(ad.id || id)], { usePrimary: true })"
    );
    expect(readRepo("app/api/feed/route.ts")).toContain("supabaseReadOnly");
    expect(readRepo("app/api/highlights/route.ts")).toContain("supabaseReadOnly");
    expect(readRepo("app/api/campaigns/route.ts")).toContain("supabaseReadOnly");
    expect(readRepo("lib/bookmarks/bookmarkService.ts")).toContain("supabaseReadOnly");
    expect(readRepo("lib/bookmarks/pitchService.ts")).toContain("supabaseReadOnly");

    // 2. Missing boost payment queue consumer wired in both reconcile-ledger cron & cronOrchestrator
    expect(readRepo("app/api/cron/reconcile-ledger/route.ts")).toContain("drainMissingBoostPaymentsQueue");
    expect(readRepo("lib/services/cronOrchestrator.ts")).toContain("reconcile-missing-boost-payments");
    expect(readRepo("lib/services/cronOrchestrator.ts")).toContain("drainMissingBoostPaymentsQueue");

    // 3. ESLint prefer-const fix in supabase/functions/campaigns-action/bookmarks.ts
    const bmEdge = readRepo("supabase/functions/campaigns-action/bookmarks.ts");
    expect(bmEdge).toContain("const { data: initialActiveAd, error: activeAdErr } = await supabaseReadOnly");
    expect(bmEdge).not.toContain("let { data: activeAd, error: activeAdErr } = await supabaseReadOnly");

    // 4. render.yaml includes safe defaults for Steps 2-4
    const renderYaml = readRepo("render.yaml");
    expect(renderYaml).toContain("BOOKMARK_MSG_FLUSH_CONCURRENCY");
    expect(renderYaml).toContain("PAYOUT_WORKER_ENABLED");
    expect(renderYaml).toContain("PAYOUT_DISPATCH_CONCURRENCY");
    expect(renderYaml).toContain("PAYOUT_RATE_LIMIT_PER_MIN");
    expect(renderYaml).toContain("CLICKHOUSE_USE_HLL_STATS");

    // 5. Partition cutover runbooks aligned with current schema & indexes
    const monthly = readRepo("supabase/maintenance/monthly_partition_cutover.sql");
    expect(monthly).toContain("idx_payments_p_user_id_created_id_desc");
    expect(monthly).toContain("idx_payments_p_earnings_reconcile_window");
    expect(monthly).toContain("idx_payments_p_agent_comm_reconcile_window");
    expect(monthly).toContain("idx_payments_p_affiliate_reconcile_window");
    expect(monthly).toContain("idx_payments_p_withdrawals_reconcile_window");
    expect(monthly).toContain("idx_ledger_entries_p_canonical_window");
    expect(monthly).toContain("idx_payments_p_auto_restore_active");
    expect(monthly).toContain("((metadata->>'settled_at') IS NULL OR (metadata->>'retry_deduct_reference') IS NOT NULL)");
    expect(monthly).toContain("idx_payments_p_meta_idempotency_key");
    expect(monthly).toContain("idx_payments_p_lower_trim_user_email");
    expect(monthly).toContain("idx_ad_cta_clicks_p_lower_trim_user_email");
    expect(monthly).toContain("idx_ad_impressions_p_user_id_ad_id");
    expect(monthly).toContain("idx_ad_impressions_p_user_id_last_viewed_desc");
    expect(monthly).not.toContain("CREATE INDEX idx_ad_impressions_p_lower_user_last_viewed_desc");
    expect(monthly).not.toContain("NO `user_id`");

    const bmCutover = readRepo("supabase/maintenance/ad_bookmark_messages_partition_cutover.sql");
    expect(bmCutover).toContain("NOT yet");
    expect(bmCutover).toContain("table_not_allowlisted");

    // 6. Step 1 SQL migration sanity guards
    const step1Sql = readRepo("supabase/migrations/20261228130000_sharded_async_pitch_counters.sql");
    expect(step1Sql).toContain("IF NOT FOUND THEN\n        RETURN;");
    expect(step1Sql).toContain("EXCLUDED.pending_pitch_count");
    expect(step1Sql).toContain("hashtextextended(");
    expect(step1Sql).toContain("REVOKE ALL ON FUNCTION public.flush_ad_pitch_shards_batch(INT)");
  });
});

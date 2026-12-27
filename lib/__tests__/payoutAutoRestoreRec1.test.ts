import crypto from "crypto";
import fs from "fs";
import path from "path";
import { describe, it, expect, beforeEach, vi } from "vitest";

const mockRedis = vi.hoisted(() => ({
  ready: true,
  store: new Map<string, string>(),
  set: vi.fn(),
  del: vi.fn(),
  incr: vi.fn(),
  eval: vi.fn(),
}));

const mockDb = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
}));

const mockKora = vi.hoisted(() => ({
  hasLiveKey: vi.fn(() => true),
  verifyPayout: vi.fn(),
  invalidateBalanceCache: vi.fn(async () => {}),
}));

const mockSettlement = vi.hoisted(() => ({
  settleWithdrawalByReference: vi.fn(async () => ({ success: true, alreadySettled: false })),
}));

const mockSecuritySignals = vi.hoisted(() => ({
  recordSecuritySignal: vi.fn(async () => {}),
}));

vi.mock("@/lib/redis", () => ({
  default: mockRedis,
  isRedisReady: () => mockRedis.ready,
  scanDeletePattern: vi.fn(async () => 0),
}));

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: mockDb,
}));

vi.mock("@/lib/payment/kora", () => ({ KoraService: mockKora }));
vi.mock("@/lib/services/payoutSettlementService", () => mockSettlement);
vi.mock("@/lib/security/securitySignals", () => mockSecuritySignals);
vi.mock("@/lib/utils/cache", () => ({
  invalidateCachedProfile: vi.fn(async () => {}),
}));
vi.mock("@/lib/notifications/notificationCache", () => ({
  invalidateUserNotificationCaches: vi.fn(async () => {}),
}));

import {
  AUTO_RESTORE_PAYMENT_COLUMNS,
  restoreSingleExpiredWithdrawal,
  sweepExpiredWithdrawalsForAutoRestore,
} from "@/lib/services/payoutAutoRestoreService";

type PaymentRow = {
  id: string;
  type: string;
  reference: string;
  user_email: string;
  amount: number;
  status: string;
  created_at: string;
  metadata: Record<string, any>;
};

function matchesSimpleClause(row: PaymentRow, clause: string): boolean {
  const m = clause.trim().match(/^metadata->>([a-zA-Z0-9_]+)\.(is|neq|not\.is|not\.ilike)\.(.+)$/);
  if (!m) return true;
  const [, key, op, expected] = m;
  const raw = row.metadata?.[key];
  const val = raw === undefined || raw === null ? null : String(raw);
  if (op === "is" && expected === "null") return val === null;
  if (op === "not.is" && expected === "null") return val !== null;
  if (op === "neq") return val !== expected;
  if (op === "not.ilike") return val === null || val.toLowerCase() !== expected.toLowerCase();
  return true;
}

interface QueryLog {
  selects: string[];
  isCalls: Array<[string, any]>;
  orCalls: string[];
  orders: Array<[string, any]>;
  inCalls: Array<[string, any[]]>;
  eqCalls: Array<[string, any]>;
  limits: number[];
}

function createInMemoryPaymentsChain(
  rows: PaymentRow[],
  log: QueryLog,
  mode: "select" | "update" = "select"
) {
  let working = [...rows];
  let limitVal: number | null = null;
  const orders: Array<{ col: string; asc: boolean }> = [];

  const applySortAndLimit = () => {
    let out = [...working];
    if (orders.length > 0) {
      out.sort((a: any, b: any) => {
        for (const o of orders) {
          const av = String(a[o.col] ?? "");
          const bv = String(b[o.col] ?? "");
          if (av < bv) return o.asc ? -1 : 1;
          if (av > bv) return o.asc ? 1 : -1;
        }
        return 0;
      });
    }
    if (limitVal !== null) out = out.slice(0, limitVal);
    return out;
  };

  const chain: any = {
    mode,
    select: vi.fn((cols: string) => {
      log.selects.push(cols);
      return chain;
    }),
    eq: vi.fn((col: string, val: any) => {
      log.eqCalls.push([col, val]);
      working = working.filter((r: any) => r[col] === val);
      return chain;
    }),
    in: vi.fn((col: string, vals: any[]) => {
      log.inCalls.push([col, vals]);
      const allowed = new Set(vals);
      working = working.filter((r: any) => allowed.has(r[col]));
      return chain;
    }),
    is: vi.fn((col: string, val: any) => {
      log.isCalls.push([col, val]);
      const metaMatch = col.match(/^metadata->>([a-zA-Z0-9_]+)$/);
      if (metaMatch && val === null) {
        const key = metaMatch[1];
        working = working.filter((r) => r.metadata?.[key] === undefined || r.metadata?.[key] === null);
      }
      return chain;
    }),
    or: vi.fn((expr: string) => {
      log.orCalls.push(expr);
      const clauses = expr.split(",");
      working = working.filter((r) => clauses.some((c) => matchesSimpleClause(r, c)));
      return chain;
    }),
    order: vi.fn((col: string, opts?: { ascending?: boolean }) => {
      log.orders.push([col, opts]);
      orders.push({ col, asc: opts?.ascending !== false });
      return chain;
    }),
    limit: vi.fn((n: number) => {
      log.limits.push(n);
      limitVal = n;
      return chain;
    }),
    maybeSingle: vi.fn(async () => ({ data: applySortAndLimit()[0] ?? null, error: null })),
    then: (resolve: any, reject: any) =>
      Promise.resolve({ data: applySortAndLimit(), error: null }).then(resolve, reject),
  };
  return chain;
}

function makeUpdateChain(result: { data?: any; error?: any }, log: QueryLog) {
  const chain: any = {
    select: vi.fn((cols: string) => {
      log.selects.push(cols);
      return chain;
    }),
    eq: vi.fn((col: string, val: any) => {
      log.eqCalls.push([col, val]);
      return chain;
    }),
    in: vi.fn((col: string, vals: any[]) => {
      log.inCalls.push([col, vals]);
      return chain;
    }),
    maybeSingle: vi.fn(async () => result),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

function newLog(): QueryLog {
  return {
    selects: [],
    isCalls: [],
    orCalls: [],
    orders: [],
    inCalls: [],
    eqCalls: [],
    limits: [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockRedis.ready = true;
  mockRedis.store.clear();
  mockRedis.set.mockImplementation(async (k: string, v: string, ...args: any[]) => {
    if (args.includes("NX") && mockRedis.store.has(k)) return null;
    mockRedis.store.set(k, String(v));
    return "OK";
  });
  mockRedis.del.mockResolvedValue(1);
  mockRedis.incr.mockResolvedValue(1);
  mockRedis.eval.mockResolvedValue(1);
  mockKora.hasLiveKey.mockReturnValue(true);
  mockSettlement.settleWithdrawalByReference.mockResolvedValue({ success: true, alreadySettled: false });
  mockDb.rpc.mockResolvedValue({ data: { success: true, already_processed: false }, error: null });
});

describe("Rec #1 — payoutAutoRestoreService starvation, locking, projection & CAS", () => {
  it("uses an explicit minimal column projection instead of select('*') and excludes settled rows in SQL", async () => {
    const baseMs = Date.now() - 48 * 3_600_000;
    const rows: PaymentRow[] = [];

    // 120 historical already-refunded / already-settled failed rows covering every exclusion marker
    for (let i = 0; i < 120; i++) {
      const created = new Date(baseMs + i * 1000).toISOString();
      const markerVariant = i % 7;
      const metadata: Record<string, any> =
        markerVariant === 0
          ? { auto_restored_24h: true }
          : markerVariant === 1
            ? { auto_restored_at: created }
            : markerVariant === 2
              ? { refunded_at: created }
              : markerVariant === 3
                ? { retry_refunded_at: created }
                : markerVariant === 4
                  ? { gateway_status: "SUCCESS" }
                  : markerVariant === 5
                    ? { security_status: "expired_restored" }
                    : { settled_at: created }; // settled without retry_deduct_reference
      rows.push({
        id: `hist_${i}`,
        type: "withdrawal",
        reference: `trsf_hist_${i}`,
        user_email: `hist${i}@paayh.com`,
        amount: 5000,
        status: "failed",
        created_at: created,
        metadata,
      });
    }

    // Newer eligible active + un-refunded failed rows that previously starved
    const newerIso = new Date(baseMs + 500_000).toISOString();
    rows.push(
      {
        id: "active_1",
        type: "withdrawal",
        reference: "trsf_active_queued",
        user_email: "q@paayh.com",
        amount: 10000,
        status: "queued",
        created_at: newerIso,
        metadata: { queued_at: newerIso },
      },
      {
        id: "active_2",
        type: "withdrawal",
        reference: "trsf_active_proc",
        user_email: "p@paayh.com",
        amount: 12000,
        status: "processing",
        created_at: newerIso,
        metadata: { queued_at: newerIso },
      },
      {
        id: "failed_unrefunded_1",
        type: "withdrawal",
        reference: "trsf_failed_unrefunded",
        user_email: "f1@paayh.com",
        amount: 8000,
        status: "failed",
        created_at: newerIso,
        metadata: { failed_at: newerIso },
      },
      {
        id: "failed_retry_unrefunded",
        type: "withdrawal",
        reference: "trsf_failed_retry",
        user_email: "f2@paayh.com",
        amount: 9000,
        status: "failed",
        created_at: newerIso,
        metadata: { failed_at: newerIso, settled_at: newerIso, retry_deduct_reference: "trsf_failed_retry_r1" },
      }
    );

    const log = newLog();
    const err404: any = new Error("Not found 404");
    err404.status = 404;
    mockKora.verifyPayout.mockRejectedValue(err404);

    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        const c = createInMemoryPaymentsChain(rows, log, "select");
        c.update = vi.fn(() => makeUpdateChain({ data: { id: "updated" }, error: null }, newLog()));
        return c;
      }
      if (table === "wallet_atomic_ops") {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          then: (resolve: any) =>
            Promise.resolve({ data: [{ op_type: "deduct" }], error: null }).then(resolve),
        };
      }
      return { insert: vi.fn(async () => ({ error: null })) };
    });

    const sweep = await sweepExpiredWithdrawalsForAutoRestore({ limit: 50 });

    // No starvation: all 4 eligible rows reached and restored despite 120 historical failed rows
    expect(sweep.restoredCount).toBe(4);
    expect(sweep.restoredReferences).toEqual(
      expect.arrayContaining([
        "trsf_active_queued",
        "trsf_active_proc",
        "trsf_failed_unrefunded",
        "trsf_failed_retry",
      ])
    );

    // Explicit minimal column projection on sweep queries (never "*"), plus TOCTOU re-reads for failed rows
    expect(log.selects.slice(0, 2)).toEqual([
      AUTO_RESTORE_PAYMENT_COLUMNS,
      AUTO_RESTORE_PAYMENT_COLUMNS,
    ]);
    expect(log.selects.slice(2)).toEqual(["status, metadata", "status, metadata"]);
    expect(log.selects).not.toContain("*");

    // SQL exclusions applied
    expect(log.isCalls).toEqual(
      expect.arrayContaining([
        ["metadata->>refunded_at", null],
        ["metadata->>retry_refunded_at", null],
        ["metadata->>auto_restored_at", null],
      ])
    );
    expect(log.orCalls).toEqual(
      expect.arrayContaining([
        "metadata->>auto_restored_24h.is.null,metadata->>auto_restored_24h.neq.true",
        "metadata->>gateway_status.is.null,metadata->>gateway_status.not.ilike.success",
        "metadata->>security_status.is.null,metadata->>security_status.not.ilike.expired_restored",
        "metadata->>settled_at.is.null,metadata->>retry_deduct_reference.not.is.null",
      ])
    );

    // Deterministic ordering (created_at ASC, id ASC)
    expect(log.orders).toEqual(
      expect.arrayContaining([
        ["created_at", { ascending: true }],
        ["id", { ascending: true }],
      ])
    );
  });

  it("deduplicates a row returned by both active and failed buckets", async () => {
    const oldIso = new Date(Date.now() - 30 * 3_600_000).toISOString();
    const dupRow: PaymentRow = {
      id: "dup_1",
      type: "withdrawal",
      reference: "trsf_dup_1",
      user_email: "dup@paayh.com",
      amount: 5000,
      status: "processing",
      created_at: oldIso,
      metadata: { queued_at: oldIso },
    };

    const err404: any = new Error("404 not found");
    err404.status = 404;
    mockKora.verifyPayout.mockRejectedValue(err404);
    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        // Return the same row regardless of status filter
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          in: vi.fn().mockReturnThis(),
          is: vi.fn().mockReturnThis(),
          or: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          then: (resolve: any) => Promise.resolve({ data: [dupRow], error: null }).then(resolve),
        };
      }
      return { insert: vi.fn(async () => ({ error: null })) };
    });

    const sweep = await sweepExpiredWithdrawalsForAutoRestore({ limit: 10 });
    expect(sweep.checkedCount).toBe(1);
    expect(sweep.restoredCount).toBe(1);
    expect(mockSettlement.settleWithdrawalByReference).toHaveBeenCalledTimes(1);
  });

  it("fails closed without querying DB or mutating rows when Redis is offline", async () => {
    mockRedis.ready = false;
    const sweep = await sweepExpiredWithdrawalsForAutoRestore({ limit: 10 });
    expect(sweep.lockUnavailable).toBe(true);
    expect(sweep.checkedCount).toBe(0);
    expect(sweep.restoredCount).toBe(0);
    expect(mockDb.from).not.toHaveBeenCalled();
    expect(mockKora.verifyPayout).not.toHaveBeenCalled();
    expect(mockSettlement.settleWithdrawalByReference).not.toHaveBeenCalled();
  });

  it("stops mid-sweep and fails closed if Redis disconnects during processing", async () => {
    const oldIso = new Date(Date.now() - 30 * 3_600_000).toISOString();
    const rows: PaymentRow[] = [
      {
        id: "r1",
        type: "withdrawal",
        reference: "trsf_r1",
        user_email: "u1@paayh.com",
        amount: 5000,
        status: "queued",
        created_at: oldIso,
        metadata: { queued_at: oldIso },
      },
      {
        id: "r2",
        type: "withdrawal",
        reference: "trsf_r2",
        user_email: "u2@paayh.com",
        amount: 5000,
        status: "queued",
        created_at: oldIso,
        metadata: { queued_at: oldIso },
      },
    ];
    const err404: any = new Error("404 not found");
    err404.status = 404;
    mockKora.verifyPayout.mockRejectedValue(err404);
    mockSettlement.settleWithdrawalByReference.mockImplementation(async () => {
      mockRedis.ready = false; // Simulate Redis dropping mid-sweep
      return { success: true, alreadySettled: false };
    });

    const log = newLog();
    mockDb.from.mockImplementation(() => createInMemoryPaymentsChain(rows, log));

    const sweep = await sweepExpiredWithdrawalsForAutoRestore({ limit: 10 });
    expect(sweep.checkedCount).toBe(1);
    expect(sweep.restoredCount).toBe(1);
    expect(sweep.lockUnavailable).toBe(true);
    expect(mockSettlement.settleWithdrawalByReference).toHaveBeenCalledTimes(1);
  });

  it("uses crypto.randomUUID() (not Math.random()) for the lock owner token and skips contended rows", async () => {
    const oldIso = new Date(Date.now() - 30 * 3_600_000).toISOString();
    const rows: PaymentRow[] = [
      {
        id: "u1",
        type: "withdrawal",
        reference: "trsf_locked_ok",
        user_email: "a@paayh.com",
        amount: 5000,
        status: "queued",
        created_at: oldIso,
        metadata: { queued_at: oldIso },
      },
      {
        id: "u2",
        type: "withdrawal",
        reference: "trsf_locked_busy",
        user_email: "b@paayh.com",
        amount: 5000,
        status: "queued",
        created_at: oldIso,
        metadata: { queued_at: oldIso },
      },
    ];
    mockRedis.store.set("lock:admin_payout:trsf_locked_busy", "other-owner");

    const uuidSpy = vi.spyOn(crypto, "randomUUID").mockReturnValue("11111111-2222-4333-8444-555555555555");
    const mathRandomSpy = vi.spyOn(Math, "random");
    const err404: any = new Error("404 not found");
    err404.status = 404;
    mockKora.verifyPayout.mockRejectedValue(err404);

    const log = newLog();
    mockDb.from.mockImplementation(() => createInMemoryPaymentsChain(rows, log));

    const sweep = await sweepExpiredWithdrawalsForAutoRestore({ limit: 10 });

    expect(uuidSpy).toHaveBeenCalledTimes(2);
    expect(mathRandomSpy).not.toHaveBeenCalled();
    expect(mockRedis.set).toHaveBeenCalledWith(
      "lock:admin_payout:trsf_locked_ok",
      "auto_restore_11111111-2222-4333-8444-555555555555",
      "EX",
      60,
      "NX"
    );
    expect(mockRedis.eval).toHaveBeenCalledWith(
      expect.stringContaining("DEL"),
      1,
      "lock:admin_payout:trsf_locked_ok",
      "auto_restore_11111111-2222-4333-8444-555555555555"
    );
    expect(sweep.restoredReferences).toEqual(["trsf_locked_ok"]);
    expect(sweep.skippedCount).toBe(1);
    uuidSpy.mockRestore();
    mathRandomSpy.mockRestore();
  });

  it("guards failed-row Kora success update with an atomic status predicate and handles concurrent races", async () => {
    const oldIso = new Date(Date.now() - 30 * 3_600_000).toISOString();
    mockKora.verifyPayout.mockResolvedValue({ status: "success", reference: "trsf_race_r1" });

    const payment = {
      id: "pay_race_1",
      reference: "trsf_race_1",
      user_email: "alice@paayh.com",
      amount: 10000,
      status: "failed",
      created_at: oldIso,
      metadata: { failed_at: oldIso, dispatched_at: oldIso, last_dispatch_reference: "trsf_race_r1" },
    };

    // Case A: row actually updated
    const logA = newLog();
    mockDb.from.mockImplementation((table: string) => {
      if (table === "wallet_atomic_ops") {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          then: (resolve: any) => Promise.resolve({ data: [{ op_type: "deduct" }], error: null }).then(resolve),
        };
      }
      return {
        update: vi.fn(() => makeUpdateChain({ data: { id: "pay_race_1" }, error: null }, logA)),
      };
    });

    const okRes = await restoreSingleExpiredWithdrawal(payment);
    expect(okRes.outcome).toBe("settled_success");
    expect(logA.eqCalls).toEqual([["id", "pay_race_1"]]);
    expect(logA.inCalls).toEqual([["status", ["queued", "pending", "processing", "failed", "reversed"]]]);
    expect(logA.selects).toEqual(["id"]);

    // Case B: 0 rows updated (concurrent webhook/retry changed status first)
    const logB = newLog();
    mockKora.invalidateBalanceCache.mockClear();
    mockDb.from.mockImplementation((table: string) => {
      if (table === "wallet_atomic_ops") {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          then: (resolve: any) => Promise.resolve({ data: [{ op_type: "deduct" }], error: null }).then(resolve),
        };
      }
      return {
        update: vi.fn(() => makeUpdateChain({ data: null, error: null }, logB)),
      };
    });

    const raceRes = await restoreSingleExpiredWithdrawal(payment);
    expect(raceRes.outcome).toBe("skipped_already_settled");
    expect(mockKora.invalidateBalanceCache).not.toHaveBeenCalled();

    // Case C: DB error
    const logC = newLog();
    mockDb.from.mockImplementation((table: string) => {
      if (table === "wallet_atomic_ops") {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          then: (resolve: any) => Promise.resolve({ data: [{ op_type: "deduct" }], error: null }).then(resolve),
        };
      }
      return {
        update: vi.fn(() => makeUpdateChain({ data: null, error: { message: "boom" } }, logC)),
      };
    });

    const errRes = await restoreSingleExpiredWithdrawal(payment);
    expect(errRes.outcome).toBe("error");
    expect(errRes.reason).toContain("boom");
  });

  it("guards failed-row in_flight and post-refund updates with status predicates", async () => {
    const oldIso = new Date(Date.now() - 30 * 3_600_000).toISOString();
    const payment = {
      id: "pay_f2",
      reference: "trsf_f2",
      user_email: "bob@paayh.com",
      amount: 7000,
      status: "failed",
      created_at: oldIso,
      metadata: { failed_at: oldIso, dispatched_at: oldIso, last_dispatch_reference: "trsf_f2_r1" },
    };

    // in_flight race: 0 rows updated -> skipped_already_settled
    mockKora.verifyPayout.mockResolvedValue({ status: "processing" });
    const logInFlight = newLog();
    mockDb.from.mockImplementation((table: string) => {
      if (table === "wallet_atomic_ops") {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          then: (resolve: any) => Promise.resolve({ data: [{ op_type: "deduct" }], error: null }).then(resolve),
        };
      }
      return {
        update: vi.fn(() => makeUpdateChain({ data: null, error: null }, logInFlight)),
      };
    });

    const inFlightRes = await restoreSingleExpiredWithdrawal(payment);
    expect(inFlightRes.outcome).toBe("skipped_already_settled");
    expect(logInFlight.inCalls).toEqual([["status", ["failed", "reversed"]]]);

    // Post-refund RPC race: 0 rows updated -> error + conflict signal
    const err404: any = new Error("404");
    err404.status = 404;
    mockKora.verifyPayout.mockRejectedValue(err404);
    const logRefund = newLog();
    mockDb.from.mockImplementation((table: string) => {
      if (table === "wallet_atomic_ops") {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          then: (resolve: any) => Promise.resolve({ data: [{ op_type: "deduct" }], error: null }).then(resolve),
        };
      }
      return {
        update: vi.fn(() => makeUpdateChain({ data: null, error: null }, logRefund)),
      };
    });

    const refundRaceRes = await restoreSingleExpiredWithdrawal(payment);
    expect(refundRaceRes.outcome).toBe("error");
    expect(logRefund.inCalls).toEqual([["status", ["failed", "reversed"]]]);
    expect(mockSecuritySignals.recordSecuritySignal).toHaveBeenCalledWith(
      "withdrawal_auto_restored",
      expect.objectContaining({ detail: expect.stringContaining("[CONFLICT]") })
    );
  });

  it("does not let >= limit non-expired active rows starve expired un-refunded failed rows", async () => {
    const recentIso = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const expiredIso = new Date(Date.now() - 30 * 3_600_000).toISOString();
    const rows: PaymentRow[] = [];

    for (let i = 0; i < 10; i++) {
      rows.push({
        id: `fresh_${i}`,
        type: "withdrawal",
        reference: `trsf_fresh_${i}`,
        user_email: `fresh${i}@paayh.com`,
        amount: 4000,
        status: "queued",
        created_at: recentIso,
        metadata: { queued_at: recentIso },
      });
    }
    rows.push({
      id: "old_failed_1",
      type: "withdrawal",
      reference: "trsf_old_failed_1",
      user_email: "old@paayh.com",
      amount: 9500,
      status: "failed",
      created_at: expiredIso,
      metadata: { failed_at: expiredIso },
    });

    const log = newLog();
    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        const c = createInMemoryPaymentsChain(rows, log, "select");
        c.update = vi.fn(() => makeUpdateChain({ data: { id: "old_failed_1" }, error: null }, newLog()));
        return c;
      }
      if (table === "wallet_atomic_ops") {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          then: (resolve: any) =>
            Promise.resolve({ data: [{ op_type: "deduct" }], error: null }).then(resolve),
        };
      }
      return { insert: vi.fn(async () => ({ error: null })) };
    });

    const sweep = await sweepExpiredWithdrawalsForAutoRestore({ limit: 10 });
    expect(sweep.skippedCount).toBe(10);
    expect(sweep.restoredCount).toBe(1);
    expect(sweep.restoredReferences).toEqual(["trsf_old_failed_1"]);
  });

  it("increments errorCount when a sweep query fails", async () => {
    mockDb.from.mockImplementation(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      or: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      then: (resolve: any) =>
        Promise.resolve({ data: null, error: { message: "db timeout" } }).then(resolve),
    }));

    const sweep = await sweepExpiredWithdrawalsForAutoRestore({ limit: 10 });
    expect(sweep.errorCount).toBe(2);
    expect(sweep.checkedCount).toBe(0);
    expect(sweep.restoredCount).toBe(0);
  });

  it("re-checks DB status/metadata before calling refund_wallet_atomic to prevent TOCTOU double-payout", async () => {
    const oldIso = new Date(Date.now() - 30 * 3_600_000).toISOString();
    const err404: any = new Error("404");
    err404.status = 404;
    mockKora.verifyPayout.mockRejectedValue(err404);

    const payment = {
      id: "pay_toctou",
      reference: "trsf_toctou",
      user_email: "carol@paayh.com",
      amount: 12000,
      status: "failed",
      created_at: oldIso,
      metadata: { failed_at: oldIso, dispatched_at: oldIso, last_dispatch_reference: "trsf_toctou_r1" },
    };

    const scenarios: Array<{
      name: string;
      fresh: { data: any; error: any };
      expectedOutcome: "skipped_already_settled" | "error";
    }> = [
      {
        name: "concurrently settled success",
        fresh: { data: { status: "success", metadata: { settled_at: oldIso } }, error: null },
        expectedOutcome: "skipped_already_settled",
      },
      {
        name: "concurrently retried processing",
        fresh: { data: { status: "processing", metadata: {} }, error: null },
        expectedOutcome: "skipped_already_settled",
      },
      {
        name: "concurrently refunded metadata",
        fresh: { data: { status: "failed", metadata: { refunded_at: oldIso } }, error: null },
        expectedOutcome: "skipped_already_settled",
      },
      {
        name: "row deleted",
        fresh: { data: null, error: null },
        expectedOutcome: "skipped_already_settled",
      },
      {
        name: "re-read DB error",
        fresh: { data: null, error: { message: "connection reset" } },
        expectedOutcome: "error",
      },
    ];

    for (const s of scenarios) {
      mockDb.rpc.mockClear();
      mockDb.from.mockImplementation((table: string) => {
        if (table === "wallet_atomic_ops") {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            then: (resolve: any) =>
              Promise.resolve({ data: [{ op_type: "deduct" }], error: null }).then(resolve),
          };
        }
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => s.fresh),
          update: vi.fn(() => makeUpdateChain({ data: { id: "pay_toctou" }, error: null }, newLog())),
        };
      });

      const res = await restoreSingleExpiredWithdrawal(payment);
      expect(res.outcome, s.name).toBe(s.expectedOutcome);
      expect(mockDb.rpc, s.name).not.toHaveBeenCalled();
    }
  });

  it("ships a non-blocking CONCURRENTLY migration with partial indexes matching the sweep queries", () => {
    const sqlPath = path.resolve(
      process.cwd(),
      "supabase/migrations/20261226140000_auto_restore_withdrawal_indexes_rec1.sql"
    );
    const sql = fs.readFileSync(sqlPath, "utf8");
    const stripped = sql.replace(/--.*$/gm, "");
    expect(stripped).not.toMatch(/\bBEGIN\s*;/i);
    expect(stripped).not.toMatch(/\bCOMMIT\s*;/i);
    expect(stripped).not.toMatch(/\bDO\s*\$\$/i);
    expect(stripped).toMatch(/CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_auto_restore_active/i);
    expect(stripped).toMatch(
      /CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_auto_restore_unrefunded_failed/i
    );
    expect(stripped).toMatch(/\(metadata->>'gateway_status'\)\s+NOT ILIKE\s+'success'/i);
    expect(stripped).toMatch(/\(metadata->>'security_status'\)\s+NOT ILIKE\s+'expired_restored'/i);
    expect(stripped).not.toMatch(/lower\(metadata->>'(gateway_status|security_status)'\)\s*<>/i);
  });
});

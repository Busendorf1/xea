import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const {
  redisStore,
  redisHashes,
  redisSets,
  redisCallLog,
  redisReadyState,
  mockRedis,
  mockDb,
  mockCheckVelocity,
  mockCreatePending,
  mockRecordAuditTrail,
  mockIsProtectedAdmin,
  mockInvalidateProfile,
  mockInvalidateAuthStatus,
  mockRecordSecuritySignal,
} = vi.hoisted(() => {
  const redisStore = new Map<string, string>();
  const redisHashes = new Map<string, Map<string, string>>();
  const redisSets = new Map<string, Set<string>>();
  const redisCallLog: Array<{ cmd: string; args: any[] }> = [];
  const redisReadyState = { ready: true };

  const getHash = (key: string) => {
    let h = redisHashes.get(key);
    if (!h) {
      h = new Map<string, string>();
      redisHashes.set(key, h);
    }
    return h;
  };
  const getSet = (key: string) => {
    let s = redisSets.get(key);
    if (!s) {
      s = new Set<string>();
      redisSets.set(key, s);
    }
    return s;
  };

  const mockRedis: Record<string, any> = {
    get: vi.fn(async (key: string) => {
      redisCallLog.push({ cmd: "get", args: [key] });
      return redisStore.get(key) ?? null;
    }),
    mget: vi.fn(async (...keys: string[]) => {
      redisCallLog.push({ cmd: "mget", args: keys });
      return keys.map((k) => redisStore.get(k) ?? null);
    }),
    set: vi.fn(async (key: string, val: string, ...args: any[]) => {
      redisCallLog.push({ cmd: "set", args: [key, val, ...args] });
      if (args.includes("NX") && redisStore.has(key)) return null;
      redisStore.set(key, String(val));
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => {
      redisCallLog.push({ cmd: "del", args: keys });
      let n = 0;
      for (const k of keys) {
        if (redisStore.delete(k)) n += 1;
        if (redisHashes.delete(k)) n += 1;
      }
      return n;
    }),
    incr: vi.fn(async (key: string) => {
      const next = Number(redisStore.get(key) || "0") + 1;
      redisStore.set(key, String(next));
      return next;
    }),
    sadd: vi.fn(async (key: string, member: string) => {
      getSet(key).add(member);
      return 1;
    }),
    srem: vi.fn(async (key: string, member: string) => {
      return getSet(key).delete(member) ? 1 : 0;
    }),
    hgetall: vi.fn(async (key: string) => {
      redisCallLog.push({ cmd: "hgetall", args: [key] });
      const h = redisHashes.get(key);
      if (!h || h.size === 0) return {};
      return Object.fromEntries(h.entries());
    }),
    hincrby: vi.fn(async (key: string, field: string, delta: number) => {
      redisCallLog.push({ cmd: "hincrby", args: [key, field, delta] });
      const h = getHash(key);
      const next = (Number(h.get(field)) || 0) + delta;
      h.set(field, String(next));
      return next;
    }),
    hlen: vi.fn(async (key: string) => redisHashes.get(key)?.size ?? 0),
    multi: vi.fn(() => {
      const ops: Array<() => any> = [];
      const m = {
        incrby: (key: string, delta: number) => {
          ops.push(() => {
            redisCallLog.push({ cmd: "incrby", args: [key, delta] });
            const cur = BigInt(redisStore.get(key) || "0");
            const next = cur + BigInt(delta);
            redisStore.set(key, next.toString());
            return Number(next);
          });
          return m;
        },
        exec: vi.fn(async () => ops.map((fn) => [null, fn()])),
      };
      return m;
    }),
    eval: vi.fn(async (script: string, numKeys: number, ...rest: any[]) => {
      const keys = rest.slice(0, numKeys);
      const argv = rest.slice(numKeys);
      redisCallLog.push({ cmd: "eval", args: [keys, argv] });

      // Release owner-token lock
      if (script.includes('redis.call("GET", KEYS[1]) == ARGV[1]')) {
        if (redisStore.get(keys[0]) === argv[0]) {
          redisStore.delete(keys[0]);
          return 1;
        }
        return 0;
      }

      // Atomic rotate audit deltas
      if (script.includes("gte_uint")) {
        const amt = BigInt(argv[0]);
        const d = BigInt(redisStore.get(keys[0]) || "0");
        const c = BigInt(redisStore.get(keys[1]) || "0");
        if (d >= amt && c >= amt) {
          redisStore.set(keys[0], (d - amt).toString());
          redisStore.set(keys[1], (c - amt).toString());
          return 1;
        }
        return 0;
      }

      // Fraud buffer rename
      if (script.includes("RENAME")) {
        const src = redisHashes.get(keys[0]);
        if (!src || src.size === 0) return [];
        const copy = new Map(src.entries());
        redisHashes.set(keys[1], copy);
        redisHashes.delete(keys[0]);
        if (keys[2]) getSet(keys[2]).add(keys[1]);
        const flat: string[] = [];
        for (const [k, v] of copy.entries()) flat.push(k, v);
        return flat;
      }

      // Fraud partial finalize: restore ARGV failed entries FIRST, then DEL processingKey
      if (script.includes("for i = 1, #ARGV, 2 do")) {
        const dst = getHash(keys[1]);
        for (let i = 0; i < argv.length; i += 2) {
          const id = String(argv[i]);
          const delta = Number(argv[i + 1]);
          if (delta > 0) dst.set(id, String((Number(dst.get(id)) || 0) + delta));
        }
        redisHashes.delete(keys[0]);
        if (keys[2]) getSet(keys[2]).delete(keys[0]);
        return true;
      }

      // Fraud full restore
      if (script.includes("inFlight")) {
        const src = redisHashes.get(keys[0]);
        if (src && src.size > 0) {
          const dst = getHash(keys[1]);
          for (const [k, v] of src.entries()) {
            dst.set(k, String((Number(dst.get(k)) || 0) + Number(v)));
          }
          redisHashes.delete(keys[0]);
        }
        if (keys[2]) getSet(keys[2]).delete(keys[0]);
        return true;
      }

      return null;
    }),
  };

  const mockDb = {
    from: vi.fn(),
    rpc: vi.fn(async (_fn: string, _params?: any): Promise<{ data: any; error: any }> => ({
      data: null,
      error: null,
    })),
  };

  return {
    redisStore,
    redisHashes,
    redisSets,
    redisCallLog,
    redisReadyState,
    mockRedis,
    mockDb,
    mockCheckVelocity: vi.fn(async () => ({ allowed: true, reason: "" })),
    mockCreatePending: vi.fn(async () => ({ id: "pending-uuid-1" })),
    mockRecordAuditTrail: vi.fn(async () => {}),
    mockIsProtectedAdmin: vi.fn(async () => false),
    mockInvalidateProfile: vi.fn(async () => {}),
    mockInvalidateAuthStatus: vi.fn(async () => {}),
    mockRecordSecuritySignal: vi.fn(async () => {}),
  };
});

vi.mock("@/lib/redis", () => ({
  default: mockRedis,
  redisConnection: mockRedis,
  isRedisReady: () => redisReadyState.ready,
}));

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: mockDb,
  supabaseReadOnly: mockDb,
}));

vi.mock("@/lib/utils/cache", () => ({
  invalidateCachedProfile: mockInvalidateProfile,
}));

vi.mock("@/lib/authHelper", () => ({
  invalidateAuthStatusCache: mockInvalidateAuthStatus,
}));

vi.mock("@/lib/security/adminRbac", () => ({
  isProtectedAdminAccount: mockIsProtectedAdmin,
}));

vi.mock("@/lib/security/adminGuard", () => ({
  checkAdminVelocityLimit: mockCheckVelocity,
  createPendingAdminRequest: mockCreatePending,
  recordAdminAuditTrail: mockRecordAuditTrail,
}));

vi.mock("@/lib/security/securitySignals", () => ({
  recordSecuritySignal: mockRecordSecuritySignal,
}));

import {
  REDIS_AUDIT_CREDITS_KEY,
  REDIS_AUDIT_DEBITS_KEY,
  REDIS_AUDIT_ROTATE_THRESHOLD,
  freezeUserAccount,
  isUserAccountFrozen,
  recordLiveTransferDelta,
  runAutomatedDiscrepancyCheck,
} from "@/lib/security/discrepancyAuditor";
import {
  handleResolveReconciliationIssue,
  handleToggleEmergencyPause,
} from "@/lib/admin/adminReconciliationActions";
import {
  flushPendingFraudIntercepted,
  recordFraudIntercepted,
} from "@/lib/security/fraudTelemetry";

function makeReq(path = "/api/admin/reconciliation") {
  return new NextRequest(`https://paayh.com${path}`, { method: "POST" });
}

beforeEach(() => {
  redisStore.clear();
  redisHashes.clear();
  redisSets.clear();
  redisCallLog.length = 0;
  redisReadyState.ready = true;
  vi.clearAllMocks();
  process.env.CRON_SECRET = "test-cron-secret-step4";
  mockDb.rpc.mockResolvedValue({ data: null, error: null });
  mockDb.from.mockImplementation(() => ({
    select: () => ({
      eq: () => ({
        maybeSingle: async () => ({ data: null, error: null }),
        eq: () => ({
          order: () => ({
            limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
          }),
        }),
      }),
      in: () => ({
        order: () => ({
          limit: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
        }),
      }),
    }),
    insert: async () => ({ error: null }),
    upsert: async () => ({ error: null }),
    update: () => ({
      eq: () => ({
        is: async () => ({ error: null }),
      }),
    }),
  }));
});

describe("Step 4 C-4: discrepancyAuditor freeze ordering, TTL & error checks", () => {
  it("does NOT write Redis freeze/revocation keys when Postgres users update fails", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockDb.from.mockImplementation((table: string) => {
      if (table === "users") {
        return {
          update: () => ({
            eq: async () => ({ error: { message: "db write rejected" } }),
          }),
        };
      }
      return { insert: async () => ({ error: null }) };
    });

    const res = await freezeUserAccount("target@example.com", "suspicious", 24, "admin@paayh.com");
    expect(res.success).toBe(false);
    expect(mockRedis.set).not.toHaveBeenCalled();
    expect(redisStore.has("user:frozen:target@example.com")).toBe(false);
    expect(redisStore.has("revoked_before:target@example.com")).toBe(false);
    expect(redisStore.has("wallet_unlock_revoked_before:target@example.com")).toBe(false);
    expect(mockInvalidateProfile).not.toHaveBeenCalled();
    expect(mockInvalidateAuthStatus).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to persist account security hold in public.users"),
      expect.anything()
    );
    errSpy.mockRestore();
  });

  it("writes Postgres BEFORE Redis on freezeUserAccount and caches remaining TTL in isUserAccountFrozen", async () => {
    const order: string[] = [];
    mockDb.from.mockImplementation((table: string) => {
      if (table === "users") {
        return {
          update: () => ({
            eq: async () => {
              order.push("pg_users_update");
              return { error: null };
            },
          }),
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { suspended_until: new Date(Date.now() + 90_000).toISOString() },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "user_sessions") {
        return {
          update: () => ({
            eq: () => ({
              is: async () => {
                order.push("pg_sessions_revoke");
                return { error: null };
              },
            }),
          }),
        };
      }
      return { insert: async () => ({ error: null }) };
    });
    const origSetImpl = mockRedis.set.getMockImplementation();
    mockRedis.set.mockImplementation(async (key: string, val: string, ...args: any[]) => {
      order.push(`redis_set:${key}`);
      if (args.includes("NX") && redisStore.has(key)) return null;
      redisStore.set(key, String(val));
      redisCallLog.push({ cmd: "set", args: [key, val, ...args] });
      return "OK";
    });

    try {
      const freezeRes = await freezeUserAccount("bad@example.com", "velocity", 6, "admin@paayh.com");
      expect(freezeRes.success).toBe(true);
      expect(order[0]).toBe("pg_users_update");
      expect(order.indexOf("redis_set:user:frozen:bad@example.com")).toBeGreaterThan(0);

      // Clear Redis and verify short suspension caches remaining seconds [1, 3600], NOT fixed 3600
      redisStore.clear();
      redisCallLog.length = 0;
      const check = await isUserAccountFrozen("bad@example.com");
      expect(check.frozen).toBe(true);
      const setCall = redisCallLog.find((c) => c.cmd === "set" && c.args[0] === "user:frozen:bad@example.com");
      expect(setCall).toBeDefined();
      expect(setCall!.args[2]).toBe("EX");
      expect(setCall!.args[3]).toBeGreaterThanOrEqual(1);
      expect(setCall!.args[3]).toBeLessThanOrEqual(120);
    } finally {
      if (origSetImpl) mockRedis.set.mockImplementation(origSetImpl);
    }
  });

  it("caps isUserAccountFrozen cache TTL at 3600s for multi-day suspensions", async () => {
    mockDb.from.mockImplementation((table: string) => {
      if (table === "users") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { suspended_until: new Date(Date.now() + 72 * 3600_000).toISOString() },
                error: null,
              }),
            }),
          }),
        };
      }
      return { insert: async () => ({ error: null }) };
    });

    const check = await isUserAccountFrozen("longban@example.com");
    expect(check.frozen).toBe(true);
    const setCall = redisCallLog.find((c) => c.cmd === "set" && c.args[0] === "user:frozen:longban@example.com");
    expect(setCall!.args[3]).toBe(3600);
  });
});

describe("Step 4 H2.9: discrepancyAuditor BigInt overflow safety, rotation, conservation & extended anomalies", () => {
  it("handles counters exceeding Number.MAX_SAFE_INTEGER (2^53-1) with exact BigInt variance & rotates balanced counters", async () => {
    mockDb.rpc.mockResolvedValue({
      data: { variance_naira: 0, reconciliation_in_progress: false },
      error: null,
    });
    const hugeBalanced = (REDIS_AUDIT_ROTATE_THRESHOLD + BigInt(500)).toString();
    redisStore.set(REDIS_AUDIT_DEBITS_KEY, hugeBalanced);
    redisStore.set(REDIS_AUDIT_CREDITS_KEY, hugeBalanced);

    const healthyRes = await runAutomatedDiscrepancyCheck();
    expect(healthyRes.healthy).toBe(true);
    expect(healthyRes.circuitBreakerTripped).toBe(false);
    // Balanced high counters rotated down by threshold
    expect(redisStore.get(REDIS_AUDIT_DEBITS_KEY)).toBe("500");
    expect(redisStore.get(REDIS_AUDIT_CREDITS_KEY)).toBe("500");

    // Beyond 2^53-1: Number() would round these equal, BigInt catches the exact 100-kobo (₦1.00) variance!
    const base = BigInt("9007199254740992"); // 2^53
    redisStore.set(REDIS_AUDIT_DEBITS_KEY, (base + BigInt(100)).toString());
    redisStore.set(REDIS_AUDIT_CREDITS_KEY, base.toString());

    const tripRes = await runAutomatedDiscrepancyCheck();
    expect(tripRes.healthy).toBe(false);
    expect(tripRes.circuitBreakerTripped).toBe(true);
    expect(tripRes.varianceNaira).toBe(1);
  });

  it("rejects overflowing/invalid amounts in recordLiveTransferDelta and preserves {audit:live} hash tag", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await recordLiveTransferDelta(Number.MAX_SAFE_INTEGER + 10000);
    await recordLiveTransferDelta(NaN);
    await recordLiveTransferDelta(-500);
    expect(mockRedis.multi).not.toHaveBeenCalled();

    await recordLiveTransferDelta(2500);
    expect(redisStore.get("{audit:live}:debits_kobo")).toBe("2500");
    expect(redisStore.get("{audit:live}:credits_kobo")).toBe("2500");
    warnSpy.mockRestore();
  });

  it("checks wallet_conservation_variance_naira, extended_has_anomalies, and logs system_controls.upsert error", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockDb.from.mockImplementation((table: string) => {
      if (table === "system_controls") {
        return { upsert: async () => ({ error: { message: "controls down" } }) };
      }
      if (table === "system_reconciliation_logs") {
        return { insert: async () => ({ error: { message: "recon log down" } }) };
      }
      return { insert: async () => ({ error: null }) };
    });

    // Conservation variance trips circuit breaker and logs DB errors instead of swallowing
    mockDb.rpc.mockResolvedValueOnce({
      data: {
        variance_naira: 0,
        wallet_conservation_variance_naira: 42.5,
        reconciliation_in_progress: false,
      },
      error: null,
    });
    const resCons = await runAutomatedDiscrepancyCheck();
    expect(resCons.circuitBreakerTripped).toBe(true);
    expect(resCons.varianceNaira).toBe(42.5);
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to persist system_controls circuit breaker"),
      expect.anything()
    );
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to persist system_reconciliation_logs"),
      expect.anything()
    );

    // Extended anomaly returns unhealthy without tripping P2P circuit breaker
    redisStore.clear();
    mockDb.rpc.mockResolvedValueOnce({
      data: {
        variance_naira: 0,
        wallet_conservation_variance_naira: 0,
        extended_has_anomalies: true,
        extended_variance_naira: 15,
        extended_alerts: [{ stream: "ad_earnings", variance_naira: 15, message: "mismatch" }],
        reconciliation_in_progress: false,
      },
      error: null,
    });
    const resExt = await runAutomatedDiscrepancyCheck();
    expect(resExt.healthy).toBe(false);
    expect(resExt.circuitBreakerTripped).toBe(false);
    expect(resExt.varianceNaira).toBe(15);
    expect(redisStore.get("system:transfers_paused")).toBeUndefined();
    errSpy.mockRestore();
  });
});

describe("Step 4 H2.7: handleToggleEmergencyPause, handleResolveReconciliationIssue & reconcile-ledger cron", () => {
  it("returns 503 without audit logging when BOTH Redis and system_controls pause writes fail", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    redisStore.set("system:transfers_paused", "false");
    mockRedis.set.mockResolvedValueOnce("ERR");
    mockDb.from.mockImplementation((table: string) => {
      if (table === "system_controls") {
        return { upsert: async () => ({ error: { message: "pg unavailable" } }) };
      }
      return { insert: async () => ({ error: null }) };
    });

    const res = await handleToggleEmergencyPause("admin@paayh.com", makeReq());
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.transfersPaused).toBe(false);
    expect(mockRecordAuditTrail).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("returns 500 on existingPending DB error instead of creating duplicate pending unpause requests", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    redisStore.set("system:transfers_paused", "true");
    mockDb.from.mockImplementation((table: string) => {
      if (table === "pending_admin_requests") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: () => ({
                    maybeSingle: async () => ({ data: null, error: { message: "db timeout" } }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      return { insert: async () => ({ error: null }) };
    });

    const res = await handleToggleEmergencyPause("admin@paayh.com", makeReq());
    expect(res.status).toBe(500);
    expect(mockCreatePending).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("handleResolveReconciliationIssue validates UUID, enforces FLAGGED status, and appends original notes", async () => {
    const badRes = await handleResolveReconciliationIssue("admin@paayh.com", "not-a-uuid", "ok", makeReq());
    expect(badRes.status).toBe(400);

    const logId = "11111111-2222-4333-8444-555555555555";
    let capturedUpdate: any = null;
    let statusFilter: string | null = null;
    mockDb.from.mockImplementation((table: string) => {
      if (table === "system_reconciliation_logs") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: logId, status: "FLAGGED", notes: "Original variance note" },
                error: null,
              }),
            }),
          }),
          update: (payload: any) => {
            capturedUpdate = payload;
            return {
              eq: () => ({
                eq: (col: string, val: string) => {
                  if (col === "status") statusFilter = val;
                  return {
                    select: () => ({
                      maybeSingle: async () => ({ data: { id: logId }, error: null }),
                    }),
                  };
                },
              }),
            };
          },
        };
      }
      return { insert: async () => ({ error: null }) };
    });

    const okRes = await handleResolveReconciliationIssue("admin@paayh.com", logId, "Reconciled manually", makeReq());
    expect(okRes.status).toBe(200);
    expect(statusFilter).toBe("FLAGGED");
    expect(capturedUpdate.notes).toContain("Original variance note");
    expect(capturedUpdate.notes).toContain("Resolved by admin@paayh.com: Reconciled manually");

    // Already resolved => 409
    mockDb.from.mockImplementation((table: string) => {
      if (table === "system_reconciliation_logs") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: logId, status: "RESOLVED", notes: "done" },
                error: null,
              }),
            }),
          }),
        };
      }
      return { insert: async () => ({ error: null }) };
    });
    const conflictRes = await handleResolveReconciliationIssue("admin@paayh.com", logId, "again", makeReq());
    expect(conflictRes.status).toBe(409);
  });

  it("reconcile-ledger cron does NOT log 'activated durably' on DB failure, invalidates metrics cache, and skips bogus HEALTHY log when in_progress masks extended anomalies", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const reconInsert = vi.fn(() => ({
      select: () => ({ single: async () => ({ data: { id: "r1" }, error: null }) }),
    }));
    mockDb.from.mockImplementation((table: string) => {
      if (table === "system_controls") {
        return { upsert: async () => ({ error: { message: "controls write failed" } }) };
      }
      if (table === "admin_audit_logs") {
        return { insert: async () => ({ error: null }) };
      }
      if (table === "system_reconciliation_logs") {
        return { insert: reconInsert };
      }
      return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) };
    });

    // 1. Variance auto-trip with DB upsert failure
    redisStore.set("admin:reconciliation:metrics_cache", '{"stale":true}');
    mockDb.rpc.mockImplementation(async (fn: string) => {
      if (fn === "get_admin_reconciliation_metrics") {
        return {
          data: { total_sent_naira: 500, total_received_naira: 400, variance_naira: 100, reconciliation_in_progress: false },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");
    const tripRes = await POST(
      new NextRequest("https://paayh.com/api/cron/reconcile-ledger", {
        method: "POST",
        headers: { authorization: "Bearer test-cron-secret-step4" },
      })
    );
    expect(tripRes.status).toBe(200);
    expect(redisStore.has("admin:reconciliation:metrics_cache")).toBe(false);
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining("activated durably"));
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("PARTIAL/FAILED activation"));

    // 2. reconciliation_in_progress masking extended anomalies => skip HEALTHY insert
    reconInsert.mockClear();
    mockDb.rpc.mockImplementation(async (fn: string) => {
      if (fn === "get_admin_reconciliation_metrics") {
        return {
          data: {
            total_sent_naira: 100,
            total_received_naira: 100,
            variance_naira: 0,
            reconciliation_in_progress: true,
            extended_has_anomalies: true,
            extended_variance_naira: 25,
            extended_alerts: [{ stream: "double_entry", variance_naira: 25, message: "partial" }],
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });
    const deferredRes = await POST(
      new NextRequest("https://paayh.com/api/cron/reconcile-ledger", {
        method: "POST",
        headers: { authorization: "Bearer test-cron-secret-step4" },
      })
    );
    expect(deferredRes.status).toBe(200);
    expect(reconInsert).not.toHaveBeenCalled();

    logSpy.mockRestore();
    errSpy.mockRestore();
  });
});

describe("Step 4 H2.8: fraudTelemetry lock lifecycle, restore-before-del & safe non-Lua fallback", () => {
  it("acquires/releases owner-token lock and restores only failed entries atomically before DEL on partial failure", async () => {
    const adOk = "aaaaaaaa-1111-4111-8111-111111111111";
    const adFail = "bbbbbbbb-2222-4222-8222-222222222222";
    redisHashes.set(
      "fraud:{intercepted}:buffer:v1",
      new Map([
        [adOk, "4"],
        [adFail, "9"],
      ])
    );

    mockDb.rpc.mockImplementation(async (fn: string, params?: any) => {
      if (fn === "increment_ad_fraud_intercepted_atomic") {
        return params?.p_ad_id === adOk
          ? { data: { success: true }, error: null }
          : { data: { success: false }, error: { message: "transient error" } };
      }
      return { data: null, error: null };
    });

    const flushed = await flushPendingFraudIntercepted();
    expect(flushed).toBe(4);
    // Only failed entry restored; succeeded entry NOT restored
    const buf = redisHashes.get("fraud:{intercepted}:buffer:v1");
    expect(buf?.get(adFail)).toBe("9");
    expect(buf?.get(adOk)).toBeUndefined();
    // Flush lock released cleanly
    expect(redisStore.has("lock:fraud:intercepted:flush:v1")).toBe(false);
  });

  it("skips flush cleanly when another worker holds FRAUD_INTERCEPTED_FLUSH_LOCK_KEY", async () => {
    redisStore.set("lock:fraud:intercepted:flush:v1", "other-worker-token");
    redisHashes.set("fraud:{intercepted}:buffer:v1", new Map([["ad-locked", "5"]]));

    const flushed = await flushPendingFraudIntercepted();
    expect(flushed).toBe(0);
    // Other worker's lock untouched and buffer untouched
    expect(redisStore.get("lock:fraud:intercepted:flush:v1")).toBe("other-worker-token");
    expect(redisHashes.get("fraud:{intercepted}:buffer:v1")?.get("ad-locked")).toBe("5");
  });

  it("non-Lua fallback does NOT delete buffer before DB flush and preserves concurrent increments", async () => {
    const origEval = mockRedis.eval;
    mockRedis.eval = undefined;
    try {
      const adId = "cccccccc-3333-4333-8333-333333333333";
      redisHashes.set("fraud:{intercepted}:buffer:v1", new Map([[adId, "6"]]));

      mockDb.rpc.mockImplementation(async (fn: string) => {
        if (fn === "increment_ad_fraud_intercepted_atomic") {
          // Simulate a concurrent +3 increment landing mid-flush!
          redisHashes.get("fraud:{intercepted}:buffer:v1")?.set(adId, "9");
          return { data: { success: true }, error: null };
        }
        return { data: null, error: null };
      });

      const flushed = await flushPendingFraudIntercepted();
      expect(flushed).toBe(6);
      // Buffer was NOT deleted; only -6 was acked, preserving the concurrent +3!
      expect(mockRedis.del).not.toHaveBeenCalledWith("fraud:{intercepted}:buffer:v1");
      expect(redisHashes.get("fraud:{intercepted}:buffer:v1")?.get(adId)).toBe("3");
      // Lock released via GET+DEL fallback
      expect(redisStore.has("lock:fraud:intercepted:flush:v1")).toBe(false);
    } finally {
      mockRedis.eval = origEval;
    }
  });

  it("non-Lua fallback acks with exact raw field key when hash field contains whitespace", async () => {
    const origEval = mockRedis.eval;
    mockRedis.eval = undefined;
    try {
      const rawField = "  dddddddd-4444-4444-8444-444444444444  ";
      redisHashes.set("fraud:{intercepted}:buffer:v1", new Map([[rawField, "5"]]));
      mockDb.rpc.mockResolvedValueOnce({ data: { success: true }, error: null });

      const flushed = await flushPendingFraudIntercepted();
      expect(flushed).toBe(5);
      expect(mockRedis.hincrby).toHaveBeenCalledWith(
        "fraud:{intercepted}:buffer:v1",
        rawField,
        -5
      );
      expect(redisHashes.get("fraud:{intercepted}:buffer:v1")?.get(rawField)).toBe("0");
    } finally {
      mockRedis.eval = origEval;
    }
  });

  it("recordFraudIntercepted triggers flushPendingFraudIntercepted at hlen >= 100 and skips when lock held", async () => {
    const bigMap = new Map<string, string>();
    for (let i = 0; i < 100; i++) {
      bigMap.set(`ad-${i}`, "1");
    }
    redisHashes.set("fraud:{intercepted}:buffer:v1", bigMap);
    mockDb.rpc.mockResolvedValue({ data: { success: true }, error: null });

    // First call with lock free acquires lock and triggers background flush (with EX 30 NX)
    await recordFraudIntercepted("ad-99", 2);
    await new Promise((r) => setTimeout(r, 30));
    const lockSetCall = redisCallLog.find(
      (c) => c.cmd === "set" && c.args[0] === "lock:fraud:intercepted:flush:v1"
    );
    expect(lockSetCall).toBeDefined();
    expect(lockSetCall!.args.slice(2)).toEqual(["EX", 30, "NX"]);
    expect(mockDb.rpc).toHaveBeenCalledWith("increment_ad_fraud_intercepted_atomic", expect.anything());
    expect(redisStore.has("lock:fraud:intercepted:flush:v1")).toBe(false);

    // Second call with lock held does NOT trigger flush
    mockDb.rpc.mockClear();
    redisStore.set("lock:fraud:intercepted:flush:v1", "busy-owner");
    redisHashes.set("fraud:{intercepted}:buffer:v1", bigMap);
    await recordFraudIntercepted("ad-99", 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(mockDb.rpc).not.toHaveBeenCalled();
  });

  it("skips unnecessary DEL/SREM when LUA_RENAME_FRAUD_BUFFER returns empty array", async () => {
    const flushed = await flushPendingFraudIntercepted();
    expect(flushed).toBe(0);
    expect(mockRedis.del).not.toHaveBeenCalled();
  });
});

describe("Step 4 Deep Review Additions: partial persistence, double-failure honesty & post-freeze throws", () => {
  it("runAutomatedDiscrepancyCheck returns circuitBreakerTripped=false when BOTH Redis and system_controls fail", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    redisStore.set(REDIS_AUDIT_DEBITS_KEY, "1000");
    redisStore.set(REDIS_AUDIT_CREDITS_KEY, "500");
    mockRedis.set.mockResolvedValueOnce("ERR");
    mockDb.from.mockImplementation((table: string) => {
      if (table === "system_controls") {
        return { upsert: async () => ({ error: { message: "pg down" } }) };
      }
      return { insert: async () => ({ error: null }) };
    });

    const res = await runAutomatedDiscrepancyCheck();
    expect(res.healthy).toBe(false);
    expect(res.circuitBreakerTripped).toBe(false);
    expect(res.message).toContain("failed to persist circuit breaker");
    errSpy.mockRestore();
  });

  it("freezeUserAccount still returns success=true when post-freeze audit or notification insert throws", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockDb.from.mockImplementation((table: string) => {
      if (table === "users") {
        return { update: () => ({ eq: async () => ({ error: null }) }) };
      }
      if (table === "admin_audit_logs") {
        return {
          insert: async () => {
            throw new Error("audit network crash");
          },
        };
      }
      if (table === "notifications") {
        return {
          insert: async () => {
            throw new Error("notif network crash");
          },
        };
      }
      return { update: () => ({ eq: () => ({ is: async () => ({ error: null }) }) }) };
    });

    const res = await freezeUserAccount("frozen@example.com", "fraud", 4, "admin@paayh.com");
    expect(res.success).toBe(true);
    expect(redisStore.get("user:frozen:frozen@example.com")).toBe("true");
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("Exception inserting admin_audit_logs"),
      expect.anything()
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Exception inserting security hold notification"),
      expect.anything(),
      expect.anything()
    );
    errSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("handleToggleEmergencyPause reports partial persistence warning for Redis-only and DB-only pause", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    // 1. Redis-only pause (DB fails)
    redisStore.set("system:transfers_paused", "false");
    mockDb.from.mockImplementation((table: string) => {
      if (table === "system_controls") {
        return { upsert: async () => ({ error: { message: "pg down" } }) };
      }
      return { insert: async () => ({ error: null }) };
    });
    const redisOnlyRes = await handleToggleEmergencyPause("admin@paayh.com", makeReq());
    expect(redisOnlyRes.status).toBe(200);
    const redisOnlyBody = await redisOnlyRes.json();
    expect(redisOnlyBody).toMatchObject({
      success: true,
      transfersPaused: true,
      redisPersisted: true,
      dbPersisted: false,
    });
    expect(redisOnlyBody.warning).toContain("Redis only");

    // 2. DB-only pause (Redis returns non-OK)
    redisStore.set("system:transfers_paused", "false");
    mockRedis.set.mockResolvedValueOnce("ERR");
    mockDb.from.mockImplementation(() => ({
      upsert: async () => ({ error: null }),
      insert: async () => ({ error: null }),
    }));
    const dbOnlyRes = await handleToggleEmergencyPause("admin@paayh.com", makeReq());
    expect(dbOnlyRes.status).toBe(200);
    const dbOnlyBody = await dbOnlyRes.json();
    expect(dbOnlyBody).toMatchObject({
      success: true,
      transfersPaused: true,
      redisPersisted: false,
      dbPersisted: true,
    });
    expect(dbOnlyBody.warning).toContain("database only");

    errSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("reconcile-ledger returns transfers_paused=false on double-failure, 503 on non-finite rollup balance, and flags negative rollup balance", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");

    // 1. Both Redis and DB fail during auto-trip => transfers_paused MUST be false
    mockRedis.set.mockImplementation(async (key: string, val: string, ...args: any[]) => {
      if (key === "system:transfers_paused") return "ERR";
      if (args.includes("NX") && redisStore.has(key)) return null;
      redisStore.set(key, String(val));
      return "OK";
    });
    mockDb.from.mockImplementation((table: string) => {
      if (table === "system_controls") {
        return { upsert: async () => ({ error: { message: "pg down" } }) };
      }
      if (table === "system_reconciliation_logs") {
        return { insert: () => ({ select: () => ({ single: async () => ({ data: { id: "l1" }, error: null }) }) }) };
      }
      return { insert: async () => ({ error: null }) };
    });
    mockDb.rpc.mockImplementation(async (fn: string) => {
      if (fn === "get_admin_reconciliation_metrics") {
        return {
          data: { total_sent_naira: 100, total_received_naira: 50, variance_naira: 50, reconciliation_in_progress: false },
          error: null,
        };
      }
      return { data: null, error: null };
    });
    const bothFailRes = await POST(
      new NextRequest("https://paayh.com/api/cron/reconcile-ledger", {
        method: "POST",
        headers: { authorization: "Bearer test-cron-secret-step4" },
      })
    );
    expect(bothFailRes.status).toBe(200);
    const bothFailBody = await bothFailRes.json();
    expect(bothFailBody.transfers_paused).toBe(false);

    // 2. Fallback with non-finite platform_stats_rollup.total_balance => 503
    mockRedis.set.mockImplementation(async (key: string, val: string, ...args: any[]) => {
      if (args.includes("NX") && redisStore.has(key)) return null;
      redisStore.set(key, String(val));
      return "OK";
    });
    mockDb.rpc.mockResolvedValueOnce({ data: null, error: { message: "rpc down" } });
    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                lt: async () => ({ data: [{ sum: 100 }], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === "platform_stats_rollup") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { total_balance: "not-a-number" }, error: null }),
            }),
          }),
        };
      }
      return { insert: async () => ({ error: null }) };
    });
    const badRollupRes = await POST(
      new NextRequest("https://paayh.com/api/cron/reconcile-ledger", {
        method: "POST",
        headers: { authorization: "Bearer test-cron-secret-step4" },
      })
    );
    expect(badRollupRes.status).toBe(503);

    // 3. Fallback with negative platform_stats_rollup.total_balance => FLAGGED conservation variance
    mockDb.rpc.mockResolvedValueOnce({ data: null, error: { message: "rpc down" } });
    mockDb.from.mockImplementation((table: string) => {
      if (table === "payments") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                lt: async () => ({ data: [{ sum: 100 }], error: null }),
              }),
            }),
          }),
        };
      }
      if (table === "platform_stats_rollup") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { total_balance: -25 }, error: null }),
            }),
          }),
        };
      }
      if (table === "system_controls") {
        return { upsert: async () => ({ error: null }) };
      }
      if (table === "system_reconciliation_logs") {
        return { insert: () => ({ select: () => ({ single: async () => ({ data: { id: "l2" }, error: null }) }) }) };
      }
      return { insert: async () => ({ error: null }) };
    });
    const negRollupRes = await POST(
      new NextRequest("https://paayh.com/api/cron/reconcile-ledger", {
        method: "POST",
        headers: { authorization: "Bearer test-cron-secret-step4" },
      })
    );
    expect(negRollupRes.status).toBe(200);
    const negRollupBody = await negRollupRes.json();
    expect(negRollupBody).toMatchObject({
      status: "FLAGGED",
      conservation_variance_naira: 25,
      transfers_paused: true,
    });

    errSpy.mockRestore();
    warnSpy.mockRestore();
  });
});

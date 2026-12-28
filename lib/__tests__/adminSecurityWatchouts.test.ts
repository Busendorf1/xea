import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const {
  verifyAdminMock,
  invalidateAuthStatusMock,
  invalidateProfileMock,
  checkVelocityMock,
  recordAuditMock,
  redisGetMock,
  redisSetMock,
  redisDelMock,
  dbUpdateEqMock,
  dbUpsertMock,
  dbInsertMock,
} = vi.hoisted(() => ({
  verifyAdminMock: vi.fn(),
  invalidateAuthStatusMock: vi.fn(async () => {}),
  invalidateProfileMock: vi.fn(async () => {}),
  checkVelocityMock: vi.fn(async () => ({ allowed: false, reason: "Velocity limit exceeded" })),
  recordAuditMock: vi.fn(async () => {}),
  redisGetMock: vi.fn(async (): Promise<string | null> => null),
  redisSetMock: vi.fn(async () => "OK"),
  redisDelMock: vi.fn(async () => 1),
  dbUpdateEqMock: vi.fn(async () => ({ error: null })),
  dbUpsertMock: vi.fn(async () => ({ error: null })),
  dbInsertMock: vi.fn(async () => ({ error: null })),
}));

vi.mock("@/lib/authHelper", () => ({
  verifyAdminUser: verifyAdminMock,
  invalidateAuthStatusCache: invalidateAuthStatusMock,
}));

vi.mock("@/lib/utils/cache", () => ({
  invalidateCachedProfile: invalidateProfileMock,
  evictAdFromL1FeedCaches: vi.fn(),
  invalidateCachedUserCampaigns: vi.fn(async () => {}),
}));

vi.mock("@/lib/security/adminGuard", () => ({
  checkAdminVelocityLimit: checkVelocityMock,
  recordAdminAuditTrail: recordAuditMock,
  createPendingAdminRequest: vi.fn(async () => ({ id: "req-123" })),
}));

vi.mock("@/lib/redis", () => {
  const conn = {
    get: redisGetMock,
    set: redisSetMock,
    del: redisDelMock,
    hset: vi.fn(async () => 1),
    hdel: vi.fn(async () => 1),
    hgetall: vi.fn(async () => ({})),
    expire: vi.fn(async () => 1),
    incr: vi.fn(async () => 1),
  };
  return {
    default: conn,
    redisConnection: conn,
    isRedisReady: () => true,
    ensureRedisConnected: async () => true,
    scanDeletePattern: vi.fn(async () => {}),
  };
});

vi.mock("@/lib/utils/dbAdmin", () => {
  const makeQuery = () => {
    const q: any = {
      select: () => q,
      update: () => ({ eq: dbUpdateEqMock }),
      upsert: dbUpsertMock,
      insert: dbInsertMock,
      delete: () => q,
      eq: () => q,
      in: () => q,
      order: () => q,
      limit: () => q,
      maybeSingle: async () => ({ data: null, error: null }),
    };
    return q;
  };
  const client = {
    from: () => makeQuery(),
    rpc: vi.fn(async () => ({ data: null, error: null })),
  };
  return {
    default: client,
    supabaseReadOnly: client,
  };
});

import {
  acknowledgeSecuritySignal,
  blockIpAddress,
  getSecuritySignalsSnapshot,
  isIpBlocked,
  listBlockedIps,
  recordSecuritySignal,
  resetInMemorySecurityTelemetryForTests,
  unblockIpAddress,
} from "@/lib/security/securitySignals";
import { checkRateLimit, clearInMemoryRateLimitPrefix } from "@/lib/edgeRateLimit";
import { freezeUserAccount } from "@/lib/security/discrepancyAuditor";
import { handleToggleEmergencyPause } from "@/lib/admin/adminReconciliationActions";
import { POST as securitySignalsPost } from "@/app/api/admin/security-signals/route";

const ROOT = process.cwd();

beforeEach(() => {
  process.env.ADMIN_EMAIL = "admin@paayh.com";
  resetInMemorySecurityTelemetryForTests();
  clearInMemoryRateLimitPrefix("watchout_rl");
  vi.clearAllMocks();
  redisGetMock.mockResolvedValue(null);
  checkVelocityMock.mockResolvedValue({ allowed: false, reason: "Velocity limit exceeded" });
});

describe("Admin security watchout containment & remediation", () => {
  it("blocks and unblocks attacker IPs and refuses loopback addresses", async () => {
    const bad = await blockIpAddress({
      ip: "127.0.0.1",
      reason: "test",
      adminEmail: "admin@paayh.com",
    });
    expect(bad.success).toBe(false);

    const ok = await blockIpAddress({
      ip: "198.51.100.42",
      reason: "Credential stuffing",
      adminEmail: "admin@paayh.com",
      durationHours: 24,
    });
    expect(ok.success).toBe(true);
    expect(ok.persistedToRedis).toBe(true);
    expect(await isIpBlocked("198.51.100.42")).toBe(true);
    // IPv4-mapped IPv6 notation must NOT bypass IP blocks
    expect(await isIpBlocked("::ffff:198.51.100.42")).toBe(true);
    expect((await listBlockedIps()).map((b) => b.ip)).toContain("198.51.100.42");

    // /24 subnet blocks catch rotating botnet IPs while rejecting private ranges
    expect((await blockIpAddress({ ip: "192.168.1.0/24", reason: "bad", adminEmail: "admin@paayh.com" })).success).toBe(false);
    expect((await blockIpAddress({ ip: "203.0.113.0/24", reason: "Botnet", adminEmail: "admin@paayh.com" })).success).toBe(true);
    expect(await isIpBlocked("203.0.113.77")).toBe(true);
    await unblockIpAddress("203.0.113.0/24");

    // edgeRateLimit must immediately block with 403
    const req = new NextRequest("https://paayh.com/api/wallet/transfer", {
      headers: { "x-real-ip": "198.51.100.42" },
    });
    const rl = await checkRateLimit(req, {
      limit: 100,
      windowSeconds: 60,
      identifierPrefix: "watchout_rl",
    });
    expect(rl.allowed).toBe(false);
    expect(rl.response?.status).toBe(403);

    const unblocked = await unblockIpAddress("198.51.100.42");
    expect(unblocked.success).toBe(true);
    expect(await isIpBlocked("198.51.100.42")).toBe(false);
  });

  it("refuses freezing admin accounts and revokes sessions immediately for regular users", async () => {
    const adminRes = await freezeUserAccount("admin@paayh.com", "mistake", 24);
    expect(adminRes.success).toBe(false);
    expect(invalidateAuthStatusMock).not.toHaveBeenCalled();

    const userRes = await freezeUserAccount("attacker@example.com", "Replay exploit", 24, "admin@paayh.com");
    expect(userRes.success).toBe(true);
    expect(redisSetMock).toHaveBeenCalledWith(
      "wallet_unlock_revoked_before:attacker@example.com",
      expect.any(String),
      "EX",
      expect.any(Number)
    );
    expect(redisSetMock).toHaveBeenCalledWith(
      "user:frozen:attacker@example.com",
      "true",
      "EX",
      86400
    );
    expect(redisSetMock).toHaveBeenCalledWith(
      "revoked_before:attacker@example.com",
      expect.any(String),
      "EX",
      86400
    );
    expect(invalidateProfileMock).toHaveBeenCalledWith("attacker@example.com");
    expect(invalidateAuthStatusMock).toHaveBeenCalledWith("attacker@example.com");
  });

  it("allows emergency pause even when admin velocity limit is exhausted", async () => {
    redisGetMock.mockResolvedValue("false"); // currently active
    const req = new NextRequest("https://paayh.com/api/admin/reconciliation", {
      method: "POST",
    });
    const res = await handleToggleEmergencyPause("admin@paayh.com", req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.transfersPaused).toBe(true);
    expect(checkVelocityMock).not.toHaveBeenCalled();
    expect(redisSetMock).toHaveBeenCalledWith("system:transfers_paused", "true");
    expect(dbUpsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        transfers_paused: true,
        withdrawals_paused: true,
      }),
      { onConflict: "id" }
    );
  });

  it("enforces velocity limit when requesting to lift emergency pause", async () => {
    redisGetMock.mockResolvedValue("true"); // currently paused
    const req = new NextRequest("https://paayh.com/api/admin/reconciliation", {
      method: "POST",
    });
    const res = await handleToggleEmergencyPause("admin@paayh.com", req);
    expect(res.status).toBe(429);
    expect(checkVelocityMock).toHaveBeenCalled();
  });

  it("co-signs and lifts emergency pause when a second distinct admin clicks Unpause, while blocking same-admin self-approval", async () => {
    const dbMod = await import("@/lib/utils/dbAdmin");
    const pendingRow = {
      id: "0220961f-1111-4111-8111-111111111111",
      requested_by: "admin1@paayh.com",
      reason: "Incident cleared",
    };
    let executed = false;
    redisGetMock.mockResolvedValue("true");
    checkVelocityMock.mockResolvedValue({ allowed: true, reason: "" });

    const fromSpy = vi.spyOn(dbMod.default, "from").mockImplementation(((table: string) => {
      if (table === "pending_admin_requests") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: () => ({
                    maybeSingle: async () => ({ data: pendingRow, error: null }),
                  }),
                }),
              }),
            }),
          }),
          update: (vals: any) => {
            const filters: Record<string, any> = {};
            const neqFilters: Record<string, any> = {};
            const chain: any = {
              eq: (col: string, val: any) => {
                filters[col] = val;
                return chain;
              },
              neq: (col: string, val: any) => {
                neqFilters[col] = val;
                return chain;
              },
              select: () => ({
                maybeSingle: async () => {
                  if (
                    executed ||
                    vals.status !== "EXECUTED" ||
                    filters.id !== pendingRow.id ||
                    filters.status !== "PENDING" ||
                    filters.action_type !== "unpause_circuit_breaker" ||
                    neqFilters.requested_by === pendingRow.requested_by
                  ) {
                    return { data: null, error: null };
                  }
                  executed = true;
                  return { data: { id: pendingRow.id }, error: null };
                },
              }),
            };
            return chain;
          },
        };
      }
      if (table === "system_controls") {
        return { upsert: dbUpsertMock };
      }
      return {
        select: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
        upsert: dbUpsertMock,
        update: () => ({ eq: dbUpdateEqMock }),
        insert: dbInsertMock,
      };
    }) as any);

    try {
      const req = new NextRequest("https://paayh.com/api/admin/reconciliation", { method: "POST" });

      // Same admin clicking Unpause again => stays pending
      const sameRes = await handleToggleEmergencyPause("admin1@paayh.com", req);
      expect(sameRes.status).toBe(200);
      const sameBody = await sameRes.json();
      expect(sameBody.transfersPaused).toBe(true);
      expect(sameBody.pendingDualAuth).toBe(true);
      expect(sameBody.message).toContain("different admin email");
      expect(executed).toBe(false);

      // Different second admin clicking Unpause => auto co-signs & lifts pause
      const secondRes = await handleToggleEmergencyPause("admin2@paayh.com", req);
      expect(secondRes.status).toBe(200);
      const secondBody = await secondRes.json();
      expect(secondBody.transfersPaused).toBe(false);
      expect(secondBody.approvedDualAuth).toBe(true);
      expect(executed).toBe(true);
      expect(redisSetMock).toHaveBeenCalledWith("system:transfers_paused", "false", "EX", 30);
      expect(dbUpsertMock).toHaveBeenCalledWith(
        expect.objectContaining({
          transfers_paused: false,
          withdrawals_paused: false,
          updated_by: "admin2@paayh.com",
        }),
        { onConflict: "id" }
      );
    } finally {
      fromSpy.mockRestore();
    }
  });

  it("clears rolling 1h counters when acknowledging a security signal", async () => {
    await recordSecuritySignal("wallet_pin_failed", {
      ip: "203.0.113.99",
      detail: "test",
    });
    const before = await getSecuritySignalsSnapshot({ fresh: true });
    const sigBefore = before.signals.find((s) => s.type === "wallet_pin_failed");
    expect(sigBefore?.lastHour).toBeGreaterThan(0);

    expect(await acknowledgeSecuritySignal("wallet_pin_failed")).toBe(true);
    const after = await getSecuritySignalsSnapshot({ fresh: true });
    const sigAfter = after.signals.find((s) => s.type === "wallet_pin_failed");
    expect(sigAfter?.lastHour).toBe(0);
  });

  it("enforces auth, self-IP protection, and admin protection on POST /api/admin/security-signals", async () => {
    verifyAdminMock.mockResolvedValueOnce(null);
    const unauth = await securitySignalsPost(
      new NextRequest("https://paayh.com/api/admin/security-signals", {
        method: "POST",
        body: JSON.stringify({ action: "block_ip", ip: "198.51.100.7" }),
      })
    );
    expect(unauth.status).toBe(403);

    verifyAdminMock.mockResolvedValue({ email: "admin@paayh.com" });
    const selfBlock = await securitySignalsPost(
      new NextRequest("https://paayh.com/api/admin/security-signals", {
        method: "POST",
        headers: { "x-real-ip": "198.51.100.7" },
        body: JSON.stringify({ action: "block_ip", ip: "198.51.100.7" }),
      })
    );
    expect(selfBlock.status).toBe(400);

    const freezeAdmin = await securitySignalsPost(
      new NextRequest("https://paayh.com/api/admin/security-signals", {
        method: "POST",
        body: JSON.stringify({ action: "freeze_account", email: "admin@paayh.com" }),
      })
    );
    expect(freezeAdmin.status).toBe(403);

    const revokeUser = await securitySignalsPost(
      new NextRequest("https://paayh.com/api/admin/security-signals", {
        method: "POST",
        body: JSON.stringify({ action: "revoke_sessions", email: "victim@example.com" }),
      })
    );
    expect(revokeUser.status).toBe(200);
    expect(redisSetMock).toHaveBeenCalledWith(
      "revoked_before:victim@example.com",
      expect.any(String),
      "EX",
      30 * 24 * 3600
    );
    expect(invalidateAuthStatusMock).toHaveBeenCalledWith("victim@example.com");
  });
});

describe("500M+ scale & Redis cleanup static checks", () => {
  it("clears user:frozen: in adminUserBanActions unblock/active/reactivate paths", () => {
    const src = fs.readFileSync(path.join(ROOT, "lib/admin/adminUserBanActions.ts"), "utf8");
    const delMatches = src.match(/redisConnection\.del\(`user:frozen:\$\{emailLower\}`\)/g) || [];
    expect(delMatches.length).toBeGreaterThanOrEqual(3);
  });

  it("uses planned counts and O(1) admin:lists:version invalidation instead of SCAN", () => {
    const reconciliation = fs.readFileSync(
      path.join(ROOT, "app/api/admin/reconciliation/route.ts"),
      "utf8"
    );
    const requests = fs.readFileSync(path.join(ROOT, "app/api/admin/requests/route.ts"), "utf8");
    const reports = fs.readFileSync(path.join(ROOT, "app/api/admin/reports/route.ts"), "utf8");
    const payouts = fs.readFileSync(path.join(ROOT, "app/api/admin/payouts/route.ts"), "utf8");
    const stats = fs.readFileSync(path.join(ROOT, "app/api/admin/stats/route.ts"), "utf8");

    expect(reconciliation).toContain('"planned"');
    expect(requests).toContain('"planned"');
    expect(requests).toContain('redisConnection.incr("admin:lists:version")');
    expect(requests).not.toContain('scanDeletePattern("admin:users:list:*")');
    expect(reports).toContain('redisConnection.incr("admin:lists:version")');
    expect(reports).not.toContain('scanDeletePattern("admin:users:list:*")');
    expect(payouts).toContain('"planned"');
    expect(stats).toContain('get_admin_campaign_aggregates');
    expect(stats).toContain("hasRpcAggregates");
  });

  it("ships idempotent 500M+ indexes and service_role-only aggregate RPC migration", () => {
    const sql = fs.readFileSync(
      path.join(ROOT, "supabase/migrations/20261219235000_admin_security_watchouts_500m_scale.sql"),
      "utf8"
    );
    expect(sql).toContain("idx_users_last_active_at_not_null");
    expect(sql).toContain("idx_reconciliation_logs_created_at_desc");
    expect(sql).toContain("idx_admin_audit_admin_created");
    expect(sql).toContain("idx_payments_withdrawal_status_created");
    expect(sql).toContain("idx_payments_transfers_success_created");
    expect(sql).toContain("get_admin_campaign_aggregates");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.get_admin_campaign_aggregates() FROM PUBLIC, anon, authenticated;");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.get_admin_campaign_aggregates() TO service_role;");
  });
});

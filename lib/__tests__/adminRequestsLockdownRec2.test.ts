import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { AdminRoleTier } from "@/lib/security/adminRbac";

const {
  verifyAdminMock,
  resolveRoleState,
  redisSetMock,
  redisGetMock,
  redisDelMock,
  redisIncrMock,
  redisReadyState,
  rpcMock,
  recordAuditMock,
  invalidateProfileMock,
  invalidateNotifMock,
  dbState,
} = vi.hoisted(() => ({
  verifyAdminMock: vi.fn(),
  resolveRoleState: {
    role: "L4_SUPER_ADMIN" as AdminRoleTier,
    isActive: true,
    email: "approver@paayh.com",
  },
  redisSetMock: vi.fn(async () => "OK"),
  redisGetMock: vi.fn(async (): Promise<string | null> => null),
  redisDelMock: vi.fn(async () => 1),
  redisIncrMock: vi.fn(async () => 1),
  redisReadyState: { ready: true },
  rpcMock: vi.fn(),
  recordAuditMock: vi.fn(async () => {}),
  invalidateProfileMock: vi.fn(async () => {}),
  invalidateNotifMock: vi.fn(async () => {}),
  dbState: {
    pendingRow: null as Record<string, any> | null,
    fetchPendingError: null as any,
    updateEvents: [] as Array<{ table: string; op: string; values: any; eq: Record<string, any>; neq: Record<string, any> }>,
    systemControlsError: null as any,
    systemControlsRollbackError: null as any,
    systemControlsUpsertCount: 0,
    pendingUpdateResult: null as { data: any; error: any } | null,
    revertUpdateError: null as any,
  },
}));

vi.mock("@/lib/authHelper", () => ({
  verifyAdminUser: verifyAdminMock,
  isAdminEmail: vi.fn(() => true),
}));

vi.mock("@/lib/utils/cache", () => ({
  invalidateCachedProfile: invalidateProfileMock,
}));

vi.mock("@/lib/notifications/notificationCache", () => ({
  invalidateUserNotificationCaches: invalidateNotifMock,
}));

vi.mock("@/lib/security/adminGuard", () => ({
  checkAdminVelocityLimit: vi.fn(async () => ({ allowed: true })),
  createPendingAdminRequest: vi.fn(async () => ({ id: "11111111-1111-4111-8111-111111111111" })),
  recordAdminAuditTrail: recordAuditMock,
}));

vi.mock("@/lib/redis", () => {
  const conn = {
    get: redisGetMock,
    set: redisSetMock,
    del: redisDelMock,
    incr: redisIncrMock,
  };
  return {
    default: conn,
    redisConnection: conn,
    isRedisReady: () => redisReadyState.ready,
  };
});

vi.mock("@/lib/utils/dbAdmin", () => {
  const client = {
    rpc: (...args: any[]) => rpcMock(...args),
    from: (table: string) => {
      if (table === "admin_roles") {
        const chain: any = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () => ({
            data: {
              email: resolveRoleState.email,
              role: resolveRoleState.role,
              is_active: resolveRoleState.isActive,
              allowed_ips: [],
              max_single_approval_ngn: 50000,
            },
            error: null,
          }),
        };
        return chain;
      }

      if (table === "pending_admin_requests") {
        return {
          select: () => {
            const chain: any = {
              eq: () => chain,
              maybeSingle: async () => {
                if (dbState.fetchPendingError) {
                  return { data: null, error: dbState.fetchPendingError };
                }
                return { data: dbState.pendingRow, error: null };
              },
            };
            return chain;
          },
          update: (values: any) => {
            const eq: Record<string, any> = {};
            const neq: Record<string, any> = {};
            dbState.updateEvents.push({ table, op: "update", values, eq, neq });

            const evaluateMatch = () => {
              if (values.status === "PENDING") {
                if (dbState.revertUpdateError) {
                  return { data: null, error: dbState.revertUpdateError };
                }
                return { data: { id: eq.id }, error: null };
              }
              if (dbState.pendingUpdateResult) {
                return dbState.pendingUpdateResult;
              }
              const row = dbState.pendingRow;
              if (!row) return { data: null, error: null };
              if (eq.id && String(row.id).toLowerCase() !== String(eq.id).toLowerCase()) {
                return { data: null, error: null };
              }
              if (eq.status && row.status !== eq.status) {
                return { data: null, error: null };
              }
              if (eq.action_type && row.action_type !== eq.action_type) {
                return { data: null, error: null };
              }
              if (
                neq.requested_by !== undefined &&
                String(row.requested_by || "").toLowerCase().trim() === String(neq.requested_by).toLowerCase().trim()
              ) {
                return { data: null, error: null };
              }
              return { data: { id: row.id }, error: null };
            };

            const chain: any = {
              eq: (col: string, val: any) => {
                eq[col] = val;
                return chain;
              },
              neq: (col: string, val: any) => {
                neq[col] = val;
                return chain;
              },
              select: () => ({
                maybeSingle: async () => evaluateMatch(),
              }),
              then: (resolve: any, reject?: any) =>
                Promise.resolve(evaluateMatch()).then(resolve, reject),
            };
            return chain;
          },
        };
      }

      if (table === "system_controls") {
        return {
          upsert: async (values: any) => {
            dbState.systemControlsUpsertCount += 1;
            dbState.updateEvents.push({ table, op: "upsert", values, eq: {}, neq: {} });
            if (values.transfers_paused === false && dbState.systemControlsError) {
              return { error: dbState.systemControlsError };
            }
            if (values.transfers_paused === true && dbState.systemControlsRollbackError) {
              return { error: dbState.systemControlsRollbackError };
            }
            return { error: null };
          },
        };
      }

      return {
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
      };
    },
  };
  return {
    default: client,
    supabaseReadOnly: client,
  };
});

import { POST as requestsPost } from "@/app/api/admin/requests/route";
import { executeDualAuthUnpauseApproval } from "@/lib/admin/adminReconciliationActions";

const VALID_REQ_ID = "11111111-2222-4333-8444-555555555555";
const MIGRATION_PATH = path.join(
  process.cwd(),
  "supabase/migrations/20261226150000_lockdown_approve_admin_request_rec2.sql"
);

function makePostReq(body: Record<string, unknown>) {
  return new NextRequest("https://paayh.com/api/admin/requests", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("Recommendation #2 — approve_admin_request() & unpause_circuit_breaker lockdown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveRoleState.role = "L4_SUPER_ADMIN";
    resolveRoleState.isActive = true;
    resolveRoleState.email = "approver@paayh.com";
    verifyAdminMock.mockImplementation(async () => ({ email: resolveRoleState.email }));
    redisGetMock.mockResolvedValue(null); // force fresh admin_roles lookup each test
    redisSetMock.mockResolvedValue("OK");
    redisReadyState.ready = true;
    rpcMock.mockResolvedValue({ data: { success: true, affected_emails: [] }, error: null });

    dbState.pendingRow = null;
    dbState.fetchPendingError = null;
    dbState.updateEvents = [];
    dbState.systemControlsError = null;
    dbState.systemControlsRollbackError = null;
    dbState.systemControlsUpsertCount = 0;
    dbState.pendingUpdateResult = null;
    dbState.revertUpdateError = null;
  });

  describe("SQL migration 20261226150000_lockdown_approve_admin_request_rec2.sql", () => {
    const sql = fs.readFileSync(MIGRATION_PATH, "utf8");

    it("hardens search_path, timeouts, grants, and maker != checker constraints", () => {
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.approve_admin_request(");
      expect(sql).toContain("SET search_path = pg_catalog, public, pg_temp");
      expect(sql).toContain("SET statement_timeout = '10s'");
      expect(sql).toContain("SET lock_timeout = '2s'");
      expect(sql).toContain("chk_pending_admin_req_maker_ne_approver");
      expect(sql).toContain("chk_pending_admin_req_maker_ne_rejector");
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.approve_admin_request(TEXT, UUID) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.approve_admin_request(TEXT, UUID) TO service_role;"
      );
    });

    it("permanently disables balance_adjustment and removes all direct users.balance mutations", () => {
      expect(sql).toContain("IF v_req.action_type = 'balance_adjustment' THEN");
      expect(sql).toContain("Manual wallet balance adjustments are permanently disabled for security.");
      expect(sql).not.toMatch(/UPDATE\s+public\.users\s+SET\s+balance/i);
    });

    it("verifies active public.admin_roles deterministically, avoids NULL 3-valued logic traps, enforces L4 for unpause_circuit_breaker, and bounds transfer_reversal", () => {
      expect(sql).toContain("FROM public.admin_roles ar");
      expect(sql).toContain("ORDER BY COALESCE(ar.is_active, FALSE) ASC");
      expect(sql).toContain("COALESCE(v_approver_active, FALSE) = FALSE");
      expect(sql).toContain("IF v_req.status IS DISTINCT FROM 'PENDING' THEN");
      expect(sql).toContain("IF v_approver_role IS DISTINCT FROM 'L4_SUPER_ADMIN' THEN");
      expect(sql).toContain("COALESCE(v_approver_role, '') NOT IN ('L3_FINANCE_RISK', 'L4_SUPER_ADMIN')");
      expect(sql).toContain("v_orig_amount > 500000.00 AND v_approver_role IS DISTINCT FROM 'L4_SUPER_ADMIN'");
      expect(sql).toContain("NULLIF(TRIM(approved_by), '') IS NOT NULL");
      expect(sql).toContain("NULLIF(TRIM(rejected_by), '') IS NOT NULL");
      expect(sql).toContain("v_payload_amount_raw !~ '^\\d+(\\.\\d+)?$'");
      expect(sql).toContain("LOWER(TRIM(requested_by)) <> v_admin_clean");
    });

    it("fails closed in lib/redis.ts offlineFallback for system:transfers_paused SET", () => {
      const redisSrc = fs.readFileSync(path.join(process.cwd(), "lib/redis.ts"), "utf8");
      expect(redisSrc).toContain('args[0] === "system:transfers_paused"');
      expect(redisSrc).toContain('return isCriticalSet ? null : "OK";');
    });
  });

  describe("POST /api/admin/requests validation & RBAC", () => {
    it("rejects non-UUID requestId before querying pending_admin_requests", async () => {
      const res = await requestsPost(makePostReq({ action: "approve", requestId: "not-a-uuid" }));
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/valid UUID/i);
      expect(rpcMock).not.toHaveBeenCalled();
    });

    it("rejects invalid action before querying DB", async () => {
      const res = await requestsPost(makePostReq({ action: "delete", requestId: VALID_REQ_ID }));
      expect(res.status).toBe(400);
      expect(rpcMock).not.toHaveBeenCalled();
    });

    it("blocks both approve and reject of balance_adjustment with 403 (even for L4_SUPER_ADMIN)", async () => {
      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "balance_adjustment",
        status: "PENDING",
        requested_by: "maker@paayh.com",
        amount_naira: 100000,
      };

      const approveRes = await requestsPost(makePostReq({ action: "approve", requestId: VALID_REQ_ID }));
      expect(approveRes.status).toBe(403);
      expect((await approveRes.json()).error).toMatch(/permanently disabled/i);
      expect(rpcMock).not.toHaveBeenCalled();

      const rejectRes = await requestsPost(makePostReq({ action: "reject", requestId: VALID_REQ_ID }));
      expect(rejectRes.status).toBe(403);
      expect((await rejectRes.json()).error).toMatch(/permanently disabled/i);
      expect(dbState.updateEvents).toHaveLength(0);
    });

    it("blocks L3_FINANCE_RISK from BOTH approving AND rejecting unpause_circuit_breaker requests", async () => {
      resolveRoleState.role = "L3_FINANCE_RISK";
      resolveRoleState.email = "l3@paayh.com";
      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "unpause_circuit_breaker",
        status: "PENDING",
        requested_by: "l4maker@paayh.com",
        amount_naira: 0,
        reason: "Cleared",
      };

      const approveRes = await requestsPost(makePostReq({ action: "approve", requestId: VALID_REQ_ID }));
      expect(approveRes.status).toBe(403);
      expect((await approveRes.json()).error).toContain("system:emergency_pause");
      expect(dbState.updateEvents).toHaveLength(0);

      const rejectRes = await requestsPost(makePostReq({ action: "reject", requestId: VALID_REQ_ID }));
      expect(rejectRes.status).toBe(403);
      expect((await rejectRes.json()).error).toContain("system:emergency_pause");
      expect(dbState.updateEvents).toHaveLength(0);
    });

    it("allows L4_SUPER_ADMIN to reject another admin's unpause_circuit_breaker request, but blocks self-rejection", async () => {
      resolveRoleState.role = "L4_SUPER_ADMIN";
      resolveRoleState.email = "l4checker@paayh.com";
      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "unpause_circuit_breaker",
        status: "PENDING",
        requested_by: "l4checker@paayh.com",
        amount_naira: 0,
      };

      const selfReject = await requestsPost(makePostReq({ action: "reject", requestId: VALID_REQ_ID }));
      expect(selfReject.status).toBe(403);
      expect((await selfReject.json()).error).toMatch(/Dual authorization violation/i);

      dbState.pendingRow.requested_by = "l4maker@paayh.com";
      const okReject = await requestsPost(
        makePostReq({ action: "reject", requestId: VALID_REQ_ID, rejectionReason: "Still investigating" })
      );
      expect(okReject.status).toBe(200);
      expect(dbState.updateEvents[0].neq.requested_by).toBe("l4checker@paayh.com");
      expect(dbState.updateEvents[0].eq.action_type).toBe("unpause_circuit_breaker");
    });

    it("blocks L3_FINANCE_RISK from approving transfer_reversal above ₦500,000 and allows <= ₦500,000", async () => {
      resolveRoleState.role = "L3_FINANCE_RISK";
      resolveRoleState.email = "l3checker@paayh.com";
      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "transfer_reversal",
        status: "PENDING",
        requested_by: "l3maker@paayh.com",
        target_identifier: "trf_big_1",
        amount_naira: 750000,
      };

      const blockedRes = await requestsPost(makePostReq({ action: "approve", requestId: VALID_REQ_ID }));
      expect(blockedRes.status).toBe(403);
      expect((await blockedRes.json()).error).toContain("payouts:approve_l4");
      expect(rpcMock).not.toHaveBeenCalled();

      dbState.pendingRow.amount_naira = 120000;
      rpcMock.mockResolvedValueOnce({
        data: {
          success: true,
          affected_emails: ["sender@example.com", "recipient@example.com"],
          message: "Transfer reversed",
        },
        error: null,
      });

      const okRes = await requestsPost(makePostReq({ action: "approve", requestId: VALID_REQ_ID }));
      expect(okRes.status).toBe(200);
      expect(rpcMock).toHaveBeenCalledWith("approve_admin_request", {
        p_approving_admin_email: "l3checker@paayh.com",
        p_request_id: VALID_REQ_ID,
      });
    });

    it("returns 400 on unsupported action_type and 404 when request does not exist", async () => {
      dbState.pendingRow = null;
      const missingRes = await requestsPost(makePostReq({ action: "approve", requestId: VALID_REQ_ID }));
      expect(missingRes.status).toBe(404);

      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "arbitrary_mutation",
        status: "PENDING",
        requested_by: "maker@paayh.com",
      };
      const badTypeRes = await requestsPost(makePostReq({ action: "approve", requestId: VALID_REQ_ID }));
      expect(badTypeRes.status).toBe(400);
      expect(rpcMock).not.toHaveBeenCalled();
    });

    it("rejects malformed/mismatched transfer_reversal amount_naira and payload fields, and enforces L4 on payload amount > ₦500k", async () => {
      resolveRoleState.role = "L3_FINANCE_RISK";
      resolveRoleState.email = "l3checker@paayh.com";

      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "transfer_reversal",
        status: "PENDING",
        requested_by: "l3maker@paayh.com",
        target_identifier: "trf_1",
        amount_naira: "not-a-number",
      };
      expect((await requestsPost(makePostReq({ action: "approve", requestId: VALID_REQ_ID }))).status).toBe(400);

      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "transfer_reversal",
        status: "PENDING",
        requested_by: "l3maker@paayh.com",
        target_identifier: "trf_1",
        amount_naira: 100000,
        payload: { reference: "trf_other" },
      };
      expect((await requestsPost(makePostReq({ action: "approve", requestId: VALID_REQ_ID }))).status).toBe(400);

      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "transfer_reversal",
        status: "PENDING",
        requested_by: "l3maker@paayh.com",
        target_identifier: "trf_1",
        amount_naira: 100000,
        payload: { reference: "trf_1", amount_naira: 750000 },
      };
      expect((await requestsPost(makePostReq({ action: "approve", requestId: VALID_REQ_ID }))).status).toBe(400);

      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "transfer_reversal",
        status: "PENDING",
        requested_by: "l3maker@paayh.com",
        target_identifier: "trf_1",
        amount_naira: 0,
        payload: { reference: "trf_1", amount_naira: 750000 },
      };
      const escalatedRes = await requestsPost(makePostReq({ action: "approve", requestId: VALID_REQ_ID }));
      expect(escalatedRes.status).toBe(403);
      expect((await escalatedRes.json()).error).toContain("payouts:approve_l4");
      expect(rpcMock).not.toHaveBeenCalled();
    });

    it("maps RPC and reject Postgres errors accurately without leaking raw DB messages", async () => {
      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "transfer_reversal",
        status: "PENDING",
        requested_by: "maker@paayh.com",
        target_identifier: "trf_1",
        amount_naira: 10000,
      };

      rpcMock.mockResolvedValueOnce({ data: null, error: { code: "23514", message: "secret constraint detail" } });
      const checkRes = await requestsPost(makePostReq({ action: "approve", requestId: VALID_REQ_ID }));
      expect(checkRes.status).toBe(403);
      expect((await checkRes.json()).error).not.toContain("secret constraint detail");

      rpcMock.mockResolvedValueOnce({ data: null, error: { code: "P0001", message: "internal detail" } });
      const conflictRes = await requestsPost(makePostReq({ action: "approve", requestId: VALID_REQ_ID }));
      expect(conflictRes.status).toBe(409);

      rpcMock.mockResolvedValueOnce({ data: null, error: { code: "XX000", message: "db boom" } });
      const serverErrRes = await requestsPost(makePostReq({ action: "approve", requestId: VALID_REQ_ID }));
      expect(serverErrRes.status).toBe(500);
      expect((await serverErrRes.json()).error).not.toContain("db boom");

      dbState.pendingUpdateResult = {
        data: null,
        error: { code: "23514", message: "chk_pending_admin_req_maker_ne_rejector" },
      };
      const rejectCheckRes = await requestsPost(makePostReq({ action: "reject", requestId: VALID_REQ_ID }));
      expect(rejectCheckRes.status).toBe(403);
    });
  });

  describe("executeDualAuthUnpauseApproval", () => {
    const req = new NextRequest("https://paayh.com/api/admin/requests", { method: "POST" });

    it("rejects invalid UUID requestId", async () => {
      const res = await executeDualAuthUnpauseApproval({
        requestId: "bad-id",
        requestedBy: "maker@paayh.com",
        approverEmail: "checker@paayh.com",
        req,
      });
      expect(res.status).toBe(400);
      expect(dbState.updateEvents).toHaveLength(0);
    });

    it("adds .neq('requested_by', approverLower) and .eq('action_type', 'unpause_circuit_breaker') on update", async () => {
      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "unpause_circuit_breaker",
        status: "PENDING",
        requested_by: "maker@paayh.com",
      };

      const res = await executeDualAuthUnpauseApproval({
        requestId: VALID_REQ_ID,
        requestedBy: "maker@paayh.com",
        approverEmail: "  CHECKER@Paayh.com ",
        req,
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.transfersPaused).toBe(false);

      const claimEvent = dbState.updateEvents.find((e) => e.table === "pending_admin_requests");
      expect(claimEvent?.eq.status).toBe("PENDING");
      expect(claimEvent?.eq.action_type).toBe("unpause_circuit_breaker");
      expect(claimEvent?.neq.requested_by).toBe("checker@paayh.com");

      // Durable system_controls MUST be updated BEFORE clearing Redis flag (with short TTL, never permanent)
      const controlsIdx = dbState.updateEvents.findIndex((e) => e.table === "system_controls");
      expect(controlsIdx).toBeGreaterThan(0);
      expect(redisSetMock).toHaveBeenCalledWith("system:transfers_paused", "false", "EX", 30);
    });

    it("reverts request to PENDING and returns 503 with transfersPaused:true when system_controls upsert returns error", async () => {
      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "unpause_circuit_breaker",
        status: "PENDING",
        requested_by: "maker@paayh.com",
      };
      dbState.systemControlsError = { message: "permission denied for table system_controls" };

      const res = await executeDualAuthUnpauseApproval({
        requestId: VALID_REQ_ID,
        requestedBy: "maker@paayh.com",
        approverEmail: "checker@paayh.com",
        req,
      });
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.transfersPaused).toBe(true);
      expect(body.reverted).toBe(true);
      expect(redisSetMock).not.toHaveBeenCalled();

      const revertEvent = dbState.updateEvents.find(
        (e) => e.table === "pending_admin_requests" && e.values.status === "PENDING"
      );
      expect(revertEvent).toBeDefined();
      expect(revertEvent?.values.approved_by).toBeNull();
    });

    it("rolls back system_controls, reverts request to PENDING, and returns 503 when Redis SET fails", async () => {
      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "unpause_circuit_breaker",
        status: "PENDING",
        requested_by: "maker@paayh.com",
      };
      redisSetMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));

      const res = await executeDualAuthUnpauseApproval({
        requestId: VALID_REQ_ID,
        requestedBy: "maker@paayh.com",
        approverEmail: "checker@paayh.com",
        req,
      });
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.transfersPaused).toBe(true);
      expect(body.reverted).toBe(true);
      expect(body.controlsRolledBack).toBe(true);

      const rollbackUpsert = dbState.updateEvents.find(
        (e) => e.table === "system_controls" && e.values.transfers_paused === true
      );
      expect(rollbackUpsert).toBeDefined();
      expect(rollbackUpsert?.values.withdrawals_paused).toBe(true);

      const revertEvent = dbState.updateEvents.find(
        (e) => e.table === "pending_admin_requests" && e.values.status === "PENDING"
      );
      expect(revertEvent).toBeDefined();
      expect(revertEvent?.values.approved_by).toBeNull();
      expect(recordAuditMock).not.toHaveBeenCalled();
    });

    it("maps DB check constraint 23514 on claim update to 403", async () => {
      dbState.pendingUpdateResult = {
        data: null,
        error: { code: "23514", message: "violates check constraint chk_pending_admin_req_maker_ne_approver" },
      };

      const res = await executeDualAuthUnpauseApproval({
        requestId: VALID_REQ_ID,
        requestedBy: "maker@paayh.com",
        approverEmail: "checker@paayh.com",
        req,
      });
      expect(res.status).toBe(403);
      expect(dbState.systemControlsUpsertCount).toBe(0);
      expect(redisSetMock).not.toHaveBeenCalled();
    });

    it("fails closed, rolls back system_controls, and reverts request when Redis is not ready before SET", async () => {
      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "unpause_circuit_breaker",
        status: "PENDING",
        requested_by: "maker@paayh.com",
      };
      redisReadyState.ready = false;

      const res = await executeDualAuthUnpauseApproval({
        requestId: VALID_REQ_ID,
        requestedBy: "maker@paayh.com",
        approverEmail: "checker@paayh.com",
        req,
      });
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.transfersPaused).toBe(true);
      expect(body.reverted).toBe(true);
      expect(body.controlsRolledBack).toBe(true);
      expect(redisSetMock).not.toHaveBeenCalled();
      expect(recordAuditMock).not.toHaveBeenCalled();
    });

    it("fails closed when Redis SET returns undefined, null, or disconnects mid-flight", async () => {
      dbState.pendingRow = {
        id: VALID_REQ_ID,
        action_type: "unpause_circuit_breaker",
        status: "PENDING",
        requested_by: "maker@paayh.com",
      };

      // Case 1: undefined return value
      redisSetMock.mockResolvedValueOnce(undefined as any);
      const resUndef = await executeDualAuthUnpauseApproval({
        requestId: VALID_REQ_ID,
        requestedBy: "maker@paayh.com",
        approverEmail: "checker@paayh.com",
        req,
      });
      expect(resUndef.status).toBe(503);
      expect((await resUndef.json()).transfersPaused).toBe(true);

      // Case 2: null return value (e.g., offline/timeout fallback from lib/redis.ts)
      redisSetMock.mockResolvedValueOnce(null as any);
      const resNull = await executeDualAuthUnpauseApproval({
        requestId: VALID_REQ_ID,
        requestedBy: "maker@paayh.com",
        approverEmail: "checker@paayh.com",
        req,
      });
      expect(resNull.status).toBe(503);
      expect((await resNull.json()).transfersPaused).toBe(true);

      // Case 3: mid-flight disconnect / quota cooldown after SET returns "OK"
      redisSetMock.mockImplementationOnce(async () => {
        redisReadyState.ready = false;
        return "OK";
      });
      const resMid = await executeDualAuthUnpauseApproval({
        requestId: VALID_REQ_ID,
        requestedBy: "maker@paayh.com",
        approverEmail: "checker@paayh.com",
        req,
      });
      expect(resMid.status).toBe(503);
      expect((await resMid.json()).transfersPaused).toBe(true);
      expect(recordAuditMock).not.toHaveBeenCalled();
    });
  });
});

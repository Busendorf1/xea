import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const {
  mockDbLog,
  mockRpc,
  mockRedis,
  mockInvalidateAuthStatus,
  mockInvalidateProfile,
  mockRecordAdminAuditTrail,
  mockFreezeUserAccount,
  mockVerifyAdminIdentity,
  mockDbHandlersRef,
  mockSupabase,
} = vi.hoisted(() => {
  const dbLog: Array<{ table: string; op: string; data?: any }> = [];
  const handlersRef: { current: Record<string, (op: string, payload?: any) => any> } = {
    current: {},
  };
  const rpc = vi.fn();

  function resolveDb(table: string, op: string, payload?: any) {
    if (op === "select") dbLog.push({ table, op: "select" });
    const handler = handlersRef.current[table];
    if (handler) return handler(op, payload);
    return { data: null, error: null };
  }

  function makeChain(table: string) {
    const chain: any = {
      _op: "select",
      _payload: undefined,
      select: vi.fn(() => chain),
      insert: vi.fn((data: any) => {
        chain._op = "insert";
        chain._payload = data;
        dbLog.push({ table, op: "insert", data });
        return chain;
      }),
      update: vi.fn((data: any) => {
        chain._op = "update";
        chain._payload = data;
        dbLog.push({ table, op: "update", data });
        return chain;
      }),
      upsert: vi.fn((data: any) => {
        chain._op = "upsert";
        chain._payload = data;
        dbLog.push({ table, op: "upsert", data });
        return chain;
      }),
      delete: vi.fn(() => {
        chain._op = "delete";
        dbLog.push({ table, op: "delete" });
        return chain;
      }),
      eq: vi.fn(() => chain),
      in: vi.fn(() => chain),
      not: vi.fn(() => chain),
      is: vi.fn(() => chain),
      order: vi.fn(() => chain),
      limit: vi.fn(() => chain),
      maybeSingle: vi.fn(() => Promise.resolve(resolveDb(table, chain._op, chain._payload))),
      single: vi.fn(() => Promise.resolve(resolveDb(table, chain._op, chain._payload))),
      then: (resolve: any, reject?: any) =>
        Promise.resolve(resolveDb(table, chain._op, chain._payload)).then(resolve, reject),
    };
    return chain;
  }

  const supabase = {
    from: vi.fn((table: string) => makeChain(table)),
    rpc: (...args: any[]) => rpc(...args),
  };

  return {
    mockDbLog: dbLog,
    mockRpc: rpc,
    mockRedis: {
      get: vi.fn(async (): Promise<string | null> => null),
      set: vi.fn(async () => "OK"),
      del: vi.fn(async () => 1),
      incr: vi.fn(async () => 1),
    },
    mockInvalidateAuthStatus: vi.fn(async () => {}),
    mockInvalidateProfile: vi.fn(async () => {}),
    mockRecordAdminAuditTrail: vi.fn(async () => ({ ok: true })),
    mockFreezeUserAccount: vi.fn(async () => ({ success: true, message: "Account frozen." })),
    mockVerifyAdminIdentity: vi.fn(async () => ({ email: "owner@paayh.com" })),
    mockDbHandlersRef: handlersRef,
    mockSupabase: supabase,
  };
});

let mockDbHandlers: Record<string, (op: string, payload?: any) => any> = {};
mockDbHandlersRef.current = mockDbHandlers;

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: mockSupabase,
  supabaseReadOnly: mockSupabase,
}));

vi.mock("@/lib/redis", () => ({
  default: mockRedis,
  redisConnection: mockRedis,
  isRedisReady: () => true,
  scanDeletePattern: vi.fn(async () => {}),
}));

vi.mock("@/lib/utils/cache", () => ({
  invalidateCachedProfile: mockInvalidateProfile,
  evictAdFromL1FeedCaches: vi.fn(),
  invalidateCachedUserCampaigns: vi.fn(async () => {}),
}));

vi.mock("@/lib/authHelper", () => ({
  invalidateAuthStatusCache: mockInvalidateAuthStatus,
  verifyAdminIdentity: mockVerifyAdminIdentity,
  verifyAdminUser: mockVerifyAdminIdentity,
}));

vi.mock("@/lib/security/adminGuard", () => ({
  checkAdminVelocityLimit: vi.fn(async () => ({ allowed: true })),
  createPendingAdminRequest: vi.fn(async () => ({ id: "req-1" })),
  recordAdminAuditTrail: mockRecordAdminAuditTrail,
}));

vi.mock("@/lib/security/discrepancyAuditor", () => ({
  freezeUserAccount: mockFreezeUserAccount,
}));

import {
  handleSuspendUser,
  handleBlockUser,
  handleUnblockUser,
  handleAdAccountAction,
  handleDeactivateAccount,
} from "@/lib/admin/adminUserBanActions";
import { handleResolveForfeiture } from "@/lib/admin/adminReconciliationActions";
import { POST as securitySignalsPost } from "@/app/api/admin/security-signals/route";

const MIGRATION_PATH = path.join(
  process.cwd(),
  "supabase/migrations/20261226170000_atomic_perm_ban_forfeiture_rec4.sql"
);

beforeEach(() => {
  process.env.ADMIN_EMAIL = "owner@paayh.com";
  mockDbLog.length = 0;
  mockDbHandlers = {};
  mockDbHandlersRef.current = mockDbHandlers;
  vi.clearAllMocks();
  mockRedis.get.mockResolvedValue(null);
  mockVerifyAdminIdentity.mockResolvedValue({ email: "owner@paayh.com" });
});

describe("Rec #4 SQL migration invariants", () => {
  const sql = fs.readFileSync(MIGRATION_PATH, "utf8");

  it("hardens perm_ban_user_atomic and resolve_forfeited_balance with SECURITY DEFINER, search_path, timeouts, and service_role-only grants", () => {
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.perm_ban_user_atomic\(/i);
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.resolve_forfeited_balance\(/i);

    const searchPaths = sql.match(/SET search_path = pg_catalog, public, pg_temp/g) || [];
    expect(searchPaths.length).toBe(2);

    const stmtTimeouts = sql.match(/SET statement_timeout = '15s'/g) || [];
    expect(stmtTimeouts.length).toBe(2);

    const lockTimeouts = sql.match(/SET lock_timeout = '3s'/g) || [];
    expect(lockTimeouts.length).toBe(2);

    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.perm_ban_user_atomic(TEXT, UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.perm_ban_user_atomic(TEXT, UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT) TO service_role;"
    );
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.resolve_forfeited_balance(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.resolve_forfeited_balance(TEXT, UUID, TEXT) TO service_role;"
    );
  });

  it("enforces FOR UPDATE locking, admin_roles protection, idempotency, balanced double-entry ledger legs, and zero FLAGGED recon log pollution", () => {
    expect(sql).toContain("FROM public.users\n    WHERE id = p_user_id\n    FOR UPDATE;");
    expect(sql).toContain("FROM public.forfeited_balances\n    WHERE id = p_forfeiture_id\n    FOR UPDATE;");
    expect(sql).toContain("FROM public.platform_treasury\n    WHERE id = 'primary'\n    FOR UPDATE;");
    expect(sql).toContain("FROM public.admin_roles");
    expect(sql).toContain("is_active = TRUE");
    expect(sql).toContain("IF v_prev_status = 'perm_banned' THEN");
    expect(sql).toContain("INSERT INTO public.wallet_atomic_ops");
    expect(sql).toContain("ON CONFLICT (op_reference, op_type) DO NOTHING");
    expect(sql).toContain("'deduct'");
    expect(sql).toContain("'transfer'");
    expect(sql).toContain("INSERT INTO public.payments");
    expect(sql).toContain("'perm_ban_forfeiture'");
    expect(sql).toContain("'forfeited_balance_resolution'");

    // Both RPCs must use write_double_entry_ledger_pair and NEVER single-sided ledger_entries inserts
    const doubleEntryCalls = sql.match(/PERFORM public\.write_double_entry_ledger_pair\(/g) || [];
    expect(doubleEntryCalls.length).toBe(2);
    const activeSql = sql
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    expect(activeSql).not.toMatch(/INSERT INTO public\.ledger_entries/i);

    // Must never write fake FLAGGED rows into system_reconciliation_logs
    expect(activeSql).not.toMatch(/INSERT INTO public\.system_reconciliation_logs/i);
    expect(activeSql).not.toMatch(/WHEN OTHERS THEN/i);

    // Must prevent double-debiting users on resolve_forfeited_balance for atomically escrowed rows
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS ledger_reference TEXT");
    expect(sql).toContain("v_ledger_sender := 'platform@paayh.com';");
    expect(sql).toContain("v_ledger_stage := 'treasury_absorbed';");
    expect(sql).toContain("v_ledger_stage := 'legacy_resolution_and_absorption';");

    // Collision-free idempotency key hashing & fail-closed conflict (never lie status='perm_banned')
    expect(sql).toContain("pg_catalog.sha256");
    expect(sql).toContain("'code', 'IDEMPOTENCY_CONFLICT'");
    expect(sql).not.toContain("'already_processed', true");
    expect(sql).toContain("FM9999999999990.00");
    expect(sql).not.toContain("FM9999999990.00");
  });
});

describe("adminUserBanActions — atomic perm-ban, idempotency, admin_roles protection, unblock & audit req", () => {
  it("handleBlockUser(permanent) invokes perm_ban_user_atomic, skips FLAGGED logs, and records request IP/UA in admin_audit_logs", async () => {
    mockDbHandlers["users"] = () => ({
      data: {
        id: "user-1",
        email: "spammer@example.com",
        username: "spammer",
        balance: 5000,
        suspended_until: null,
        ad_account_status: "active",
        ad_ban_reason: null,
      },
      error: null,
    });
    mockRpc.mockResolvedValueOnce({
      data: {
        success: true,
        already_perm_banned: false,
        email: "spammer@example.com",
        status: "perm_banned",
        previous_status: "active",
        previous_balance: 5000,
        forfeited: true,
        forfeited_amount: 5000,
        forfeiture_id: "f-100",
        reference: "PERM-BAN-FORFEIT-user1-xyz",
      },
      error: null,
    });

    const req = new NextRequest("https://paayh.com/api/admin/users", {
      method: "POST",
      headers: {
        "x-real-ip": "203.0.113.42",
        "user-agent": "AdminAuditTestBrowser/1.0",
      },
    });

    const res = await handleBlockUser(
      "owner@paayh.com",
      "user-1",
      { mode: "permanent", reason: "Severe fraud" },
      req
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("perm_banned");
    expect(body.forfeited).toBe(true);
    expect(body.forfeitedAmount).toBe(5000);
    expect(body.forfeitureId).toBe("f-100");
    expect(body.reference).toBe("PERM-BAN-FORFEIT-user1-xyz");

    expect(mockRpc).toHaveBeenCalledWith(
      "perm_ban_user_atomic",
      expect.objectContaining({
        p_admin_email: "owner@paayh.com",
        p_user_id: "user-1",
        p_reason: "Severe fraud",
      })
    );

    // Zero non-atomic balance update, zero forfeited_balances insert from TS, zero FLAGGED recon log
    expect(mockDbLog.some((e) => e.table === "users" && e.op === "update")).toBe(false);
    expect(mockDbLog.some((e) => e.table === "forfeited_balances" && e.op === "insert")).toBe(false);
    expect(mockDbLog.some((e) => e.table === "system_reconciliation_logs")).toBe(false);

    // Audit row includes trusted IP & user-agent from req
    const auditInsert = mockDbLog.find((e) => e.table === "admin_audit_logs" && e.op === "insert");
    expect(auditInsert).toBeDefined();
    const auditRow = auditInsert!.data[0];
    expect(auditRow.action).toBe("permanent_block_user");
    expect(auditRow.new_state.forfeited_amount).toBe(5000);
    expect(auditRow.new_state._security_context.ip).toBe("203.0.113.42");
    expect(auditRow.new_state._security_context.user_agent).toBe("AdminAuditTestBrowser/1.0");
  });

  it("handles repeat permanent ban idempotently without double-forfeiture", async () => {
    mockDbHandlers["users"] = () => ({
      data: {
        id: "user-2",
        email: "alreadybanned@example.com",
        username: "ab",
        balance: 0,
        ad_account_status: "perm_banned",
      },
      error: null,
    });
    mockRpc.mockResolvedValueOnce({
      data: {
        success: true,
        already_perm_banned: true,
        forfeited: false,
        forfeited_amount: 0,
        forfeiture_id: null,
        reference: null,
        status: "perm_banned",
      },
      error: null,
    });

    const res = await handleAdAccountAction("owner@paayh.com", "user-2", {
      adStatus: "perm_banned",
      banReason: "Duplicate retry",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.alreadyPermBanned).toBe(true);
    expect(body.forfeited).toBe(false);
    expect(body.forfeitedAmount).toBe(0);
    expect(mockDbLog.some((e) => e.table === "users" && e.op === "update")).toBe(false);
  });

  it("fails closed with HTTP 503 when perm_ban_user_atomic RPC is unavailable (no non-atomic fallback)", async () => {
    mockDbHandlers["users"] = () => ({
      data: {
        id: "user-3",
        email: "victim@example.com",
        username: "victim",
        balance: 9999,
        ad_account_status: "active",
      },
      error: null,
    });
    mockRpc.mockResolvedValueOnce({
      data: null,
      error: { message: "function public.perm_ban_user_atomic does not exist" },
    });

    const res = await handleSuspendUser("owner@paayh.com", "user-3", {
      permanent: true,
      reason: "Test outage",
    });

    expect(res.status).toBe(503);
    expect(mockDbLog.some((e) => e.table === "users" && e.op === "update")).toBe(false);
    expect(mockDbLog.some((e) => e.table === "forfeited_balances" && e.op === "insert")).toBe(false);
    expect(mockDbLog.some((e) => e.table === "system_reconciliation_logs")).toBe(false);
  });

  it("maps perm_ban_user_atomic domain error codes accurately", async () => {
    mockDbHandlers["users"] = () => ({
      data: { id: "user-4", email: "x@example.com", ad_account_status: "active", balance: 100 },
      error: null,
    });

    mockRpc.mockResolvedValueOnce({ data: { success: false, code: "ADMIN_PROTECTED", error: "protected" }, error: null });
    expect((await handleSuspendUser("owner@paayh.com", "user-4", { permanent: true })).status).toBe(403);

    mockRpc.mockResolvedValueOnce({ data: { success: false, code: "LOCK_TIMEOUT", error: "busy" }, error: null });
    expect((await handleAdAccountAction("owner@paayh.com", "user-4", { adStatus: "perm_banned" })).status).toBe(409);

    mockRpc.mockResolvedValueOnce({ data: { success: false, code: "USER_NOT_FOUND", error: "missing" }, error: null });
    expect((await handleAdAccountAction("owner@paayh.com", "user-4", { adStatus: "perm_banned" })).status).toBe(404);

    mockRpc.mockResolvedValueOnce({
      data: { success: false, code: "IDEMPOTENCY_CONFLICT", error: "reused key" },
      error: null,
    });
    expect(
      (
        await handleBlockUser("owner@paayh.com", "user-4", {
          mode: "permanent",
          reason: "Re-ban",
          idempotencyKey: "ban-key-1",
        })
      ).status
    ).toBe(409);
    expect(mockRpc).toHaveBeenLastCalledWith(
      "perm_ban_user_atomic",
      expect.objectContaining({ p_idempotency_key: "ban-key-1" })
    );
  });

  it("refuses silently downgrading or reactivating a perm_banned user via temp-block/deactivated actions", async () => {
    mockDbHandlers["users"] = () => ({
      data: { id: "perm-lock-1", email: "locked@example.com", ad_account_status: "perm_banned" },
      error: null,
    });

    expect(
      (await handleBlockUser("owner@paayh.com", "perm-lock-1", { mode: "temporary", durationHours: 4 })).status
    ).toBe(409);
    expect(
      (await handleAdAccountAction("owner@paayh.com", "perm-lock-1", { adStatus: "temp_banned", banDays: 3 })).status
    ).toBe(409);
    expect(
      (await handleAdAccountAction("owner@paayh.com", "perm-lock-1", { adStatus: "deactivated" })).status
    ).toBe(409);
    expect(
      (await handleDeactivateAccount("owner@paayh.com", "perm-lock-1", { deactivated: false })).status
    ).toBe(409);
    expect(mockDbLog.some((e) => e.table === "users" && e.op === "update")).toBe(false);
  });

  it("protects active public.admin_roles accounts (even when absent from ADMIN_EMAIL) and fails closed on DB errors", async () => {
    mockDbHandlers["users"] = () => ({
      data: { id: "rbac-1", email: "l2officer@paayh.com", ad_account_status: "active", balance: 500 },
      error: null,
    });
    mockDbHandlers["admin_roles"] = () => ({
      data: { is_active: true },
      error: null,
    });

    expect((await handleSuspendUser("owner@paayh.com", "rbac-1", { permanent: true })).status).toBe(403);
    expect((await handleAdAccountAction("owner@paayh.com", "rbac-1", { adStatus: "perm_banned" })).status).toBe(403);
    expect((await handleDeactivateAccount("owner@paayh.com", "rbac-1", { deactivated: true })).status).toBe(403);
    expect(mockRpc).not.toHaveBeenCalled();

    // Unexpected DB error on admin_roles lookup must fail closed (403)
    mockDbHandlers["admin_roles"] = () => ({
      data: null,
      error: { code: "08006", message: "connection failure" },
    });
    expect((await handleSuspendUser("owner@paayh.com", "rbac-1", { permanent: true })).status).toBe(403);

    // Inactive admin_roles row is NOT protected
    mockDbHandlers["admin_roles"] = () => ({
      data: { is_active: false },
      error: null,
    });
    expect((await handleDeactivateAccount("owner@paayh.com", "rbac-1", { deactivated: true })).status).toBe(200);
  });

  it("preserves forfeited_balances and warns explicitly when unblocking a previously perm_banned user", async () => {
    mockDbHandlers["users"] = () => ({
      data: {
        id: "u-unblock-1",
        email: "formerban@example.com",
        username: "formerban",
        balance: 0,
        ad_account_status: "perm_banned",
        suspended_until: "2099-12-31T23:59:59.000Z",
      },
      error: null,
    });
    mockDbHandlers["forfeited_balances"] = (op) => {
      if (op === "select") {
        return {
          data: [
            { id: "f-res-1", amount: 3500, status: "RESOLVED" },
            { id: "f-pend-1", amount: 1200, status: "PENDING" },
          ],
          error: null,
        };
      }
      return { data: null, error: null };
    };

    const req = new NextRequest("https://paayh.com/api/admin/users", {
      method: "POST",
      headers: { "x-real-ip": "198.51.100.12", "user-agent": "UnblockTest/1.0" },
    });
    const res = await handleUnblockUser("owner@paayh.com", "u-unblock-1", { reason: "Appeal approved" }, req);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("active");
    expect(body.forfeitureStatus).toBe("RESOLVED");
    expect(body.balanceRestored).toBe(false);
    expect(body.forfeitedResolvedAmount).toBe(3500);
    expect(body.forfeitedPendingAmount).toBe(1200);
    expect(String(body.warning)).toContain("NOT automatically restored");
    expect(String(body.warning)).toContain("RESOLVED");

    // forfeited_balances must NEVER be mutated or deleted during unblock
    expect(mockDbLog.some((e) => e.table === "forfeited_balances" && e.op !== "select")).toBe(false);

    // Balance must NEVER be restored in users update, and ad_ban_until MUST be cleared
    const userUpd = mockDbLog.find((e) => e.table === "users" && e.op === "update");
    expect(userUpd?.data?.balance).toBeUndefined();
    expect(userUpd?.data?.ad_ban_until).toBeNull();

    // Audit records forfeiture state + IP/UA
    const auditRow = mockDbLog.find((e) => e.table === "admin_audit_logs" && e.op === "insert")?.data?.[0];
    expect(auditRow.new_state.forfeiture_status).toBe("RESOLVED");
    expect(auditRow.new_state.forfeited_balance_restored).toBe(false);
    expect(auditRow.new_state._security_context.ip).toBe("198.51.100.12");

    // Same contract for handleAdAccountAction(active) on a previously perm_banned user with PENDING forfeiture
    mockDbLog.length = 0;
    mockDbHandlers["forfeited_balances"] = (op) => {
      if (op === "select") {
        return { data: [{ id: "f-pend-2", amount: 750, status: "PENDING" }], error: null };
      }
      return { data: null, error: null };
    };

    const res2 = await handleAdAccountAction("owner@paayh.com", "u-unblock-1", { adStatus: "active" }, req);
    expect(res2.status).toBe(200);
    const body2 = await res2.json();
    expect(body2.forfeitureStatus).toBe("PENDING");
    expect(body2.balanceRestored).toBe(false);
    expect(body2.forfeitedPendingAmount).toBe(750);
    expect(String(body2.warning)).toContain("PENDING");
    expect(mockDbLog.some((e) => e.table === "forfeited_balances" && e.op !== "select")).toBe(false);
  });

  it("warns with forfeitureStatus=UNKNOWN if forfeited_balances lookup fails during unblock of perm_banned user", async () => {
    mockDbHandlers["users"] = () => ({
      data: { id: "u-unblock-err", email: "err@example.com", ad_account_status: "perm_banned" },
      error: null,
    });
    mockDbHandlers["forfeited_balances"] = () => ({
      data: null,
      error: { message: "timeout" },
    });

    const res = await handleUnblockUser("owner@paayh.com", "u-unblock-err", {});
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.forfeitureStatus).toBe("UNKNOWN");
    expect(body.balanceRestored).toBe(false);
    expect(String(body.warning)).toContain("could not be verified");
  });
});

describe("handleResolveForfeiture — zero single-sided fallback", () => {
  const req = new NextRequest("https://paayh.com/api/admin/reconciliation", { method: "POST" });
  const VALID_ID = "11111111-2222-3333-4444-555555555555";

  it("fails closed with HTTP 503 when resolve_forfeited_balance RPC is missing (no single-sided credit fallback)", async () => {
    mockRpc.mockResolvedValueOnce({
      data: null,
      error: { message: "function public.resolve_forfeited_balance does not exist" },
    });

    const res = await handleResolveForfeiture("owner@paayh.com", VALID_ID, "Test", req);
    expect(res.status).toBe(503);

    // Zero writes to forfeited_balances, platform_treasury, payments, or ledger_entries
    expect(mockDbLog.some((e) => e.table === "forfeited_balances")).toBe(false);
    expect(mockDbLog.some((e) => e.table === "platform_treasury")).toBe(false);
    expect(mockDbLog.some((e) => e.table === "payments")).toBe(false);
    expect(mockDbLog.some((e) => e.table === "ledger_entries")).toBe(false);
  });

  it("returns atomic RPC success, logs audit trail, and maps NOT_FOUND/ALREADY_RESOLVED/LOCK_TIMEOUT", async () => {
    mockRpc.mockResolvedValueOnce({
      data: {
        success: true,
        forfeiture_id: VALID_ID,
        amount: 2500,
        platform_balance: 7500,
        reference: `FORFEIT-RES-${VALID_ID}`,
        ledger_stage: "treasury_absorbed",
      },
      error: null,
    });

    const ok = await handleResolveForfeiture("owner@paayh.com", VALID_ID, "Approved", req);
    expect(ok.status).toBe(200);
    expect((await ok.json()).ledger_stage).toBe("treasury_absorbed");
    expect(mockRecordAdminAuditTrail).toHaveBeenCalledTimes(1);

    mockRpc.mockResolvedValueOnce({ data: { success: false, code: "NOT_FOUND", error: "missing" }, error: null });
    expect((await handleResolveForfeiture("owner@paayh.com", VALID_ID, "", req)).status).toBe(404);

    mockRpc.mockResolvedValueOnce({ data: { success: false, code: "ALREADY_RESOLVED", error: "done" }, error: null });
    expect((await handleResolveForfeiture("owner@paayh.com", VALID_ID, "", req)).status).toBe(409);

    mockRpc.mockResolvedValueOnce({ data: { success: false, code: "LOCK_TIMEOUT", error: "busy" }, error: null });
    expect((await handleResolveForfeiture("owner@paayh.com", VALID_ID, "", req)).status).toBe(409);

    expect((await handleResolveForfeiture("owner@paayh.com", "bad-id", "", req)).status).toBe(400);
    expect((await handleResolveForfeiture("owner@paayh.com", "12345678", "", req)).status).toBe(400);
    expect((await handleResolveForfeiture("owner@paayh.com", "--------", "", req)).status).toBe(400);
  });

  it("freezeUserAccount protects active public.admin_roles accounts even outside the route handler", async () => {
    const actualMod = await vi.importActual<typeof import("@/lib/security/discrepancyAuditor")>(
      "@/lib/security/discrepancyAuditor"
    );
    mockDbHandlers["admin_roles"] = () => ({
      data: { is_active: true },
      error: null,
    });
    const res = await actualMod.freezeUserAccount("rbac-admin@paayh.com", "auto trigger", 24);
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/administrator/i);
    expect(mockDbLog.some((e) => e.table === "users" && e.op === "update")).toBe(false);
  });

  it("useAdminUserManagementActions surfaces resData.warning when unblocking a forfeited account", () => {
    const uiPath = path.join(
      process.cwd(),
      "components/AdminDashboardClient/actions/useAdminUserManagementActions.ts"
    );
    const uiSrc = fs.readFileSync(uiPath, "utf8");
    expect(uiSrc).toContain("resData?.warning");
    expect(uiSrc).toContain("Forfeiture Preserved");
  });
});

describe("POST /api/admin/security-signals — admin_roles protection", () => {
  it("protects active public.admin_roles accounts from freeze_account and revoke_sessions even if absent from ADMIN_EMAIL", async () => {
    mockDbHandlers["admin_roles"] = () => ({
      data: { role: "L4_SUPER_ADMIN", is_active: true, allowed_ips: [], max_single_approval_ngn: 0 },
      error: null,
    });

    const freezeRes = await securitySignalsPost(
      new NextRequest("https://paayh.com/api/admin/security-signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "freeze_account", email: "co-admin@paayh.com" }),
      })
    );
    expect(freezeRes.status).toBe(403);
    expect(mockFreezeUserAccount).not.toHaveBeenCalled();

    const revokeRes = await securitySignalsPost(
      new NextRequest("https://paayh.com/api/admin/security-signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "revoke_sessions", email: "co-admin@paayh.com" }),
      })
    );
    expect(revokeRes.status).toBe(403);
    expect(mockDbLog.some((e) => e.table === "users" && e.op === "update")).toBe(false);
  });

  it("allows freeze_account and revoke_sessions against a non-admin or inactive admin_roles account", async () => {
    let adminRolesCalls = 0;
    mockDbHandlers["admin_roles"] = () => {
      adminRolesCalls += 1;
      // Call 1 & 3 are requireAdminAccess(owner@paayh.com); Call 2 & 4 are isProtectedAdminAccount(ex-admin@paayh.com)
      if (adminRolesCalls % 2 === 1) {
        return {
          data: { role: "L4_SUPER_ADMIN", is_active: true, allowed_ips: [], max_single_approval_ngn: 0 },
          error: null,
        };
      }
      return {
        data: { role: "L2_PAYOUT_OFFICER", is_active: false, allowed_ips: [], max_single_approval_ngn: 0 },
        error: null,
      };
    };
    mockVerifyAdminIdentity.mockResolvedValue({ email: "owner@paayh.com" });

    const freezeRes = await securitySignalsPost(
      new NextRequest("https://paayh.com/api/admin/security-signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "freeze_account", email: "ex-admin@paayh.com" }),
      })
    );
    expect(freezeRes.status).toBe(200);
    expect(mockFreezeUserAccount).toHaveBeenCalledWith(
      "ex-admin@paayh.com",
      expect.any(String),
      24,
      "owner@paayh.com",
      expect.objectContaining({
        ip: expect.any(String),
        userAgent: null,
      })
    );

    const revokeRes = await securitySignalsPost(
      new NextRequest("https://paayh.com/api/admin/security-signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "revoke_sessions", email: "ex-admin@paayh.com" }),
      })
    );
    expect(revokeRes.status).toBe(200);
  });
});

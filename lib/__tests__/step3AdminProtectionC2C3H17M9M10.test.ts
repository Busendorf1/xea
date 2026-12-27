import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const MIGRATION_PATH = path.join(
  process.cwd(),
  "supabase/migrations/20261226200000_protect_admin_roles_on_delete_c2.sql"
);

function createMockDb(options?: {
  adminRolesByEmail?: Record<string, { data: any; error: any }>;
  usersById?: Record<string, any>;
  usersByEmail?: Record<string, any>;
  usersUpdateError?: any;
  rpcResult?: any;
  rpcError?: any;
}) {
  const ops: Array<{ table: string; op: string; payload?: any; filters: Array<[string, any]> }> = [];
  const rpc = vi.fn(async () => ({
    data: options?.rpcResult ?? { success: true },
    error: options?.rpcError ?? null,
  }));

  const from = vi.fn((table: string) => {
    const filters: Array<[string, any]> = [];
    let currentOp = "select";
    let currentPayload: any;

    const resolve = () => {
      if (table === "admin_roles" && currentOp === "select") {
        const emailFilter = filters.find(([col]) => col === "email")?.[1];
        const key = String(emailFilter || "").toLowerCase().trim();
        return options?.adminRolesByEmail?.[key] ?? { data: null, error: null };
      }
      if (table === "users" && currentOp === "select") {
        const idFilter = filters.find(([col]) => col === "id")?.[1];
        const emailFilter = filters.find(([col]) => col === "email")?.[1];
        if (idFilter !== undefined) {
          return { data: options?.usersById?.[String(idFilter)] ?? null, error: null };
        }
        if (emailFilter !== undefined) {
          return {
            data: options?.usersByEmail?.[String(emailFilter).toLowerCase().trim()] ?? null,
            error: null,
          };
        }
        return { data: [], error: null };
      }
      if (table === "users" && currentOp === "update") {
        return { data: null, error: options?.usersUpdateError ?? null };
      }
      if (table === "addsactive" && currentOp === "select") {
        return { data: [], error: null };
      }
      return { data: [], error: null };
    };

    const chain: any = {
      select: vi.fn(() => chain),
      eq: vi.fn((col: string, val: any) => {
        filters.push([col, val]);
        return chain;
      }),
      is: vi.fn(() => chain),
      in: vi.fn(() => chain),
      or: vi.fn((expr: string) => {
        filters.push(["or", expr]);
        return chain;
      }),
      contains: vi.fn(() => chain),
      order: vi.fn(() => chain),
      range: vi.fn(async () => ({ data: [], count: 0, error: null })),
      limit: vi.fn(async () => resolve()),
      update: vi.fn((payload: any) => {
        currentOp = "update";
        currentPayload = payload;
        ops.push({ table, op: "update", payload, filters });
        return chain;
      }),
      upsert: vi.fn((payload: any) => {
        currentOp = "upsert";
        currentPayload = payload;
        ops.push({ table, op: "upsert", payload, filters });
        return Promise.resolve({ error: null });
      }),
      delete: vi.fn(() => {
        currentOp = "delete";
        ops.push({ table, op: "delete", filters });
        return chain;
      }),
      insert: vi.fn((payload: any) => {
        currentOp = "insert";
        currentPayload = payload;
        ops.push({ table, op: "insert", payload, filters });
        return Promise.resolve({ error: null });
      }),
      maybeSingle: vi.fn(async () => resolve()),
      single: vi.fn(async () => resolve()),
      then: (res: (v: any) => void, rej?: (e: any) => void) =>
        Promise.resolve(resolve()).then(res, rej),
    };
    return chain;
  });

  return { client: { from, rpc }, ops, rpc };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("ADMIN_EMAIL", "owner@paayh.com");
  vi.stubEnv("SUPER_ADMIN_EMAIL", "superowner@paayh.com");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Step 3 — H1.7: isProtectedAdminAccount covers SUPER_ADMIN_EMAIL + ADMIN_EMAIL + active admin_roles", () => {
  it("protects ADMIN_EMAIL, SUPER_ADMIN_EMAIL-only, and active admin_roles; allows inactive; fails closed on DB error", async () => {
    const mockDb = createMockDb({
      adminRolesByEmail: {
        "active-rbac@paayh.com": { data: { is_active: true }, error: null },
        "inactive-rbac@paayh.com": { data: { is_active: false }, error: null },
        "err-rbac@paayh.com": { data: null, error: { code: "08006", message: "db down" } },
      },
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb.client, supabaseReadOnly: mockDb.client }));
    vi.doMock("@/lib/redis", () => ({ default: { get: vi.fn(), set: vi.fn(), del: vi.fn() }, isRedisReady: () => false }));

    const { isProtectedAdminAccount } = await import("@/lib/security/adminRbac");

    expect(await isProtectedAdminAccount("owner@paayh.com")).toBe(true);
    expect(await isProtectedAdminAccount("superowner@paayh.com")).toBe(true);
    expect(await isProtectedAdminAccount("active-rbac@paayh.com")).toBe(true);
    expect(await isProtectedAdminAccount("inactive-rbac@paayh.com")).toBe(false);
    expect(await isProtectedAdminAccount("regular@example.com")).toBe(false);
    expect(await isProtectedAdminAccount("err-rbac@paayh.com")).toBe(true);
    expect(await isProtectedAdminAccount("")).toBe(false);
  });
});

describe("Step 3 — C-2: Permanent delete protection (TS + SQL migration)", () => {
  it("SQL migration guards active public.admin_roles before tombstone insert and preserves MAM #6 security invariants", () => {
    const sql = fs.readFileSync(MIGRATION_PATH, "utf8");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.deactivate_user_atomic(");
    expect(sql).toContain("SECURITY DEFINER");
    expect(sql).toContain("SET search_path = pg_catalog, public, extensions, pg_temp");
    expect(sql).toContain("SET statement_timeout = '30s'");
    expect(sql).toContain("SET lock_timeout = '3s'");
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.deactivate_user_atomic(TEXT, TEXT) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.deactivate_user_atomic(TEXT, TEXT) TO service_role;"
    );

    const guardIdx = sql.indexOf("'code', 'ADMIN_PROTECTED'");
    const tombstoneIdx = sql.indexOf("INSERT INTO public.deactivated_users");
    const deleteUsersIdx = sql.indexOf("DELETE FROM public.users WHERE id = v_user_row.id;");
    expect(guardIdx).toBeGreaterThan(-1);
    expect(tombstoneIdx).toBeGreaterThan(guardIdx);
    expect(deleteUsersIdx).toBeGreaterThan(tombstoneIdx);

    // Must also re-check under FOR UPDATE lock and only delete inactive rows in step 6
    const forUpdateIdx = sql.indexOf("FOR UPDATE;");
    const secondGuardIdx = sql.indexOf("'code', 'ADMIN_PROTECTED'", guardIdx + 1);
    expect(forUpdateIdx).toBeGreaterThan(-1);
    expect(secondGuardIdx).toBeGreaterThan(forUpdateIdx);
    expect(secondGuardIdx).toBeLessThan(tombstoneIdx);
    expect(sql).toContain("DELETE FROM public.admin_roles WHERE lower(trim(email)) = v_email AND is_active = FALSE;");
    expect(sql).toContain("WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'username'");
  });

  it("handleDeleteUser blocks SUPER_ADMIN_EMAIL, active admin_roles, and DB errors with 403, and stops on RPC ADMIN_PROTECTED without fallback", async () => {
    const mockDb = createMockDb({
      adminRolesByEmail: {
        "rbac-admin@paayh.com": { data: { is_active: true }, error: null },
        "db-err-user@paayh.com": { data: null, error: { code: "57014", message: "timeout" } },
      },
      usersById: {
        "id-super": { id: "id-super", email: "superowner@paayh.com", username: "super" },
        "id-rbac": { id: "id-rbac", email: "rbac-admin@paayh.com", username: "rbac" },
        "id-err": { id: "id-err", email: "db-err-user@paayh.com", username: "err" },
        "id-race": { id: "id-race", email: "raced-grant@paayh.com", username: "race" },
      },
      rpcResult: { success: false, code: "ADMIN_PROTECTED", error: "protected" },
    });

    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb.client, supabaseReadOnly: mockDb.client }));
    vi.doMock("@/lib/authHelper", () => ({ invalidateAuthStatusCache: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({ invalidateUserNotificationCaches: vi.fn(async () => {}) }));
    vi.doMock("@/lib/admin/adminAudit", () => ({ recordAdminAudit: vi.fn(async () => {}) }));
    vi.doMock("@/lib/redis", () => ({ default: { get: vi.fn(), set: vi.fn(), del: vi.fn() }, isRedisReady: () => false, scanDeletePattern: vi.fn(async () => {}) }));

    const { handleDeleteUser } = await import("@/lib/admin/adminUserSecurityActions");

    expect((await handleDeleteUser("owner@paayh.com", "id-super")).status).toBe(403);
    expect((await handleDeleteUser("owner@paayh.com", "id-rbac")).status).toBe(403);
    expect((await handleDeleteUser("owner@paayh.com", "id-err")).status).toBe(403);
    expect(mockDb.rpc).not.toHaveBeenCalled();

    // Concurrent admin grant race: RPC returns ADMIN_PROTECTED -> must return 403 and NOT run direct delete fallback
    const raceRes = await handleDeleteUser("owner@paayh.com", "id-race");
    expect(raceRes.status).toBe(403);
    expect(mockDb.rpc).toHaveBeenCalledWith("deactivate_user_atomic", { p_email: "raced-grant@paayh.com" });
    expect(mockDb.ops.some((o) => o.table === "users" && o.op === "delete")).toBe(false);
    expect(mockDb.ops.some((o) => o.table === "deactivated_users" && o.op === "upsert")).toBe(false);
  });
});

describe("Step 3 — C-3: /api/admin/reports JSON error, multi-word quoting, RBAC & atomic perm-ban", () => {
  it("returns 400 on malformed JSON, quotes multi-word search queries, enforces users:manage, protects SUPER_ADMIN_EMAIL, and fails closed 503 on RPC outage", async () => {
    const adminRolesByEmail: Record<string, { data: any; error: any }> = {
      "owner@paayh.com": { data: { email: "owner@paayh.com", role: "L3_FINANCE_RISK", is_active: true }, error: null },
    };
    const mockDb = createMockDb({
      adminRolesByEmail,
      usersByEmail: {
        "adv@example.com": { id: "u-adv-1", email: "adv@example.com", ad_account_status: "active" },
      },
      rpcError: { message: "perm_ban_user_atomic unavailable" },
    });

    vi.doMock("@/lib/authHelper", () => ({
      verifyAdminIdentity: vi.fn(async () => ({ email: "owner@paayh.com" })),
      verifyAdminUser: vi.fn(async () => ({ email: "owner@paayh.com" })),
      invalidateAuthStatusCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb.client, supabaseReadOnly: mockDb.client }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1), incr: vi.fn(async () => 1) },
      isRedisReady: () => false,
      scanDeletePattern: vi.fn(async () => 0),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateAllHighlights: vi.fn(async () => {}),
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async () => {}),
    }));

    const { GET, POST } = await import("@/app/api/admin/reports/route");

    // 1. Multi-word search is double-quoted in .or(...)
    const getRes = await GET(new NextRequest("http://localhost:3000/api/admin/reports?search=john+doe&fresh=true"));
    expect(getRes.status).toBe(200);
    const reportsChain = (mockDb.client.from as any).mock.results.find(
      (_r: any, i: number) => (mockDb.client.from as any).mock.calls[i][0] === "ad_reports"
    )?.value;
    expect(reportsChain.or).toHaveBeenCalledWith('reporter_email.eq."john doe",advertiser_email.eq."john doe"');

    // 2. Malformed JSON -> 400
    const badJsonRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/reports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad json",
      })
    );
    expect(badJsonRes.status).toBe(400);

    // 3. L3_FINANCE_RISK lacks users:manage -> 403
    const l3Res = await POST(
      new NextRequest("http://localhost:3000/api/admin/reports", {
        method: "POST",
        body: JSON.stringify({ action: "block_advertiser", advertiserEmail: "adv@example.com" }),
      })
    );
    expect(l3Res.status).toBe(403);

    // 4. L4_SUPER_ADMIN cannot block SUPER_ADMIN_EMAIL -> 403
    adminRolesByEmail["owner@paayh.com"] = {
      data: { email: "owner@paayh.com", role: "L4_SUPER_ADMIN", is_active: true },
      error: null,
    };
    const superRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/reports", {
        method: "POST",
        body: JSON.stringify({ action: "block_advertiser", advertiserEmail: "superowner@paayh.com" }),
      })
    );
    expect(superRes.status).toBe(403);

    // 5. Missing advertiser user -> 404
    const notFoundRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/reports", {
        method: "POST",
        body: JSON.stringify({ action: "block_advertiser", advertiserEmail: "ghost@example.com" }),
      })
    );
    expect(notFoundRes.status).toBe(404);

    // 6. RPC unavailable -> fail-closed 503 with zero direct users.update or deactivated_users.upsert
    const outageRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/reports", {
        method: "POST",
        body: JSON.stringify({ action: "block_advertiser", advertiserEmail: "adv@example.com" }),
      })
    );
    expect(outageRes.status).toBe(503);
    expect(mockDb.ops.some((o) => o.table === "users" && o.op === "update")).toBe(false);
    expect(mockDb.ops.some((o) => o.table === "deactivated_users" && o.op === "upsert")).toBe(false);
  });
});

describe("Step 3 — M-9 & M-10: Role, network, profile, and ban handler hardening", () => {
  it("protects admin accounts in handleUpdateUserProfile (non-self only), handleUpdateSpecialRoles, handleToggleAgent, handleBanAgent, and handleRemoveAllFollowers", async () => {
    const mockDb = createMockDb({
      adminRolesByEmail: {
        "rbac-admin@paayh.com": { data: { is_active: true }, error: null },
      },
      usersById: {
        "u-self": { id: "u-self", email: "owner@paayh.com", username: "owner" },
        "u-rbac": { id: "u-rbac", email: "rbac-admin@paayh.com", username: "rbac" },
        "u-super": { id: "u-super", email: "superowner@paayh.com", username: "super" },
      },
    });
    const mockAudit = vi.fn(async () => {});
    const mockSetAgentBan = vi.fn(async () => {});
    const mockRemoveAll = vi.fn(async () => ({ success: true, count: 0 }));

    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb.client, supabaseReadOnly: mockDb.client }));
    vi.doMock("@/lib/redis", () => ({ default: { get: vi.fn(), set: vi.fn(), del: vi.fn() }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/admin/adminAudit", () => ({ recordAdminAudit: mockAudit }));
    vi.doMock("@/lib/agentSystem", () => ({
      setAgentBan: mockSetAgentBan,
      removeAllAgentFollowers: mockRemoveAll,
      registerUserAsAgent: vi.fn(async () => {}),
    }));

    const {
      handleUpdateUserProfile,
      handleUpdateSpecialRoles,
      handleToggleAgent,
      handleBanAgent,
    } = await import("@/lib/admin/adminUserRoleActions");
    const { handleRemoveAllFollowers } = await import("@/lib/admin/adminUserNetworkActions");

    // Non-self profile edit on another admin -> 403; self-edit -> 200
    expect((await handleUpdateUserProfile("owner@paayh.com", "u-rbac", { bio: "x" })).status).toBe(403);
    expect((await handleUpdateUserProfile("owner@paayh.com", "u-super", { bio: "x" })).status).toBe(403);
    expect((await handleUpdateUserProfile("owner@paayh.com", "u-self", { bio: "my bio" })).status).toBe(200);

    // Special roles, toggle agent, ban agent, remove all followers -> 403
    expect((await handleUpdateSpecialRoles("owner@paayh.com", "u-rbac", { isCareer: true })).status).toBe(403);
    expect((await handleToggleAgent("owner@paayh.com", "u-rbac", { makeAgent: false })).status).toBe(403);
    expect((await handleBanAgent("owner@paayh.com", "u-super", { banType: "temp", days: 7 })).status).toBe(403);
    expect((await handleRemoveAllFollowers("owner@paayh.com", "u-rbac", {})).status).toBe(403);
    expect((await handleRemoveAllFollowers("owner@paayh.com", "", { agentEmail: "superowner@paayh.com" })).status).toBe(403);
    expect(mockSetAgentBan).not.toHaveBeenCalled();
    expect(mockRemoveAll).not.toHaveBeenCalled();
  });

  it("maps 23505 to 409 in handleUpdateUserProfile and fails 500 without cache/audit mutation in handleToggleAgent(false)", async () => {
    const mockDb = createMockDb({
      usersById: {
        "u-reg": { id: "u-reg", email: "user@example.com", username: "user" },
      },
      usersUpdateError: { code: "23505", message: "duplicate key value violates unique constraint" },
    });
    const mockAudit = vi.fn(async () => {});
    const mockRedisSet = vi.fn(async () => "OK");
    const mockInvalidateProfile = vi.fn(async () => {});

    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb.client, supabaseReadOnly: mockDb.client }));
    vi.doMock("@/lib/redis", () => ({ default: { get: vi.fn(), set: mockRedisSet, del: vi.fn() }, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: mockInvalidateProfile }));
    vi.doMock("@/lib/admin/adminAudit", () => ({ recordAdminAudit: mockAudit }));

    const agentCache = await import("@/lib/agent/agentCache");
    agentCache.memoryAgentFlags.set("user@example.com", { isAgent: true, registeredAt: "2026-01-01T00:00:00.000Z" });

    const { handleUpdateUserProfile, handleToggleAgent } = await import("@/lib/admin/adminUserRoleActions");

    const dupRes = await handleUpdateUserProfile("owner@paayh.com", "u-reg", { bio: "updated" });
    expect(dupRes.status).toBe(409);

    const toggleRes = await handleToggleAgent("owner@paayh.com", "u-reg", { makeAgent: false });
    expect(toggleRes.status).toBe(500);
    expect(agentCache.memoryAgentFlags.get("user@example.com")?.isAgent).toBe(true);
    expect(mockRedisSet).not.toHaveBeenCalled();
    expect(mockInvalidateProfile).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("rejects invalid/negative/huge durations in handleBanAgent and handleBlockUser(temporary) and maps 22P02 to 400 in executeAtomicPermBan", async () => {
    const mockDb = createMockDb({
      usersById: {
        "u-reg": { id: "u-reg", email: "user@example.com", username: "user", ad_account_status: "active" },
      },
      rpcError: { code: "22P02", message: "invalid input syntax for type uuid" },
    });
    const mockSetAgentBan = vi.fn(async () => {});

    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb.client, supabaseReadOnly: mockDb.client }));
    vi.doMock("@/lib/redis", () => ({ default: { get: vi.fn(), set: vi.fn(), del: vi.fn() }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}), evictAdFromL1FeedCaches: vi.fn(), invalidateCachedUserCampaigns: vi.fn(async () => {}) }));
    vi.doMock("@/lib/authHelper", () => ({ invalidateAuthStatusCache: vi.fn(async () => {}) }));
    vi.doMock("@/lib/admin/adminAudit", () => ({ recordAdminAudit: vi.fn(async () => {}) }));
    vi.doMock("@/lib/agentSystem", () => ({ setAgentBan: mockSetAgentBan, removeAllAgentFollowers: vi.fn() }));

    const { handleBanAgent } = await import("@/lib/admin/adminUserRoleActions");
    const { handleBlockUser, executeAtomicPermBan } = await import("@/lib/admin/adminUserBanActions");

    // handleBanAgent duration & banType guards
    expect((await handleBanAgent("owner@paayh.com", "u-reg", { banType: "bogus" })).status).toBe(400);
    expect((await handleBanAgent("owner@paayh.com", "u-reg", { banType: "temp", days: -5 })).status).toBe(400);
    expect((await handleBanAgent("owner@paayh.com", "u-reg", { banType: "temp", days: 0 })).status).toBe(400);
    expect((await handleBanAgent("owner@paayh.com", "u-reg", { banType: "temp", days: 0.5 })).status).toBe(400);
    expect((await handleBanAgent("owner@paayh.com", "u-reg", { banType: "temp", days: 99999 })).status).toBe(400);
    expect((await handleBanAgent("owner@paayh.com", "u-reg", { banType: "temp", days: "abc" })).status).toBe(400);
    expect((await handleBanAgent("owner@paayh.com", "u-reg", { banType: "temp", customUntil: "2020-01-01T00:00:00Z" })).status).toBe(400);
    expect((await handleBanAgent("owner@paayh.com", "u-reg", { banType: "temp", customUntil: "2099-01-01T00:00:00Z" })).status).toBe(400);
    expect(mockSetAgentBan).not.toHaveBeenCalled();

    // handleBlockUser mode & temporary duration guards (must return 400, never RangeError 500 or silent perm-ban)
    expect((await handleBlockUser("owner@paayh.com", "u-reg", { mode: "perm_typo" })).status).toBe(400);
    expect((await handleBlockUser("owner@paayh.com", "u-reg", { mode: "temporary", durationHours: -1 })).status).toBe(400);
    expect((await handleBlockUser("owner@paayh.com", "u-reg", { mode: "temporary", durationHours: 1e20 })).status).toBe(400);
    expect((await handleBlockUser("owner@paayh.com", "u-reg", { mode: "temporary", durationDays: 40 * 365 })).status).toBe(400);
    expect((await handleBlockUser("owner@paayh.com", "u-reg", { mode: "temporary", blockedUntil: "2099-12-31T23:59:59Z" })).status).toBe(400);
    expect((await handleBlockUser("owner@paayh.com", "u-reg", { mode: "temporary", blockedUntil: "2020-01-01T00:00:00Z" })).status).toBe(400);
    expect(mockDb.rpc).not.toHaveBeenCalled();

    // executeAtomicPermBan maps 22P02 -> 400
    const badUuidRes = await executeAtomicPermBan({
      adminEmail: "owner@paayh.com",
      userId: "not-a-uuid",
      reason: "test",
    });
    expect(badUuidRes.ok).toBe(false);
    if (!badUuidRes.ok) {
      expect(badUuidRes.response.status).toBe(400);
    }
  });

  it("handleToggleAgent(true) fails with statusCode and skips audit when registerUserAsAgent returns failure", async () => {
    const mockDb = createMockDb({
      usersById: {
        "u-reg": { id: "u-reg", email: "user@example.com", username: "user" },
      },
    });
    const mockAudit = vi.fn(async () => {});
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb.client, supabaseReadOnly: mockDb.client }));
    vi.doMock("@/lib/redis", () => ({ default: { get: vi.fn(), set: vi.fn(), del: vi.fn() }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/admin/adminAudit", () => ({ recordAdminAudit: mockAudit }));
    vi.doMock("@/lib/agentSystem", () => ({
      registerUserAsAgent: vi.fn(async () => ({
        success: false,
        statusCode: 403,
        error: "Agency privileges are currently suspended",
      })),
    }));

    const { handleToggleAgent } = await import("@/lib/admin/adminUserRoleActions");
    const res = await handleToggleAgent("owner@paayh.com", "u-reg", { makeAgent: true });
    expect(res.status).toBe(403);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("handleDeleteUser returns 500 without direct fallback on DEACTIVATION_FAILED and handles 22P02 / DB errors on lookup", async () => {
    const mockDb = createMockDb({
      usersById: {
        "u-fail": { id: "u-fail", email: "fail@example.com", username: "fail" },
      },
      rpcResult: { success: false, code: "DEACTIVATION_FAILED", error: "rolled back" },
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb.client, supabaseReadOnly: mockDb.client }));
    vi.doMock("@/lib/authHelper", () => ({ invalidateAuthStatusCache: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({ invalidateUserNotificationCaches: vi.fn(async () => {}) }));
    vi.doMock("@/lib/admin/adminAudit", () => ({ recordAdminAudit: vi.fn(async () => {}) }));
    vi.doMock("@/lib/redis", () => ({ default: { get: vi.fn(), set: vi.fn(), del: vi.fn() }, isRedisReady: () => false, scanDeletePattern: vi.fn(async () => {}) }));

    const { handleDeleteUser } = await import("@/lib/admin/adminUserSecurityActions");
    const failRes = await handleDeleteUser("owner@paayh.com", "u-fail");
    expect(failRes.status).toBe(500);
    expect(mockDb.ops.some((o) => o.table === "users" && o.op === "delete")).toBe(false);
    expect(mockDb.ops.some((o) => o.table === "deactivated_users" && o.op === "upsert")).toBe(false);

    // 22P02 on initial users lookup -> 400
    (mockDb.client.from as any).mockImplementationOnce(() => {
      const c: any = {
        select: () => c,
        eq: () => c,
        maybeSingle: async () => ({ data: null, error: { code: "22P02", message: "invalid uuid" } }),
      };
      return c;
    });
    expect((await handleDeleteUser("owner@paayh.com", "bad-uuid")).status).toBe(400);
  });

  it("reports block_advertiser rejects non-string advertiserEmail, sanitizes non-string statement, and records audit + Redis revocation even when campaign update fails after commit", async () => {
    const mockRedisSet = vi.fn(async () => "OK");
    const mockAudit = vi.fn(async () => {});
    const mockInvalidateAuth = vi.fn(async () => {});
    const rpcCalls: any[] = [];
    const mockDb = {
      rpc: vi.fn(async (_fn: string, params: any) => {
        rpcCalls.push(params);
        return {
          data: {
            success: true,
            already_perm_banned: false,
            forfeited: true,
            forfeited_amount: 500,
            forfeiture_id: "f-1",
            reference: "PERM-BAN-1",
          },
          error: null,
        };
      }),
      from: vi.fn((table: string) => {
        const filters: Record<string, any> = {};
        const c: any = {
          select: () => c,
          eq: (col: string, val: any) => {
            filters[col] = val;
            return c;
          },
          is: () => c,
          limit: async () => ({ data: [], error: null }),
          maybeSingle: async () => {
            if (table === "admin_roles") {
              if (String(filters.email || "").toLowerCase() === "owner@paayh.com") {
                return { data: { email: "owner@paayh.com", role: "L4_SUPER_ADMIN", is_active: true }, error: null };
              }
              return { data: null, error: null };
            }
            if (table === "users") {
              return { data: { id: "u-adv-2", email: "adv2@example.com", ad_account_status: "active" }, error: null };
            }
            return { data: null, error: null };
          },
          update: () => {
            const u: any = {
              eq: () => u,
              is: () => u,
              then: (res: (v: any) => void) =>
                Promise.resolve({ error: table === "addsactive" ? { message: "db blip" } : null }).then(res),
            };
            return u;
          },
          delete: () => ({ eq: async () => ({ error: null }) }),
        };
        return c;
      }),
    };

    vi.doMock("@/lib/authHelper", () => ({
      verifyAdminIdentity: vi.fn(async () => ({ email: "owner@paayh.com" })),
      verifyAdminUser: vi.fn(async () => ({ email: "owner@paayh.com" })),
      invalidateAuthStatusCache: mockInvalidateAuth,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: mockRedisSet, del: vi.fn(async () => 1), incr: vi.fn(async () => 1) },
      isRedisReady: () => true,
      scanDeletePattern: vi.fn(async () => 0),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateAllHighlights: vi.fn(async () => {}),
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: mockAudit,
    }));

    const { POST } = await import("@/app/api/admin/reports/route");

    // Non-string advertiserEmail -> 400
    const badEmailRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/reports", {
        method: "POST",
        body: JSON.stringify({ action: "block_advertiser", advertiserEmail: { bad: true } }),
      })
    );
    expect(badEmailRes.status).toBe(400);

    // Non-string statement sanitized to default text, and post-commit addsactive error still sets Redis flags + invalidates auth + records audit
    const partialRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/reports", {
        method: "POST",
        body: JSON.stringify({
          action: "block_advertiser",
          advertiserEmail: "adv2@example.com",
          statement: { evil: true },
        }),
      })
    );
    expect(partialRes.status).toBe(500);
    expect(typeof rpcCalls[0]?.p_reason).toBe("string");
    expect(mockRedisSet).toHaveBeenCalledWith("perm_banned:adv2@example.com", "1", "EX", 315360000);
    expect(mockRedisSet).toHaveBeenCalledWith("deactivated:adv2@example.com", "1", "EX", 315360000);
    expect(mockInvalidateAuth).toHaveBeenCalledWith("adv2@example.com");
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "block_reported_advertiser",
        newState: expect.objectContaining({ failed_campaign_ops: ["addsactive"] }),
      })
    );
  });

  it("POST /api/profile/deactivate returns 403 ADMIN_PROTECTED without falling through to direct delete", async () => {
    const mockDb = createMockDb({
      usersByEmail: {
        "rbac-admin@paayh.com": { id: "u-rbac", email: "rbac-admin@paayh.com", username: "rbac", balance: 0 },
      },
      rpcResult: { success: false, code: "ADMIN_PROTECTED", error: "Cannot delete active admin" },
    });
    vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "rbac-admin@paayh.com"),
      invalidateAuthStatusCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb.client, supabaseReadOnly: mockDb.client }));
    vi.doMock("@/lib/redis", () => ({
      default: { del: vi.fn(async () => 1), incr: vi.fn(async () => 1), set: vi.fn(async () => "OK") },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateAllHighlights: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({ invalidateUserNotificationCaches: vi.fn(async () => {}) }));
    vi.doMock("@/lib/agent/agentCache", () => ({ purgeDeletedUserFromAgentCaches: vi.fn(async () => {}) }));
    vi.doMock("@/lib/security/auth0Management", () => ({ deleteAuth0IdentitiesByEmail: vi.fn(async () => true) }));
    vi.doMock("@/lib/admin/timeseriesBuffer", () => ({ recordLiveTimeseriesTick: vi.fn(async () => {}) }));
    vi.doMock("@/lib/utils/storageCleaner", () => ({
      extractStoragePaths: vi.fn(() => []),
      purgeStorageMedia: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      evictUserIdCache: vi.fn(async () => {}),
      primeUserIdCache: vi.fn(),
      resolveUserIdByEmail: vi.fn(async () => "u-rbac"),
      resolveUserIdsByEmails: vi.fn(async () => new Map()),
    }));

    const { POST } = await import("@/app/api/profile/deactivate/route");
    const res = await POST(
      new NextRequest("http://localhost/api/profile/deactivate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirmText: "DEACTIVATE" }),
      })
    );
    expect(res.status).toBe(403);
    expect(mockDb.ops.some((o) => o.table === "users" && o.op === "delete")).toBe(false);
    expect(mockDb.ops.some((o) => o.table === "deactivated_users" && o.op === "upsert")).toBe(false);
  });
});

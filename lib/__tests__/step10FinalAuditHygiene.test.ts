import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ROOT = path.resolve(__dirname, "../..");

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function loadEdgeDeactivation() {
  const absPath = path.join(ROOT, "supabase/functions/user-action/deactivation.ts");
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const customRequire = (specifier: string) => {
    if (specifier === "../_shared/auth.ts") return { invalidateEdgeAuthCacheForUser: vi.fn() };
    if (specifier === "../_shared/categoryPool.ts") return { invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}) };
    if (specifier === "../_shared/cors.ts") {
      return {
        errorResponse: (msg: string, status: number, extra?: Record<string, unknown>) =>
          new Response(JSON.stringify({ success: false, error: msg, ...(extra || {}) }), {
            status,
            headers: { "content-type": "application/json" },
          }),
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
      };
    }
    if (specifier === "../_shared/rateLimit.ts") return { upstashPipeline: vi.fn(async () => null) };
    if (specifier === "../_shared/walletPin.ts") return { verifyTransactionPinEdge: vi.fn(async () => ({ valid: true })) };
    if (specifier === "../_shared/userIdResolver.ts") {
      return {
        evictUserIdCacheEdge: vi.fn(async () => {}),
        primeUserIdCacheEdge: vi.fn(),
        resolveUserIdByEmailEdge: vi.fn(async () => "admin-uuid-1"),
      };
    }
    throw new Error(`Unexpected import: ${specifier}`);
  };

  const denoStub = {
    env: {
      get: (k: string) => {
        if (k === "PSEUDONYM_SALT") return "test-pseudonym-salt-minimum-16-chars";
        if (k === "ADMIN_EMAIL") return "admin@paayh.com";
        return "";
      },
    },
  };

  const mod = {
    exports: {} as {
      handleDeactivateAccount: (
        supabase: unknown,
        cleanEmail: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;
    },
  };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

describe("Step 10: CI workflow allowlist & standalone CONCURRENTLY cursor indexes", () => {
  it("executes the exact .github/workflows/db-migration.yml Node lint script cleanly", () => {
    const workflow = readRepo(".github/workflows/db-migration.yml");
    const match = workflow.match(/run: \|\r?\n\s+node -e '([\s\S]*?)'\r?\n\r?\n\s+migrate:/);
    expect(match, "Could not extract node -e lint script from db-migration.yml").not.toBeNull();
    const script = match![1].replace(/^ {12}/gm, "");

    const stdout = execFileSync(process.execPath, ["-e", script], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(stdout).toContain("Validated");
    expect(workflow).toContain("20261226140000_auto_restore_withdrawal_indexes_rec1.sql");
    expect(workflow).toContain('l.includes("%")');
    expect(workflow).toContain("NOT ILIKE");
    expect(workflow).toContain("success");
    expect(workflow).toContain("expired_restored");
  });

  it("rejects wildcard NOT ILIKE and unallowlisted ILIKE in the extracted CI lint logic", () => {
    const workflow = readRepo(".github/workflows/db-migration.yml");
    const match = workflow.match(/run: \|\r?\n\s+node -e '([\s\S]*?)'\r?\n\r?\n\s+migrate:/);
    expect(match).not.toBeNull();
    const tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-ci-lint-"));
    try {
      const fakeMigDir = path.join(tmpDir, "supabase/migrations");
      fs.mkdirSync(fakeMigDir, { recursive: true });
      fs.writeFileSync(
        path.join(fakeMigDir, "20261226140000_auto_restore_withdrawal_indexes_rec1.sql"),
        "CREATE INDEX CONCURRENTLY idx_x ON public.payments (id)\nWHERE (metadata->>'gateway_status') NOT ILIKE '%success%';\n",
      );
      const script = match![1].replace(/^ {12}/gm, "");
      expect(() =>
        execFileSync(process.execPath, ["-e", script], { cwd: tmpDir, encoding: "utf8", stdio: "pipe" }),
      ).toThrow();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps 20261226220100_incremental_rollup_cursor_indexes_c6.sql standalone without transactions or DO blocks", () => {
    const raw = readRepo("supabase/migrations/20261226220100_incremental_rollup_cursor_indexes_c6.sql");
    const stripped = raw.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

    expect(stripped).not.toMatch(/\bBEGIN\s*;/i);
    expect(stripped).not.toMatch(/\bCOMMIT\s*;/i);
    expect(stripped).not.toMatch(/\bDO\s+\$\$/i);
    expect(stripped).toContain(
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_success_created_id_asc"
    );
    expect(stripped).toContain("ON public.payments (created_at ASC, id ASC)");
    expect(stripped).toContain("WHERE status = 'success';");
    expect(stripped).toContain(
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_platform_fee_ledger_created_id_asc"
    );
    expect(stripped).toContain("ON public.platform_fee_ledger (created_at ASC, id ASC);");
  });
});

describe("Step 10: Edge deactivation.ts ADMIN_PROTECTED & DEACTIVATION_FAILED guards", () => {
  function makeSupabase(
    rpcRes: unknown,
    rpcErr: unknown = null,
    adminRolesResult: { data: unknown; error: unknown } = { data: [], error: null },
  ) {
    const ops: Array<{ type: string; table: string; payload?: unknown }> = [];
    const from = (table: string) => {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        or: () => chain,
        contains: () => chain,
        limit: () => chain,
        insert: async (payload: unknown) => {
          ops.push({ type: "insert", table, payload });
          return { data: null, error: null };
        },
        update: (payload: unknown) => {
          ops.push({ type: "update", table, payload });
          return chain;
        },
        upsert: async (payload: unknown) => {
          ops.push({ type: "upsert", table, payload });
          return { data: null, error: null };
        },
        delete: () => {
          ops.push({ type: "delete", table });
          return chain;
        },
        maybeSingle: async () => {
          if (table === "users") {
            return {
              data: {
                id: "u-123",
                email: "target@example.com",
                username: "targetuser",
                balance: 500,
                mutuals: [],
                referred_by: null,
                referral_code: null,
                profileImage: null,
                wallet_pin_hash: "pin:v2:test-salt:test-hash",
                passphrase: null,
              },
              error: null,
            };
          }
          if (table === "admin_roles") {
            return adminRolesResult;
          }
          return { data: null, error: null };
        },
        then: (resolve: (v: unknown) => void) =>
          Promise.resolve(table === "admin_roles" ? adminRolesResult : { data: [], error: null }).then(resolve),
      };
      return chain;
    };
    return {
      ops,
      rpc: vi.fn(async (name: string) => {
        ops.push({ type: "rpc", table: name });
        if (name === "deactivate_user_atomic") return { data: rpcRes, error: rpcErr };
        return { data: { success: true }, error: null };
      }),
      from,
      storage: {
        from: () => ({ remove: vi.fn(async () => ({ error: null })) }),
      },
    };
  }

  it("returns 403 ADMIN_PROTECTED without inserting forfeiture/reconciliation rows or falling through to delete", async () => {
    const { handleDeactivateAccount } = loadEdgeDeactivation();
    const sb = makeSupabase({ success: false, code: "ADMIN_PROTECTED", error: "protected" });
    const res = await handleDeactivateAccount(sb, "target@example.com", {
      confirmText: "DEACTIVATE",
      pin: "4829",
      forfeitConfirmed: true,
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe("ADMIN_PROTECTED");
    expect(sb.ops.some((o) => o.table === "forfeited_balances")).toBe(false);
    expect(sb.ops.some((o) => o.table === "system_reconciliation_logs")).toBe(false);
    expect(sb.ops.some((o) => o.table === "notifications")).toBe(false);
    expect(sb.ops.some((o) => o.type === "delete")).toBe(false);
    expect(sb.ops.some((o) => o.table === "deactivated_users")).toBe(false);
  });

  it("returns 500 DEACTIVATION_FAILED and 409 LOCK_TIMEOUT without fallback delete or forfeiture", async () => {
    const { handleDeactivateAccount } = loadEdgeDeactivation();

    const sbFail = makeSupabase({ success: false, code: "DEACTIVATION_FAILED" });
    const failRes = await handleDeactivateAccount(sbFail, "target@example.com", {
      confirmText: "DEACTIVATE",
      pin: "4829",
      forfeitConfirmed: true,
    });
    expect(failRes.status).toBe(500);
    expect((await failRes.json()).code).toBe("DEACTIVATION_FAILED");
    expect(sbFail.ops.some((o) => o.table === "forfeited_balances")).toBe(false);
    expect(sbFail.ops.some((o) => o.type === "delete")).toBe(false);

    const sbLock = makeSupabase({ success: false, code: "LOCK_TIMEOUT" });
    const lockRes = await handleDeactivateAccount(sbLock, "target@example.com", {
      confirmText: "DEACTIVATE",
      pin: "4829",
      forfeitConfirmed: true,
    });
    expect(lockRes.status).toBe(409);
    expect((await lockRes.json()).code).toBe("LOCK_TIMEOUT");
    expect(sbLock.ops.some((o) => o.table === "forfeited_balances")).toBe(false);
    expect(sbLock.ops.some((o) => o.type === "delete")).toBe(false);
  });

  it("blocks active admin_roles, ADMIN_EMAIL, and admin_roles DB errors during RPC error fallback (C-2 Edge parity)", async () => {
    const { handleDeactivateAccount } = loadEdgeDeactivation();

    // 1. Active admin_roles row when RPC errors out -> 403 ADMIN_PROTECTED
    const sbAdmin = makeSupabase(
      null,
      { message: "rpc timeout" },
      { data: [{ email: "target@example.com" }], error: null },
    );
    const adminRes = await handleDeactivateAccount(sbAdmin, "target@example.com", {
      confirmText: "DEACTIVATE",
      pin: "4829",
      forfeitConfirmed: true,
    });
    expect(adminRes.status).toBe(403);
    expect((await adminRes.json()).code).toBe("ADMIN_PROTECTED");
    expect(sbAdmin.ops.some((o) => o.type === "delete" || o.table === "deactivated_users" || o.table === "forfeited_balances")).toBe(false);

    // 2. ADMIN_EMAIL env account when RPC errors out -> 403 ADMIN_PROTECTED
    const sbEnvAdmin = makeSupabase(null, { message: "rpc unavailable" });
    const envAdminRes = await handleDeactivateAccount(sbEnvAdmin, "admin@paayh.com", {
      confirmText: "DEACTIVATE",
      pin: "4829",
      forfeitConfirmed: true,
    });
    expect(envAdminRes.status).toBe(403);
    expect((await envAdminRes.json()).code).toBe("ADMIN_PROTECTED");
    expect(sbEnvAdmin.ops.some((o) => o.type === "delete" || o.table === "deactivated_users" || o.table === "forfeited_balances")).toBe(false);

    // 3. admin_roles DB lookup error when RPC errors out -> 503 fail-closed
    const sbErr = makeSupabase(
      null,
      { message: "rpc down" },
      { data: null, error: { code: "08006", message: "connection failure" } },
    );
    const errRes = await handleDeactivateAccount(sbErr, "target@example.com", {
      confirmText: "DEACTIVATE",
      pin: "4829",
      forfeitConfirmed: true,
    });
    expect(errRes.status).toBe(503);
    expect(sbErr.ops.some((o) => o.type === "delete" || o.table === "deactivated_users" || o.table === "forfeited_balances")).toBe(false);

    // 4. rpcRes.code === ADMIN_PROTECTED even if rpcErr is also populated
    const sbDual = makeSupabase({ success: false, code: "ADMIN_PROTECTED" }, { message: "warning" });
    const dualRes = await handleDeactivateAccount(sbDual, "target@example.com", {
      confirmText: "DEACTIVATE",
      pin: "4829",
      forfeitConfirmed: true,
    });
    expect(dualRes.status).toBe(403);
    expect((await dualRes.json()).code).toBe("ADMIN_PROTECTED");
  });

  it("inserts forfeited_balances AFTER deactivate_user_atomic succeeds and uses pseudonymized email with null username", async () => {
    const { handleDeactivateAccount } = loadEdgeDeactivation();
    const pseudo = `deleted_hmac_${"a".repeat(64)}`;
    const sb = makeSupabase({
      success: true,
      ledger_pseudonym: pseudo,
      notifications_sent: 1,
    });
    const res = await handleDeactivateAccount(sb, "target@example.com", {
      confirmText: "DEACTIVATE",
      pin: "4829",
      forfeitConfirmed: true,
    });
    expect(res.status).toBe(200);
    const rpcIdx = sb.ops.findIndex((o) => o.type === "rpc" && o.table === "deactivate_user_atomic");
    const forfeitIdx = sb.ops.findIndex((o) => o.type === "insert" && o.table === "forfeited_balances");
    expect(rpcIdx).toBeGreaterThanOrEqual(0);
    expect(forfeitIdx).toBeGreaterThan(rpcIdx);
    expect(sb.ops[forfeitIdx].payload).toMatchObject({
      user_email: pseudo,
      username: null,
      amount: 500,
    });
  });
});

describe("Step 10: Audit hygiene & traffic rollup trim", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("POST /api/admin/market-intelligence records admin audit trail with req", async () => {
    const auditMock = vi.fn(async () => ({ ok: true }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "ops@paayh.com" },
        access: { role: "L3_FINANCE_RISK" },
        response: null,
      })),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: auditMock,
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/app/api/admin/market-intelligence/rollups", () => ({
      handleSummaryView: vi.fn(),
      triggerLockedMarketRollupsRefresh: vi.fn(async () => ({ refreshed: true, skipped: false })),
    }));
    vi.doMock("@/app/api/admin/market-intelligence/snapshot", () => ({
      getOrComputeFallbackSnapshot: vi.fn(),
    }));
    vi.doMock("@/app/api/admin/market-intelligence/views", () => ({
      handleAdvertiserAdsView: vi.fn(),
      handleAdvertisersView: vi.fn(),
      handleCampaignsView: vi.fn(),
      handleListenersView: vi.fn(),
    }));

    const { POST } = await import("@/app/api/admin/market-intelligence/route");
    const req = new NextRequest("https://paayh.com/api/admin/market-intelligence", { method: "POST" });
    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        adminEmail: "ops@paayh.com",
        action: "refresh_market_intelligence_rollups",
        req,
      })
    );
  });

  it("POST /api/admin/traffic records admin audit trail with req", async () => {
    const auditMock = vi.fn(async () => ({ ok: true }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "ops@paayh.com" },
        access: { role: "L2_MODERATOR" },
        response: null,
      })),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: auditMock,
    }));
    vi.doMock("@/lib/analytics/trafficRollupService", () => ({
      flushTrafficRollupsToDB: vi.fn(async () => ({ flushedDays: 2, flushedGeoRows: 10 })),
      getAdminTrafficAnalytics: vi.fn(async () => ({ success: true, totals: {} })),
      invalidateAdminTrafficCaches: vi.fn(async () => {}),
    }));

    const { POST } = await import("@/app/api/admin/traffic/route");
    const req = new NextRequest("https://paayh.com/api/admin/traffic", { method: "POST" });
    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        adminEmail: "ops@paayh.com",
        action: "flush_traffic_rollups",
        newState: { flushedDays: 2, flushedGeoRows: 10, windowDays: 30 },
        req,
      })
    );
  });

  it("trims country keys and drops blank keys in todayHot.countries and yesterdayHot.countries via getAdminTrafficAnalytics", async () => {
    const todayKey = new Date().toISOString().slice(0, 10);
    vi.doMock("@/lib/redis", () => ({
      isRedisReady: () => true,
      default: {
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        hscan: vi.fn(async (key: string) => {
          if (key === `traffic:geo:country:${todayKey}`) {
            return ["0", [" ng ", "7", "NG", "12", "   ", "99"]];
          }
          if (key.startsWith("traffic:geo:country:")) {
            return ["0", [" gh ", "8", "   ", "88"]];
          }
          return ["0", []];
        }),
        pipeline: () => {
          const pipe = {
            hgetall: () => pipe,
            pfcount: () => pipe,
            exec: async () => [
              [null, { pv: "20", web: "20", ios: "0", android: "0" }],
              [null, 5],
            ],
          };
          return pipe;
        },
      },
    }));
    const emptyChain: Record<string, unknown> = {
      select: () => emptyChain,
      gte: () => emptyChain,
      lte: () => emptyChain,
      eq: () => emptyChain,
      neq: () => emptyChain,
      order: () => emptyChain,
      limit: () => Promise.resolve({ data: [], error: null }),
    };
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({ data: { countries: [], cities: [] }, error: null })),
        from: () => emptyChain,
      },
      supabaseReadOnly: null,
    }));

    vi.doUnmock("@/lib/analytics/trafficRollupService");
    const { getAdminTrafficAnalytics } = await import("@/lib/analytics/trafficRollupService");
    const analytics = await getAdminTrafficAnalytics(7, { fresh: true });
    expect(analytics.countries).toEqual([
      { countryCode: "NG", visits: 12, sharePct: 60 },
      { countryCode: "GH", visits: 8, sharePct: 40 },
    ]);
  });

  it("strips plaintext email/username from delete_user audit log and forwards req from POST /api/admin/users", async () => {
    const usersRoute = readRepo("app/api/admin/users/route.ts");
    expect(usersRoute).toContain("handleDeleteUser(adminEmail, userId, req)");

    const recordAuditMock = vi.fn<(...args: unknown[]) => Promise<{ ok: boolean }>>(async () => ({
      ok: true,
    }));
    vi.doMock("@/lib/admin/adminAudit", () => ({ recordAdminAudit: recordAuditMock }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      invalidateAdminRbacCache: vi.fn(async () => {}),
      isProtectedAdminAccount: vi.fn(async () => false),
    }));
    vi.doMock("@/lib/authHelper", () => ({ invalidateAuthStatusCache: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/storageCleaner", () => ({
      extractStoragePaths: vi.fn(() => []),
      purgeStorageMedia: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      scanDeletePattern: vi.fn(async () => 0),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateAllHighlights: vi.fn(async () => {}),
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    vi.doMock("@/lib/agent/agentCache", () => ({
      purgeDeletedUserFromAgentCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/auth0Management", () => ({
      deleteAuth0IdentitiesByEmail: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      deleteClickHouseUserData: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (name: string) => {
          if (name === "deactivate_user_atomic") {
            return {
              data: {
                success: true,
                notifications_sent: 1,
                referrer_email: null,
                referee_emails: [],
                mutual_holder_emails: [],
              },
              error: null,
            };
          }
          return { data: null, error: null };
        }),
        from: () => {
          const chain: Record<string, unknown> = {
            select: () => chain,
            eq: () => chain,
            delete: () => chain,
            maybeSingle: async () => ({
              data: {
                id: "u-pii-1",
                email: "secret@example.com",
                username: "secretuser",
                profileImage: null,
                referral_code: null,
              },
              error: null,
            }),
            then: (resolve: (v: unknown) => void) => Promise.resolve({ data: [], error: null }).then(resolve),
          };
          return chain;
        },
      },
    }));

    const { handleDeleteUser } = await import("@/lib/admin/adminUserSecurityActions");
    const req = new NextRequest("https://paayh.com/api/admin/users", {
      method: "POST",
      headers: { "user-agent": "Step10Test/1.0" },
    });
    const res = await handleDeleteUser("owner@paayh.com", "u-pii-1", req);
    expect(res.status).toBe(200);
    expect(recordAuditMock).toHaveBeenCalledTimes(1);
    const args = recordAuditMock.mock.calls[0];
    expect(args[1]).toBe("delete_user");
    expect(args[2]).toBe("u-pii-1");
    expect(JSON.stringify(args[5])).not.toContain("secret@example.com");
    expect(JSON.stringify(args[5])).not.toContain("secretuser");
    expect(args[5]).toMatchObject({ userId: "u-pii-1", hadUsername: true, usedRpc: true });
    expect(args[7]).toBe(req);
  });
});

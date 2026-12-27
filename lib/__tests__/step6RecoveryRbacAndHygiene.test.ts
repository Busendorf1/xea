import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const REPO_ROOT = path.resolve(__dirname, "../..");
const VALID_UUID_1 = "11111111-1111-4111-8111-111111111111";
const VALID_UUID_2 = "22222222-2222-4222-8222-222222222222";

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function makeChain(result: any = { data: null, error: null }) {
  const chain: any = {
    select: vi.fn(() => chain),
    insert: vi.fn(() => chain),
    update: vi.fn(() => chain),
    upsert: vi.fn(async () => result),
    delete: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    neq: vi.fn(() => chain),
    in: vi.fn(() => chain),
    is: vi.fn(() => chain),
    not: vi.fn(() => chain),
    or: vi.fn(() => chain),
    lt: vi.fn(() => chain),
    gte: vi.fn(() => chain),
    order: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    range: vi.fn(async () => result),
    single: vi.fn(async () => result),
    maybeSingle: vi.fn(async () => result),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

describe("Step 6 / H1.3 — storageRecovery & /api/admin/recovery", () => {
  const origUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const origKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
  });

  afterEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = origUrl;
    process.env.SUPABASE_SERVICE_ROLE_KEY = origKey;
    globalThis.fetch = origFetch;
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("enforces STORAGE_VERSIONED_BUCKETS, rejects path traversal & invalid versionId, and preserves bucket visibility", async () => {
    const fetchCalls: Array<{ url: string; method: string; body: any }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      fetchCalls.push({ url, method, body });

      if (method === "GET" && url.includes("/storage/v1/bucket/ad-media")) {
        return new Response(JSON.stringify({ id: "ad-media", name: "ad-media", public: false }), {
          status: 200,
        });
      }
      if (method === "PUT" && url.includes("/storage/v1/bucket/ad-media")) {
        return new Response(JSON.stringify({ message: "ok" }), { status: 200 });
      }
      if (method === "POST" && url.endsWith("/storage/v1/object/move")) {
        return new Response(JSON.stringify({ version: "v123" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as any;

    const {
      resolveAllowedVersionedBucket,
      sanitizeStorageObjectPath,
      isValidStorageVersionId,
      listStorageObjectVersions,
      restoreStorageObjectVersion,
      ensureStorageBucketVersioningAndLifecycle,
    } = await import("../utils/storageRecovery");

    expect(resolveAllowedVersionedBucket("ad-media")).toBe("ad-media");
    expect(resolveAllowedVersionedBucket("adds")).toBe("ad-media");
    expect(resolveAllowedVersionedBucket("dp")).toBe("dp");
    // "avatars" is a distinct Mobile bucket (no longer aliased to "dp") and is excluded from versioned restore until versioning is verified live.
    expect(resolveAllowedVersionedBucket("avatars")).toBeNull();
    expect(resolveAllowedVersionedBucket("secrets")).toBeNull();
    expect(resolveAllowedVersionedBucket("backups")).toBeNull();

    expect(sanitizeStorageObjectPath("folder/file.png")).toBe("folder/file.png");
    expect(sanitizeStorageObjectPath("../secret.png")).toBeNull();
    expect(sanitizeStorageObjectPath("a/./b.png")).toBeNull();
    expect(sanitizeStorageObjectPath("a//b.png")).toBeNull();
    expect(sanitizeStorageObjectPath("a\\b.png")).toBeNull();
    expect(sanitizeStorageObjectPath("a\0b.png")).toBeNull();
    expect(sanitizeStorageObjectPath("/leading.png")).toBeNull();
    expect(sanitizeStorageObjectPath("a/\x07b.png")).toBeNull();
    expect(sanitizeStorageObjectPath("%2e%2e/secret.png")).toBeNull();

    expect(isValidStorageVersionId("ver-1_2.3:abc")).toBe(true);
    expect(isValidStorageVersionId("../bad")).toBe(false);
    expect(isValidStorageVersionId("bad/id")).toBe(false);
    expect(isValidStorageVersionId("bad id")).toBe(false);

    // Disallowed bucket / unsafe path / bad versionId never call fetch
    expect(await listStorageObjectVersions("private-bucket", "a/b.png")).toEqual([]);
    expect(await listStorageObjectVersions("ad-media", "../escape.png")).toEqual([]);
    const badVer = await restoreStorageObjectVersion("ad-media", "a/b.png", "bad/ver?x=1");
    expect(badVer.restored).toBe(false);
    expect(fetchCalls).toHaveLength(0);

    // ensureStorageBucketVersioningAndLifecycle rejects disallowed buckets and preserves public: false
    const ensureRes = await ensureStorageBucketVersioningAndLifecycle(["ad-media", "secrets"], 30);
    expect(ensureRes[0]).toEqual({ bucket: "ad-media", ok: true });
    expect(ensureRes[1].ok).toBe(false);

    const putBucketCall = fetchCalls.find((c) => c.method === "PUT" && c.url.endsWith("/bucket/ad-media"));
    expect(putBucketCall?.body?.public).toBe(false);

    // restoreStorageObjectVersion handles missing updated_at/created_at without NaN sort bugs
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/object/list-v2/")) {
        return new Response(
          JSON.stringify({
            objects: [
              { name: "a.png", version: "v-no-ts", archived_at: "2026-01-01T00:00:00Z", is_delete_marker: false, is_versioned: true },
              { name: "a.png", version: "v-with-ts", archived_at: "2026-01-02T00:00:00Z", is_delete_marker: false, is_versioned: true, updated_at: "2026-01-02T00:00:00Z" },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/storage/v1/object/move")) {
        return new Response(JSON.stringify({ version: "v-with-ts" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as any;
    const restoredNoTs = await restoreStorageObjectVersion("ad-media", "a.png");
    expect(restoredNoTs.restored).toBe(true);
    expect(restoredNoTs.restoredVersionId).toBe("v-with-ts");
  });

  it("enforces bucket allowlist, traversal checks, UUID validation, and bounded page on /api/admin/recovery", async () => {
    const rangeMock = vi.fn(async () => ({ data: [], error: null }));
    const mockDb = {
      rpc: vi.fn(),
      from: vi.fn(() => {
        const c = makeChain({ data: [], error: null });
        c.range = rangeMock;
        return c;
      }),
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/security/adminGuard", () => ({ recordAdminAuditTrail: vi.fn(async () => ({ ok: true })) }));

    const { GET, POST } = await import("../../app/api/admin/recovery/route");

    expect(
      (await GET(new NextRequest("http://localhost:3000/api/admin/recovery?mode=storage_versions&bucket=evil&path=a.png"))).status
    ).toBe(400);
    expect(
      (await GET(new NextRequest("http://localhost:3000/api/admin/recovery?mode=storage_versions&bucket=ad-media&path=../secret.png"))).status
    ).toBe(400);
    expect(
      (await GET(new NextRequest("http://localhost:3000/api/admin/recovery?mode=detail&id=not-a-uuid"))).status
    ).toBe(400);

    // Huge page offset is clamped to MAX_PAGE (1000 * 30 = 30000)
    await GET(new NextRequest("http://localhost:3000/api/admin/recovery?page=999999"));
    expect(rangeMock).toHaveBeenCalledWith(30000, 30030);

    expect(
      (
        await POST(
          new NextRequest("http://localhost:3000/api/admin/recovery", {
            method: "POST",
            body: JSON.stringify({ action: "rollback_item", trashId: "bad-id" }),
          })
        )
      ).status
    ).toBe(400);
    expect(
      (
        await POST(
          new NextRequest("http://localhost:3000/api/admin/recovery", {
            method: "POST",
            body: JSON.stringify({ action: "rollback_batch", batchId: "bad-batch" }),
          })
        )
      ).status
    ).toBe(400);
    expect(
      (
        await POST(
          new NextRequest("http://localhost:3000/api/admin/recovery", {
            method: "POST",
            body: JSON.stringify({ action: "restore_storage_file", bucket: "evil", path: "a.png" }),
          })
        )
      ).status
    ).toBe(400);
    expect(
      (
        await POST(
          new NextRequest("http://localhost:3000/api/admin/recovery", {
            method: "POST",
            body: JSON.stringify({
              action: "restore_storage_file",
              bucket: "ad-media",
              path: "ok.png",
              versionId: "bad/ver",
            }),
          })
        )
      ).status
    ).toBe(400);
  });
});

describe("Step 6 / H1.4 — recoveryService & new SQL migration", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("does NOT fall back to JS on non-missing-RPC error, enforces allowlist/deactivated/related-row errors/race guard, and avoids scanDeletePattern('admin:*')", async () => {
    const scanDeletePatternMock = vi.fn(async () => 0);
    const incrMock = vi.fn(async () => 1);
    const delCalls: any[][] = [];
    const delMock = vi.fn(async (...args: any[]) => {
      delCalls.push(args);
      return 1;
    });

    let mode: "rpc_db_error" | "missing_rpc_bad_table" | "missing_rpc_deactivated" | "missing_rpc_rel_error" | "missing_rpc_race" | "rpc_ok" | "users_update_fields_rpc" | "users_insert_blocked" = "rpc_db_error";
    const fromCalls: string[] = [];

    const mockDb = {
      rpc: vi.fn(async () => {
        if (mode === "rpc_db_error") {
          return { data: null, error: { code: "57014", message: "statement timeout" } };
        }
        if (mode === "rpc_ok") {
          return {
            data: {
              success: true,
              id: VALID_UUID_1,
              batchId: VALID_UUID_2,
              sourceTable: "addsactive",
              sourceId: "ad-1",
              userEmail: "user@example.com",
              storageObjects: [],
            },
            error: null,
          };
        }
        if (mode === "users_update_fields_rpc") {
          return {
            data: {
              success: true,
              id: VALID_UUID_1,
              batchId: VALID_UUID_2,
              sourceTable: "users",
              sourceId: "user-1",
              userEmail: "user@example.com",
              storageObjects: [],
            },
            error: null,
          };
        }
        return { data: null, error: { code: "PGRST202", message: "Could not find function" } };
      }),
      from: vi.fn((table: string) => {
        fromCalls.push(table);
        if (table === "recovery_trash") {
          const chain = makeChain({ data: null, error: null });
          let isUpdate = false;
          chain.update = vi.fn(() => {
            isUpdate = true;
            return chain;
          });
          chain.maybeSingle = vi.fn(async () => {
            if (isUpdate) {
              if (mode === "missing_rpc_race") return { data: null, error: null };
              return { data: { id: VALID_UUID_1 }, error: null };
            }
            if (mode === "users_update_fields_rpc") {
              return {
                data: {
                  source_table: "users",
                  action_type: "cron_inactivity_reset",
                  restore_mode: "update_fields",
                },
                error: null,
              };
            }
            if (mode === "users_insert_blocked") {
              return {
                data: {
                  source_table: "users",
                  action_type: "admin_delete_user",
                  restore_mode: "insert",
                },
                error: null,
              };
            }
            if (mode === "missing_rpc_bad_table") {
              return {
                data: {
                  id: VALID_UUID_1,
                  source_table: "admin_roles",
                  action_type: "admin_delete_ad",
                  row_data: { id: "x" },
                  related_rows: [],
                  restored_at: null,
                },
                error: null,
              };
            }
            return {
              data: {
                id: VALID_UUID_1,
                batch_id: VALID_UUID_2,
                source_table: "addsactive",
                source_id: "ad-1",
                user_email: "user@example.com",
                action_type: "admin_delete_ad",
                row_data: { id: "ad-1" },
                related_rows: mode === "missing_rpc_rel_error" ? [{ table: "bidded_ads", rows: [{ id: "b1" }] }] : [],
                restored_at: null,
              },
              error: null,
            };
          });
          return chain;
        }
        if (table === "deactivated_users") {
          return makeChain({
            data: mode === "missing_rpc_deactivated" ? { email: "user@example.com" } : null,
            error: null,
          });
        }
        if (table === "forfeited_balances") {
          return makeChain({ data: [], error: null });
        }
        if (table === "bidded_ads") {
          return makeChain({
            data: null,
            error: mode === "missing_rpc_rel_error" ? { message: "fk violation" } : null,
          });
        }
        return makeChain({ data: { id: "ok" }, error: null });
      }),
    };

    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: { status: "ready", incr: incrMock, del: delMock },
      isRedisReady: () => true,
      scanDeletePattern: scanDeletePatternMock,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateAllHighlights: vi.fn(async () => {}),
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));

    const { rollbackRecoveryTrashItem } = await import("../services/recoveryService");

    // 1. Non-missing-RPC error aborts cleanly without JS fallback upsert
    mode = "rpc_db_error";
    const errRes = await rollbackRecoveryTrashItem(VALID_UUID_1, "admin@paayh.com");
    expect(errRes.success).toBe(false);
    expect(errRes.error).toContain("statement timeout");
    expect(fromCalls).not.toContain("addsactive");

    // 2. Disallowed table in JS fallback
    mode = "missing_rpc_bad_table";
    const badTableRes = await rollbackRecoveryTrashItem(VALID_UUID_1, "admin@paayh.com");
    expect(badTableRes.success).toBe(false);
    expect(badTableRes.error).toContain("Unsupported source_table");

    // 3. Deactivated user blocked in JS fallback
    mode = "missing_rpc_deactivated";
    const deactRes = await rollbackRecoveryTrashItem(VALID_UUID_1, "admin@paayh.com");
    expect(deactRes.success).toBe(false);
    expect(deactRes.error).toContain("permanently deleted");

    // 4. Related-row error aborts rollback
    mode = "missing_rpc_rel_error";
    const relErrRes = await rollbackRecoveryTrashItem(VALID_UUID_1, "admin@paayh.com");
    expect(relErrRes.success).toBe(false);
    expect(relErrRes.error).toContain("fk violation");

    // 5. Double-restore race (.is("restored_at", null) claim returns null)
    mode = "missing_rpc_race";
    const raceRes = await rollbackRecoveryTrashItem(VALID_UUID_1, "admin@paayh.com");
    expect(raceRes.success).toBe(false);
    expect(raceRes.error).toContain("already restored");

    // 6. Successful RPC bumps version keys (including admin:dual_auth:ver), uses single-key DEL, and NEVER calls scanDeletePattern("admin:*")
    mode = "rpc_ok";
    delCalls.length = 0;
    const okRes = await rollbackRecoveryTrashItem(VALID_UUID_1, "admin@paayh.com");
    expect(okRes.success).toBe(true);
    expect(scanDeletePatternMock).not.toHaveBeenCalled();
    expect(incrMock).toHaveBeenCalledWith("admin:campaigns:version");
    expect(incrMock).toHaveBeenCalledWith("admin:lists:version");
    expect(incrMock).toHaveBeenCalledWith("admin:dual_auth:ver");
    expect(delCalls.length).toBeGreaterThan(0);
    for (const args of delCalls) {
      expect(args).toHaveLength(1);
    }

    // 7. Reversible users/update_fields (cron_inactivity_reset) passes preCheck to RPC; users/insert is blocked
    mode = "users_update_fields_rpc";
    const usersFieldRes = await rollbackRecoveryTrashItem(VALID_UUID_1, "admin@paayh.com");
    expect(usersFieldRes.success).toBe(true);

    mode = "users_insert_blocked";
    const usersInsertRes = await rollbackRecoveryTrashItem(VALID_UUID_1, "admin@paayh.com");
    expect(usersInsertRes.success).toBe(false);
    expect(usersInsertRes.error).toContain("Permanent account deletions");
  });

  it("verifies new SQL migration includes expanded blocklist and pinned pg_temp-safe search_path", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261226210000_harden_recovery_rpcs_and_search_path.sql"
    );
    expect(sql).toContain("'user_deactivate'");
    expect(sql).toContain("'admin_delete_user'");
    expect(sql).toContain("'report_ban_advertiser'");
    expect(sql).toContain("'account_deactivation'");
    expect(sql).toContain("'cron_dormancy_forfeiture'");

    const matches = sql.match(/SET search_path = pg_catalog, public, pg_temp/g) || [];
    expect(matches.length).toBeGreaterThanOrEqual(5);
    expect(sql).toContain("purge_expired_recovery_trash");
    expect(sql).toContain("delete_expired_notifications");
  });
});

describe("Step 6 / H1.5 — adminGuard", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/security/adminGuard");
    vi.doUnmock("@/lib/security/adminRbac");
    vi.doUnmock("@/lib/security/securitySignals");
  });

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("includes payout/unpause actions in velocity fallback, orders desc, validates amountNaira, and guards newState spread", async () => {
    let capturedIn: any[] = [];
    let orderCalledWith: any[] = [];
    let insertedAudit: any = null;

    let dbAuditRows: any[] = [];
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === "admin_audit_logs") {
          const chain = makeChain({ data: dbAuditRows, error: null });
          chain.in = vi.fn((_col: string, vals: any[]) => {
            capturedIn = vals;
            return chain;
          });
          chain.order = vi.fn((col: string, opts: any) => {
            orderCalledWith = [col, opts];
            return chain;
          });
          chain.insert = vi.fn(async (rows: any[]) => {
            insertedAudit = rows[0];
            return { error: null };
          });
          return chain;
        }
        return makeChain({ data: { id: "req-1" }, error: null });
      }),
    };

    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: { status: "close" },
      isRedisReady: () => false,
    }));

    const {
      checkAdminVelocityLimit,
      createPendingAdminRequest,
      recordAdminAuditTrail,
    } = await import("../security/adminGuard");

    const vel = await checkAdminVelocityLimit("admin@paayh.com", 5000);
    expect(vel.allowed).toBe(true);
    expect(capturedIn).toContain("admin_payout_retry_single");
    expect(capturedIn).toContain("admin_payout_retry_bulk");
    expect(capturedIn).toContain("admin_payout_batch");
    expect(capturedIn).toContain("request_unpause_circuit_breaker");
    expect(orderCalledWith).toEqual(["created_at", { ascending: false }]);

    await expect(
      createPendingAdminRequest({
        actionType: "balance_adjustment",
        requestedBy: "admin@paayh.com",
        targetIdentifier: "u1",
        amountNaira: -10,
        reason: "bad",
      })
    ).rejects.toThrow("amountNaira");

    await expect(
      createPendingAdminRequest({
        actionType: "balance_adjustment",
        requestedBy: "admin@paayh.com",
        targetIdentifier: "u1",
        amountNaira: Number.NaN,
        reason: "bad",
      })
    ).rejects.toThrow("amountNaira");

    // Array/string/primitive newState must NOT spread numeric indices into new_state
    await recordAdminAuditTrail({
      adminEmail: "admin@paayh.com",
      action: "test_array_state",
      reason: "test",
      newState: ["a", "b"],
    });
    expect(insertedAudit.new_state).not.toHaveProperty("0");
    expect(insertedAudit.new_state).toHaveProperty("_security_context");

    await recordAdminAuditTrail({
      adminEmail: "admin@paayh.com",
      action: "test_string_state",
      reason: "test",
      newState: "oops",
    });
    expect(insertedAudit.new_state).not.toHaveProperty("0");
    expect(insertedAudit.new_state).toHaveProperty("_security_context");

    // Circular newState must NOT throw — returns { ok: false, error }
    const circ: any = { name: "loop" };
    circ.self = circ;
    const circRes = await recordAdminAuditTrail({
      adminEmail: "admin@paayh.com",
      action: "test_circ_state",
      reason: "test",
      newState: circ,
    });
    expect(circRes.ok).toBe(false);

    // Null balance in DB velocity rows must NOT coerce to 0 and bypass daily cap
    dbAuditRows = [
      {
        action: "admin_payout_batch",
        created_at: new Date().toISOString(),
        previous_state: { balance: null },
        new_state: { balance: null, amountNaira: 190000 },
      },
    ];
    const blockedNullBal = await checkAdminVelocityLimit("admin@paayh.com", 20000);
    expect(blockedNullBal.allowed).toBe(false);
    expect(blockedNullBal.code).toBe("DAILY_LIMIT");
    expect(blockedNullBal.currentDailyTotal).toBe(190000);
  });

  it("verifies adminPayoutActions and adminPayoutRetryActions write authoritative amountNaira", () => {
    const batchSrc = readRepoFile("lib/admin/adminPayoutActions.ts");
    const retrySrc = readRepoFile("lib/admin/adminPayoutRetryActions.ts");
    expect(batchSrc).toContain("amountNaira: isTestMode ? 0 : Math.round(runningTotal * 100) / 100");
    expect(retrySrc).toContain("amountNaira: isTestMode ? 0 : Math.round(runningTotal * 100) / 100");
    expect(retrySrc).toContain("amountNaira: isTestMode ? 0 : Math.round(withdrawAmount * 100) / 100");
  });
});

describe("Step 6 / H1.8 — adminRbac cache invalidation, CIDR allowlist & atomic watchout", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/security/adminRbac");
    vi.doUnmock("@/lib/security/securitySignals");
  });

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("invalidates admin:rbac cache, matches canonicalized IPs + IPv4/IPv6 CIDR, and uses atomic Lua burst counter", async () => {
    const delMock = vi.fn(async () => 1);
    const evalMock = vi.fn(async () => 10);

    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        del: delMock,
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        eval: evalMock,
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      recordSecuritySignal: vi.fn(async () => {}),
    }));

    const {
      invalidateAdminRbacCache,
      isAdminIpAllowed,
      monitorCompromisedAdminAction,
    } = await import("../security/adminRbac");

    await invalidateAdminRbacCache("  Admin@Paayh.COM ");
    expect(delMock).toHaveBeenCalledWith("admin:rbac:admin@paayh.com");

    const mkReq = (ip: string) =>
      new NextRequest("https://paayh.com/api/admin/users", { headers: { "x-real-ip": ip } });

    const baseAccess = {
      email: "admin@paayh.com",
      role: "L4_SUPER_ADMIN" as const,
      isActive: true,
      allowedIps: ["203.0.113.0/24", "2001:db8::/32"],
      maxSingleApprovalNgn: 100_000,
      source: "db" as const,
    };

    expect(isAdminIpAllowed(baseAccess, mkReq("203.0.113.42"))).toBe(true);
    expect(isAdminIpAllowed(baseAccess, mkReq("::ffff:203.0.113.99"))).toBe(true);
    expect(isAdminIpAllowed(baseAccess, mkReq("0:0:0:0:0:ffff:203.0.113.42"))).toBe(true);
    expect(isAdminIpAllowed(baseAccess, mkReq("::ffff:cb00:712a"))).toBe(true);
    expect(isAdminIpAllowed(baseAccess, mkReq("203.0.114.1"))).toBe(false);
    expect(isAdminIpAllowed(baseAccess, mkReq("2001:0DB8::1"))).toBe(true);
    expect(isAdminIpAllowed(baseAccess, mkReq("2001:0db9::1"))).toBe(false);

    const watch = await monitorCompromisedAdminAction({
      adminEmail: "admin@paayh.com",
      action: "test_action",
      req: mkReq("203.0.113.42"),
    });
    expect(evalMock).toHaveBeenCalledTimes(1);
    expect(watch.suspicious).toBe(true);
    expect(watch.reasons).toContain("admin_burst_mutations(10/2m)");
  });
});

describe("Step 6 / H1.9 — securitySignals IP validation, CROSSSLOT-safe acknowledge & subnet self-block", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/security/securitySignals");
    vi.doUnmock("@/lib/security/adminRbac");
    vi.doUnmock("@/lib/security/adminGuard");
  });

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("rejects private IPv4s, link-local, expanded IPv6 loopback/unspecified/ULA/link-local, and deletes keys individually on acknowledge", async () => {
    const delCalls: any[][] = [];
    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        del: vi.fn(async (...args: any[]) => {
          delCalls.push(args);
          return 1;
        }),
      },
      isRedisReady: () => true,
    }));

    const { isLoopbackOrInvalidIp, acknowledgeSecuritySignal } = await import(
      "../security/securitySignals"
    );

    // Must reject exact private/reserved IPv4s & /24s
    for (const bad of [
      "10.0.0.1",
      "10.255.255.255",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.50",
      "169.254.10.20",
      "169.254.10.0/24",
      "127.0.0.5",
      "0.0.0.0",
      "::",
      "0:0:0:0:0:0:0:0",
      "::1",
      "0:0:0:0:0:0:0:1",
      "fe80::1",
      "FE80:0:0:0:1::1",
      "fc00::1",
      "fd12:3456::1",
      "::ffff:10.0.0.1",
      "::ffff:192.168.1.1",
    ]) {
      expect(isLoopbackOrInvalidIp(bad), `expected ${bad} to be rejected`).toBe(true);
    }

    // Valid public IPs & /24s allowed
    for (const good of ["203.0.113.5", "198.51.100.0/24", "172.32.0.1", "2001:db8::1"]) {
      expect(isLoopbackOrInvalidIp(good), `expected ${good} to be allowed`).toBe(false);
    }

    // acknowledgeSecuritySignal issues single-key DEL calls (no multi-key CROSSSLOT)
    const ok = await acknowledgeSecuritySignal("wallet_pin_failed");
    expect(ok).toBe(true);
    expect(delCalls.length).toBeGreaterThanOrEqual(14);
    for (const args of delCalls) {
      expect(args).toHaveLength(1);
    }

    // Synchronous throw from redisConnection.del must not escape acknowledgeSecuritySignal
    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        del: vi.fn(() => {
          throw new Error("SYNC_CLUSTER_ERROR");
        }),
      },
      isRedisReady: () => true,
    }));
    const sigSyncMod = await import("../security/securitySignals");
    await expect(sigSyncMod.acknowledgeSecuritySignal("wallet_pin_failed")).resolves.toBe(true);
  });

  it("evicts oldest entries instead of clearing all dedup keys when >5,000 signals arrive", async () => {
    vi.doMock("@/lib/redis", () => ({
      default: { status: "close" },
      isRedisReady: () => false,
    }));
    const sigMod = await import("../security/securitySignals");
    sigMod.resetInMemorySecurityTelemetryForTests();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Seed 5,001 unique events (triggers oldest-entry eviction down to 4,000)
      for (let i = 0; i < 5001; i++) {
        await sigMod.recordSecuritySignal("rate_limit_exceeded", {
          ip: `203.0.113.${(i % 250) + 1}`,
          detail: `burst-${i}`,
        });
      }

      // Immediately repeating the newest key (burst-5000) MUST still be deduplicated
      const snapBefore = await sigMod.getSecuritySignalsSnapshot({ fresh: true });
      const recentBurstBefore = snapBefore.recentEvents.filter((e) => e.detail === "burst-5000").length;
      expect(recentBurstBefore).toBe(1);

      await sigMod.recordSecuritySignal("rate_limit_exceeded", {
        ip: `203.0.113.${(5000 % 250) + 1}`,
        detail: "burst-5000",
      });
      const snapAfter = await sigMod.getSecuritySignalsSnapshot({ fresh: true });
      const recentBurstAfter = snapAfter.recentEvents.filter((e) => e.detail === "burst-5000").length;
      expect(recentBurstAfter).toBe(1);

      // Oldest key (burst-0) was evicted, so repeating it records a fresh recent event
      await sigMod.recordSecuritySignal("rate_limit_exceeded", {
        ip: "203.0.113.1",
        detail: "burst-0",
      });
      const snapAfterOld = await sigMod.getSecuritySignalsSnapshot({ fresh: true });
      expect(snapAfterOld.recentEvents.some((e) => e.detail === "burst-0")).toBe(true);
    } finally {
      warnSpy.mockRestore();
      sigMod.resetInMemorySecurityTelemetryForTests();
    }
  });

  it("rejects blocking a /24 subnet containing the caller's own IP on POST /api/admin/security-signals", async () => {
    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
      isProtectedAdminAccount: vi.fn(async () => false),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async () => ({ ok: true })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {},
      isRedisReady: () => false,
    }));

    const { POST } = await import("../../app/api/admin/security-signals/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/admin/security-signals", {
        method: "POST",
        headers: { "x-real-ip": "198.51.100.42" },
        body: JSON.stringify({ action: "block_ip", ip: "198.51.100.0/24" }),
      })
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("subnet");
  });
});

describe("Step 6 — Neighboring Section 1 hygiene", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/security/adminRbac");
    vi.doUnmock("@/lib/security/adminGuard");
    vi.doUnmock("@/lib/security/securitySignals");
    vi.doUnmock("@/lib/services/recoveryService");
  });

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("payouts/cap does not emit duplicate admin_access_denied signal", async () => {
    const signalMock = vi.fn(async () => {});
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "low@paayh.com"),
    }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: null,
        access: null,
        response: new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }),
      })),
      monitorCompromisedAdminAction: vi.fn(async () => ({ suspicious: false, reasons: [] })),
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      recordSecuritySignal: signalMock,
    }));

    const { GET } = await import("../../app/api/admin/payouts/cap/route");
    const res = await GET(new NextRequest("https://paayh.com/api/admin/payouts/cap"));
    expect(res.status).toBe(403);
    expect(signalMock).not.toHaveBeenCalled();
  });

  it("help-tickets validates JSON, UUID, page bound, aborts delete on archive failure, rejects closed reply, verifies row updated, and redacts raw replyText from audit reason", async () => {
    let archiveResult: string | null = null;
    let ticketStatus = "open";
    let returnRowOnDelete: any = { id: VALID_UUID_1 };
    let returnRowOnReply: any = { id: VALID_UUID_1 };
    const auditLogs: any[] = [];
    const rangeMock = vi.fn(async () => ({ data: [], count: 0, error: null }));

    const mockDb = {
      from: vi.fn(() => {
        const chain = makeChain({ data: null, error: null });
        chain.range = rangeMock;
        let op: "select" | "update" | "delete" = "select";
        chain.update = vi.fn(() => {
          op = "update";
          return chain;
        });
        chain.delete = vi.fn(() => {
          op = "delete";
          return chain;
        });
        chain.maybeSingle = vi.fn(async () => {
          if (op === "delete") return { data: returnRowOnDelete, error: null };
          if (op === "update") return { data: returnRowOnReply, error: null };
          return { data: { id: VALID_UUID_1, status: ticketStatus, user_email: "u@e.com" }, error: null };
        });
        return chain;
      }),
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      scanDeletePattern: vi.fn(async () => 0),
    }));
    vi.doMock("@/lib/services/recoveryService", () => ({
      archiveRowsToRecoveryTrash: vi.fn(async () => archiveResult),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async (entry: any) => {
        auditLogs.push(entry);
        return { ok: true };
      }),
    }));

    const { GET, POST } = await import("../../app/api/admin/help-tickets/route");

    // 1. Bounded page offset
    await GET(new NextRequest("https://paayh.com/api/admin/help-tickets?page=999999&limit=10"));
    expect(rangeMock).toHaveBeenCalledWith(10000, 10009);

    // 2. Malformed JSON -> 400
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/admin/help-tickets", {
            method: "POST",
            body: "{not-json",
          })
        )
      ).status
    ).toBe(400);

    // 3. Invalid UUID -> 400
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/admin/help-tickets", {
            method: "POST",
            body: JSON.stringify({ action: "delete", ticketId: "abc" }),
          })
        )
      ).status
    ).toBe(400);

    // 4. Delete aborts when archiveRowsToRecoveryTrash returns null -> 500
    archiveResult = null;
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/admin/help-tickets", {
            method: "POST",
            body: JSON.stringify({ action: "delete", ticketId: VALID_UUID_1 }),
          })
        )
      ).status
    ).toBe(500);

    // 5. Delete verifies row deleted -> 404
    archiveResult = VALID_UUID_2;
    returnRowOnDelete = null;
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/admin/help-tickets", {
            method: "POST",
            body: JSON.stringify({ action: "delete", ticketId: VALID_UUID_1 }),
          })
        )
      ).status
    ).toBe(404);

    // 6. Reply > 2000 chars -> 400
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/admin/help-tickets", {
            method: "POST",
            body: JSON.stringify({ action: "reply", ticketId: VALID_UUID_1, replyText: "x".repeat(2001) }),
          })
        )
      ).status
    ).toBe(400);

    // 7. Reply to closed ticket -> 400
    ticketStatus = "closed";
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/admin/help-tickets", {
            method: "POST",
            body: JSON.stringify({ action: "reply", ticketId: VALID_UUID_1, replyText: "Hello" }),
          })
        )
      ).status
    ).toBe(400);

    // 8. Reply verifies row updated -> 404
    ticketStatus = "open";
    returnRowOnReply = null;
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/admin/help-tickets", {
            method: "POST",
            body: JSON.stringify({ action: "reply", ticketId: VALID_UUID_1, replyText: "Hello" }),
          })
        )
      ).status
    ).toBe(404);

    // 9. Successful reply does NOT store raw replyText in audit reason
    returnRowOnReply = { id: VALID_UUID_1 };
    const secretReply = "Sensitive support reply PII 987654321";
    const okRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "reply", ticketId: VALID_UUID_1, replyText: secretReply }),
      })
    );
    expect(okRes.status).toBe(200);
    const lastAudit = auditLogs.at(-1);
    expect(lastAudit.reason).not.toContain(secretReply);
    expect(lastAudit.reason).toContain(`${secretReply.length} chars`);
  });
});

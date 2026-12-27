import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const REPO_ROOT = path.resolve(__dirname, "../..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

describe("1. Storage Bucket Fixes, Object Versioning & Restore Helpers", () => {
  it("verifies upload-url allows dp (not nonexistent avatars) and cancel/route.ts purges ad-media (not adds)", () => {
    const uploadUrlSrc = readRepoFile("app/api/campaigns/upload-url/route.ts");
    expect(uploadUrlSrc).toContain('new Set(["ad-media", "news", "dp"])');
    expect(uploadUrlSrc).not.toContain('"avatars"');

    const cancelSrc = readRepoFile("app/api/campaigns/cancel/route.ts");
    expect(cancelSrc).not.toContain('purgeStorageMedia(draftAd.ad_media, "adds")');
    expect(cancelSrc).not.toContain('purgeStorageMedia(activeAd.ad_media, "adds")');
    expect(cancelSrc).toContain('"ad-media"');
    expect(cancelSrc).toContain("archiveRowsToRecoveryTrash");
  });

  it("extractStoragePaths & normalizeStorageBucketName normalize aliases and extract CDN/Storage paths", async () => {
    const { extractStoragePaths, normalizeStorageBucketName } = await import(
      "../utils/storageCleaner"
    );

    expect(normalizeStorageBucketName("adds")).toBe("ad-media");
    expect(normalizeStorageBucketName("avatars")).toBe("avatars");
    expect(normalizeStorageBucketName("dp")).toBe("dp");
    expect(normalizeStorageBucketName("news")).toBe("news");

    expect(
      extractStoragePaths(
        "https://xyz.supabase.co/storage/v1/object/public/ad-media/123_clip.mp4?v=1,https://paayh.com/cdn/storage/ad-media/hero.png",
        "adds"
      )
    ).toEqual(["123_clip.mp4", "hero.png"]);
  });

  it("restoreStorageObjectVersion restores deleted file using list-v2 noncurrent version + move(sourceVersionId)", async () => {
    const origUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const origKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const origFetch = globalThis.fetch;

    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";

    const fetchCalls: Array<{ url: string; method: string; body: any }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      fetchCalls.push({ url, method: init?.method || "GET", body });

      if (url.includes("/object/list-v2/")) {
        return new Response(
          JSON.stringify({
            objects: [
              {
                name: "folder/pic.png",
                version: "del-marker-v2",
                archived_at: null,
                is_delete_marker: true,
                is_versioned: true,
                updated_at: "2026-12-08T12:00:00Z",
              },
              {
                name: "folder/pic.png",
                version: "orig-content-v1",
                archived_at: "2026-12-08T12:00:00Z",
                is_delete_marker: false,
                is_versioned: true,
                updated_at: "2026-12-08T11:00:00Z",
              },
            ],
          }),
          { status: 200 }
        );
      }

      if (url.endsWith("/storage/v1/object/move")) {
        return new Response(
          JSON.stringify({ message: "Successfully moved", version: "restored-v3" }),
          { status: 200 }
        );
      }

      return new Response("{}", { status: 404 });
    }) as any;

    try {
      const { restoreStorageObjectVersion } = await import("../utils/storageRecovery");
      const res = await restoreStorageObjectVersion("ad-media", "folder/pic.png");
      expect(res.restored).toBe(true);
      expect(res.restoredVersionId).toBe("restored-v3");
      expect(fetchCalls).toHaveLength(2);
      expect(fetchCalls[1].body).toEqual({
        bucketId: "ad-media",
        sourceKey: "folder/pic.png",
        destinationKey: "folder/pic.png",
        sourceVersionId: "orig-content-v1",
      });
    } finally {
      process.env.NEXT_PUBLIC_SUPABASE_URL = origUrl;
      process.env.SUPABASE_SERVICE_ROLE_KEY = origKey;
      globalThis.fetch = origFetch;
    }
  });
});

describe("2. 30-Day Recovery Trash Service, SQL Migration & Admin Rollback API", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("verifies SQL migration covers recovery_trash, RLS lockdown, all cron/delete RPCs, and 1-click rollback RPCs", () => {
    const sql = readRepoFile("supabase/migrations/20261208040000_recovery_trash_30day_rollback.sql");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.recovery_trash");
    expect(sql).toContain("INTERVAL '30 days'");
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("delete_expired_completed_ads()");
    expect(sql).toContain("delete_expired_news()");
    expect(sql).toContain("delete_resolved_help_tickets()");
    expect(sql).toContain("delete_expired_notifications()");
    expect(sql).toContain("reset_inactive_monetized_users()");
    expect(sql).toContain("deactivate_user_atomic(p_email TEXT)");
    expect(sql).toContain("forfeit_dormant_user_balances_60_days()");
    expect(sql).toContain("restore_recovery_trash_item(");
    expect(sql).toContain("restore_recovery_trash_batch(");
    expect(sql).toContain("purge_expired_recovery_trash(");
    expect(sql).not.toMatch(/ILIKE/i);
  });

  it("verifies all destructive routes & cron jobs archive rows into recovery_trash before deletion", () => {
    const expectedFiles = [
      "lib/services/cleanupService.ts",
      "app/api/cron/database-cleanup/route.ts",
      "app/api/campaigns/cancel/route.ts",
      "app/api/highlights/delete/route.ts",
      "lib/admin/adminCampaignAdActions.ts",
      "lib/admin/adminCampaignHighlightActions.ts",
      "app/api/admin/campaign-insights/route.ts",
      "app/api/admin/help-tickets/route.ts",
      "app/api/admin/reports/route.ts",
      "app/api/admin/bookmark-messages/route.ts",
    ];
    for (const f of expectedFiles) {
      expect(readRepoFile(f)).toContain("archiveRowsToRecoveryTrash");
    }
    expect(readRepoFile("lib/cron/databaseCleanupTasks.ts")).toContain("ctx.archiveRows(");

    // Account deletions are intentionally permanent with NO recovery_trash snapshot and keyed HMAC-SHA-256 pseudonymisation
    for (const permDeleteFile of [
      "app/api/profile/deactivate/route.ts",
      "lib/admin/adminUserSecurityActions.ts",
    ]) {
      const src = readRepoFile(permDeleteFile);
      expect(src).not.toContain("archiveRowsToRecoveryTrash");
      expect(src).toContain("deleted_hmac_");
      expect(src).toContain("createHmac");
    }

    const edgeEngagementSrc = readRepoFile("supabase/functions/campaigns-action/engagementManage.ts");
    expect(edgeEngagementSrc).toContain("archiveRowsToRecoveryTrashEdge");
    expect(readRepoFile("app/api/cron/database-cleanup/route.ts")).toContain(
      "purgeExpiredRecoveryTrash"
    );
  });

  it("/api/admin/recovery rejects non-admins (403), lists with exact filters & ZERO .ilike, and triggers 1-click item/batch rollback", async () => {
    let isAdmin = false;
    const rpcCalls: Array<{ fn: string; params: any }> = [];
    const eqCalls: Array<[string, unknown]> = [];
    const auditCalls: Array<Record<string, any>> = [];
    const trashId = "11111111-1111-4111-8111-111111111111";
    const batchId = "22222222-2222-4222-8222-222222222222";

    const mockDb = {
      rpc: vi.fn(async (fn: string, params: any) => {
        rpcCalls.push({ fn, params });
        if (fn === "restore_recovery_trash_item") {
          return {
            data: {
              success: true,
              id: trashId,
              batchId,
              sourceTable: "addsactive",
              sourceId: "ad-99",
              userEmail: "adv@example.com",
              storageObjects: [],
            },
            error: null,
          };
        }
        if (fn === "restore_recovery_trash_batch") {
          return {
            data: {
              success: true,
              batchId,
              restoredCount: 4,
              failedCount: 0,
              storageObjects: [],
              userEmails: ["adv@example.com"],
              sourceTables: ["addsactive"],
              adIds: ["ad-99"],
            },
            error: null,
          };
        }
        if (fn === "purge_expired_recovery_trash") {
          return {
            data: {
              success: true,
              partitionsDropped: 2,
              rowsDeleted: 4000,
              hasMore: true,
            },
            error: null,
          };
        }
        return { data: 12, error: null };
      }),
      from: vi.fn(() => {
        const chain: any = {
          select: vi.fn(() => chain),
          is: vi.fn(() => chain),
          not: vi.fn(() => chain),
          in: vi.fn(() => chain),
          or: vi.fn(() => chain),
          eq: vi.fn((col: string, val: unknown) => {
            eqCalls.push([col, val]);
            return chain;
          }),
          order: vi.fn(() => chain),
          limit: vi.fn(async () => ({ data: [], error: null })),
          maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          range: vi.fn(async () => ({
            data: [
              {
                id: trashId,
                batch_id: batchId,
                action_type: "cron_expired_completed_ad",
                source_table: "completed_ads",
                source_id: "ad-99",
                user_email: "adv@example.com",
                title: "Recovered promo",
                storage_objects: [{ bucket: "ad-media", path: "clip.mp4" }],
                restore_mode: "insert",
                deleted_by: "cron:database-cleanup",
                reason: "Expired",
                deleted_at: "2026-12-08T10:00:00.000Z",
                expires_at: "2027-01-07T10:00:00.000Z",
                restored_at: null,
                restored_by: null,
              },
            ],
            error: null,
          })),
        };
        return chain;
      }),
    };

    vi.doMock("@/lib/authHelper", () => ({
      verifyAdminUser: vi.fn(async () => (isAdmin ? { email: "admin@paayh.com" } : null)),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { status: "ready", del: vi.fn(async () => 1) },
      isRedisReady: vi.fn(() => true),
      scanDeletePattern: vi.fn(async () => 1),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateAllHighlights: vi.fn(async () => {}),
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async (entry: Record<string, any>) => {
        auditCalls.push(entry);
      }),
    }));

    const { GET, POST } = await import("../../app/api/admin/recovery/route");

    // 1. Forbidden without admin
    const unauthRes = await GET(new NextRequest("http://localhost:3000/api/admin/recovery"));
    expect(unauthRes.status).toBe(403);

    // 2. Authorized list with exact email filter
    isAdmin = true;
    const listRes = await GET(
      new NextRequest(
        "http://localhost:3000/api/admin/recovery?page=0&status=pending&search=Adv@Example.com"
      )
    );
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.items).toHaveLength(1);
    expect(listJson.hasMore).toBe(false);
    expect(eqCalls).toContainEqual(["user_email", "adv@example.com"]);

    // 3. 1-Click Item Rollback
    const itemRollbackRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/recovery", {
        method: "POST",
        body: JSON.stringify({ action: "rollback_item", trashId }),
      })
    );
    expect(itemRollbackRes.status).toBe(200);
    expect(rpcCalls[0]).toEqual({
      fn: "restore_recovery_trash_item",
      params: { p_trash_id: trashId, p_admin_email: "admin@paayh.com" },
    });
    expect(auditCalls.at(-1)?.action).toBe("rollback_recovery_item");

    // 4. 1-Click Batch Rollback
    const batchRollbackRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/recovery", {
        method: "POST",
        body: JSON.stringify({ action: "rollback_batch", batchId }),
      })
    );
    expect(batchRollbackRes.status).toBe(200);
    const batchJson = await batchRollbackRes.json();
    expect(batchJson.restoredCount).toBe(4);
    expect(rpcCalls[1]).toEqual({
      fn: "restore_recovery_trash_batch",
      params: { p_batch_id: batchId, p_admin_email: "admin@paayh.com" },
    });
    expect(auditCalls.at(-1)?.action).toBe("rollback_recovery_batch");

    // 5. 500M+ Purge Expired returns partitionsDropped, purgedCount & hasMore
    const purgeRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/recovery", {
        method: "POST",
        body: JSON.stringify({ action: "purge_expired" }),
      })
    );
    expect(purgeRes.status).toBe(200);
    const purgeJson = await purgeRes.json();
    expect(purgeJson.partitionsDropped).toBe(2);
    expect(purgeJson.purgedCount).toBe(4000);
    expect(purgeJson.hasMore).toBe(true);
    expect(rpcCalls[2]).toEqual({
      fn: "purge_expired_recovery_trash",
      params: { p_limit: 2000, p_max_batches: 10 },
    });
    expect(auditCalls.at(-1)?.action).toBe("purge_expired_recovery_trash");
  });

  it("verifies 500M+ partitioned recovery_trash migration (O(1) partition drop + unconditional expires_at index + SKIP LOCKED)", () => {
    const sql500m = readRepoFile(
      "supabase/migrations/20261208050000_recovery_trash_500m_partition_and_fast_purge.sql"
    );
    expect(sql500m).toContain("PARTITION BY RANGE (deleted_at)");
    expect(sql500m).toContain("idx_recovery_trash_expires_all");
    expect(sql500m).toContain("idx_recovery_trash_deleted_desc");
    expect(sql500m).toContain("ensure_recovery_trash_partitions");
    expect(sql500m).toContain("DROP TABLE IF EXISTS public.%I");
    expect(sql500m).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql500m).toContain("'partitionsDropped'");
    expect(sql500m).toContain("'hasMore'");
    expect(sql500m).not.toMatch(/\bILIKE\b/i);
  });

  it("verifies Admin UI wiring for Recovery (30d Trash) tab", () => {
    const tabSrc = readRepoFile("components/AdminDashboardClient/AdminRecoveryTab.tsx");
    const layoutSrc = readRepoFile("components/AdminDashboardClient/AdminLayoutAndCampaignTabs.tsx");
    const pageSrc = readRepoFile("components/AdminDashboardClient/page.tsx");

    expect(tabSrc).toContain("/api/admin/recovery");
    expect(tabSrc).toContain("rollback_item");
    expect(tabSrc).toContain("rollback_batch");
    expect(tabSrc).toContain("restore_storage_file");
    expect(layoutSrc).toContain('"recovery"');
    expect(layoutSrc).toContain("Recovery (30d Trash)");
    expect(pageSrc).toContain("AdminRecoveryTab");
    expect(pageSrc).toContain('s.activeTab === "recovery"');
  });
});

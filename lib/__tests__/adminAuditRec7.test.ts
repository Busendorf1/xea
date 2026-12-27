import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const VALID_UUID_1 = "11111111-1111-4111-8111-111111111111";
const VALID_UUID_2 = "22222222-2222-4222-8222-222222222222";

describe("Rec #7: Campaigns, Direct Posts, Highlights, Reports, Storage Recovery, Campaign Insights & Queue Safety", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  describe("1. /api/admin/reports (block_advertiser hardening)", () => {
    it("requires users:manage, invokes perm_ban_user_atomic, projects ad_type/is_admin_post/country, revokes sessions, protects active admin_roles, and binds ad_reports update", async () => {
      const selectCols: Array<{ table: string; cols: string }> = [];
      const userUpdates: Array<Record<string, any>> = [];
      const deactivatedUpserts: Array<Record<string, any>> = [];
      const sessionUpdates: Array<Record<string, any>> = [];
      const reportEqFilters: Array<[string, any]> = [];
      const evictCalls: Array<{ id: string; meta: any }> = [];
      let failAddsUpdate = false;
      let callerRole = "L4_SUPER_ADMIN";
      const activeAdminRoleEmails = new Set<string>(["ops@paayh.com"]);

      const mockRpc = vi.fn(async () => ({
        data: {
          success: true,
          already_perm_banned: false,
          forfeited: true,
          forfeited_amount: 1200,
          forfeiture_id: "forf-1",
          reference: "PERM-BAN-FORFEIT-u1-abc",
          email: "bad@example.com",
          status: "perm_banned",
        },
        error: null,
      }));

      const mockDb = {
        rpc: mockRpc,
        from: vi.fn((table: string) => {
          const filters: Record<string, any> = {};
          const chain: any = {
            select: vi.fn((cols: string) => {
              selectCols.push({ table, cols });
              return chain;
            }),
            eq: vi.fn((col: string, val: any) => {
              filters[col] = val;
              return chain;
            }),
            is: vi.fn(() => chain),
            limit: vi.fn(async () => {
              if (table === "addsactive") {
                return {
                  data: [
                    {
                      id: "ad-1",
                      ad_type: "corporate",
                      is_admin_post: true,
                      country: "Nigeria",
                    },
                  ],
                  error: null,
                };
              }
              return { data: [], error: null };
            }),
            maybeSingle: vi.fn(async () => {
              if (table === "admin_roles") {
                const email = String(filters.email || "").toLowerCase();
                if (email === "admin@paayh.com") {
                  return {
                    data: { email, role: callerRole, is_active: true },
                    error: null,
                  };
                }
                return {
                  data: activeAdminRoleEmails.has(email)
                    ? { email, role: "L3_FINANCE_RISK", is_active: true }
                    : null,
                  error: null,
                };
              }
              if (table === "users") {
                const email = String(filters.email || "").toLowerCase();
                return {
                  data: { id: "u-bad-1", email, ad_account_status: "active" },
                  error: null,
                };
              }
              return { data: null, error: null };
            }),
            update: vi.fn((patch: Record<string, any>) => {
              if (table === "users") userUpdates.push(patch);
              if (table === "user_sessions") sessionUpdates.push(patch);
              const uChain: any = {
                eq: vi.fn((col: string, val: any) => {
                  if (table === "ad_reports") reportEqFilters.push([col, val]);
                  return uChain;
                }),
                is: vi.fn(() => uChain),
                then: (resolve: (v: any) => void) =>
                  Promise.resolve({
                    error:
                      table === "addsactive" && failAddsUpdate
                        ? { message: "addsactive update failed" }
                        : null,
                  }).then(resolve),
              };
              return uChain;
            }),
            delete: vi.fn(() => ({
              eq: vi.fn(async () => ({ error: null })),
            })),
            upsert: vi.fn(async (data: any) => {
              if (table === "deactivated_users") deactivatedUpserts.push(data);
              return { error: null };
            }),
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
        invalidateAuthStatusCache: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/adminHelper", () => ({
        isAdminEmail: vi.fn((e: string) => e === "admin@paayh.com"),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
          del: vi.fn(async () => 1),
          incr: vi.fn(async () => 1),
        },
        isRedisReady: () => false,
        scanDeletePattern: vi.fn(async () => 0),
      }));
      vi.doMock("@/lib/feed/categoryPoolKeys", () => ({
        evictAdFromRedisCategoryPools: vi.fn(async (_r: any, id: string, meta: any) => {
          evictCalls.push({ id, meta });
        }),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: vi.fn(),
        invalidateAllHighlights: vi.fn(async () => {}),
        invalidateCachedProfile: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: vi.fn(async () => {}),
      }));

      const { POST } = await import("../../app/api/admin/reports/route");

      // 0. L3_FINANCE_RISK cannot invoke block_advertiser (requires users:manage)
      callerRole = "L3_FINANCE_RISK";
      const l3Res = await POST(
        new NextRequest("http://localhost:3000/api/admin/reports", {
          method: "POST",
          body: JSON.stringify({
            action: "block_advertiser",
            advertiserEmail: "bad@example.com",
          }),
        })
      );
      expect(l3Res.status).toBe(403);
      expect(mockRpc).not.toHaveBeenCalled();
      callerRole = "L4_SUPER_ADMIN";

      // 1. Protects active public.admin_roles account even if not in isAdminEmail
      const blockAdminRoleRes = await POST(
        new NextRequest("http://localhost:3000/api/admin/reports", {
          method: "POST",
          body: JSON.stringify({
            action: "block_advertiser",
            advertiserEmail: "ops@paayh.com",
          }),
        })
      );
      expect(blockAdminRoleRes.status).toBe(403);

      // 2. Normal block uses perm_ban_user_atomic (zero direct users.update/deactivated_users.upsert), projects columns, revokes user_sessions, evicts pool with real metadata, binds ad_reports update
      const blockRes = await POST(
        new NextRequest("http://localhost:3000/api/admin/reports", {
          method: "POST",
          body: JSON.stringify({
            action: "block_advertiser",
            advertiserEmail: "bad@example.com",
            reportId: "rep-1",
          }),
        })
      );
      expect(blockRes.status).toBe(200);
      expect(mockRpc).toHaveBeenCalledWith(
        "perm_ban_user_atomic",
        expect.objectContaining({
          p_admin_email: "admin@paayh.com",
          p_user_id: "u-bad-1",
        })
      );
      expect(userUpdates).toHaveLength(0);
      expect(deactivatedUpserts).toHaveLength(0);
      expect(reportEqFilters).toEqual([
        ["id", "rep-1"],
        ["advertiser_email", "bad@example.com"],
      ]);
      const adsSelect = selectCols.find((c) => c.table === "addsactive");
      expect(adsSelect?.cols).toContain("ad_type");
      expect(adsSelect?.cols).toContain("is_admin_post");
      expect(adsSelect?.cols).toContain("country");
      expect(evictCalls).toEqual([
        {
          id: "ad-1",
          meta: { adType: "corporate", isAdminPost: true, country: "Nigeria" },
        },
      ]);
      expect(sessionUpdates[0]?.revoked_at).toBeTruthy();
      expect(sessionUpdates[0]?.end_reason).toBe("revoked");

      // 3. Returns 500 when any Promise.all DB operation fails
      failAddsUpdate = true;
      const failRes = await POST(
        new NextRequest("http://localhost:3000/api/admin/reports", {
          method: "POST",
          body: JSON.stringify({
            action: "block_advertiser",
            advertiserEmail: "bad2@example.com",
          }),
        })
      );
      expect(failRes.status).toBe(500);
    });
  });

  describe("2. lib/admin/adminCampaignHighlightActions.ts", () => {
    it("reject_highlight returns 409 for paid or live highlights, delete_highlight guards purgeStorageMedia, pause/resume/edit fail on 0 rows or DB errors, and direct_post_highlight binds adminEmail", async () => {
      const purgeSpy = vi.fn(async (..._args: unknown[]) => {});
      const callOrder: string[] = [];

      let newsRow: any = null;
      let newsActiveRow: any = null;
      let newsDeleteErr: any = null;
      let newsDeleteData: any[] = [];
      let newsActiveDeleteErr: any = null;
      let newsActiveDeleteData: any[] = [];
      let newsUpdateErr: any = null;
      let newsUpdateData: any = null;
      let newsActiveUpdateErr: any = null;
      let newsActiveUpdateData: any = null;
      const insertedHighlights: any[] = [];

      const mockDb = {
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            maybeSingle: vi.fn(async () => ({
              data: table === "news" ? newsRow : table === "newsactive" ? newsActiveRow : null,
              error: null,
            })),
            update: vi.fn(() => ({
              eq: vi.fn(() => {
                const uChain: any = {
                  select: vi.fn(() => ({
                    maybeSingle: vi.fn(async () => {
                      if (table === "news") return { data: newsUpdateData, error: newsUpdateErr };
                      if (table === "newsactive")
                        return { data: newsActiveUpdateData, error: newsActiveUpdateErr };
                      return { data: null, error: null };
                    }),
                  })),
                  then: (resolve: (v: any) => void) =>
                    Promise.resolve({ error: table === "news" ? newsUpdateErr : newsActiveUpdateErr }).then(resolve),
                };
                return uChain;
              }),
            })),
            upsert: vi.fn(async () => {
              callOrder.push(`upsert:${table}`);
              return { error: null };
            }),
            insert: vi.fn((rows: any[]) => {
              if (table === "newsactive") insertedHighlights.push(...rows);
              return {
                select: vi.fn(async () => ({
                  data: rows.map((r, i) => ({ id: `hl-${i}`, ...r })),
                  error: null,
                })),
              };
            }),
            delete: vi.fn(() => ({
              eq: vi.fn(() => {
                callOrder.push(`delete:${table}`);
                const dChain: any = {
                  select: vi.fn(async () =>
                    table === "news"
                      ? { data: newsDeleteData, error: newsDeleteErr }
                      : { data: newsActiveDeleteData, error: newsActiveDeleteErr }
                  ),
                  then: (resolve: (v: any) => void) =>
                    Promise.resolve({
                      error: table === "news" ? newsDeleteErr : newsActiveDeleteErr,
                    }).then(resolve),
                };
                return dChain;
              }),
            })),
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/redis", () => ({
        default: { status: "end", set: vi.fn(), eval: vi.fn() },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/storageCleaner", () => ({
        purgeStorageMedia: async (...args: any[]) => {
          callOrder.push("purgeStorageMedia");
          return purgeSpy(...args);
        },
      }));
      vi.doMock("@/lib/services/recoveryService", () => ({
        archiveRowsToRecoveryTrash: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchNotificationWebhook: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/admin/adminCampaignShared", async (importOriginal) => {
        const orig = await importOriginal<typeof import("../admin/adminCampaignShared")>();
        return { ...orig, invalidateAdminCampaignCache: vi.fn(async () => {}) };
      });

      const { handleAdminHighlightCampaignAction } = await import("../admin/adminCampaignHighlightActions");
      const now = new Date().toISOString();

      // 1. reject_highlight rejects already paid highlight with 409
      newsRow = { id: "hl-1", user_email: "u@example.com", payment_status: "paid" };
      newsActiveRow = null;
      expect((await handleAdminHighlightCampaignAction("reject_highlight", "admin@paayh.com", now, "hl-1")).status).toBe(409);

      // 2. reject_highlight rejects already live highlight with 409
      newsRow = { id: "hl-2", user_email: "u@example.com", payment_status: "unpaid" };
      newsActiveRow = { id: "hl-2" };
      expect((await handleAdminHighlightCampaignAction("reject_highlight", "admin@paayh.com", now, "hl-2")).status).toBe(409);

      // 3. approve_highlight paid branch rolls back newsactive if news.delete fails
      newsRow = { id: "hl-paid", user_email: "u@example.com", payment_status: "paid", campaign_days: 3 };
      newsActiveRow = null;
      newsDeleteErr = { message: "delete failed" };
      callOrder.length = 0;
      const paidFailRes = await handleAdminHighlightCampaignAction("approve_highlight", "admin@paayh.com", now, "hl-paid");
      expect(paidFailRes.status).toBe(500);
      expect(callOrder).toEqual(["upsert:newsactive", "delete:news", "delete:newsactive"]);
      newsDeleteErr = null;

      // 4. delete_highlight does NOT purgeStorageMedia when DB delete fails
      newsRow = null;
      newsActiveRow = { id: "hl-del", user_email: "u@example.com", image_url: "https://cdn.example.com/a.png" };
      newsActiveDeleteErr = { message: "db error" };
      newsActiveDeleteData = [];
      purgeSpy.mockClear();
      expect((await handleAdminHighlightCampaignAction("delete_highlight", "admin@paayh.com", now, "hl-del")).status).toBe(500);
      expect(purgeSpy).not.toHaveBeenCalled();

      // 5. delete_highlight does NOT purgeStorageMedia on 0 deleted rows
      newsActiveDeleteErr = null;
      newsActiveDeleteData = [];
      newsDeleteData = [];
      expect((await handleAdminHighlightCampaignAction("delete_highlight", "admin@paayh.com", now, "hl-del")).status).toBe(404);
      expect(purgeSpy).not.toHaveBeenCalled();

      // 6. delete_highlight calls purgeStorageMedia AFTER successful DB delete returning affected row
      callOrder.length = 0;
      newsActiveDeleteData = [{ id: "hl-del" }];
      expect((await handleAdminHighlightCampaignAction("delete_highlight", "admin@paayh.com", now, "hl-del")).status).toBe(200);
      expect(purgeSpy).toHaveBeenCalledTimes(1);
      expect(callOrder.indexOf("delete:newsactive")).toBeLessThan(callOrder.indexOf("purgeStorageMedia"));

      // 7. pause_highlight & resume_highlight & save_highlight_edit return 404 on 0 rows
      newsUpdateData = null;
      newsActiveUpdateData = null;
      newsUpdateErr = null;
      newsActiveUpdateErr = null;
      expect((await handleAdminHighlightCampaignAction("pause_highlight", "admin@paayh.com", now, "missing")).status).toBe(404);
      expect((await handleAdminHighlightCampaignAction("resume_highlight", "admin@paayh.com", now, "missing")).status).toBe(404);
      expect(
        (await handleAdminHighlightCampaignAction("save_highlight_edit", "admin@paayh.com", now, "missing", { title: "New title" })).status
      ).toBe(404);

      // 8. save_highlight_edit returns 500 on DB error & 400 on script injection
      expect(
        (await handleAdminHighlightCampaignAction("save_highlight_edit", "admin@paayh.com", now, "hl-1", { title: "<script>evil</script>" })).status
      ).toBe(400);
      newsActiveUpdateErr = { message: "boom" };
      expect(
        (await handleAdminHighlightCampaignAction("save_highlight_edit", "admin@paayh.com", now, "hl-1", { title: "New title" })).status
      ).toBe(500);
      expect(
        (await handleAdminHighlightCampaignAction("pause_highlight", "admin@paayh.com", now, "hl-1")).status
      ).toBe(500);
      expect(
        (await handleAdminHighlightCampaignAction("resume_highlight", "admin@paayh.com", now, "hl-1")).status
      ).toBe(500);
      newsActiveUpdateErr = null;

      // 8b. approve_highlight does NOT block a paid highlight behind 2 unpaid approved highlights
      const recentApprovedIso = `APPROVED:${new Date().toISOString()}`;
      newsRow = { id: "hl-paid-ok", user_email: "adv@example.com", payment_status: "paid", campaign_days: 2 };
      newsActiveRow = null;
      newsDeleteErr = null;
      const paidQueueMockFrom = mockDb.from.getMockImplementation();
      mockDb.from.mockImplementation((table: string) => {
        if (table === "news") {
          return {
            select: vi.fn(() => ({
              eq: vi.fn(() => ({
                maybeSingle: vi.fn(async () => ({ data: newsRow, error: null })),
                then: (resolve: (v: any) => void) =>
                  Promise.resolve({
                    data: [
                      { id: "u1", admin_statement: recentApprovedIso },
                      { id: "u2", admin_statement: recentApprovedIso },
                    ],
                    error: null,
                  }).then(resolve),
              })),
            })),
            delete: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
          };
        }
        return paidQueueMockFrom!(table);
      });
      expect(
        (await handleAdminHighlightCampaignAction("approve_highlight", "admin@paayh.com", now, "hl-paid-ok")).status
      ).toBe(200);
      mockDb.from.mockImplementation(paidQueueMockFrom!);

      // 9. direct_post_highlight ignores caller-supplied user_email and binds adminEmail
      const dpRes = await handleAdminHighlightCampaignAction(
        "direct_post_highlight",
        "admin@paayh.com",
        now,
        undefined,
        {
          title: "Official Platform Update",
          content: "Important message for all users.",
          user_email: "victim@example.com",
        }
      );
      expect(dpRes.status).toBe(200);
      expect(insertedHighlights[0].user_email).toBe("admin@paayh.com");
    });

    it("approve_highlight serializes concurrent approvals against the 2-unpaid limit and returns 409 on Redis lock contention", async () => {
      const recentApproved = `APPROVED:${new Date().toISOString()}`;
      const rows = new Map<string, any>([
        ["h1", { id: "h1", user_email: "adv@example.com", admin_statement: recentApproved }],
        ["h2", { id: "h2", user_email: "adv@example.com", admin_statement: null }],
        ["h3", { id: "h3", user_email: "adv@example.com", admin_statement: null }],
      ]);

      const mockDb = {
        from: vi.fn((table: string) => ({
          select: vi.fn(() => ({
            eq: vi.fn((_c: string, val: string) => {
              const chain: any = {
                maybeSingle: vi.fn(async () => ({
                  data: table === "news" ? rows.get(val) || null : null,
                  error: null,
                })),
                then: (resolve: (v: any) => void) => {
                  const arr =
                    table === "news"
                      ? Array.from(rows.values()).filter((r) => r.user_email === val)
                      : [];
                  return Promise.resolve({ data: arr, error: null }).then(resolve);
                },
              };
              return chain;
            }),
          })),
          update: vi.fn((patch: any) => ({
            eq: vi.fn(async (_c: string, id: string) => {
              await new Promise((r) => setTimeout(r, 15));
              const existing = rows.get(id);
              if (existing) rows.set(id, { ...existing, ...patch });
              return { error: null };
            }),
          })),
          insert: vi.fn(async () => ({ error: null })),
        })),
      };

      let redisSetResult: string | null = "OK";
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          set: vi.fn(async () => redisSetResult),
          eval: vi.fn(async () => 1),
        },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchNotificationWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({ invalidateUserNotificationCaches: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/adminCampaignShared", async (importOriginal) => {
        const orig = await importOriginal<typeof import("../admin/adminCampaignShared")>();
        return { ...orig, invalidateAdminCampaignCache: vi.fn(async () => {}) };
      });

      const { handleAdminHighlightCampaignAction } = await import("../admin/adminCampaignHighlightActions");
      const now = new Date().toISOString();

      const [r2, r3] = await Promise.all([
        handleAdminHighlightCampaignAction("approve_highlight", "admin@paayh.com", now, "h2"),
        handleAdminHighlightCampaignAction("approve_highlight", "admin@paayh.com", now, "h3"),
      ]);
      const statuses = [r2.status, r3.status].sort();
      expect(statuses).toEqual([200, 400]);

      // Redis lock contention returns 409
      vi.resetModules();
      redisSetResult = null;
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          set: vi.fn(async () => redisSetResult),
          eval: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchNotificationWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({ invalidateUserNotificationCaches: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/adminCampaignShared", async (importOriginal) => {
        const orig = await importOriginal<typeof import("../admin/adminCampaignShared")>();
        return { ...orig, invalidateAdminCampaignCache: vi.fn(async () => {}) };
      });
      const mod2 = await import("../admin/adminCampaignHighlightActions");
      const contended = await mod2.handleAdminHighlightCampaignAction("approve_highlight", "admin@paayh.com", now, "h3");
      expect(contended.status).toBe(409);
    });
  });

  describe("3. lib/admin/adminCampaignEditAndDirect.ts", () => {
    it("validates script injection, E.164 phones, emails, numeric bounds, and binds direct post user_email to adminEmail", async () => {
      const insertedAds: any[] = [];
      const mockDb = {
        from: vi.fn((table: string) => ({
          insert: vi.fn((rows: any[]) => {
            if (table === "addsactive") insertedAds.push(...rows);
            return {
              select: vi.fn(async () => ({
                data: rows.map((r, i) => ({ id: `ad-${i}`, ...r })),
                error: null,
              })),
            };
          }),
          update: vi.fn(() => ({
            eq: vi.fn(() => ({
              select: vi.fn(() => ({
                maybeSingle: vi.fn(async () => ({
                  data: { id: "ad-1", user_email: "owner@example.com" },
                  error: null,
                })),
              })),
            })),
          })),
          delete: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
        })),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/redis", () => ({
        default: { status: "end" },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchFeedDropWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/adminCampaignShared", async (importOriginal) => {
        const orig = await importOriginal<typeof import("../admin/adminCampaignShared")>();
        return { ...orig, invalidateAdminCampaignCache: vi.fn(async () => {}) };
      });

      const { handleSaveAdEdit, handleDirectPostAd } = await import("../admin/adminCampaignEditAndDirect");
      const now = new Date().toISOString();

      // handleSaveAdEdit validation
      expect((await handleSaveAdEdit("admin@paayh.com", "ad-1", { ad_content: "<script>alert(1)</script>" })).status).toBe(400);
      expect((await handleSaveAdEdit("admin@paayh.com", "ad-1", { product_name: "<iframe src=x>" })).status).toBe(400);
      expect((await handleSaveAdEdit("admin@paayh.com", "ad-1", { custom_brand_name: "javascript:evil" })).status).toBe(400);
      expect((await handleSaveAdEdit("admin@paayh.com", "ad-1", { action_phone: "not-a-phone" })).status).toBe(400);
      expect((await handleSaveAdEdit("admin@paayh.com", "ad-1", { action_whatsapp: "123" })).status).toBe(400);
      expect((await handleSaveAdEdit("admin@paayh.com", "ad-1", { action_email: "bad-email" })).status).toBe(400);
      expect((await handleSaveAdEdit("admin@paayh.com", "ad-1", { impressions: -5 })).status).toBe(400);
      expect((await handleSaveAdEdit("admin@paayh.com", "ad-1", { campaign_days: 9999 })).status).toBe(400);
      expect(
        (await handleSaveAdEdit("admin@paayh.com", "ad-1", {
          action_phone: "+2348012345678",
          action_email: "Sales@Example.com",
          ad_content: "Clean edited copy",
        })).status
      ).toBe(200);

      // handleDirectPostAd validation across all text fields + email + user_email binding
      expect(
        (await handleDirectPostAd("admin@paayh.com", now, undefined, {
          ad_content: "Clean ad",
          product_name: "<script>x</script>",
        })).status
      ).toBe(400);
      expect(
        (await handleDirectPostAd("admin@paayh.com", now, undefined, {
          ad_content: "Clean ad",
          custom_brand_name: "<script>x</script>",
        })).status
      ).toBe(400);
      expect(
        (await handleDirectPostAd("admin@paayh.com", now, undefined, {
          ad_content: "Clean ad",
          custom_sponsor_handle: "<script>x</script>",
        })).status
      ).toBe(400);
      expect(
        (await handleDirectPostAd("admin@paayh.com", now, undefined, {
          ad_content: "Clean ad",
          poll_question: "Pick?",
          poll_options: ["Valid", "<script>bad</script>"],
        })).status
      ).toBe(400);
      expect(
        (await handleDirectPostAd("admin@paayh.com", now, undefined, {
          ad_content: "Clean ad",
          action_email: "not-an-email",
        })).status
      ).toBe(400);

      const okRes = await handleDirectPostAd("admin@paayh.com", now, undefined, {
        ad_content: "Valid official platform ad",
        user_email: "victim@example.com",
        action_email: "Contact@Paayh.com",
      });
      expect(okRes.status).toBe(200);
      expect(insertedAds[0].user_email).toBe("admin@paayh.com");
      expect(insertedAds[0].action_email).toBe("contact@paayh.com");

      // handleSaveAdEdit returns 500 when addsactive update fails even if adds returns { data: null, error: null }
      mockDb.from.mockImplementation((table: string) => ({
        insert: vi.fn((rows: any[]) => ({
          select: vi.fn(async () => ({ data: rows, error: null })),
        })),
        update: vi.fn(() => ({
          eq: vi.fn(() => ({
            select: vi.fn(() => ({
              maybeSingle: vi.fn(async () =>
                table === "addsactive"
                  ? { data: null, error: { message: "addsactive write failed" } }
                  : { data: null, error: null }
              ),
            })),
          })),
        })),
        delete: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
      }) as any);
      expect(
        (await handleSaveAdEdit("admin@paayh.com", "ad-1", { ad_content: "Clean edited copy" })).status
      ).toBe(500);
    });
  });

  describe("4. lib/admin/bookmarkMessagesMutations.ts", () => {
    it("protects active admin_roles accounts on suspend/perm_ban and archives ALL matched duplicate rows + checks delete errors", async () => {
      const archivedBatches: any[][] = [];
      let deleteError: any = null;
      const dupRows = [
        { id: "m1", ad_id: VALID_UUID_1, advertiser_email: "adv@example.com", message: "Spam" },
        { id: "m2", ad_id: VALID_UUID_1, advertiser_email: "adv@example.com", message: "Spam" },
      ];

      const mockDb = {
        from: vi.fn((table: string) => {
          const filters: Record<string, any> = {};
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn((c: string, v: any) => {
              filters[c] = v;
              return chain;
            }),
            order: vi.fn(() => chain),
            limit: vi.fn(() => {
              const lChain: any = {
                maybeSingle: vi.fn(async () => ({ data: null, error: null })),
                then: (resolve: (v: any) => void) =>
                  Promise.resolve({
                    data: table === "ad_bookmark_messages" ? dupRows : [],
                    error: null,
                  }).then(resolve),
              };
              return lChain;
            }),
            maybeSingle: vi.fn(async () => {
              if (table === "admin_roles") {
                return {
                  data:
                    filters.email === "roleadmin@paayh.com"
                      ? { email: "roleadmin@paayh.com", is_active: true }
                      : null,
                  error: null,
                };
              }
              if (table === "ad_bookmark_messages" && filters.id === "m1") {
                return { data: dupRows[0], error: null };
              }
              return { data: null, error: null };
            }),
            delete: vi.fn(() => {
              const dChain: any = {
                eq: vi.fn(() => dChain),
                then: (resolve: (v: any) => void) =>
                  Promise.resolve({ error: table === "ad_bookmark_messages" ? deleteError : null }).then(resolve),
              };
              return dChain;
            }),
            update: vi.fn(() => {
              const uChain: any = {
                eq: vi.fn(() => uChain),
                then: (resolve: (v: any) => void) => Promise.resolve({ error: null }).then(resolve),
              };
              return uChain;
            }),
            upsert: vi.fn(async () => ({ error: null })),
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/adminHelper", () => ({ isAdminEmail: () => false }));
      vi.doMock("@/lib/redis", () => ({
        default: { del: vi.fn(async () => 1), hdel: vi.fn(async () => 1) },
        isRedisReady: () => false,
        scanDeletePattern: vi.fn(async () => 0),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: vi.fn(),
        invalidateCachedProfile: vi.fn(async () => {}),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({ recordAdminAuditTrail: vi.fn(async () => {}) }));
      vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
        setBookmarkRestrictionCache: vi.fn(async () => {}),
      }));

      const mut = await import("../admin/bookmarkMessagesMutations");
      const req = new NextRequest("http://localhost:3000/api/admin/bookmark-messages", { method: "POST" });
      const archiveRows = vi.fn(async (rows: any[]) => {
        archivedBatches.push(rows);
      });

      const suspRes = await mut.handleSuspendBookmarkUserAction({
        body: { advertiserEmail: "roleadmin@paayh.com", days: 7 },
        adminEmail: "admin@paayh.com",
        nowIso: new Date().toISOString(),
        req,
        archiveRows,
      });
      expect(suspRes.status).toBe(403);

      const permRes = await mut.handlePermBanBookmarkUserAction({
        body: { advertiserEmail: "roleadmin@paayh.com" },
        adminEmail: "admin@paayh.com",
        nowIso: new Date().toISOString(),
        req,
        archiveRows,
      });
      expect(permRes.status).toBe(403);

      // Archives ALL matching duplicates (deduped by id) before deleting
      const delOk = await mut.handleDeleteBookmarkMessageAction({
        body: {
          messageId: "m1",
          adId: VALID_UUID_1,
          advertiserEmail: "adv@example.com",
          message: "Spam",
        },
        adminEmail: "admin@paayh.com",
        nowIso: new Date().toISOString(),
        req,
        archiveRows,
      });
      expect(delOk.status).toBe(200);
      expect(archivedBatches[0].map((r) => r.id).sort()).toEqual(["m1", "m2"]);

      // Fails 500 when delete returns error
      deleteError = { message: "delete failed" };
      const delFail = await mut.handleDeleteBookmarkMessageAction({
        body: { messageId: "m1" },
        adminEmail: "admin@paayh.com",
        nowIso: new Date().toISOString(),
        req,
        archiveRows,
      });
      expect(delFail.status).toBe(500);
      deleteError = null;

      // Uses .in("id", archivedIds) bijection when available and aborts with 0 deletes when archiveRows rejects
      const inCalls: Array<{ col: string; ids: string[] }> = [];
      let deleteCalls = 0;
      const origFromImpl = mockDb.from.getMockImplementation();
      mockDb.from.mockImplementation((table: string) => {
        const base = origFromImpl!(table);
        if (table !== "ad_bookmark_messages") return base;
        base.delete = vi.fn(() => {
          deleteCalls++;
          const dChain: any = {
            eq: vi.fn(() => dChain),
            in: vi.fn(async (col: string, ids: string[]) => {
              inCalls.push({ col, ids });
              return { error: null };
            }),
            then: (resolve: (v: any) => void) => Promise.resolve({ error: null }).then(resolve),
          };
          return dChain;
        });
        return base;
      });

      const archiveRejectRes = await mut.handleDeleteBookmarkMessageAction({
        body: { messageId: "m1", adId: VALID_UUID_1, advertiserEmail: "adv@example.com", message: "Spam" },
        adminEmail: "admin@paayh.com",
        nowIso: new Date().toISOString(),
        req,
        archiveRows: vi.fn(async () => {
          throw new Error("archive storage down");
        }),
      });
      expect(archiveRejectRes.status).toBe(500);
      expect(deleteCalls).toBe(0);

      const inBijectionRes = await mut.handleDeleteBookmarkMessageAction({
        body: { messageId: "m1", adId: VALID_UUID_1, advertiserEmail: "adv@example.com", message: "Spam" },
        adminEmail: "admin@paayh.com",
        nowIso: new Date().toISOString(),
        req,
        archiveRows,
      });
      expect(inBijectionRes.status).toBe(200);
      expect(inCalls).toEqual([{ col: "id", ids: ["m1", "m2"] }]);
      mockDb.from.mockImplementation(origFromImpl!);
    });
  });

  describe("5. lib/utils/storageRecovery.ts", () => {
    it("adds AbortSignal timeouts to all Storage fetch calls and bounds restoreStorageObjectsBatch concurrency to 5", async () => {
      vi.doUnmock("@/lib/utils/storageCleaner");
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-key");

      let inFlight = 0;
      let maxInFlight = 0;
      const seenSignals: boolean[] = [];

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          seenSignals.push(Boolean(init?.signal));
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 10));
          inFlight--;
          const url = String(input);
          if (url.includes("/list-v2/")) {
            return new Response(
              JSON.stringify({
                objects: [
                  { name: "f", version: "v1", archived_at: null, is_delete_marker: false, is_versioned: true },
                ],
              }),
              { status: 200 }
            );
          }
          if (url.includes("/storage/v1/bucket/") && (!init?.method || init.method === "GET")) {
            return new Response(JSON.stringify({ id: "ad-media", name: "ad-media", public: true }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        })
      );

      const sr = await import("../utils/storageRecovery");
      const refs = Array.from({ length: 12 }, (_, i) => ({
        bucket: "ad-media",
        path: `img-${i}.png`,
      }));
      const batchRes = await sr.restoreStorageObjectsBatch(refs);
      expect(batchRes).toHaveLength(12);
      expect(batchRes.every((r) => r.restored)).toBe(true);
      expect(maxInFlight).toBeLessThanOrEqual(5);
      expect(seenSignals.every(Boolean)).toBe(true);

      seenSignals.length = 0;
      await sr.ensureStorageBucketVersioningAndLifecycle(["ad-media"], 30);
      expect(seenSignals).toHaveLength(3);
      expect(seenSignals.every(Boolean)).toBe(true);
    });
  });

  describe("6. /api/admin/campaign-insights", () => {
    it("sanitizes raw DB errors, validates UUIDs, audits mutations, and avoids 200-row JS search", async () => {
      const auditCalls: any[] = [];
      let rowsErr: any = null;
      const orCalls: string[] = [];

      const mockDb = {
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn((_cols?: string, opts?: { head?: boolean }) =>
              opts?.head ? Promise.resolve({ count: 1, error: null }) : chain
            ),
            or: vi.fn((expr: string) => {
              orCalls.push(expr);
              return chain;
            }),
            eq: vi.fn(() => chain),
            order: vi.fn(() => chain),
            range: vi.fn(async () => ({
              data: rowsErr ? null : [{ id: VALID_UUID_1, source_ad_id: VALID_UUID_2, ad_type: "business" }],
              count: rowsErr ? 0 : 1,
              error: rowsErr,
            })),
            maybeSingle: vi.fn(async () =>
              table === "admin_roles"
                ? { data: null, error: null }
                : { data: { id: VALID_UUID_1, source_ad_id: VALID_UUID_2, ad_type: "business" }, error: null }
            ),
            upsert: vi.fn(async () => ({ error: null })),
            delete: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: vi.fn(async (entry: any) => {
          auditCalls.push(entry);
        }),
      }));

      const { GET, POST } = await import("../../app/api/admin/campaign-insights/route");

      // 1. Indexed exact UUID search (no 200-row JS limit) & quoted multi-word rating search
      const searchRes = await GET(
        new NextRequest(`https://paayh.com/api/admin/campaign-insights?bucket=successful&search=${VALID_UUID_1}`)
      );
      expect(searchRes.status).toBe(200);
      expect(orCalls).toContain(`id.eq.${VALID_UUID_1},source_ad_id.eq.${VALID_UUID_1}`);

      const multiWordRes = await GET(
        new NextRequest("https://paayh.com/api/admin/campaign-insights?bucket=successful&search=Very%20Good")
      );
      expect(multiWordRes.status).toBe(200);
      expect(orCalls).toContain('ad_type.eq."Very Good",country.eq."Very Good",performance_rating.eq."Very Good"');

      // 2. Sanitizes raw DB error message on GET
      rowsErr = { message: "secret pg_catalog failure" };
      const errRes = await GET(new NextRequest("https://paayh.com/api/admin/campaign-insights?bucket=successful"));
      expect(errRes.status).toBe(500);
      expect(JSON.stringify(await errRes.json())).not.toContain("secret pg_catalog");
      rowsErr = null;

      // 3. Rejects invalid UUID on POST with 400
      const badUuidRes = await POST(
        new NextRequest("https://paayh.com/api/admin/campaign-insights", {
          method: "POST",
          body: JSON.stringify({ bucket: "successful", id: "not-a-uuid", action: "archive" }),
        })
      );
      expect(badUuidRes.status).toBe(400);

      // 4. Audits archive mutation
      const archRes = await POST(
        new NextRequest("https://paayh.com/api/admin/campaign-insights", {
          method: "POST",
          body: JSON.stringify({ bucket: "successful", id: VALID_UUID_1, action: "archive" }),
        })
      );
      expect(archRes.status).toBe(200);
      expect(auditCalls.at(-1)?.action).toBe("archive_campaign_insight");
    });
  });

  describe("7. /api/admin/queues", () => {
    it("rejects unknown queues with 400, handles corrupt JSON with 400, bounds retry_all concurrency, and restricts clear_all to L4_SUPER_ADMIN", async () => {
      let currentRole = "L4_SUPER_ADMIN";
      const auditCalls: any[] = [];
      const hdelSpy = vi.fn(async () => 1);
      const delSpy = vi.fn(async () => 1);
      let inFlight = 0;
      let maxInFlight = 0;
      const dlqEntries: Record<string, string> = {};

      for (let i = 0; i < 20; i++) {
        dlqEntries[`f-${i}`] = JSON.stringify({ queueName: "feed-events", name: "job", data: { i } });
      }
      dlqEntries["unknown-1"] = JSON.stringify({ queueName: "bogus-queue", name: "bad", data: {} });
      dlqEntries["corrupt-1"] = "{not-valid-json";

      const makeQueue = (name: string) => ({
        name,
        add: vi.fn(async () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 8));
          inFlight--;
          return {};
        }),
      });
      const feedQueue = makeQueue("feed-events");
      const paymentQueue = makeQueue("payment-processing");

      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminIdentity: vi.fn(async () => ({ email: "caller@paayh.com" })),
        verifyAdminUser: vi.fn(async () => ({ email: "caller@paayh.com" })),
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: vi.fn(async (e: any) => auditCalls.push(e)),
      }));
      vi.doMock("@/lib/security/securitySignals", () => ({
        recordSecuritySignal: vi.fn(async () => {}),
        trackAdminFingerprint: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/queue", () => ({
        feedQueue,
        campaignsQueue: makeQueue("campaigns-events"),
        paymentQueue,
        adRatingQueue: makeQueue("ad-rating-events"),
        hlsQueue: makeQueue("hls-transcode-events"),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({
              data: { email: "caller@paayh.com", role: currentRole, is_active: true },
              error: null,
            })),
          })),
        },
      }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: () => false,
        default: {
          hgetall: vi.fn(async () => dlqEntries),
          hget: vi.fn(async (_k: string, id: string) => dlqEntries[id] || null),
          hdel: hdelSpy,
          del: delSpy,
        },
      }));

      const { POST } = await import("../../app/api/admin/queues/route");

      // 1. Corrupt JSON in retry_job -> 400
      const corruptRes = await POST(
        new NextRequest("https://paayh.com/api/admin/queues", {
          method: "POST",
          body: JSON.stringify({ action: "retry_job", jobId: "corrupt-1" }),
        })
      );
      expect(corruptRes.status).toBe(400);
      expect(hdelSpy).not.toHaveBeenCalledWith(expect.anything(), "corrupt-1");

      // 2. Unknown queue in retry_job -> 400 (never defaults to feedQueue)
      const unknownRes = await POST(
        new NextRequest("https://paayh.com/api/admin/queues", {
          method: "POST",
          body: JSON.stringify({ action: "retry_job", jobId: "unknown-1" }),
        })
      );
      expect(unknownRes.status).toBe(400);
      expect(feedQueue.add).not.toHaveBeenCalled();

      // 3. retry_all skips unknown/corrupt, bounds concurrency <= 10
      const retryAllRes = await POST(
        new NextRequest("https://paayh.com/api/admin/queues", {
          method: "POST",
          body: JSON.stringify({ action: "retry_all" }),
        })
      );
      expect(retryAllRes.status).toBe(200);
      const retryAllJson = await retryAllRes.json();
      expect(retryAllJson.retriedCount).toBe(20);
      expect(retryAllJson.unknownQueueCount).toBe(1);
      expect(retryAllJson.failedCount).toBe(1);
      expect(maxInFlight).toBeLessThanOrEqual(10);

      // 4. clear_all succeeds for L4_SUPER_ADMIN and records audit
      const clearOk = await POST(
        new NextRequest("https://paayh.com/api/admin/queues", {
          method: "POST",
          body: JSON.stringify({ action: "clear_all" }),
        })
      );
      expect(clearOk.status).toBe(200);
      expect(delSpy).toHaveBeenCalledWith("queue:dlq:dead_letter_events");
      expect(auditCalls.at(-1)?.action).toBe("dlq_clear_all");

      // 5. clear_all rejects L3_FINANCE_RISK with 403
      currentRole = "L3_FINANCE_RISK";
      const clearDenied = await POST(
        new NextRequest("https://paayh.com/api/admin/queues", {
          method: "POST",
          body: JSON.stringify({ action: "clear_all" }),
        })
      );
      expect(clearDenied.status).toBe(403);

      // 6. retry_job keeps job in DLQ (no hdel) when targetQueue.add returns null, rejects arrays & missing jobId
      currentRole = "L4_SUPER_ADMIN";
      dlqEntries["array-1"] = "[1,2,3]";
      expect(
        (await POST(
          new NextRequest("https://paayh.com/api/admin/queues", {
            method: "POST",
            body: JSON.stringify({ action: "retry_job", jobId: "array-1" }),
          })
        )).status
      ).toBe(400);
      expect(
        (await POST(
          new NextRequest("https://paayh.com/api/admin/queues", {
            method: "POST",
            body: JSON.stringify({ action: "retry_job" }),
          })
        )).status
      ).toBe(400);

      hdelSpy.mockClear();
      feedQueue.add.mockResolvedValueOnce(null as any);
      const enqueueNullRes = await POST(
        new NextRequest("https://paayh.com/api/admin/queues", {
          method: "POST",
          body: JSON.stringify({ action: "retry_job", jobId: "f-0" }),
        })
      );
      expect(enqueueNullRes.status).toBe(503);
      expect(hdelSpy).not.toHaveBeenCalledWith(expect.anything(), "f-0");

      // 7. feedWorker DLQ writers emit explicit queueName: "feed-events"
      const fs = await import("fs");
      const path = await import("path");
      const workerSrc = fs.readFileSync(
        path.resolve(process.cwd(), "lib/workers/feedWorker.ts"),
        "utf8"
      );
      expect(workerSrc.match(/queueName:\s*"feed-events"/g)?.length).toBeGreaterThanOrEqual(2);
    });
  });
});

import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const REPO_ROOT = path.resolve(__dirname, "../..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function collectSourceFiles(dirAbs: string, excludeDirs: Set<string>): string[] {
  if (!fs.existsSync(dirAbs)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const fullPath = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      if (excludeDirs.has(entry.name)) continue;
      results.push(...collectSourceFiles(fullPath, excludeDirs));
    } else if (/\.(ts|tsx|js|jsx)$/i.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

describe("1. /api/admin/bookmark-messages GET dedup, exact filters, POST moderation & admin guard", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.doUnmock("@/lib/bookmarks/bookmarkRestrictionGuard");
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("rejects unauthenticated/non-admin callers with 403", async () => {
    vi.doMock("@/lib/authHelper", () => ({
      verifyAdminUser: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/adminHelper", () => ({
      isAdminEmail: vi.fn(() => false),
    }));

    const { GET, POST } = await import("../../app/api/admin/bookmark-messages/route");
    const getRes = await GET(new NextRequest("http://localhost:3000/api/admin/bookmark-messages"));
    expect(getRes.status).toBe(403);

    const postRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/bookmark-messages", {
        method: "POST",
        body: JSON.stringify({ action: "delete_message", messageId: "m1" }),
      })
    );
    expect(postRes.status).toBe(403);
  });

  it("GET deduplicates messages, passes exact UUID/email/restricted RPC filters, and uses exact .eq fallback without .ilike", async () => {
    const adUuid = "11111111-1111-4111-8111-111111111111";
    const redisStore = new Map<string, string>();
    const rpcCalls: Array<{ fn: string; params: Record<string, any> }> = [];
    const fallbackEqCalls: Array<[string, string, unknown]> = [];
    const fallbackIlikeCalls: string[] = [];

    let useRpcError = false;

    const createQueryBuilder = (table: string) => {
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn((col: string, val: unknown) => {
          fallbackEqCalls.push([table, col, val]);
          return chain;
        }),
        in: vi.fn(() => chain),
        or: vi.fn(() => chain),
        ilike: vi.fn((col: string) => {
          fallbackIlikeCalls.push(`${table}.${col}`);
          return chain;
        }),
        order: vi.fn(() => chain),
        limit: vi.fn(() => {
          if (table === "users") {
            return Promise.resolve({ data: [{ email: "adv@example.com" }], error: null });
          }
          if (table === "ad_bookmark_messages") {
            return Promise.resolve({
              data: [
                {
                  id: "m1",
                  ad_id: adUuid,
                  message: "Flash deal tonight.",
                  created_at: "2026-12-08T12:00:00.000Z",
                },
                {
                  id: "m2",
                  ad_id: adUuid,
                  message: "  flash deal tonight. ",
                  created_at: "2026-12-08T11:00:00.000Z",
                },
              ],
              error: null,
            });
          }
          return Promise.resolve({ data: [], error: null });
        }),
        maybeSingle: vi.fn(async () => {
          if (table === "ad_bookmark_messages") {
            return {
              data: {
                id: "m1",
                ad_id: adUuid,
                advertiser_email: "ADV@example.com",
                message: "Flash deal tonight.",
                created_at: "2026-12-08T12:00:00.000Z",
              },
              error: null,
            };
          }
          if (table === "users") {
            return {
              data: {
                email: "adv@example.com",
                bookmark_restricted_until: "2099-12-31T23:59:59Z",
                bookmark_perm_banned: true,
                bookmark_restriction_reason: "Abusive text",
              },
              error: null,
            };
          }
          if (table === "addsactive") {
            return {
              data: {
                id: adUuid,
                ad_content: "Great Shoes Promo",
                completed_at: null,
                is_paused: false,
                bookmark_count: 14,
                bookmark_moderation_notice: {
                  action: "perm_banned",
                  banType: "permanent_ban",
                  durationDays: null,
                  restrictedUntil: "2099-12-31T23:59:59Z",
                  reason: "Abusive text",
                  actionedAt: "2026-12-08T12:10:00.000Z",
                },
              },
              error: null,
            };
          }
          return { data: null, error: null };
        }),
      };
      return chain;
    };

    const mockDb = {
      rpc: vi.fn(async (fn: string, params: Record<string, any>) => {
        rpcCalls.push({ fn, params });
        if (useRpcError) {
          return { data: null, error: { code: "42883", message: "missing rpc" } };
        }
        return {
          data: {
            items: [
              {
                id: "m1",
                ad_id: adUuid,
                message: "Save 20 percent today.",
                created_at: "2026-12-08T12:00:00.000Z",
              },
              {
                id: "m1-dup",
                ad_id: adUuid,
                message: "save 20 percent today.",
                created_at: "2026-12-08T11:30:00.000Z",
              },
            ],
            hasMore: true,
          },
          error: null,
        };
      }),
      from: vi.fn((table: string) => createQueryBuilder(table)),
    };

    vi.doMock("@/lib/authHelper", () => ({
      verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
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
        get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          redisStore.set(k, v);
          return "OK";
        }),
        del: vi.fn(async () => 1),
        hdel: vi.fn(async () => 1),
      },
      isRedisReady: vi.fn(() => true),
      scanDeletePattern: vi.fn(async () => 1),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async () => {}),
    }));

    const { GET } = await import("../../app/api/admin/bookmark-messages/route");

    // 1. Ultra-lean RPC path with UUID search + restricted filter (pageSize = 50, lean fields only)
    const resRpcUuid = await GET(
      new NextRequest(
        `http://localhost:3000/api/admin/bookmark-messages?page=0&search=${adUuid}&filter=restricted`
      )
    );
    expect(resRpcUuid.status).toBe(200);
    const jsonUuid = await resRpcUuid.json();
    expect(jsonUuid.pageSize).toBe(50);
    expect(jsonUuid.hasMore).toBe(true);
    expect(jsonUuid.items).toHaveLength(1);
    expect(Object.keys(jsonUuid.items[0]).sort()).toEqual(["ad_id", "created_at", "id", "message"]);
    expect(rpcCalls[0]).toEqual({
      fn: "admin_list_bookmark_messages_lean",
      params: {
        p_limit: 50,
        p_offset: 0,
        p_search_ad_id: adUuid,
        p_search_email: null,
        p_restricted_only: true,
      },
    });

    // 2. RPC path with email search
    const resRpcEmail = await GET(
      new NextRequest(
        "http://localhost:3000/api/admin/bookmark-messages?page=1&search=Adv@Example.com&filter=all&fresh=true"
      )
    );
    expect(resRpcEmail.status).toBe(200);
    expect(rpcCalls[1].params).toEqual({
      p_limit: 50,
      p_offset: 50,
      p_search_ad_id: null,
      p_search_email: "adv@example.com",
      p_restricted_only: false,
    });

    // 3. Fallback lean path (RPC error): deduplicates rows, ZERO joins to addsactive/completed_ads, ZERO .ilike
    mockDb.from.mockClear();
    useRpcError = true;
    const resFallback = await GET(
      new NextRequest(
        `http://localhost:3000/api/admin/bookmark-messages?page=0&search=${adUuid}&filter=restricted&fresh=true`
      )
    );
    expect(resFallback.status).toBe(200);
    const jsonFallback = await resFallback.json();
    expect(jsonFallback.items).toHaveLength(1);
    expect(Object.keys(jsonFallback.items[0]).sort()).toEqual(["ad_id", "created_at", "id", "message"]);
    expect(fallbackEqCalls).toContainEqual(["ad_bookmark_messages", "ad_id", adUuid]);
    expect(fallbackIlikeCalls).toHaveLength(0);
    const fallbackTables = mockDb.from.mock.calls.map((c: any[]) => c[0]);
    expect(fallbackTables).not.toContain("addsactive");
    expect(fallbackTables).not.toContain("completed_ads");

    // 4. Non-UUID / non-email search returns empty without DB scan
    const resNonExact = await GET(
      new NextRequest(
        "http://localhost:3000/api/admin/bookmark-messages?page=0&search=partialtext&fresh=true"
      )
    );
    expect(resNonExact.status).toBe(200);
    const jsonNonExact = await resNonExact.json();
    expect(jsonNonExact.items).toEqual([]);
    expect(jsonNonExact.hasMore).toBe(false);

    // 5. Lazy detail mode (?mode=detail&id=m1&adId=...) fetches advertiser, ad, restriction & notice on click
    const resDetail = await GET(
      new NextRequest(
        `http://localhost:3000/api/admin/bookmark-messages?mode=detail&id=m1&adId=${adUuid}`
      )
    );
    expect(resDetail.status).toBe(200);
    const jsonDetail = await resDetail.json();
    expect(jsonDetail.item.advertiser_email).toBe("adv@example.com");
    expect(jsonDetail.item.ad_content_preview).toBe("Great Shoes Promo");
    expect(jsonDetail.item.bookmark_count).toBe(14);
    expect(jsonDetail.item.bookmark_perm_banned).toBe(true);
    expect(jsonDetail.item.bookmark_moderation_notice?.banType).toBe("permanent_ban");
    expect(redisStore.has("admin:bookmark_messages:detail:v1:m1")).toBe(true);

    // Detail cache HIT on repeat click
    const resDetailCached = await GET(
      new NextRequest(
        `http://localhost:3000/api/admin/bookmark-messages?mode=detail&id=m1&adId=${adUuid}`
      )
    );
    expect(resDetailCached.status).toBe(200);
    expect((await resDetailCached.json()).cached).toBe(true);
  });

  it("POST supports delete_message, suspend_bookmark_user, perm_ban_bookmark_user, lift_bookmark_restriction, and blocks banning admins (403)", async () => {
    const adId = "22222222-2222-4222-8222-222222222222";
    const deletes: Array<{ table: string; eqs: Array<[string, unknown]> }> = [];
    const updates: Array<{ table: string; patch: Record<string, any>; eqs: Array<[string, unknown]> }> = [];
    const upserts: Array<{ table: string; payload: any }> = [];
    const auditLogs: Array<Record<string, any>> = [];
    const setCacheCalls: Array<[string, any]> = [];
    const delKeys: string[] = [];
    const hdelCalls: Array<[string, string]> = [];
    const scanPatterns: string[] = [];

    const mockDb = {
      from: vi.fn((table: string) => {
        const eqs: Array<[string, unknown]> = [];
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn((col: string, val: unknown) => {
            eqs.push([col, val]);
            return chain;
          }),
          order: vi.fn(() => chain),
          limit: vi.fn(() => chain),
          maybeSingle: vi.fn(async () => {
            if (table === "ad_bookmark_messages" && eqs.some(([c]) => c === "id")) {
              return {
                data: {
                  id: "msg-1",
                  ad_id: adId,
                  advertiser_email: "bad@example.com",
                  message: "Bad promo message",
                },
                error: null,
              };
            }
            if (table === "ad_bookmark_messages") {
              // No remaining message after deletion
              return { data: null, error: null };
            }
            return { data: null, error: null };
          }),
          delete: vi.fn(() => {
            const delEqs: Array<[string, unknown]> = [];
            const delChain: any = {
              eq: vi.fn((c: string, v: unknown) => {
                delEqs.push([c, v]);
                return delChain;
              }),
              then: (resolve: (v: any) => void) => {
                deletes.push({ table, eqs: delEqs });
                return Promise.resolve({ error: null }).then(resolve);
              },
            };
            return delChain;
          }),
          update: vi.fn((patch: Record<string, any>) => {
            const updEqs: Array<[string, unknown]> = [];
            const updChain: any = {
              eq: vi.fn((c: string, v: unknown) => {
                updEqs.push([c, v]);
                return updChain;
              }),
              then: (resolve: (v: any) => void) => {
                updates.push({ table, patch, eqs: updEqs });
                return Promise.resolve({ error: null }).then(resolve);
              },
            };
            return updChain;
          }),
          upsert: vi.fn(async (payload: any) => {
            upserts.push({ table, payload });
            return { error: null };
          }),
          insert: vi.fn(async () => ({ error: null })),
        };
        return chain;
      }),
    };

    vi.doMock("@/lib/authHelper", () => ({
      verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
    }));
    vi.doMock("@/lib/adminHelper", () => ({
      isAdminEmail: vi.fn((email: string) => email.toLowerCase() === "admin@paayh.com"),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        del: vi.fn(async (k: string) => {
          delKeys.push(k);
          return 1;
        }),
        hdel: vi.fn(async (k: string, f: string) => {
          hdelCalls.push([k, f]);
          return 1;
        }),
      },
      isRedisReady: vi.fn(() => true),
      scanDeletePattern: vi.fn(async (p: string) => {
        scanPatterns.push(p);
        return 1;
      }),
    }));
    const invalidatedCampaignEmails: string[] = [];
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateCachedUserCampaigns: vi.fn(async (email: string) => {
        invalidatedCampaignEmails.push(email);
      }),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async (entry: Record<string, any>) => {
        auditLogs.push(entry);
      }),
    }));
    vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
      setBookmarkRestrictionCache: vi.fn(async (email: string, status: any) => {
        setCacheCalls.push([email, status]);
      }),
    }));

    const { POST } = await import("../../app/api/admin/bookmark-messages/route");

    // 1. Admin-ban 403 guard (suspend & perm_ban)
    const adminSuspendRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/bookmark-messages", {
        method: "POST",
        body: JSON.stringify({
          action: "suspend_bookmark_user",
          advertiserEmail: "admin@paayh.com",
          days: 7,
        }),
      })
    );
    expect(adminSuspendRes.status).toBe(403);

    const adminPermRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/bookmark-messages", {
        method: "POST",
        body: JSON.stringify({
          action: "perm_ban_bookmark_user",
          advertiserEmail: "admin@paayh.com",
        }),
      })
    );
    expect(adminPermRes.status).toBe(403);
    expect(updates).toHaveLength(0);

    // 2. delete_message removes duplicates, syncs ad tables & ad_bookmark_latest, busts caches
    const delRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/bookmark-messages", {
        method: "POST",
        body: JSON.stringify({
          action: "delete_message",
          messageId: "msg-1",
          adId,
          advertiserEmail: "bad@example.com",
          message: "Bad promo message",
        }),
      })
    );
    expect(delRes.status).toBe(200);
    expect(deletes.some((d) => d.table === "ad_bookmark_messages")).toBe(true);
    expect(deletes.some((d) => d.table === "ad_bookmark_latest")).toBe(true);
    expect(updates.filter((u) => u.patch.last_bookmark_message === null).map((u) => u.table).sort()).toEqual([
      "adds",
      "addsactive",
      "addscompleted",
      "completed_ads",
    ]);
    expect(delKeys).toContain(`ad:detail:${adId}`);
    expect(delKeys).toContain(`bookmark:msg_pending:${adId}`);
    expect(hdelCalls.length).toBe(18);
    expect(scanPatterns).toContain("admin:bookmark_messages:*");
    expect(auditLogs.at(-1)?.action).toBe("delete_bookmark_message");
    expect(
      updates
        .filter((u) => u.patch.bookmark_moderation_notice?.action === "message_deleted")
        .map((u) => u.table)
        .sort()
    ).toEqual(["adds", "addsactive", "addscompleted", "completed_ads"]);
    expect(invalidatedCampaignEmails).toContain("bad@example.com");

    // 3. suspend_bookmark_user
    const suspRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/bookmark-messages", {
        method: "POST",
        body: JSON.stringify({
          action: "suspend_bookmark_user",
          advertiserEmail: "Bad@Example.com",
          days: 14,
          reason: "Profanity in reminder",
          alsoDeleteMessage: true,
          adId,
          messageId: "msg-1",
          message: "Bad promo message",
        }),
      })
    );
    expect(suspRes.status).toBe(200);
    const suspJson = await suspRes.json();
    expect(suspJson.messageDeleted).toBe(true);
    expect(suspJson.notice?.banType).toBe("temporary_suspension");
    expect(suspJson.notice?.durationDays).toBe(14);
    expect(suspJson.notice?.reason).toBe("Profanity in reminder");
    const userSuspUpdate = updates.find(
      (u) => u.table === "users" && u.patch.bookmark_perm_banned === false
    );
    expect(userSuspUpdate).toBeDefined();
    expect(userSuspUpdate!.patch.bookmark_restriction_reason).toBe("Profanity in reminder");
    expect(
      updates.some(
        (u) =>
          u.table === "addsactive" &&
          u.patch.bookmark_moderation_notice?.action === "suspended" &&
          u.patch.bookmark_moderation_notice?.durationDays === 14
      )
    ).toBe(true);
    expect(setCacheCalls.at(-1)?.[0]).toBe("bad@example.com");
    expect(setCacheCalls.at(-1)?.[1]?.restricted).toBe(true);
    expect(setCacheCalls.at(-1)?.[1]?.permanent).toBe(false);
    expect(auditLogs.at(-1)?.action).toBe("suspend_bookmark_user");

    // 4. perm_ban_bookmark_user
    const permRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/bookmark-messages", {
        method: "POST",
        body: JSON.stringify({
          action: "perm_ban_bookmark_user",
          advertiserEmail: "bad@example.com",
          adId,
          reason: "Repeated abuse",
        }),
      })
    );
    expect(permRes.status).toBe(200);
    const permJson = await permRes.json();
    expect(permJson.notice?.banType).toBe("permanent_ban");
    const permUpdate = updates.find(
      (u) => u.table === "users" && u.patch.bookmark_perm_banned === true
    );
    expect(permUpdate).toBeDefined();
    expect(permUpdate!.patch.bookmark_restricted_until).toBe("2099-12-31T23:59:59Z");
    expect(
      updates.some(
        (u) =>
          u.table === "addsactive" &&
          u.patch.bookmark_moderation_notice?.action === "perm_banned" &&
          u.patch.bookmark_moderation_notice?.reason === "Repeated abuse"
      )
    ).toBe(true);
    expect(setCacheCalls.at(-1)?.[1]?.permanent).toBe(true);
    expect(auditLogs.at(-1)?.action).toBe("perm_ban_bookmark_user");

    // 5. lift_bookmark_restriction (clears ad notice when adId provided)
    const liftRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/bookmark-messages", {
        method: "POST",
        body: JSON.stringify({
          action: "lift_bookmark_restriction",
          advertiserEmail: "bad@example.com",
          adId,
        }),
      })
    );
    expect(liftRes.status).toBe(200);
    const liftUpdate = updates.find(
      (u) =>
        u.table === "users" &&
        u.patch.bookmark_perm_banned === false &&
        u.patch.bookmark_restricted_until === null
    );
    expect(liftUpdate).toBeDefined();
    expect(
      updates.some(
        (u) => u.table === "addsactive" && u.patch.bookmark_moderation_notice === null
      )
    ).toBe(true);
    expect(setCacheCalls.at(-1)?.[1]?.restricted).toBe(false);
    expect(auditLogs.at(-1)?.action).toBe("lift_bookmark_restriction");
  });

  it("verifies Admin UI wiring for lean Bookmark Messages list & lazy detail modal", () => {
    const tabSrc = readRepoFile("components/AdminDashboardClient/AdminBookmarkMessagesTab.tsx");
    const layoutSrc = readRepoFile("components/AdminDashboardClient/AdminLayoutAndCampaignTabs.tsx");
    const pageSrc = readRepoFile("components/AdminDashboardClient/page.tsx");

    expect(tabSrc).toContain("/api/admin/bookmark-messages");
    expect(tabSrc).toContain("PAGE_SIZE = 50");
    expect(tabSrc).toContain("bookmarkLeanRow");
    expect(tabSrc).toContain('mode: "detail"');
    expect(tabSrc).toContain("delete_message");
    expect(tabSrc).toContain("suspend_bookmark_user");
    expect(tabSrc).toContain("perm_ban_bookmark_user");
    expect(tabSrc).toContain("lift_bookmark_restriction");
    expect(tabSrc).toContain("Restricted Advertisers");

    expect(layoutSrc).toContain('"bookmark-messages"');
    expect(layoutSrc).toContain("Bookmark Messages");
    expect(pageSrc).toContain("AdminBookmarkMessagesTab");
    expect(pageSrc).toContain('s.activeTab === "bookmark-messages"');
  });
});

describe("2. Bookmark restriction enforcement (BOOKMARK_RESTRICTED 403) in Node & Edge + SQL migration", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.doUnmock("@/lib/bookmarks/bookmarkRestrictionGuard");
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("blocks sendBookmarkSalesMessage with 403 BOOKMARK_RESTRICTED (even with valid sendToken) and maps RPC BOOKMARK_RESTRICTED to 403", async () => {
    const adId = "33333333-3333-4333-8333-333333333333";
    const { signBookmarkSendToken } = await import("../bookmarks/sendToken");
    const validToken = signBookmarkSendToken(adId, "restricted@example.com", 10, 900);

    const mockRedis = {
      status: "ready",
      get: vi.fn(async (k: string) => {
        if (k === "bookmark:restrict:restricted@example.com") {
          return JSON.stringify({
            restricted: true,
            permanent: false,
            restrictedUntil: "2099-01-01T00:00:00Z",
            reason: "Abusive reminder",
          });
        }
        return null;
      }),
      set: vi.fn(async () => "OK"),
      del: vi.fn(async () => 1),
      eval: vi.fn(),
    };

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn(), rpc: vi.fn() },
      supabaseReadOnly: { from: vi.fn(), rpc: vi.fn() },
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));

    const guard = await import("../bookmarks/bookmarkRestrictionGuard");
    guard.resetBookmarkRestrictionL1ForTest();
    const actions = await import("../bookmarks/bookmarkCampaignActions");

    const blockedRes = await actions.sendBookmarkSalesMessage(
      "restricted@example.com",
      adId,
      "Limited offer today.",
      validToken
    );
    expect(blockedRes.success).toBe(false);
    expect(blockedRes.code).toBe("BOOKMARK_RESTRICTED");
    expect(blockedRes.status).toBe(403);
    expect(mockRedis.eval).not.toHaveBeenCalled();

    // Also test RPC BOOKMARK_RESTRICTED fallback mapping when Redis is offline
    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({
      default: { status: "end" },
      isRedisReady: vi.fn(() => false),
      isRedisDegradedOrCooldown: vi.fn(() => true),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(),
        rpc: vi.fn(async () => ({
          data: {
            success: false,
            code: "BOOKMARK_RESTRICTED",
            error: "Your bookmark privileges have been permanently restricted.",
          },
          error: null,
        })),
      },
      supabaseReadOnly: {
        from: vi.fn(() => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        })),
      },
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));

    const actionsFallback = await import("../bookmarks/bookmarkCampaignActions");
    const rpcBlockedRes = await actionsFallback.sendBookmarkSalesMessage(
      "perm@example.com",
      adId,
      "Hello everyone."
    );
    expect(rpcBlockedRes.success).toBe(false);
    expect(rpcBlockedRes.code).toBe("BOOKMARK_RESTRICTED");
    expect(rpcBlockedRes.status).toBe(403);
  });

  it("toggleBookmarkForUser blocks add and non-bookmarked toggle with 403 BOOKMARK_RESTRICTED, while allowing remove", async () => {
    const adId = "44444444-4444-4444-8444-444444444444";
    const rpcCalls: Array<{ fn: string; params: Record<string, any> }> = [];
    let isBookmarkedInDb = false;

    const mockDb = {
      from: vi.fn((table: string) => ({
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () =>
                table === "ad_bookmarks"
                  ? { data: isBookmarkedInDb ? { id: "bm-1" } : null, error: null }
                  : { data: null, error: null }
              ),
            })),
            maybeSingle: vi.fn(async () => {
              if (table === "users") {
                return {
                  data: {
                    bookmark_perm_banned: true,
                    bookmark_restricted_until: "2099-12-31T23:59:59Z",
                    bookmark_restriction_reason: "Abusive reminder",
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            }),
          })),
        })),
      })),
      rpc: vi.fn(async (fn: string, params: Record<string, any>) => {
        rpcCalls.push({ fn, params });
        if (fn === "toggle_ad_bookmark_atomic") {
          return {
            data: {
              success: true,
              bookmarked: false,
              changed: true,
              bookmarkCount: 0,
              counterSkipped: false,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      }),
    };

    vi.doMock("@/lib/redis", () => ({
      default: { status: "end" },
      isRedisReady: vi.fn(() => false),
      isRedisDegradedOrCooldown: vi.fn(() => true),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));

    const guard = await import("../bookmarks/bookmarkRestrictionGuard");
    guard.resetBookmarkRestrictionL1ForTest();
    const toggleMod = await import("../bookmarks/bookmarkSummaryAndToggle");

    // 1. Add blocked -> 403 BOOKMARK_RESTRICTED
    const addRes = await toggleMod.toggleBookmarkForUser("banned@example.com", adId, "add");
    expect(addRes.success).toBe(false);
    expect(addRes.code).toBe("BOOKMARK_RESTRICTED");
    expect(addRes.status).toBe(403);
    expect(rpcCalls).toHaveLength(0);

    // 2. Toggle when NOT bookmarked -> 403 BOOKMARK_RESTRICTED
    isBookmarkedInDb = false;
    const toggleAddRes = await toggleMod.toggleBookmarkForUser("banned@example.com", adId, "toggle");
    expect(toggleAddRes.success).toBe(false);
    expect(toggleAddRes.code).toBe("BOOKMARK_RESTRICTED");
    expect(toggleAddRes.status).toBe(403);

    // 3. Remove allowed even when restricted
    const removeRes = await toggleMod.toggleBookmarkForUser("banned@example.com", adId, "remove");
    expect(removeRes.success).toBe(true);
    expect(removeRes.bookmarked).toBe(false);
    expect(rpcCalls.some((c) => c.fn === "toggle_ad_bookmark_atomic" && c.params.p_action === "remove")).toBe(
      true
    );

    // 4. Toggle when ALREADY bookmarked -> allowed to remove
    isBookmarkedInDb = true;
    const toggleRemoveRes = await toggleMod.toggleBookmarkForUser("banned@example.com", adId, "toggle");
    expect(toggleRemoveRes.success).toBe(true);
    expect(toggleRemoveRes.bookmarked).toBe(false);
  });

  it("enforces BOOKMARK_RESTRICTED 403 in Edge bookmarks.ts (send + add, allows remove) and preserves view_count, total_earned", async () => {
    const edgeBookmarksSrc = readRepoFile("supabase/functions/campaigns-action/bookmarks.ts");
    expect(edgeBookmarksSrc).toContain("getBookmarkRestrictionStatusEdge");
    expect(edgeBookmarksSrc).toContain('code: "BOOKMARK_RESTRICTED"');
    expect(edgeBookmarksSrc).toContain("view_count, total_earned");
    expect(edgeBookmarksSrc).not.toContain("action_type");

    const adId = "55555555-5555-4555-8555-555555555555";
    vi.doMock("../_shared/cors.ts", () => ({
      errorResponse: (msg: string, status = 400) =>
        new Response(JSON.stringify({ error: msg }), { status }),
      jsonResponse: (body: unknown, status = 200, headers: Record<string, string> = {}) =>
        new Response(JSON.stringify(body), { status, headers }),
      getCorsHeaders: () => ({}),
    }));
    vi.doMock("../_shared/rateLimit.ts", () => ({
      checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
      upstashPipeline: vi.fn(async () => []),
    }));
    vi.doMock("../_shared/bookmarkCostGuard.ts", () => ({
      coalesceEdgeRequest: vi.fn((_k: string, fn: () => Promise<any>) => fn()),
      getEdgeL1MessageCooldown: vi.fn(() => null),
      getEdgeL1Summary: vi.fn(() => null),
      isEdgeDbCircuitOpen: vi.fn(() => false),
      isEdgeUpstashConfigured: vi.fn(() => false),
      markEdgeLastViewedFallbackWritten: vi.fn(),
      recordEdgeDbFailure: vi.fn(),
      recordEdgeDbSuccess: vi.fn(),
      setEdgeL1MessageCooldown: vi.fn(),
      setEdgeL1Summary: vi.fn(),
      shouldThrottleEdgeLastViewedFallback: vi.fn(() => false),
      tryAcquireEdgeDbSlot: vi.fn(() => () => {}),
    }));
    vi.doMock("../_shared/bookmarkSendToken.ts", () => ({
      verifyBookmarkSendTokenEdge: vi.fn(async () => ({ valid: false, recipientCount: 0 })),
    }));
    vi.doMock("../_shared/bookmarkRestrictionGuard.ts", () => ({
      getBookmarkRestrictionStatusEdge: vi.fn(async () => ({
        restricted: true,
        permanent: false,
        restrictedUntil: "2099-01-01T00:00:00Z",
        reason: "Offensive words",
        message: "Your bookmark privileges are temporarily restricted until 2099-01-01T00:00:00Z.",
      })),
    }));
    vi.doMock("../../supabase/functions/campaigns-action/feedProfiles.ts", () => ({
      hydrateEdgePublisherProfiles: vi.fn(),
      sanitizeEdgePublicFeedItems: vi.fn(),
      signEarnTokenEdge: vi.fn(),
    }));

    // Edge bookmarks.ts uses relative import "../_shared/..." from supabase/functions/campaigns-action/bookmarks.ts
    vi.doMock("../../supabase/functions/_shared/cors.ts", () => ({
      errorResponse: (msg: string, status = 400) =>
        new Response(JSON.stringify({ error: msg }), { status }),
      jsonResponse: (body: unknown, status = 200, headers: Record<string, string> = {}) =>
        new Response(JSON.stringify(body), { status, headers }),
      getCorsHeaders: () => ({}),
    }));
    vi.doMock("../../supabase/functions/_shared/rateLimit.ts", () => ({
      checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
      upstashPipeline: vi.fn(async () => []),
    }));
    vi.doMock("../../supabase/functions/_shared/bookmarkCostGuard.ts", () => ({
      coalesceEdgeRequest: vi.fn((_k: string, fn: () => Promise<any>) => fn()),
      getEdgeL1MessageCooldown: vi.fn(() => null),
      getEdgeL1Summary: vi.fn(() => null),
      isEdgeDbCircuitOpen: vi.fn(() => false),
      isEdgeUpstashConfigured: vi.fn(() => false),
      markEdgeLastViewedFallbackWritten: vi.fn(),
      recordEdgeDbFailure: vi.fn(),
      recordEdgeDbSuccess: vi.fn(),
      setEdgeL1MessageCooldown: vi.fn(),
      setEdgeL1Summary: vi.fn(),
      shouldThrottleEdgeLastViewedFallback: vi.fn(() => false),
      tryAcquireEdgeDbSlot: vi.fn(() => () => {}),
    }));
    vi.doMock("../../supabase/functions/_shared/bookmarkSendToken.ts", () => ({
      verifyBookmarkSendTokenEdge: vi.fn(async () => ({ valid: false, recipientCount: 0 })),
    }));
    vi.doMock("../../supabase/functions/_shared/bookmarkRestrictionGuard.ts", () => ({
      getBookmarkRestrictionStatusEdge: vi.fn(async () => ({
        restricted: true,
        permanent: false,
        restrictedUntil: "2099-01-01T00:00:00Z",
        reason: "Offensive words",
        message: "Your bookmark privileges are temporarily restricted until 2099-01-01T00:00:00Z.",
      })),
    }));

    const edgeBookmarksSpec = [
      "..",
      "..",
      "supabase",
      "functions",
      "campaigns-action",
      "bookmarks",
    ].join("/");
    const edgeBookmarks = (await import(/* @vite-ignore */ edgeBookmarksSpec)) as {
      handleSendBookmarkMessage: (...args: any[]) => Promise<Response>;
      handleToggleBookmark: (...args: any[]) => Promise<Response>;
    };

    const mockSupabase = {
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        }),
      })),
      rpc: vi.fn(async (fn: string) => {
        if (fn === "toggle_ad_bookmark_atomic") {
          return {
            data: { success: true, bookmarked: false, changed: true, bookmarkCount: 0 },
            error: null,
          };
        }
        if (fn === "get_user_bookmark_summary_atomic") {
          return { data: { unreadCount: 0, totalBookmarks: 0, bookmarkedAdIds: [] }, error: null };
        }
        return { data: null, error: null };
      }),
    };

    const sendRes = await edgeBookmarks.handleSendBookmarkMessage(
      mockSupabase,
      "banned@example.com",
      { adId, message: "Flash sale today." },
      mockSupabase
    );
    expect(sendRes.status).toBe(403);
    expect(await sendRes.json()).toMatchObject({ success: false, code: "BOOKMARK_RESTRICTED" });

    const toggleAddRes = await edgeBookmarks.handleToggleBookmark(
      mockSupabase,
      "banned@example.com",
      { adId, toggleAction: "add" },
      mockSupabase
    );
    expect(toggleAddRes.status).toBe(403);
    expect(await toggleAddRes.json()).toMatchObject({ success: false, code: "BOOKMARK_RESTRICTED" });

    const toggleRemoveRes = await edgeBookmarks.handleToggleBookmark(
      mockSupabase,
      "banned@example.com",
      { adId, toggleAction: "remove" },
      mockSupabase
    );
    expect(toggleRemoveRes.status).toBe(200);
    expect(await toggleRemoveRes.json()).toMatchObject({ success: true, bookmarked: false });
  });

  it("verifies SQL migration 20261208020000 defines moderation columns, dedup RPC, restriction guards, reporting RPC & service_role lockdown", () => {
    const sql = readRepoFile("supabase/migrations/20261208020000_bookmark_moderation_and_reporting_scale.sql");
    expect(sql).toContain("bookmark_restricted_until");
    expect(sql).toContain("bookmark_perm_banned");
    expect(sql).toContain("bookmark_restriction_reason");
    expect(sql).toContain("admin_list_bookmark_messages_dedup");
    expect(sql).toContain("DISTINCT ON (m.ad_id, lower(trim(m.advertiser_email)), lower(trim(m.message)))");
    expect(sql).toContain("send_ad_bookmark_message_atomic");
    expect(sql).toContain("toggle_ad_bookmark_atomic");
    expect(sql).toContain("flush_bookmark_messages_batch");
    expect(sql).toContain("BOOKMARK_RESTRICTED");
    expect(sql).toContain("uq_ad_reports_reporter_ad_type");
    expect(sql).toContain("submit_ad_report_atomic");
    expect(sql).toContain("FROM PUBLIC, anon, authenticated");
    expect(sql).toContain("TO service_role");
    const sqlWithoutComments = sql.replace(/--.*$/gm, "");
    expect(sqlWithoutComments.toLowerCase()).not.toContain("ilike");
  });
});

describe("3. Hardened /api/campaigns/report, /api/admin/reports (zero feed:ads:* SCAN), & Edge engagementManage.ts", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.doUnmock("@/lib/bookmarks/bookmarkRestrictionGuard");
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("/api/campaigns/report enforces burst rate limit, reads ad:detail/Read Replica, calls submit_ad_report_atomic, and rolls back 24h Redis counter on duplicate", async () => {
    const adId = "66666666-6666-4666-8666-666666666666";
    let burstAllowed = true;
    let redisCount = 0;
    let decrCalls = 0;
    const rpcCalls: Array<{ fn: string; params: Record<string, any> }> = [];
    const readFromCalls: string[] = [];
    const saddCalls: Array<[string, string]> = [];
    const delCalls: string[][] = [];

    let rpcAlreadyReported = false;

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "reporter@example.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () =>
        burstAllowed
          ? { allowed: true }
          : {
              allowed: false,
              response: new Response(JSON.stringify({ error: "Too many requests" }), { status: 429 }),
            }
      ),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        get: vi.fn(async (k: string) => {
          if (k === `ad:detail:${adId}`) {
            return JSON.stringify({ id: adId, user_email: "Advertiser@Example.com" });
          }
          return null;
        }),
        incr: vi.fn(async () => ++redisCount),
        expire: vi.fn(async () => 1),
        decr: vi.fn(async () => {
          decrCalls++;
          redisCount = Math.max(0, redisCount - 1);
          return redisCount;
        }),
        sadd: vi.fn(async (k: string, v: string) => {
          saddCalls.push([k, v]);
          return 1;
        }),
        del: vi.fn(async (...keys: string[]) => {
          delCalls.push(keys);
          return keys.length;
        }),
      },
      isRedisReady: vi.fn(() => true),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string, params: Record<string, any>) => {
          rpcCalls.push({ fn, params });
          return {
            data: { success: true, alreadyReported: rpcAlreadyReported, rateLimited: false },
            error: null,
          };
        }),
        from: vi.fn(),
      },
      supabaseReadOnly: {
        from: vi.fn((t: string) => {
          readFromCalls.push(t);
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: null, error: null }),
              }),
            }),
          };
        }),
      },
    }));
    vi.doMock("@/lib/feed/feedCaches", () => ({
      evictUserFromL1FeedCache: vi.fn(),
    }));

    const { POST } = await import("../../app/api/campaigns/report/route");

    // 1. Cached ad:detail -> zero Read Replica ad table queries, atomic RPC called, Redis block set updated
    const res1 = await POST(
      new NextRequest("http://localhost:3000/api/campaigns/report", {
        method: "POST",
        body: JSON.stringify({ adId, reportType: "advertiser", reason: "Spam" }),
      })
    );
    expect(res1.status).toBe(200);
    expect(readFromCalls).toHaveLength(0);
    expect(rpcCalls[0]).toEqual({
      fn: "submit_ad_report_atomic",
      params: {
        p_reporter_email: "reporter@example.com",
        p_ad_id: adId,
        p_advertiser_email: "advertiser@example.com",
        p_report_type: "advertiser",
        p_reason: "Spam",
        p_daily_limit: 4,
      },
    });
    expect(saddCalls).toContainEqual(["blocked:advertisers:reporter@example.com", "advertiser@example.com"]);
    expect(delCalls.flat()).toContain("feed:ad_ids:reporter@example.com");
    expect(delCalls.flat()).toContain("feed:profiles:reporter@example.com");

    // 2. Duplicate report -> rolls back 24h Redis counter
    rpcAlreadyReported = true;
    const resDup = await POST(
      new NextRequest("http://localhost:3000/api/campaigns/report", {
        method: "POST",
        body: JSON.stringify({ adId, reportType: "ad", reason: "Duplicate" }),
      })
    );
    expect(resDup.status).toBe(200);
    const jsonDup = await resDup.json();
    expect(jsonDup.alreadyReported).toBe(true);
    expect(decrCalls).toBe(1);

    // 3. Burst rate limit -> 429
    burstAllowed = false;
    const resRl = await POST(
      new NextRequest("http://localhost:3000/api/campaigns/report", {
        method: "POST",
        body: JSON.stringify({ adId, reportType: "ad" }),
      })
    );
    expect(resRl.status).toBe(429);
  });

  it("/api/admin/reports uses planned count without search, exact filters with search, and zero feed:ads:* SCAN on deactivate_ad/block_advertiser", async () => {
    const scanPatterns: string[] = [];
    const selectCountModes: Array<string | undefined> = [];
    const eqCalls: Array<[string, string, unknown]> = [];
    const orCalls: string[] = [];
    const limitCalls: number[] = [];

    const createBuilder = (table: string) => {
      const chain: any = {
        select: vi.fn((_cols?: string, opts?: { count?: string }) => {
          if (opts?.count) selectCountModes.push(opts.count);
          return chain;
        }),
        eq: vi.fn((col: string, val: unknown) => {
          eqCalls.push([table, col, val]);
          return chain;
        }),
        or: vi.fn((expr: string) => {
          orCalls.push(expr);
          return chain;
        }),
        order: vi.fn(() => chain),
        range: vi.fn(async () => ({ data: [], count: 0, error: null })),
        limit: vi.fn((n: number) => {
          limitCalls.push(n);
          return Promise.resolve({ data: [{ id: "ad-1" }], error: null });
        }),
        maybeSingle: vi.fn(async () =>
          table === "users"
            ? { data: { id: "u-spam-1", email: "spammer@example.com", ad_account_status: "active" }, error: null }
            : { data: null, error: null }
        ),
        update: vi.fn(() => chain),
        delete: vi.fn(() => chain),
        insert: vi.fn(() => {
          const insChain: any = {
            select: vi.fn(() => ({
              single: vi.fn(async () => ({ data: { id: "trash-1" }, error: null })),
              maybeSingle: vi.fn(async () => ({ data: { id: "trash-1" }, error: null })),
            })),
            then: (resolve: (v: any) => void) =>
              Promise.resolve({ data: { id: "trash-1" }, error: null }).then(resolve),
          };
          return insChain;
        }),
        upsert: vi.fn(async () => ({ error: null })),
        then: (resolve: (v: any) => void) => Promise.resolve({ error: null }).then(resolve),
      };
      return chain;
    };

    const mockDb = {
      from: vi.fn((t: string) => createBuilder(t)),
      rpc: vi.fn(async () => ({
        data: { success: true, already_perm_banned: false, forfeited: false, forfeited_amount: 0, status: "perm_banned" },
        error: null,
      })),
    };

    vi.doMock("@/lib/authHelper", () => ({
      verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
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
      },
      isRedisReady: vi.fn(() => true),
      scanDeletePattern: vi.fn(async (p: string) => {
        scanPatterns.push(p);
        return 1;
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

    const { GET, POST } = await import("../../app/api/admin/reports/route");

    const getAllRes = await GET(new NextRequest("http://localhost:3000/api/admin/reports?page=0&fresh=true"));
    expect(getAllRes.status).toBe(200);
    expect(selectCountModes[0]).toBe("estimated");

    const getSearchRes = await GET(
      new NextRequest("http://localhost:3000/api/admin/reports?page=0&search=user@example.com&fresh=true")
    );
    expect(getSearchRes.status).toBe(200);
    expect(selectCountModes[1]).toBe("estimated");
    expect(orCalls).toContain("reporter_email.eq.user@example.com,advertiser_email.eq.user@example.com");

    const deactRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/reports", {
        method: "POST",
        body: JSON.stringify({ action: "deactivate_ad", adId: "ad-1", reportId: "rep-1" }),
      })
    );
    expect(deactRes.status).toBe(200);

    const blockRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/reports", {
        method: "POST",
        body: JSON.stringify({
          action: "block_advertiser",
          advertiserEmail: "spammer@example.com",
          reportId: "rep-2",
        }),
      })
    );
    expect(blockRes.status).toBe(200);
    expect(limitCalls).toContain(500);
    expect(scanPatterns.some((p) => p.startsWith("feed:ads"))).toBe(false);
  });

  it("verifies Edge engagementManage.ts hardening and preserved campaign fields", () => {
    const edgeEngagementSrc = readRepoFile("supabase/functions/campaigns-action/engagementManage.ts");
    expect(edgeEngagementSrc).toContain("checkEdgeRateLimit");
    expect(edgeEngagementSrc).toContain("ad:detail:");
    expect(edgeEngagementSrc).toContain("submit_ad_report_atomic");
    expect(edgeEngagementSrc).toContain("allow_bookmark");
    expect(edgeEngagementSrc).toContain("bookmark_count");
    expect(edgeEngagementSrc).toContain("isAlreadyCompleted");
  });
});

describe("4. Static codebase invariant scan: ZERO .ilike( / .ilike. queries", () => {
  it("confirms zero .ilike( or .ilike. occurrences across app/, lib/ (excluding __tests__), and supabase/functions/", () => {
    const appFiles = collectSourceFiles(path.join(REPO_ROOT, "app"), new Set(["node_modules"]));
    const libFiles = collectSourceFiles(path.join(REPO_ROOT, "lib"), new Set(["__tests__", "node_modules"]));
    const edgeFiles = collectSourceFiles(
      path.join(REPO_ROOT, "supabase/functions"),
      new Set(["node_modules"])
    );

    const allFiles = [...appFiles, ...libFiles, ...edgeFiles];
    expect(allFiles.length).toBeGreaterThan(50);

    // Narrow allowlist for exact-value (zero `%` wildcard) `.not.ilike.` filters required
    // so PostgREST matches PostgreSQL `predtest.c` partial-index predicates in the live
    // migration `supabase/migrations/20261226140000_auto_restore_withdrawal_indexes_rec1.sql`.
    const EXACT_NOT_ILIKE_PARTIAL_INDEX_ALLOWLIST = new Map<string, Set<string>>([
      [
        "lib/services/payoutAutoRestoreService.ts",
        new Set([
          '.or("metadata->>gateway_status.is.null,metadata->>gateway_status.not.ilike.success")',
          '.or("metadata->>security_status.is.null,metadata->>security_status.not.ilike.expired_restored");',
        ]),
      ],
    ]);

    const violations: string[] = [];
    for (const filePath of allFiles) {
      const rel = path.relative(REPO_ROOT, filePath).replace(/\\/g, "/");
      const content = fs.readFileSync(filePath, "utf8");
      const lines = content.split(/\r?\n/);
      const allowedLines = EXACT_NOT_ILIKE_PARTIAL_INDEX_ALLOWLIST.get(rel);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!/\.ilike\s*\(|\.ilike\./i.test(line)) continue;
        const trimmed = line.trim();
        if (allowedLines?.has(trimmed) && !trimmed.includes("%")) continue;
        violations.push(`${rel}:${i + 1}: ${trimmed}`);
      }
    }

    expect(violations).toEqual([]);
  });
});

describe("5. Legal copy verification (Abuja arbitration, AI/SI 100% disclaimer, bookmark moderation)", () => {
  it("verifies Abuja FCT arbitration (no Lagos arbitration), AI/SI disclaimer & voluntary release, and bookmark conduct/ban terms across Terms, Policy, and Advertiser Guidelines", () => {
    const termsSafetySrc = readRepoFile("components/Terms/TermsSafetyAndLegalSections.tsx");
    const termsEarnSrc = readRepoFile("components/Terms/TermsEligibilityAndEarnSections.tsx");
    const termsPageSrc = readRepoFile("components/Terms/page.tsx");
    const policySrc = readRepoFile("components/Policy/page.tsx");
    const advGuidelinesSrc = readRepoFile("components/AdvertiserGuidelines/page.tsx");

    const normalizeWs = (s: string) => s.replace(/\s+/g, " ");
    const termsSafetyNorm = normalizeWs(termsSafetySrc);
    const termsEarnNorm = normalizeWs(termsEarnSrc);
    const policyNorm = normalizeWs(policySrc);
    const advGuidelinesNorm = normalizeWs(advGuidelinesSrc);

    // 1. Arbitration seat moved from Lagos to Abuja FCT
    expect(termsSafetyNorm).toContain("Abuja, Federal Capital Territory, Nigeria");
    expect(termsSafetyNorm).not.toContain("Lagos, Nigeria");

    // 2. AI and Superintelligence (SI) 100% security disclaimer + voluntary service + liability release
    expect(termsSafetyNorm).toContain("9.5 AI and Superintelligence (SI) Era Security Notice and Strictly Voluntary Service");
    expect(termsSafetyNorm).toContain("100% secure");
    expect(termsSafetyNorm).toContain("strictly voluntary service");
    expect(termsSafetyNorm).toContain("release and remove");
    expect(termsSafetyNorm).toContain("Summary Notice:");

    expect(policyNorm).toContain("3.4 AI and Superintelligence (SI) Era Security Awareness and Voluntary Use");
    expect(policyNorm).toContain("100% secure");
    expect(policyNorm).toContain("voluntary service");
    expect(policyNorm).toContain("released and removed from liability");

    // 3. Bookmark abusive/offensive conduct & temporary/permanent ban terms across all 3 documents
    expect(termsEarnNorm).toContain("5.4 Highlights, Bookmark Reminders, and Pitch Requests");
    expect(termsEarnNorm).toContain("abusive, offensive, profane, harassing, or threatening");
    expect(termsEarnNorm).toContain("temporary suspension or permanent ban");

    expect(termsSafetyNorm).toContain("6.4 Bookmark Messaging and Pitch Conduct and Enforcement");
    expect(termsSafetyNorm).toContain("immediately remove any violating message");
    expect(termsSafetyNorm).toContain("temporarily suspend or permanently ban");

    expect(policyNorm).toContain("bookmark view farming");
    expect(policyNorm).toContain("immediate message deletion");
    expect(policyNorm).toContain("temporary suspension or permanent ban");

    expect(advGuidelinesNorm).toContain("8-Hour Click &amp; Seen Caps");
    expect(advGuidelinesNorm).toContain("Bookmark Sales Reminders Conduct &amp; Restriction Policy");
    expect(advGuidelinesNorm).toContain("immediate deletion");
    expect(advGuidelinesNorm).toContain("temporary suspension or permanent ban");

    // 4. Effective dates updated (Terms, Policy & Guidelines updated December 21, 2026)
    expect(termsPageSrc).toContain("December 21, 2026");
    expect(policySrc).toContain("December 21, 2026");
    expect(advGuidelinesSrc).toContain("December 21, 2026");
  });
});

describe("6. Foldable & flip-phone responsive layout checks", () => {
  it("verifies viewportFit: 'cover' in app/layout.tsx and dual-segment / cover-compact CSS rules", () => {
    const layoutSrc = readRepoFile("app/layout.tsx");
    expect(layoutSrc).toContain('viewportFit: "cover"');

    const cssFiles = [
      "app/globals.css",
      "components/DashboardClient/page.module.css",
      "components/ui/AdCard.module.css",
      "components/MyAds/CampaignDialogs.module.css",
      "components/AdminDashboardClient/page.module.css",
    ];
    for (const cssPath of cssFiles) {
      const css = readRepoFile(cssPath);
      expect(css).toContain("(horizontal-viewport-segments: 2)");
      expect(css).toContain("(vertical-viewport-segments: 2)");
      expect(css).toContain("max-width: 380px");
    }
  });

  it("detectFoldableViewport accurately detects standard, dual-horizontal, dual-vertical, viewport.segments, and cover-compact postures", async () => {
    const origWindow = (globalThis as any).window;
    const origDocument = (globalThis as any).document;

    try {
      const { detectFoldableViewport } = await import("../hooks/useFoldableViewport");

      const setMockViewport = (opts: {
        width: number;
        height: number;
        horizontalDual?: boolean;
        verticalDual?: boolean;
        segments?: Array<{ x?: number; y?: number; width?: number; height?: number }>;
      }) => {
        (globalThis as any).document = {
          documentElement: { clientWidth: opts.width, clientHeight: opts.height },
        };
        (globalThis as any).window = {
          innerWidth: opts.width,
          innerHeight: opts.height,
          viewport: opts.segments ? { segments: opts.segments } : undefined,
          matchMedia: (q: string) => ({
            matches:
              (q.includes("horizontal-viewport-segments: 2") && Boolean(opts.horizontalDual)) ||
              (q.includes("vertical-viewport-segments: 2") && Boolean(opts.verticalDual)),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }),
        };
      };

      setMockViewport({ width: 1280, height: 800 });
      expect(detectFoldableViewport()).toEqual({
        posture: "standard",
        segmentCount: 1,
        isFoldable: false,
      });

      setMockViewport({ width: 1800, height: 1200, horizontalDual: true });
      expect(detectFoldableViewport()).toEqual({
        posture: "dual-horizontal",
        segmentCount: 2,
        isFoldable: true,
      });

      setMockViewport({ width: 900, height: 1600, verticalDual: true });
      expect(detectFoldableViewport()).toEqual({
        posture: "dual-vertical",
        segmentCount: 2,
        isFoldable: true,
      });

      // Fallback via W3C window.viewport.segments when CSS media query isn't matched
      setMockViewport({
        width: 900,
        height: 1600,
        segments: [
          { x: 0, y: 0, width: 900, height: 780 },
          { x: 0, y: 820, width: 900, height: 780 },
        ],
      });
      expect(detectFoldableViewport()).toEqual({
        posture: "dual-vertical",
        segmentCount: 2,
        isFoldable: true,
      });

      // Flip-phone cover screen compact (<= 380px width)
      setMockViewport({ width: 340, height: 720 });
      expect(detectFoldableViewport()).toEqual({
        posture: "cover-compact",
        segmentCount: 1,
        isFoldable: true,
      });
    } finally {
      (globalThis as any).window = origWindow;
      (globalThis as any).document = origDocument;
    }
  });
});

describe("7. Advertiser Ad-Card & Modal Bookmark Moderation Notice (500M+ zero-extra-query design)", () => {
  it("resolves permanent ban, temporary suspension duration/remaining, expiry, lift override, deleted message, and account-level fallback cleanly", async () => {
    const {
      resolveAdBookmarkModerationBanner,
      resolveActiveAccountBookmarkRestriction,
      formatBookmarkRestrictionRemaining,
    } = await import("../../components/MyAds/adUtils");

    const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
    const baseAd: any = {
      id: "ad-notice-1",
      ad_content: "Test campaign",
      created_at: "2026-12-01T00:00:00.000Z",
      impression_count: 100,
      impressions: 1000,
      campaign_days: 7,
      completed_at: null,
      bookmark_count: 25,
    };

    // 1. Temporary suspension with durationDays, until, and live remaining countdown
    const suspAd = {
      ...baseAd,
      bookmark_moderation_notice: {
        action: "suspended" as const,
        banType: "temporary_suspension" as const,
        durationDays: 7,
        restrictedUntil: "2026-12-10T15:30:00.000Z",
        reason: "Abusive reminder copy",
        actionedAt: "2026-12-08T10:00:00.000Z",
      },
    };
    const suspBanner = resolveAdBookmarkModerationBanner(suspAd, null, nowMs);
    expect(suspBanner).not.toBeNull();
    expect(suspBanner?.severity).toBe("warning");
    expect(suspBanner?.banTypeLabel).toBe("Temporary Suspension");
    expect(suspBanner?.durationLabel).toBe("7 days");
    expect(suspBanner?.remainingLabel).toBe("2d 3h remaining");
    expect(suspBanner?.reason).toBe("Abusive reminder copy");

    // 2. Expired temporary suspension hides automatically
    const expiredNowMs = Date.parse("2026-12-11T00:00:00.000Z");
    expect(resolveAdBookmarkModerationBanner(suspAd, null, expiredNowMs)).toBeNull();

    // 3. Explicit admin lift hides stale card suspension/ban notice
    expect(
      resolveAdBookmarkModerationBanner(
        suspAd,
        { restricted: false, permanent: false, restrictedUntil: null, reason: null },
        nowMs
      )
    ).toBeNull();

    // 4. Permanent ban notice
    const permAd = {
      ...baseAd,
      bookmark_moderation_notice: {
        action: "perm_banned" as const,
        banType: "permanent_ban" as const,
        durationDays: null,
        restrictedUntil: "2099-12-31T23:59:59Z",
        reason: "Severe repeated offensive messages",
        actionedAt: "2026-12-08T11:00:00.000Z",
      },
    };
    const permBanner = resolveAdBookmarkModerationBanner(permAd, null, nowMs);
    expect(permBanner?.severity).toBe("danger");
    expect(permBanner?.banTypeLabel).toBe("Permanent Ban");
    expect(permBanner?.reason).toBe("Severe repeated offensive messages");

    // 5. Message deleted notice still renders reason even without account suspension
    const deletedAd = {
      ...baseAd,
      bookmark_moderation_notice: {
        action: "message_deleted" as const,
        banType: "message_deleted" as const,
        durationDays: null,
        restrictedUntil: null,
        reason: "Spam link text removed",
        actionedAt: "2026-12-08T11:30:00.000Z",
      },
    };
    const delBanner = resolveAdBookmarkModerationBanner(deletedAd, null, nowMs);
    expect(delBanner?.banTypeLabel).toBe("Message Removed");
    expect(delBanner?.reason).toBe("Spam link text removed");

    // 6. Account-level restriction fallback on bookmarked ad without per-ad JSONB
    const accountSusp = resolveAdBookmarkModerationBanner(
      baseAd,
      {
        restricted: true,
        permanent: false,
        restrictedUntil: "2026-12-08T16:45:00.000Z",
        reason: "Suspended on another ad",
      },
      nowMs
    );
    expect(accountSusp?.banTypeLabel).toBe("Temporary Suspension");
    expect(accountSusp?.remainingLabel).toBe("4h 45m remaining");
    expect(accountSusp?.reason).toBe("Suspended on another ad");

    expect(
      formatBookmarkRestrictionRemaining("2026-12-08T12:15:00.000Z", nowMs)
    ).toBe("15m remaining");
    expect(
      resolveActiveAccountBookmarkRestriction(
        {
          restricted: true,
          permanent: true,
          restrictedUntil: "2099-12-31T23:59:59Z",
          reason: "Perm ban",
        },
        nowMs
      )?.banTypeLabel
    ).toBe("Permanent Ban");
  });

  it("verifies Web /api/campaigns, Mobile Edge manageBoostAndList.ts, SQL migration, and MyAds components wiring", () => {
    const migrationSql = readRepoFile(
      "supabase/migrations/20261208030000_bookmark_lean_admin_list_and_ad_notice.sql"
    );
    expect(migrationSql).toContain("ADD COLUMN IF NOT EXISTS bookmark_moderation_notice JSONB");
    expect(migrationSql).toContain("admin_list_bookmark_messages_lean");
    expect(migrationSql).toContain("LIMIT (v_limit + 1)");

    const campaignsApiSrc = readRepoFile("app/api/campaigns/route.ts");
    expect(campaignsApiSrc).toContain("getBookmarkRestrictionStatus");
    expect(campaignsApiSrc).toContain("bookmarkRestriction");

    const edgeCampaignsSrc = readRepoFile("supabase/functions/campaigns-action/manageBoostAndList.ts");
    expect(edgeCampaignsSrc).toContain("getBookmarkRestrictionStatusEdge");
    expect(edgeCampaignsSrc).toContain("bookmarkRestriction");

    const myAdCardSrc = readRepoFile("components/MyAds/MyAdCard.tsx");
    expect(myAdCardSrc).toContain("resolveAdBookmarkModerationBanner");
    expect(myAdCardSrc).toContain("bookmarkModerationBanner");

    const reminderModalSrc = readRepoFile("components/MyAds/BookmarkReminderModal.tsx");
    expect(reminderModalSrc).toContain("resolveActiveAccountBookmarkRestriction");
    expect(reminderModalSrc).toContain("isBookmarkRestricted");
  });
});

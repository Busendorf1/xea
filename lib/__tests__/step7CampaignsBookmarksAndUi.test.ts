import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const REPO_ROOT = process.cwd();
const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

describe("Step 7 (H4.1–H4.4 + Section 4 + Admin UI polish)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  describe("1. H4.1: parseMediaUrls & storage extraction", () => {
    it("parses comma-separated strings, legacy JSON arrays, and arrays cleanly", async () => {
      const { parseMediaUrls } = await import("@/lib/utils/parsers");

      expect(parseMediaUrls(null)).toEqual([]);
      expect(parseMediaUrls(undefined)).toEqual([]);
      expect(parseMediaUrls("")).toEqual([]);
      expect(parseMediaUrls("text")).toEqual([]);
      expect(parseMediaUrls("NULL")).toEqual([]);
      expect(parseMediaUrls("undefined")).toEqual([]);

      expect(
        parseMediaUrls("https://cdn.paayh.com/a.png, https://cdn.paayh.com/b.mp4, null, text")
      ).toEqual(["https://cdn.paayh.com/a.png", "https://cdn.paayh.com/b.mp4"]);

      expect(
        parseMediaUrls(JSON.stringify(["https://cdn.paayh.com/a.png", "https://cdn.paayh.com/b.png"]))
      ).toEqual(["https://cdn.paayh.com/a.png", "https://cdn.paayh.com/b.png"]);

      expect(
        parseMediaUrls(["https://cdn.paayh.com/1.png", " ", "undefined", "https://cdn.paayh.com/2.png"])
      ).toEqual(["https://cdn.paayh.com/1.png", "https://cdn.paayh.com/2.png"]);

      // Malformed JSON starting with '[' falls back gracefully
      expect(parseMediaUrls("[https://cdn.paayh.com/a.png,https://cdn.paayh.com/b.png")).toEqual([
        "[https://cdn.paayh.com/a.png",
        "https://cdn.paayh.com/b.png",
      ]);

      // Arrays containing nested comma-separated or legacy JSON array strings (e.g. campaign-insights delete)
      expect(
        parseMediaUrls([
          "https://cdn.paayh.com/a.png,https://cdn.paayh.com/b.png",
          JSON.stringify(["https://cdn.paayh.com/b.png", "https://cdn.paayh.com/c.mp4"]),
        ])
      ).toEqual([
        "https://cdn.paayh.com/a.png",
        "https://cdn.paayh.com/b.png",
        "https://cdn.paayh.com/c.mp4",
      ]);
    });

    it("extractStoragePaths handles legacy JSON array ad_media strings and nested array strings without trailing quotes", async () => {
      const { extractStoragePaths } = await import("@/lib/utils/storageCleaner");
      const jsonMedia = JSON.stringify([
        "https://xyz.supabase.co/storage/v1/object/public/ad-media/first.png?v=1",
        "https://paayh.com/cdn/storage/ad-media/second.mp4",
      ]);
      expect(extractStoragePaths(jsonMedia, "ad-media")).toEqual(["first.png", "second.mp4"]);

      // Array wrapping legacy JSON string + comma-separated string (exact shape passed by campaign-insights DELETE)
      expect(
        extractStoragePaths(
          [
            "https://xyz.supabase.co/storage/v1/object/public/ad-media/one.png,https://xyz.supabase.co/storage/v1/object/public/ad-media/two.png",
            JSON.stringify(["https://xyz.supabase.co/storage/v1/object/public/ad-media/three.jpg"]),
          ],
          "ad-media"
        )
      ).toEqual(["one.png", "two.png", "three.jpg"]);
    });

    it("useAdminAdCampaignActions writes comma-separated URLs and readers use parseMediaUrls", () => {
      const directSrc = readRepoFile("components/AdminDashboardClient/actions/useAdminAdCampaignActions.ts");
      expect(directSrc).not.toContain("JSON.stringify(mediaUrls)");
      expect(directSrc).toContain('mediaUrls.join(",")');

      for (const rel of [
        "lib/utils/storageCleaner.ts",
        "components/AdminDashboardClient/AdminAdMediaBox.tsx",
        "components/AdminDashboardClient/AdminCampaignCards.tsx",
        "components/AdminDashboardClient/AdminCampaignInsightsTab.tsx",
        "components/MyAds/MultimediaCarousel.tsx",
        "components/ui/AdCard.tsx",
        "components/ui/ad-card/useAdCardModalsState.ts",
        "components/Feed/feedResponseHelpers.ts",
      ]) {
        expect(readRepoFile(rel)).toContain("parseMediaUrls");
      }
    });
  });

  describe("2. H4.2/H4.3: adminCampaignShared URL & script injection guards", () => {
    it("rejects protocol-relative URLs, dangerous schemes, and inline XSS while allowing legitimate query params", async () => {
      const {
        sanitizeAdminExternalUrl,
        hasAdminScriptInjection,
        validateAdminModerationStatement,
      } = await import("@/lib/admin/adminCampaignShared");

      expect(sanitizeAdminExternalUrl("//evil.example/logo.png").ok).toBe(false);
      expect(sanitizeAdminExternalUrl("/\\evil.example/logo.png").ok).toBe(false);
      expect(sanitizeAdminExternalUrl("/\t/evil.example/logo.png").ok).toBe(false);
      expect(sanitizeAdminExternalUrl("vbscript:msgbox(1)").ok).toBe(false);
      expect(sanitizeAdminExternalUrl("javascript:alert(1)").ok).toBe(false);
      expect(sanitizeAdminExternalUrl("https://example.com/<svg/onload=1>").ok).toBe(false);
      expect(sanitizeAdminExternalUrl("https://example.com/<img src=x>").ok).toBe(false);
      expect(sanitizeAdminExternalUrl('https://example.com/" onclick="alert(1)').ok).toBe(false);
      expect(sanitizeAdminExternalUrl('/path" onmouseover=alert(1)').ok).toBe(false);
      const longRel = sanitizeAdminExternalUrl("/" + "a".repeat(2000));
      expect(longRel.ok).toBe(true);
      if (longRel.ok) expect(longRel.url?.length).toBe(1024);

      // Must NOT falsely reject legitimate query params like ?onboard=1
      expect(sanitizeAdminExternalUrl("https://example.com/?onboard=1&onsale=true")).toEqual({
        ok: true,
        url: "https://example.com/?onboard=1&onsale=true",
      });
      expect(sanitizeAdminExternalUrl("/assets/logo.png")).toEqual({
        ok: true,
        url: "/assets/logo.png",
      });

      expect(hasAdminScriptInjection("<svg onload=alert(1)>")).toBe(true);
      expect(hasAdminScriptInjection("<img src=x onerror=alert(1)>")).toBe(true);
      expect(hasAdminScriptInjection("<div oncustom=x>")).toBe(true);
      expect(hasAdminScriptInjection('onfoo="alert(1)"')).toBe(true);
      expect(hasAdminScriptInjection("onclick=alert(1)")).toBe(true);
      expect(hasAdminScriptInjection("vbscript:msgbox(1)")).toBe(true);
      expect(hasAdminScriptInjection("Great summer sale!")).toBe(false);
      // Normal English prose must NOT be falsely flagged
      expect(hasAdminScriptInjection("1 box only = ₦5,000")).toBe(false);
      expect(hasAdminScriptInjection("Online = 24/7 support")).toBe(false);
      expect(hasAdminScriptInjection("Onboarding = free setup")).toBe(false);

      expect(validateAdminModerationStatement(123 as any).ok).toBe(false);
      expect(validateAdminModerationStatement("x".repeat(1001)).ok).toBe(false);
      expect(validateAdminModerationStatement("<svg onload=alert(1)>").ok).toBe(false);
      expect(validateAdminModerationStatement("Policy violation").ok).toBe(true);
    });
  });

  describe("3. H4.2: adminCampaignAdActions hardening", () => {
    function makeAdMocks(opts: {
      pendingAd?: any;
      activeAd?: any;
      completedAd?: any;
      addsCompletedAd?: any;
      queueRows?: any[];
      postQueueRows?: any[];
      archiveImpl?: () => Promise<any>;
      delActiveError?: any;
      delPendingError?: any;
      delCompletedError?: any;
      delAddsCompletedError?: any;
      updateError?: any;
      fetchError?: any;
    }) {
      const events: string[] = [];
      let addsQueueCalls = 0;

      const makeChain = (table: string) => {
        const filters: Record<string, any> = {};
        let mode: "select" | "update" | "delete" | "upsert" | "insert" = "select";
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn((c: string, v: any) => {
            filters[c] = v;
            return chain;
          }),
          is: vi.fn(() => chain),
          update: vi.fn(() => {
            mode = "update";
            events.push(`update:${table}`);
            return chain;
          }),
          delete: vi.fn(() => {
            mode = "delete";
            events.push(`delete:${table}`);
            return chain;
          }),
          upsert: vi.fn(() => {
            mode = "upsert";
            events.push(`upsert:${table}`);
            return chain;
          }),
          insert: vi.fn(() => {
            mode = "insert";
            events.push(`insert:${table}`);
            return chain;
          }),
          maybeSingle: vi.fn(async () => {
            if (opts.fetchError && mode === "select") return { data: null, error: opts.fetchError };
            if (mode === "update") {
              if (opts.updateError) return { data: null, error: opts.updateError };
              if (table === "addsactive") return { data: opts.activeAd ?? null, error: null };
              if (table === "adds") return { data: opts.pendingAd ?? null, error: null };
              return { data: null, error: null };
            }
            if (mode === "upsert") {
              if (table === "addsactive") return { data: opts.pendingAd ?? null, error: null };
            }
            if (table === "addsactive") return { data: opts.activeAd ?? null, error: null };
            if (table === "adds") return { data: opts.pendingAd ?? null, error: null };
            if (table === "completed_ads") return { data: opts.completedAd ?? null, error: null };
            if (table === "addscompleted") return { data: opts.addsCompletedAd ?? null, error: null };
            return { data: null, error: null };
          }),
          then: (resolve: (v: any) => void) => {
            if (mode === "delete") {
              if (table === "addsactive") {
                return Promise.resolve({ error: opts.delActiveError ?? null }).then(resolve);
              }
              if (table === "adds") {
                return Promise.resolve({ error: opts.delPendingError ?? null }).then(resolve);
              }
              if (table === "completed_ads") {
                return Promise.resolve({ error: opts.delCompletedError ?? null }).then(resolve);
              }
              if (table === "addscompleted") {
                return Promise.resolve({ error: opts.delAddsCompletedError ?? null }).then(resolve);
              }
              return Promise.resolve({ error: null }).then(resolve);
            }
            if (mode === "update") {
              return Promise.resolve({ error: opts.updateError ?? null }).then(resolve);
            }
            if (mode === "insert" || mode === "upsert") {
              return Promise.resolve({ error: null }).then(resolve);
            }
            if (table === "adds") {
              addsQueueCalls += 1;
              const rows = addsQueueCalls === 1 ? (opts.queueRows ?? []) : (opts.postQueueRows ?? opts.queueRows ?? []);
              return Promise.resolve({ data: rows, error: null }).then(resolve);
            }
            return Promise.resolve({ data: [], error: null }).then(resolve);
          },
        };
        return chain;
      };

      const purgeMock = vi.fn(async () => {
        events.push("purgeStorageMedia");
        return [];
      });
      const archiveMock = vi.fn(opts.archiveImpl || (async () => "batch-1"));

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: vi.fn((t: string) => makeChain(t)) },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn(async () => "OK"), eval: vi.fn(async () => 1) },
        isRedisReady: () => true,
        scanDeletePattern: vi.fn(async () => 0),
      }));
      vi.doMock("@/lib/utils/storageCleaner", () => ({ purgeStorageMedia: purgeMock }));
      vi.doMock("@/lib/services/recoveryService", () => ({ archiveRowsToRecoveryTrash: archiveMock }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchFeedDropWebhook: vi.fn(async () => {}),
        dispatchNotificationWebhook: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/admin/adminCampaignShared", async (importOriginal) => {
        const orig = await importOriginal<typeof import("@/lib/admin/adminCampaignShared")>();
        return { ...orig, invalidateAdminCampaignCache: vi.fn(async () => {}) };
      });
      vi.doMock("@/lib/admin/adminCampaignEditAndDirect", async (importOriginal) => {
        const orig = await importOriginal<typeof import("@/lib/admin/adminCampaignEditAndDirect")>();
        return { ...orig, syncActiveAdBiddedState: vi.fn(async () => {}) };
      });

      return { events, purgeMock, archiveMock };
    }

    it("delete_ad returns 404 when missing, aborts on archive null/reject, and purges storage only after DB delete", async () => {
      // 404 when missing
      {
        const m = makeAdMocks({});
        const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
        const res = await handleAdminAdCampaignAction("delete_ad", "admin@paayh.com", new Date().toISOString(), UUID_1);
        expect(res.status).toBe(404);
        expect(m.purgeMock).not.toHaveBeenCalled();
      }
      vi.resetModules();
      // Abort when archive returns null
      {
        const m = makeAdMocks({
          activeAd: { id: UUID_1, user_email: "u@example.com", ad_media: "https://x/ad-media/a.png" },
          archiveImpl: async () => null,
        });
        const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
        const res = await handleAdminAdCampaignAction("delete_ad", "admin@paayh.com", new Date().toISOString(), UUID_1);
        expect(res.status).toBe(500);
        expect(m.events.filter((e) => e.startsWith("delete:"))).toEqual([]);
        expect(m.purgeMock).not.toHaveBeenCalled();
      }
      vi.resetModules();
      // Abort when archive rejects
      {
        const m = makeAdMocks({
          activeAd: { id: UUID_1, user_email: "u@example.com", ad_media: "https://x/ad-media/a.png" },
          archiveImpl: async () => { throw new Error("archive down"); },
        });
        const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
        const res = await handleAdminAdCampaignAction("delete_ad", "admin@paayh.com", new Date().toISOString(), UUID_1);
        expect(res.status).toBe(500);
        expect(m.events.filter((e) => e.startsWith("delete:"))).toEqual([]);
        expect(m.purgeMock).not.toHaveBeenCalled();
      }
      vi.resetModules();
      // Error on single table delete blocks purgeStorageMedia
      {
        const m = makeAdMocks({
          activeAd: { id: UUID_1, user_email: "u@example.com", ad_media: "https://x/ad-media/a.png" },
          delPendingError: { message: "boom" },
        });
        const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
        const res = await handleAdminAdCampaignAction("delete_ad", "admin@paayh.com", new Date().toISOString(), UUID_1);
        expect(res.status).toBe(500);
        expect(m.purgeMock).not.toHaveBeenCalled();
      }
      vi.resetModules();
      // Happy path purges strictly AFTER addsactive/adds deletion
      {
        const m = makeAdMocks({
          activeAd: { id: UUID_1, user_email: "u@example.com", ad_media: "https://x/ad-media/a.png" },
        });
        const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
        const res = await handleAdminAdCampaignAction("delete_ad", "admin@paayh.com", new Date().toISOString(), UUID_1);
        expect(res.status).toBe(200);
        const delActiveIdx = m.events.indexOf("delete:addsactive");
        const delPendingIdx = m.events.indexOf("delete:adds");
        const purgeIdx = m.events.indexOf("purgeStorageMedia");
        expect(delActiveIdx).toBeGreaterThanOrEqual(0);
        expect(delPendingIdx).toBeGreaterThanOrEqual(0);
        expect(purgeIdx).toBeGreaterThan(Math.max(delActiveIdx, delPendingIdx));
      }
      vi.resetModules();
      // Completed-only ad: delete failure on completed_ads MUST return 500 and NOT purge storage
      {
        const m = makeAdMocks({
          completedAd: { id: UUID_1, user_email: "u@example.com", ad_media: "https://x/ad-media/comp.png" },
          delCompletedError: { message: "completed delete failed" },
        });
        const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
        const res = await handleAdminAdCampaignAction("delete_ad", "admin@paayh.com", new Date().toISOString(), UUID_1);
        expect(res.status).toBe(500);
        expect(m.purgeMock).not.toHaveBeenCalled();
      }
      vi.resetModules();
      // Legacy addscompleted-only ad: delete failure on addscompleted MUST return 500 and NOT purge storage
      {
        const m = makeAdMocks({
          addsCompletedAd: { id: UUID_1, user_email: "u@example.com", ad_media: "https://x/ad-media/legacy.png" },
          delAddsCompletedError: { message: "legacy delete failed" },
        });
        const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
        const res = await handleAdminAdCampaignAction("delete_ad", "admin@paayh.com", new Date().toISOString(), UUID_1);
        expect(res.status).toBe(500);
        expect(m.purgeMock).not.toHaveBeenCalled();
      }
      vi.resetModules();
      // Active row with "text" media does not shadow pending row's media URLs during purge
      {
        const m = makeAdMocks({
          activeAd: { id: UUID_1, user_email: "u@example.com", ad_media: "text" },
          pendingAd: { id: UUID_1, user_email: "u@example.com", ad_media: "https://x/ad-media/edit.png" },
        });
        const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
        const res = await handleAdminAdCampaignAction("delete_ad", "admin@paayh.com", new Date().toISOString(), UUID_1);
        expect(res.status).toBe(200);
        expect(m.purgeMock).toHaveBeenCalledWith(
          expect.arrayContaining(["https://x/ad-media/edit.png"]),
          "ad-media"
        );
      }
    });

    it("approve_ad skips 2-unpaid queue limit for paid ads and rolls back addsactive if pending delete fails", async () => {
      const m = makeAdMocks({
        pendingAd: {
          id: UUID_1,
          user_email: "adv@example.com",
          payment_status: "paid",
          is_admin_post: false,
        },
        queueRows: [
          { id: "q1", admin_statement: `APPROVED:${new Date().toISOString()}` },
          { id: "q2", admin_statement: `APPROVED:${new Date().toISOString()}` },
        ],
        delPendingError: { message: "delete failed" },
      });
      const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
      const res = await handleAdminAdCampaignAction("approve_ad", "admin@paayh.com", new Date().toISOString(), UUID_1);
      expect(res.status).toBe(500);
      expect(m.events).toContain("upsert:addsactive");
      expect(m.events).toContain("delete:addsactive");

      // Post-write queue guard rolls back unpaid approval when concurrent approval pushes count > 2
      vi.resetModules();
      const mRace = makeAdMocks({
        pendingAd: {
          id: UUID_1,
          user_email: "adv@example.com",
          payment_status: "unpaid",
          admin_statement: null,
          status: "pending",
          approved_at: null,
          is_paused: false,
        },
        queueRows: [{ id: "q1", admin_statement: `APPROVED:${new Date().toISOString()}` }],
        postQueueRows: [
          { id: "q1", admin_statement: `APPROVED:${new Date().toISOString()}` },
          { id: "q2", admin_statement: `APPROVED:${new Date().toISOString()}` },
          { id: UUID_1, admin_statement: `APPROVED:${new Date().toISOString()}` },
        ],
      });
      const { handleAdminAdCampaignAction: approveRace } = await import("@/lib/admin/adminCampaignAdActions");
      const raceRes = await approveRace("approve_ad", "admin@paayh.com", new Date().toISOString(), UUID_1);
      expect(raceRes.status).toBe(409);
      expect(mRace.events.filter((e) => e === "update:adds").length).toBeGreaterThanOrEqual(2);
    });

    it("reject_ad blocks paid/live ads (409), validates XSS (400), and returns 404 when missing", async () => {
      {
        makeAdMocks({ pendingAd: { id: UUID_1, user_email: "a@b.com", payment_status: "paid" } });
        const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
        const res = await handleAdminAdCampaignAction("reject_ad", "admin@paayh.com", new Date().toISOString(), UUID_1, {
          statement: "nope",
        });
        expect(res.status).toBe(409);
      }
      vi.resetModules();
      {
        makeAdMocks({ pendingAd: { id: UUID_1, user_email: "a@b.com", payment_status: "unpaid" } });
        const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
        const res = await handleAdminAdCampaignAction("reject_ad", "admin@paayh.com", new Date().toISOString(), UUID_1, {
          statement: "<img src=x onerror=alert(1)>",
        });
        expect(res.status).toBe(400);
      }
      vi.resetModules();
      {
        makeAdMocks({});
        const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
        const res = await handleAdminAdCampaignAction("reject_ad", "admin@paayh.com", new Date().toISOString(), UUID_1);
        expect(res.status).toBe(404);
      }
    });

    it("pause_ad and deactivate_ad return 404 when missing and reject XSS statements (400)", async () => {
      makeAdMocks({});
      const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
      const now = new Date().toISOString();

      expect((await handleAdminAdCampaignAction("pause_ad", "admin@paayh.com", now, UUID_1)).status).toBe(404);
      expect(
        (
          await handleAdminAdCampaignAction("pause_ad", "admin@paayh.com", now, UUID_1, {
            statement: "vbscript:msgbox(1)",
          })
        ).status
      ).toBe(400);
      expect((await handleAdminAdCampaignAction("deactivate_ad", "admin@paayh.com", now, UUID_1)).status).toBe(404);
    });

    it("handleSaveAdEdit returns 404 when missing, validates sponsor logo/price, preserves 0, and sanitizes targeting", async () => {
      vi.doUnmock("@/lib/admin/adminCampaignEditAndDirect");
      let capturedUpdate: any = null;
      let found = false;
      const editDb = {
        from: vi.fn((table: string) => {
          const chain: any = {
            update: vi.fn((patch: any) => {
              capturedUpdate = patch;
              return chain;
            }),
            delete: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
            eq: vi.fn(() => chain),
            select: vi.fn(() => chain),
            maybeSingle: vi.fn(async () => ({
              data: found && table === "addsactive" ? { id: UUID_1, user_email: "a@b.com" } : null,
              error: null,
            })),
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: editDb }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn(async () => "OK"), eval: vi.fn(async () => 1) },
        isRedisReady: () => false,
        scanDeletePattern: vi.fn(async () => 0),
      }));
      vi.doMock("@/lib/admin/adminCampaignShared", async (importOriginal) => {
        const orig = await importOriginal<typeof import("@/lib/admin/adminCampaignShared")>();
        return { ...orig, invalidateAdminCampaignCache: vi.fn(async () => {}) };
      });
      const { handleSaveAdEdit } = await import("@/lib/admin/adminCampaignEditAndDirect");

      expect((await handleSaveAdEdit("admin@paayh.com", UUID_1, { custom_sponsor_logo: "//evil.com/x.png" })).status).toBe(400);
      expect((await handleSaveAdEdit("admin@paayh.com", UUID_1, { product_price: -5 })).status).toBe(400);
      expect((await handleSaveAdEdit("admin@paayh.com", UUID_1, { product_price: "abc" })).status).toBe(400);
      expect((await handleSaveAdEdit("admin@paayh.com", UUID_1, { product_price: false as any })).status).toBe(400);
      expect((await handleSaveAdEdit("admin@paayh.com", UUID_1, { product_price: true as any })).status).toBe(400);
      expect((await handleSaveAdEdit("admin@paayh.com", UUID_1, { product_price: {} as any })).status).toBe(400);
      expect((await handleSaveAdEdit("admin@paayh.com", UUID_1, { product_price: 0 })).status).toBe(404);

      found = true;
      const okRes = await handleSaveAdEdit("admin@paayh.com", UUID_1, {
        product_price: 0,
        custom_sponsor_name: "@AcmeBrand",
        custom_sponsor_handle: "@acme_handle",
        custom_sponsor_logo: "https://cdn.paayh.com/logo.png",
        target_behavior_segments: ["invalid_segment"],
        target_user_emails: "not-an-email, USER@Example.com",
      });
      expect(okRes.status).toBe(200);
      expect(capturedUpdate.product_price).toBe(0);
      expect(capturedUpdate.custom_sponsor_name).toBe("AcmeBrand");
      expect(capturedUpdate.custom_sponsor_handle).toBe("acme_handle");
      expect(capturedUpdate.target_behavior_segments).toBeNull();
      expect(capturedUpdate.target_user_emails).toEqual(["user@example.com"]);
    });
  });

  describe("4. H4.3: delete_highlight aborts on archive failure", () => {
    it("returns 500 without deleting or purging storage when archive returns null", async () => {
      const deletedTables: string[] = [];
      const purgeMock = vi.fn(async () => []);
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            const chain: any = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              delete: vi.fn(() => {
                deletedTables.push(table);
                return chain;
              }),
              maybeSingle: vi.fn(async () => ({
                data: table === "newsactive" ? { id: UUID_2, user_email: "u@e.com", image_url: "https://x/news/a.png" } : null,
                error: null,
              })),
            };
            return chain;
          }),
        },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn(async () => "OK"), eval: vi.fn(async () => 1) },
        isRedisReady: () => false,
        scanDeletePattern: vi.fn(async () => 0),
      }));
      vi.doMock("@/lib/utils/storageCleaner", () => ({ purgeStorageMedia: purgeMock }));
      vi.doMock("@/lib/services/recoveryService", () => ({
        archiveRowsToRecoveryTrash: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchNotificationWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/admin/adminCampaignShared", async (importOriginal) => {
        const orig = await importOriginal<typeof import("@/lib/admin/adminCampaignShared")>();
        return { ...orig, invalidateAdminCampaignCache: vi.fn(async () => {}) };
      });

      const { handleAdminHighlightCampaignAction } = await import("@/lib/admin/adminCampaignHighlightActions");
      const res = await handleAdminHighlightCampaignAction(
        "delete_highlight",
        "admin@paayh.com",
        new Date().toISOString(),
        UUID_2
      );
      expect(res.status).toBe(500);
      expect(deletedTables).toEqual([]);
      expect(purgeMock).not.toHaveBeenCalled();
    });

    it("save_highlight_edit sanitizes target_behavior_segments and target_user_emails", async () => {
      let capturedPatch: any = null;
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            const chain: any = {
              update: vi.fn((patch: any) => {
                capturedPatch = patch;
                return chain;
              }),
              eq: vi.fn(() => chain),
              select: vi.fn(() => chain),
              maybeSingle: vi.fn(async () => ({
                data: table === "newsactive" ? { id: UUID_2, user_email: "u@e.com" } : null,
                error: null,
              })),
            };
            return chain;
          }),
        },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn(async () => "OK"), eval: vi.fn(async () => 1) },
        isRedisReady: () => false,
        scanDeletePattern: vi.fn(async () => 0),
      }));
      vi.doMock("@/lib/utils/storageCleaner", () => ({ purgeStorageMedia: vi.fn(async () => []) }));
      vi.doMock("@/lib/services/recoveryService", () => ({ archiveRowsToRecoveryTrash: vi.fn(async () => "b1") }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchNotificationWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/admin/adminCampaignShared", async (importOriginal) => {
        const orig = await importOriginal<typeof import("@/lib/admin/adminCampaignShared")>();
        return { ...orig, invalidateAdminCampaignCache: vi.fn(async () => {}) };
      });
      const { handleAdminHighlightCampaignAction } = await import("@/lib/admin/adminCampaignHighlightActions");
      const res = await handleAdminHighlightCampaignAction(
        "save_highlight_edit",
        "admin@paayh.com",
        new Date().toISOString(),
        UUID_2,
        {
          target_behavior_segments: ["bogus_seg"],
          target_user_emails: "bad, OK@Example.com",
        }
      );
      expect(res.status).toBe(200);
      expect(capturedPatch.target_behavior_segments).toBeNull();
      expect(capturedPatch.target_user_emails).toEqual(["ok@example.com"]);
    });
  });

  describe("5. H4.4: Bookmark messages fail-closed & single batch delete", () => {
    it("fetchFallbackLeanBookmarkMessages fails closed on restricted users query error", async () => {
      const dbClient: any = {
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn(() => chain),
            or: vi.fn(() => chain),
            order: vi.fn(() => chain),
            limit: vi.fn(async () =>
              table === "users"
                ? { data: null, error: { message: "users read failed" } }
                : { data: [{ id: "m1", ad_id: UUID_1, message: "should not leak", created_at: "" }], error: null }
            ),
          };
          return chain;
        }),
      };

      const { fetchFallbackLeanBookmarkMessages } = await import("@/lib/admin/bookmarkMessagesQueries");
      const res = await fetchFallbackLeanBookmarkMessages({
        dbClient,
        page: 0,
        search: "",
        isUuid: false,
        searchEmail: null,
        restrictedOnly: true,
      });
      expect(res).toEqual({ items: [], hasMore: false });
    });

    it("POST /api/admin/bookmark-messages propagates archive failure (500) and passes real admin deletedBy", async () => {
      const archiveCalls: any[] = [];
      const mockDb = {
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            limit: vi.fn(async () => ({ data: [{ id: "m1", ad_id: UUID_1, advertiser_email: "adv@e.com", message: "hi" }], error: null })),
            maybeSingle: vi.fn(async () => ({
              data: table === "ad_bookmark_messages"
                ? { id: "m1", ad_id: UUID_1, advertiser_email: "adv@e.com", message: "hi" }
                : null,
              error: null,
            })),
            delete: vi.fn(() => {
              throw new Error("must not delete when archive fails");
            }),
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({
          response: null,
          admin: { email: "ops@paayh.com" },
          access: { role: "L2_MODERATOR", isActive: true },
        })),
        isProtectedAdminAccount: vi.fn(async () => false),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/services/recoveryService", () => ({
        archiveRowsToRecoveryTrash: vi.fn(async (input: any) => {
          archiveCalls.push(input);
          return null;
        }),
      }));

      const { POST } = await import("@/app/api/admin/bookmark-messages/route");
      const req = new NextRequest("http://localhost:3000/api/admin/bookmark-messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete_message", messageId: "m1" }),
      });
      const res = await POST(req);
      expect(res.status).toBe(500);
      expect(archiveCalls[0]?.deletedBy).toBe("admin:ops@paayh.com");
    });

    it("deleteBookmarkMessageAndSyncLatest uses a single .in('id', ...) delete when targetId is archived", async () => {
      const deleteCalls: Array<{ method: string; args: any[] }> = [];
      const dupRows = [
        { id: "m1", ad_id: UUID_1, advertiser_email: "adv@example.com", message: "Spam" },
        { id: "m2", ad_id: UUID_1, advertiser_email: "adv@example.com", message: "Spam" },
      ];
      const mockDb = {
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            order: vi.fn(() => chain),
            limit: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({ data: null, error: null })),
              then: (resolve: any) =>
                Promise.resolve({ data: table === "ad_bookmark_messages" ? dupRows : [], error: null }).then(resolve),
            })),
            maybeSingle: vi.fn(async () => ({
              data: table === "ad_bookmark_messages" ? dupRows[0] : null,
              error: null,
            })),
            delete: vi.fn(() => {
              const dChain: any = {
                eq: vi.fn((...args: any[]) => {
                  deleteCalls.push({ method: "eq", args });
                  return dChain;
                }),
                in: vi.fn((...args: any[]) => {
                  deleteCalls.push({ method: "in", args });
                  return Promise.resolve({ error: null });
                }),
              };
              return dChain;
            }),
            update: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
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

      const { deleteBookmarkMessageAndSyncLatest } = await import("@/lib/admin/bookmarkMessagesMutations");
      const res = await deleteBookmarkMessageAndSyncLatest({
        messageId: "m1",
        archiveRows: vi.fn(async () => {}),
      });
      expect(res.deleted).toBe(true);
      const inCalls = deleteCalls.filter((c) => c.method === "in");
      expect(inCalls).toHaveLength(1);
      expect(inCalls[0].args[1]).toEqual(["m1", "m2"]);
    });
  });

  describe("6. Neighboring route fixes & malformed JSON handling", () => {
    it("POST /api/admin/campaigns returns 400 on malformed JSON and queue selects include payment_status, approved_at", async () => {
      const routeSrc = readRepoFile("app/api/admin/campaigns/route.ts");
      expect(routeSrc).toContain("status, payment_status, approved_at, created_at");

      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({
          response: null,
          admin: { email: "admin@paayh.com" },
          access: { role: "L4_SUPER_ADMIN", isActive: true },
        })),
      }));
      const { POST } = await import("@/app/api/admin/campaigns/route");
      const req = new NextRequest("http://localhost:3000/api/admin/campaigns", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{bad json",
      });
      expect((await POST(req)).status).toBe(400);
    });

    it("campaign-insights returns 400 on malformed JSON and flags countsError when count queries fail", async () => {
      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({
          response: null,
          admin: { email: "admin@paayh.com" },
          access: { role: "L4_SUPER_ADMIN", isActive: true },
        })),
      }));
      const roClient = {
        from: vi.fn(() => {
          const chain: any = {
            select: vi.fn((_cols: string, opts?: any) => {
              if (opts?.head) {
                return Promise.resolve({ count: null, error: { message: "count timeout" } });
              }
              return chain;
            }),
            order: vi.fn(() => chain),
            range: vi.fn(async () => ({ data: [], count: 0, error: null })),
          };
          return chain;
        }),
      };
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: roClient, supabaseReadOnly: roClient }));

      const { GET, POST } = await import("@/app/api/admin/campaign-insights/route");
      const badReq = new NextRequest("http://localhost:3000/api/admin/campaign-insights", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{invalid",
      });
      expect((await POST(badReq)).status).toBe(400);

      const getRes = await GET(new NextRequest("http://localhost:3000/api/admin/campaign-insights"));
      const json = await getRes.json();
      expect(getRes.status).toBe(200);
      expect(json.countsError).toBe(true);
    });

    it("queues route returns 400 on malformed JSON, reports truncated on retry_all>=500, and records hlen on clear_all", async () => {
      const auditCalls: any[] = [];
      const hscanEntries: string[] = [];
      for (let i = 0; i < 500; i++) {
        hscanEntries.push(`job-${i}`, JSON.stringify({ queueName: "feed-events", name: "n", data: {} }));
      }
      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({
          response: null,
          admin: { email: "admin@paayh.com" },
          access: { role: "L4_SUPER_ADMIN", isActive: true },
        })),
        hasAdminPermission: () => true,
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: vi.fn(async (a: any) => { auditCalls.push(a); }),
      }));
      vi.doMock("@/lib/queue", () => ({
        feedQueue: { name: "feed-events", add: vi.fn(async () => ({ id: "1" })) },
        campaignsQueue: { name: "campaigns-events", add: vi.fn(async () => ({ id: "1" })) },
        paymentQueue: { name: "payment-processing", add: vi.fn(async () => ({ id: "1" })) },
        adRatingQueue: { name: "ad-rating-events", add: vi.fn(async () => ({ id: "1" })) },
        hlsQueue: { name: "hls-transcode-events", add: vi.fn(async () => ({ id: "1" })) },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          hscan: vi.fn(async (_k: string, cursor: string) =>
            cursor === "0"
              ? ["1", hscanEntries]
              : [
                  "0",
                  ["job-500", JSON.stringify({ queueName: "feed-events", name: "n", data: {} })],
                ]
          ),
          hdel: vi.fn(async () => 1),
          hlen: vi.fn(async () => 742),
          del: vi.fn(async () => 1),
        },
      }));

      const { POST } = await import("@/app/api/admin/queues/route");

      expect(
        (
          await POST(
            new NextRequest("http://localhost:3000/api/admin/queues", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: "{bad",
            })
          )
        ).status
      ).toBe(400);

      const retryRes = await POST(
        new NextRequest("http://localhost:3000/api/admin/queues", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "retry_all" }),
        })
      );
      const retryJson = await retryRes.json();
      expect(retryJson.truncated).toBe(true);
      expect(retryJson.retriedCount).toBe(500);

      // Exact 500 entries with cursor "0" (end of scan) must NOT falsely report truncated: true
      vi.resetModules();
      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({
          response: null,
          admin: { email: "admin@paayh.com" },
          access: { role: "L4_SUPER_ADMIN", isActive: true },
        })),
        hasAdminPermission: () => true,
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: vi.fn(async (a: any) => { auditCalls.push(a); }),
      }));
      vi.doMock("@/lib/queue", () => ({
        feedQueue: { name: "feed-events", add: vi.fn(async () => ({ id: "1" })) },
        campaignsQueue: { name: "campaigns-events", add: vi.fn(async () => ({ id: "1" })) },
        paymentQueue: { name: "payment-processing", add: vi.fn(async () => ({ id: "1" })) },
        adRatingQueue: { name: "ad-rating-events", add: vi.fn(async () => ({ id: "1" })) },
        hlsQueue: { name: "hls-transcode-events", add: vi.fn(async () => ({ id: "1" })) },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          hscan: vi.fn(async () => ["0", hscanEntries]),
          hdel: vi.fn(async () => 1),
          hlen: vi.fn(async () => 500),
          del: vi.fn(async () => 1),
        },
      }));
      const { POST: POSTExact, GET: GETExact } = await import("@/app/api/admin/queues/route");
      const exactGetJson = await (
        await GETExact(new NextRequest("http://localhost:3000/api/admin/queues"))
      ).json();
      expect(exactGetJson.count).toBe(500);
      expect(exactGetJson.truncated).toBe(false);
      const exactRetryJson = await (
        await POSTExact(
          new NextRequest("http://localhost:3000/api/admin/queues", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "retry_all" }),
          })
        )
      ).json();
      expect(exactRetryJson.retriedCount).toBe(500);
      expect(exactRetryJson.truncated).toBe(false);

      const clearRes = await POST(
        new NextRequest("http://localhost:3000/api/admin/queues", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "clear_all" }),
        })
      );
      expect(clearRes.status).toBe(200);
      const clearAudit = auditCalls.find((a) => a.action === "dlq_clear_all");
      expect(clearAudit?.newState?.clearedCount).toBe(742);
    });

    it("notifications/send invalidates caches for ALL >50 recipients in custom_emails fallback", async () => {
      const invalidated: string[] = [];
      const emails = Array.from({ length: 120 }, (_, i) => `user${i}@example.com`).join(",");

      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true, response: null })),
      }));
      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({
          response: null,
          admin: { email: "admin@paayh.com" },
          access: { role: "L4_SUPER_ADMIN", isActive: true },
        })),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateGlobalAnnouncementsCaches: vi.fn(async () => {}),
        invalidateUserNotificationCaches: vi.fn(async (e: string) => { invalidated.push(e); }),
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({ recordAdminAuditTrail: vi.fn(async () => {}) }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => ({
            insert: vi.fn(async () =>
              table === "global_announcements"
                ? { error: { code: "42703", message: 'column "target_user_emails" does not exist' } }
                : { error: null }
            ),
          })),
        },
        supabaseReadOnly: {},
      }));

      const { POST } = await import("@/app/api/admin/notifications/send/route");
      const req = new NextRequest("http://localhost:3000/api/admin/notifications/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target: "custom_emails",
          targetEmail: emails,
          title: "Hello",
          message: "Broadcast to 120 users",
        }),
      });
      const res = await POST(req);
      expect(res.status).toBe(200);
      expect(invalidated.length).toBe(120);
    });
  });

  describe("7. Admin UI polish invariants", () => {
    it("verifies localStorage key unification, adminRole gating, window.open safety, URI encoding, and approval copy", () => {
      const recon = readRepoFile("components/AdminDashboardClient/AdminReconciliationTab.tsx");
      expect(recon).not.toContain("paayh_admin_show_balance");
      expect(recon).toContain('"admin_show_balance"');

      expect(readRepoFile("components/AdminDashboardClient/page.tsx")).toContain("adminRole={effectiveAdminRole}");
      expect(readRepoFile("app/admin/page.tsx")).toContain("adminRole={access.role}");
      expect(readRepoFile("components/AdminDashboardClient/AdminQueuesTab.tsx")).toContain('adminRole === "L4_SUPER_ADMIN"');

      expect(readRepoFile("components/AdminDashboardClient/AdminUserSuiteStatementTab.tsx")).toContain("printWin.opener = null;");
      expect(readRepoFile("components/AdminDashboardClient/AdminMasterStatementTab.tsx")).toContain('"noopener,noreferrer"');
      expect(readRepoFile("components/AdminDashboardClient/BookmarkMessageDetailModal.tsx")).toContain("encodeURIComponent(");

      const adActionsUi = readRepoFile("components/AdminDashboardClient/actions/useAdminAdCampaignActions.ts");
      const hlActionsUi = readRepoFile("components/AdminDashboardClient/actions/useAdminHighlightCampaignActions.ts");
      expect(adActionsUi).toContain("3 days to complete payment");
      expect(hlActionsUi).toContain("3 days to complete payment");

      const dlqHook = readRepoFile("components/AdminDashboardClient/useAdminReportedAndDlqActions.ts");
      expect(dlqHook).toContain("Retry failed (HTTP");
    });
  });
});

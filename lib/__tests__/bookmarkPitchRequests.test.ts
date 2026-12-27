import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  MAX_PITCH_MESSAGE_LENGTH,
  PITCH_COACHING_HINT,
  PITCH_READ_MORE_THRESHOLD,
  PITCH_TEMPLATE_TEXT,
  validatePitchMessage,
} from "@/lib/bookmarks/pitchValidation";

const REPO_ROOT = path.resolve(__dirname, "../..");

describe("Bookmark Pitch Feature: Validation, Privacy, Lifetime Cap & Decontainerized Full-Page UI", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("validates plain-text pitch up to 500 chars and blocks XSS, SQLi, URLs, emails, and emojis", () => {
    expect(MAX_PITCH_MESSAGE_LENGTH).toBe(500);
    expect(PITCH_READ_MORE_THRESHOLD).toBe(160);

    const valid = validatePitchMessage(
      "Special 15% discount today! Free Lagos delivery on orders above ₦20,000. Tap WhatsApp or Buy above to confirm your size."
    );
    expect(valid.valid).toBe(true);

    expect(validatePitchMessage("").valid).toBe(false);
    expect(validatePitchMessage("a".repeat(501)).valid).toBe(false);
    expect(validatePitchMessage("<script>alert(1)</script>").valid).toBe(false);
    expect(validatePitchMessage("UNION SELECT * FROM users").valid).toBe(false);
    expect(validatePitchMessage("Visit https://evil.example.com today").valid).toBe(false);
    expect(validatePitchMessage("Reach us at sales@example.com").valid).toBe(false);
    expect(validatePitchMessage("Call 08012345678 now").valid).toBe(false);
    expect(validatePitchMessage("WhatsApp +234 801 234 5678").valid).toBe(false);
    expect(validatePitchMessage("Great offer 🔥").valid).toBe(false);

    const starter = validatePitchMessage(PITCH_TEMPLATE_TEXT);
    expect(starter.valid).toBe(true);
    expect(PITCH_TEMPLATE_TEXT.length).toBeLessThanOrEqual(MAX_PITCH_MESSAGE_LENGTH);
    expect(PITCH_TEMPLATE_TEXT).toContain("WhatsApp");
    expect(PITCH_COACHING_HINT.length).toBeGreaterThan(20);

    // Multilingual / non-ASCII scripts are allowed
    expect(validatePitchMessage("Ẹ kú iṣẹ́! Àwọn bàtà wa dára gan-an ní ₦20,000.").valid).toBe(true); // Yoruba
    expect(validatePitchMessage("Ndewo! Ngwaahịa anyị dị mma nke ukwuu, ọ dị ₦15,000.").valid).toBe(true); // Igbo
    expect(validatePitchMessage("Sannu! Muna da kyautar 15% yau, ƙwarewarmu ta fi kyau.").valid).toBe(true); // Hausa
    expect(validatePitchMessage("Bonjour ! Offre spéciale de 15% avec livraison rapide.").valid).toBe(true); // French
    expect(validatePitchMessage("مرحبا! لدينا عرض خاص بخصم 15% وتوصيل سريع.").valid).toBe(true); // Arabic
    expect(validatePitchMessage("Promoção especial de 15% com entrega rápida!").valid).toBe(true); // Portuguese

    // Invisible/bidi smuggling, NFKC fullwidth bypasses, and Cyrillic/Greek homographs stay blocked
    expect(validatePitchMessage("Great offer\u200B today").valid).toBe(false);
    expect(validatePitchMessage("\u202Eoffer today").valid).toBe(false);
    expect(validatePitchMessage("＜script＞alert(1)＜/script＞").valid).toBe(false);
    expect(validatePitchMessage("Visit ｅｖｉｌ．ｃｏｍ today").valid).toBe(false);
    expect(validatePitchMessage("Call ０８０１２３４５６７８ now").valid).toBe(false);
    expect(validatePitchMessage("Chat on w\u0430.me today").valid).toBe(false); // Cyrillic a
    expect(validatePitchMessage("Visit ev\u0456l.com today").valid).toBe(false); // Cyrillic i
    expect(validatePitchMessage("Visit xn--evil-abc.com today").valid).toBe(false);
    expect(validatePitchMessage("Visit evil․com today").valid).toBe(false); // one-dot leader
  });

  it("migration enforces irreversible 1-time pitch per ad+buyer with no delete RPC", () => {
    const sql = fs.readFileSync(
      path.join(REPO_ROOT, "supabase/migrations/20261223060000_bookmark_pitch_requests.sql"),
      "utf8"
    );
    expect(sql).toContain("UNIQUE (ad_id, buyer_email)");
    expect(sql).toContain("pending_pitch_count INTEGER NOT NULL DEFAULT 0");
    expect(sql).toContain("pending_pitch_count = COALESCE(pending_pitch_count, 0) + 1");
    expect(sql).toContain("pending_pitch_count = GREATEST(0, COALESCE(pending_pitch_count, 0) - 1)");
    expect(sql).toContain("FROM public.ad_bookmarks");
    expect(sql).toContain("NOT_BOOKMARKED");
    expect(sql).toContain("COALESCE(is_paused, false) = false");
    expect(sql).toContain("CHECK (status IN ('pending', 'pitched'))");
    expect(sql).toContain("IF v_row.pitched_at IS NOT NULL OR v_row.status = 'pitched' THEN");
    expect(sql).toContain("PITCH_LIMIT_REACHED");
    expect(sql).not.toContain("delete_ad_pitch_atomic");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.request_ad_pitch_atomic");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.send_ad_pitch_atomic");
  });

  it("sendPitchForAdvertiser notifies the buyer, sets status to pitched, and strips buyer_email from response", async () => {
    const reqId = "22222222-2222-4222-8222-222222222222";
    const adId = "11111111-1111-4111-8111-111111111111";
    const insertedNotifs: any[] = [];
    const invalidatedEmails: string[] = [];

    const mockDb = {
      rpc: vi.fn(async () => ({
        data: {
          success: true,
          buyer_email: "buyer@example.com",
          request: {
            id: reqId,
            ad_id: adId,
            status: "pitched",
            pitch_message: "Free delivery today!",
            requested_at: "2026-12-23T01:00:00.000Z",
            pitched_at: "2026-12-23T02:00:00.000Z",
          },
        },
        error: null,
      })),
      from: vi.fn((table: string) => ({
        insert: vi.fn(async (rows: any[]) => {
          if (table === "notifications") insertedNotifs.push(...rows);
          return { error: null };
        }),
      })),
    };

    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
      getBookmarkRestrictionStatus: vi.fn(async () => ({ restricted: false })),
    }));
    vi.doMock("@/lib/feed/publisherProfiles", () => ({
      hydratePublisherProfiles: vi.fn(async (_emails: string[], out: Record<string, any>) => {
        out["owner@example.com"] = { business_name: "Sneakers Hub" };
      }),
      sanitizePublicPublisherProfile: vi.fn((p: any) => ({ business_name: p?.business_name || "" })),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async (em: string) => {
        invalidatedEmails.push(em);
      }),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchNotificationWebhook: vi.fn(async () => {}),
    }));

    const { sendPitchForAdvertiser } = await import("@/lib/bookmarks/pitchService");
    const result = await sendPitchForAdvertiser("owner@example.com", reqId, "Free delivery today!");

    expect(result.status).toBe(200);
    expect(result.request?.status).toBe("pitched");
    expect(JSON.stringify(result)).not.toContain("buyer@example.com");
    expect(insertedNotifs).toHaveLength(1);
    expect(insertedNotifs[0].user_email).toBe("buyer@example.com");
    expect(insertedNotifs[0].title).toBe("You have been pitched");
    expect(insertedNotifs[0].message).toContain("Sneakers Hub");
    expect(invalidatedEmails).toEqual(["buyer@example.com"]);
  });

  it("listPitchRequestsForAdvertiser omits buyer_email and phone completely and blocks IDOR", async () => {
    const adId = "11111111-1111-4111-8111-111111111111";
    const reqId = "22222222-2222-4222-8222-222222222222";
    const mockDb = {
      from: vi.fn((table: string) => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          lt: vi.fn(() => chain),
          order: vi.fn(() => chain),
          limit: vi.fn(async () => {
            if (table === "ad_pitch_requests") {
              return {
                data: [
                  {
                    id: reqId,
                    ad_id: adId,
                    buyer_email: "secret.buyer@example.com",
                    status: "pending",
                    pitch_message: null,
                    requested_at: "2026-12-23T01:00:00.000Z",
                    pitched_at: null,
                    deleted_at: null,
                  },
                ],
                error: null,
              };
            }
            return { data: [], error: null };
          }),
          maybeSingle: vi.fn(async () => {
            if (table === "addsactive") {
              return {
                data: {
                  id: adId,
                  user_email: "owner@example.com",
                  product_name: "Sneakers Promo",
                  bookmark_count: 14,
                  pitch_request_count: 1,
                  pending_pitch_count: 1,
                },
                error: null,
              };
            }
            return { data: null, error: null };
          }),
        };
        return chain;
      }),
    };

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));
    vi.doMock("@/lib/feed/publisherProfiles", () => ({
      hydratePublisherProfiles: vi.fn(async (_emails: string[], out: Record<string, any>) => {
        out["secret.buyer@example.com"] = {
          email: "secret.buyer@example.com",
          phone: "+2348012345678",
          firstName: "Ada",
          username: "ada_b",
          monetized: true,
          location: "Lagos",
          country: "NG",
        };
      }),
      sanitizePublicPublisherProfile: vi.fn((p: any) => ({
        publisher_key: "pub_abc123",
        firstName: p.firstName,
        username: p.username,
        monetized: Boolean(p.monetized),
        location: p.location,
        country: p.country,
        bio: "Buyer profile",
      })),
    }));

    const { listPitchRequestsForAdvertiser } = await import("@/lib/bookmarks/pitchService");

    // IDOR denied
    const denied = await listPitchRequestsForAdvertiser("attacker@example.com", adId);
    expect(denied.status).toBe(403);
    expect(denied.success).toBe(false);

    // Owner succeeds with privacy-safe buyer object
    const allowed = await listPitchRequestsForAdvertiser("owner@example.com", adId);
    expect(allowed.status).toBe(200);
    expect(allowed.bookmarkCount).toBe(14);
    expect(allowed.pitchRequestCount).toBe(1);
    expect(allowed.pendingPitchCount).toBe(1);
    const json = JSON.stringify(allowed.items);
    expect(json).not.toContain("secret.buyer@example.com");
    expect(json).not.toContain("+2348012345678");
    expect(allowed.items?.[0].buyer.displayName).toBe("Ada");
    expect(allowed.items?.[0].buyer.isMonetized).toBe(true);
  });

  it("uses exact labels ('Pitch' / 'Pitch request') and zero inline styles on new Web components", () => {
    const bookmarkItemSrc = fs.readFileSync(
      path.join(REPO_ROOT, "components/Feed/BookmarkFeedItem.tsx"),
      "utf8"
    );
    const footerSrc = fs.readFileSync(
      path.join(REPO_ROOT, "components/MyAds/MyAdCardFooter.tsx"),
      "utf8"
    );
    const pageSrc = fs.readFileSync(
      path.join(REPO_ROOT, "components/PitchRequests/PitchRequestsPage.tsx"),
      "utf8"
    );

    expect(bookmarkItemSrc).toContain('"Pitch"');
    expect(bookmarkItemSrc).toContain('"Pitched"');
    expect(bookmarkItemSrc).toContain('"Read more"');
    expect(bookmarkItemSrc).toContain('"Read less"');
    expect(bookmarkItemSrc).toContain("Ready? Send a WhatsApp message, call, or use any action button above.");
    expect(bookmarkItemSrc).not.toContain("style={{");
    expect(footerSrc).toContain('t("myads.pitchRequest", "Pitch request")} (');
    expect(footerSrc).toContain("awaiting");
    expect(footerSrc).not.toContain("style={{");
    expect(pageSrc).toContain(">Pitch request</h1>");
    expect(pageSrc).toContain('"Sent"');
    expect(pageSrc).toContain("PITCH_COACHING_HINT");
    expect(pageSrc).toContain("PITCH_TEMPLATE_TEXT");
    expect(pageSrc).toContain("Use starter pitch");
    expect(pageSrc).toContain("awaiting reply");
    expect(pageSrc).not.toContain("Undo / Delete");
    expect(pageSrc).not.toContain("style={{");
    const feedSrc = fs.readFileSync(
      path.join(REPO_ROOT, "components/Feed/BookmarksFeed.tsx"),
      "utf8"
    );
    expect(feedSrc).not.toContain("style={{");
    expect(feedSrc).toContain("pitchNotice");
  });
});

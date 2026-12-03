import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { AD_SELECT_FIELDS, AD_SELECT_FIELDS_FALLBACK } from "@/lib/feed/feedCaches";
import { hydrateFeedPollAndStyleMetadata } from "@/lib/feed/pollVoteCache";
import { bridgeMobilePaymentCallbackUrl } from "@/lib/payment/paymentLookup";
import { verifyKoraCheckoutSessionUsable } from "@/lib/payment/kora";
import { resolveStoredWalletPinHash } from "@/lib/security/walletPinHelper";
import {
  buildAdActionHref,
  isValidInternationalWhatsApp,
  normalizeWhatsAppDigits,
} from "@/lib/utils/adShare";
import { adCreativeSchema } from "@/lib/validationSchemas";
import { validateAdCtasForCategory } from "@/lib/ads/ctaRestrictions";

describe("Six User Fixes Regression Suite (Web & Shared)", () => {
  it("1. Feed AD_SELECT_FIELDS omits non-existent title and hydrates missing poll metadata from addsactive", async () => {
    const primaryCols = AD_SELECT_FIELDS.split(",").map((c) => c.trim());
    const fallbackCols = AD_SELECT_FIELDS_FALLBACK.split(",").map((c) => c.trim());
    expect(primaryCols).not.toContain("title");
    expect(primaryCols).toContain("poll_question");
    expect(primaryCols).toContain("poll_options");
    expect(fallbackCols).toContain("poll_question");
    expect(fallbackCols).toContain("poll_options");

    // Simulate ads returned from legacy get_user_feed RPC (missing poll_options/poll_question)
    const legacyRpcAds: Record<string, any>[] = [
      { id: "ad-poll-1", ad_content: "Vote now!" },
      { id: "ad-normal-2", ad_content: "Regular ad" },
    ];

    const mockSupabase = {
      from: (table: string) => ({
        select: () => ({
          in: () => ({
            limit: async () => {
              if (table === "addsactive") {
                return {
                  data: [
                    {
                      id: "ad-poll-1",
                      poll_question: "Which drink do you prefer?",
                      poll_options: ["Coffee", "Tea", "Juice"],
                      poll_vote_counts: [4, 2, 1],
                      poll_total_votes: 7,
                      clicks_poll: 7,
                      post_style: "standard",
                      custom_brand_name: null,
                      custom_logo_url: null,
                    },
                  ],
                  error: null,
                };
              }
              return { data: [], error: null };
            },
          }),
          eq: () => ({
            in: () => ({
              limit: async () => ({
                data: [{ ad_id: "ad-poll-1", option_index: 1 }],
                error: null,
              }),
            }),
          }),
        }),
      }),
    };

    const hydrated = await hydrateFeedPollAndStyleMetadata(
      mockSupabase,
      legacyRpcAds,
      "viewer@example.com"
    );

    expect(hydrated[0].poll_question).toBe("Which drink do you prefer?");
    expect(hydrated[0].poll_options).toEqual(["Coffee", "Tea", "Juice"]);
    expect(hydrated[0].poll_vote_counts).toEqual([4, 2, 1]);
    expect(hydrated[0].poll_total_votes).toBe(7);
    expect(hydrated[0].user_poll_vote).toBe(1);
    expect(hydrated[1].poll_options).toEqual([]);
  });

  it("2. Kora callback bridging handles relative web paths cleanly and verifyKoraCheckoutSessionUsable validates URLs without probing", async () => {
    expect(bridgeMobilePaymentCallbackUrl("/logged-in?view=myads", "https://paayh.com")).toBe(
      "https://paayh.com/logged-in?view=myads"
    );
    expect(bridgeMobilePaymentCallbackUrl("xea-auth://payment-callback", "https://paayh.com")).toContain(
      "/api/payments/mobile-callback?redirect=xea-auth%3A%2F%2Fpayment-callback"
    );
    expect(await verifyKoraCheckoutSessionUsable("https://checkout.korapay.com/KPY-PI-abc123/pay")).toBe(true);
    expect(await verifyKoraCheckoutSessionUsable("")).toBe(false);
    expect(await verifyKoraCheckoutSessionUsable("javascript:alert(1)")).toBe(false);
    expect(await verifyKoraCheckoutSessionUsable("https://checkout.korapay.com/")).toBe(false);
  });

  it("3. Web AdOptionsMenu portals dropdown with layout-effect fixed positioning, bottom clearance, and upward flip", () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), "components", "ui", "AdOptionsMenu.tsx"),
      "utf8"
    );
    expect(src).toContain("createPortal(");
    expect(src).toContain("useLayoutEffect");
    expect(src).toContain("dropdownStyle &&");
    expect(src).toContain('position: "fixed"');
    expect(src).toContain("openUpward");
    expect(src).toContain("bottomSafeInset");
    expect(src).toContain("getBoundingClientRect");
  });

  it("4. Wallet PIN helper resolves pin:v2, pin:v1, hash:v1 and rejects passphrase-only hash:v2", () => {
    expect(resolveStoredWalletPinHash({ wallet_pin_hash: "pin:v2:abc:def" })).toBe("pin:v2:abc:def");
    expect(resolveStoredWalletPinHash({ passphrase: "pin:v1:abc:def" })).toBe("pin:v1:abc:def");
    expect(resolveStoredWalletPinHash({ passphrase: "hash:v1:abcdef" })).toBe("hash:v1:abcdef");
    expect(resolveStoredWalletPinHash({ passphrase: "hash:v2:abcdef" })).toBeNull();
    expect(resolveStoredWalletPinHash({ passphrase: "not-a-pin" })).toBeNull();
  });

  it("5. WhatsApp link normalization strips '+' for wa.me, repairs legacy local numbers, and backend CTA + Zod enforce country code for all countries", () => {
    expect(normalizeWhatsAppDigits("+234 801-234-5678")).toBe("2348012345678");
    expect(normalizeWhatsAppDigits("+1 (415) 555-2671")).toBe("14155552671");
    expect(normalizeWhatsAppDigits("+44 7911 123456")).toBe("447911123456");
    expect(normalizeWhatsAppDigits("002348012345678")).toBe("2348012345678");
    expect(normalizeWhatsAppDigits("08012345678", "Nigeria")).toBe("2348012345678");
    expect(normalizeWhatsAppDigits("0244123456", "Ghana")).toBe("233244123456");

    const waHref = buildAdActionHref("action_whatsapp", "+234 801 234 5678", {
      id: "ad-1",
      ad_content: "Fresh coffee",
    });
    expect(waHref.startsWith("https://wa.me/2348012345678?text=")).toBe(true);
    expect(waHref).not.toContain("wa.me/+");

    expect(isValidInternationalWhatsApp("+2348012345678")).toBe(true);
    expect(isValidInternationalWhatsApp("+1 415 555 2671")).toBe(true);
    expect(isValidInternationalWhatsApp("08012345678")).toBe(false);
    expect(isValidInternationalWhatsApp("2348012345678")).toBe(false);
    expect(isValidInternationalWhatsApp("+012345678")).toBe(false);

    const basePayload = {
      adType: "business",
      adContent: "Great offer for everyone today",
      adActionButtons: ["whatsapp"],
      actionDetails: { whatsapp: "08012345678" },
    };
    const invalidRes = adCreativeSchema.safeParse(basePayload);
    expect(invalidRes.success).toBe(false);

    const validRes = adCreativeSchema.safeParse({
      ...basePayload,
      actionDetails: { whatsapp: "+44 7911 123456" },
    });
    expect(validRes.success).toBe(true);

    // Backend CTA validator enforces international country code across ALL categories
    expect(
      validateAdCtasForCategory({
        adType: "business",
        adActionButtons: ["whatsapp"],
        actionWhatsapp: "08012345678",
      }).ok
    ).toBe(false);
    expect(
      validateAdCtasForCategory({
        adType: "business",
        adActionButtons: ["whatsapp"],
        actionWhatsapp: "+44 7911 123456",
      }).ok
    ).toBe(true);
    expect(
      validateAdCtasForCategory({
        adType: "individual",
        adActionButtons: ["whatsapp"],
        actionWhatsapp: "+2348012345678",
      }).ok
    ).toBe(true);
  });

  it("6. Edge payoutProvider bridgeEdgeCallbackUrl preserves relative web paths and authHelper strips trailing slash", () => {
    const edgePayoutSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase", "functions", "_shared", "payoutProvider.ts"),
      "utf8"
    );
    expect(edgePayoutSrc).toContain('if (raw.startsWith("/"))');
    const authHelperSrc = fs.readFileSync(
      path.join(process.cwd(), "lib", "authHelper.ts"),
      "utf8"
    );
    expect(authHelperSrc).toContain('.replace(/^https?:\\/\\//, "").replace(/\\/+$/, "")');
  });
});

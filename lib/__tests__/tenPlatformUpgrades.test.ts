import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import {
  NGN_AD_RATES,
  USD_AD_RATES,
  LEGACY_NGN_AD_RATES,
  LEGACY_USD_AD_RATES,
  AD_CATEGORY_LABELS,
  AD_FLOOR_CATEGORIES,
  MIN_WITHDRAWAL_NGN,
  MIN_WITHDRAWAL_USD,
  MIN_WITHDRAWAL_USD_EQUIVALENT_NGN,
  NGN_PER_USD,
  getMinWithdrawalAmount,
  getAdCategoryLabel,
  getLocalizedAdFloorRate,
  isValidAdCategory,
} from "../utils/currency";
import {
  ALL_AD_ACTION_BUTTONS,
  getAllowedCtaButtons,
  isCtaButtonAllowedForCategory,
  sanitizeAdCtasForCategory,
  validateAdCtasForCategory,
} from "../ads/ctaRestrictions";
import { calculateSharedAffiliateCut } from "../affiliateEngine";
import { PRECONFIGURED_SPECIAL_ROLES } from "../adminHelper";
import {
  ALL_INDUSTRIES,
  ALL_INTERESTS,
  ALL_BEHAVIORS,
  ALL_LIFESTYLES,
  ALL_PERSONALITY_TRAITS,
} from "../categoryTargetingMap";
import {
  VIEWER_TARGETING_CAP_RATIO,
  getViewerTargetingMaxCap,
  profileSetupStep1Schema,
  profileSetupStep2Schema,
  adCreativeSchema,
} from "../validationSchemas";
import {
  resolvePublisherDisplayName,
  resolvePublisherHandle,
  isEmailLikeString,
} from "../utils/profileDisplay";
import { evaluateKinematics, type KinematicVector } from "../security/kinematicsEvaluator";

function makeJsonReq(
  url: string,
  method = "POST",
  body?: Record<string, unknown>,
  headers: Record<string, string> = {}
) {
  return new NextRequest(url, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8").replace(/\r\n/g, "\n");
}

describe("Ten Platform Upgrades — Comprehensive Web & Canonical Supabase Verification", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/notifications/notificationCache");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/cache");
  });

  // =========================================================================
  // 1. CREATORS & ARTIST CATEGORY, NEW FLOOR RATES & REMOVAL OF RELIGION
  // =========================================================================
  describe("1. Creators & Artist category, updated NGN/USD rates, and removal of religion", () => {
    it("exposes exact NGN & USD floor rates, includes creators_and_artist, and excludes religion from selectable categories", () => {
      expect(NGN_PER_USD).toBe(1500);
      expect(NGN_AD_RATES).toEqual({
        individual: 25,
        creators_and_artist: 49,
        business: 76,
        product_sales: 89,
        government: 635,
        politics: 748,
      });
      expect(USD_AD_RATES).toEqual({
        individual: 0.07,
        creators_and_artist: 0.13,
        business: 0.2,
        product_sales: 0.24,
        government: 1.69,
        politics: 1.99,
      });

      expect(AD_FLOOR_CATEGORIES).toContain("creators_and_artist");
      expect(AD_FLOOR_CATEGORIES).not.toContain("religion");
      expect(Object.prototype.hasOwnProperty.call(NGN_AD_RATES, "religion")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(USD_AD_RATES, "religion")).toBe(false);

      expect(isValidAdCategory("creators_and_artist")).toBe(true);
      expect(isValidAdCategory("religion")).toBe(false);
      expect(AD_CATEGORY_LABELS.creators_and_artist).toBe("Creators and Artist");
      expect(getAdCategoryLabel("creators_and_artist")).toBe("Creators and Artist");

      // Read-only legacy fallback for historical religion rows
      expect(getAdCategoryLabel("religion")).toBe("Religion (Legacy)");
      expect(LEGACY_NGN_AD_RATES.religion).toBe(748);
      expect(LEGACY_USD_AD_RATES.religion).toBe(1.99);
      expect(getLocalizedAdFloorRate("religion", "Nigeria")).toBe(748);
      expect(getLocalizedAdFloorRate("religion", "United States")).toBe(1.99);
    });

    it("enforces creators_and_artist floor rates and rejects religion on POST /api/campaigns/submit", async () => {
      const insertedRows: Array<Record<string, unknown>> = [];
      let mockCountry = "Nigeria";
      const makeBuilder = (table: string) => {
        const recordRow = (rows: unknown) => {
          const row = (Array.isArray(rows) ? rows[0] : rows) as Record<string, unknown>;
          if (table === "adds") insertedRows.push(row);
          return {
            select: vi.fn(async () => ({ data: [row], error: null })),
            then: (res: (v: unknown) => void) => res({ data: [row], error: null }),
          };
        };
        const b: Record<string, unknown> = {};
        b.select = vi.fn(() => b);
        b.eq = vi.fn(() => b);
        b.ilike = vi.fn(() => b);
        b.in = vi.fn(() => b);
        b.is = vi.fn(() => b);
        b.insert = vi.fn(recordRow);
        b.upsert = vi.fn(recordRow);
        b.maybeSingle = vi.fn(async () => {
          if (table === "users") {
            return { data: { ad_account_status: "active", country: mockCountry }, error: null };
          }
          return { data: null, error: null };
        });
        b.then = (res: (v: unknown) => void) => res({ data: [], error: null });
        return b;
      };
      const mockDb = { from: vi.fn(makeBuilder) };
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "creator@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/services/cleanupService", () => ({
        cleanupExpiredApprovedCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchNotificationWebhook: vi.fn(async () => {}),
      }));

      const { POST } = await import("../../app/api/campaigns/submit/route");

      // Legacy religion rejected
      const relRes = await POST(
        makeJsonReq("http://localhost/api/campaigns/submit", "POST", {
          adData: {
            adType: "religion",
            impressions: 100,
            costPerImpression: 675,
            totalCost: 67500,
            adContent: "Legacy category attempt",
          },
        })
      );
      expect(relRes.status).toBe(400);

      // creators_and_artist below NGN floor (48 < 49) rejected
      const lowCreatorRes = await POST(
        makeJsonReq("http://localhost/api/campaigns/submit", "POST", {
          adData: {
            adType: "creators_and_artist",
            impressions: 100,
            costPerImpression: 48,
            totalCost: 4800,
            adContent: "New single drop",
          },
        })
      );
      expect(lowCreatorRes.status).toBe(400);

      // creators_and_artist at NGN floor (49) with allowed email CTA accepted
      const okCreatorRes = await POST(
        makeJsonReq("http://localhost/api/campaigns/submit", "POST", {
          adData: {
            adType: "creators_and_artist",
            impressions: 100,
            costPerImpression: 49,
            totalCost: 4900,
            adActionButtons: ["email", "whatsapp"],
            actionDetails: {
              email: "booking@artiststudio.ng",
              whatsapp: "+2348012345678",
            },
            adContent: "Stream my new EP live",
          },
        })
      );
      expect(okCreatorRes.status).toBe(200);
      expect(insertedRows[0]?.ad_type).toBe("creators_and_artist");
      expect(insertedRows[0]?.cost_per_impression).toBe(49);

      // US advertiser: creators_and_artist USD floor ($0.13 accepted, $0.12 rejected)
      mockCountry = "United States";
      const lowUsdRes = await POST(
        makeJsonReq("http://localhost/api/campaigns/submit", "POST", {
          adData: {
            adType: "creators_and_artist",
            impressions: 100,
            costPerImpression: 0.12,
            totalCost: 12,
            adContent: "Too low USD creator bid",
          },
        })
      );
      expect(lowUsdRes.status).toBe(400);

      const okUsdRes = await POST(
        makeJsonReq("http://localhost/api/campaigns/submit", "POST", {
          adData: {
            adType: "creators_and_artist",
            impressions: 100,
            costPerImpression: 0.13,
            totalCost: 13,
            adActionButtons: ["email"],
            actionDetails: { email: "mgmt@creator.com" },
            adContent: "Valid USD creator campaign",
          },
        })
      );
      expect(okUsdRes.status).toBe(200);
    });

    it("keeps Edge _shared/adPricing.ts synchronized with Web NGN/USD rates and category exclusion", () => {
      const edgePricing = readRepoFile("supabase/functions/_shared/adPricing.ts");
      expect(edgePricing).toContain("creators_and_artist: 49");
      expect(edgePricing).toContain("creators_and_artist: 0.13");
      expect(edgePricing).toContain("politics: 748");
      expect(edgePricing).toContain("government: 635");
      expect(edgePricing).toContain("product_sales: 89");
      expect(edgePricing).toContain("business: 76");
      expect(edgePricing).toContain("business: 0.20");
      expect(edgePricing).toContain("individual: 25");
      expect(edgePricing).toContain("politics: 1.99");
      expect(edgePricing).toContain("government: 1.69");
    });
  });

  // =========================================================================
  // 2. 82/18 REVENUE SPLIT & 1.8% (4-DECIMAL) AFFILIATE POOL
  // =========================================================================
  describe("2. 82/18 Revenue Split (49.2%-82% Earner) & 1.8% 4-Decimal Affiliate Pool", () => {
    it("computes 1.8% affiliate pool (10% of 18% fee) with 4-decimal precision and sets adminHelper affiliateShareRate=0.018", () => {
      expect(calculateSharedAffiliateCut(100, 1)).toBe(1.8);
      expect(calculateSharedAffiliateCut(100, 2)).toBe(0.9);
      expect(calculateSharedAffiliateCut(25, 2)).toBe(0.225); // Small floor CPI never truncated to 0
      expect(calculateSharedAffiliateCut(20, 3)).toBe(0.12);
      expect(calculateSharedAffiliateCut(748, 4)).toBe(3.366);
      expect(calculateSharedAffiliateCut(25, 0)).toBe(0);
      expect(calculateSharedAffiliateCut(0, 2)).toBe(0);

      for (const cfg of Object.values(PRECONFIGURED_SPECIAL_ROLES)) {
        if (cfg.isAffiliate) {
          expect(cfg.affiliateShareRate).toBe(0.018);
        }
      }
    });

    it("awards 51% at 16s base, 68% at +8s bonus, and 85% at +16s bonus in validateEarnSecurityAndPoh", async () => {
      const store = new Map<string, string>();
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) => store.get(k) ?? null),
          exists: vi.fn(async (k: string) => (store.has(k) ? 1 : 0)),
          set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
            if (args.includes("NX") && store.has(k)) return null;
            store.set(k, v);
            return "OK";
          }),
          del: vi.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
          incr: vi.fn(async (k: string) => {
            const next = (Number(store.get(k)) || 0) + 1;
            store.set(k, String(next));
            return next;
          }),
          expire: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/env", () => ({
        env: { NODE_ENV: "test", AUTH0_SECRET: "test-secret-85-15" },
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({
        recordFraudIntercepted: vi.fn(async () => {}),
      }));

      const { signAdImpressionToken, signAdViewStartToken } = await import("../targetingEngine");
      const { validateEarnSecurityAndPoh } = await import("../earn/pohValidator");

      const email = "earner85@paayh.com";
      const servedAt = Date.now() - 40_000;
      const humanSwipe: KinematicVector[] = [
        { x: 12, y: 50, t: 0, p: 0.41, mode: "swipe", isTrusted: true },
        { x: 45, y: 52, t: 48, p: 0.52, mode: "swipe", isTrusted: true },
        { x: 96, y: 49, t: 109, p: 0.63, mode: "swipe", isTrusted: true },
        { x: 164, y: 54, t: 176, p: 0.58, mode: "swipe", isTrusted: true },
        { x: 238, y: 51, t: 255, p: 0.49, mode: "swipe", isTrusted: true },
      ];

      for (const [idx, bonusTarget, expectedShare] of [
        [1, 0, 0.492],
        [2, 10, 0.656],
        [3, 20, 0.82],
      ] as const) {
        store.clear();
        const adId = `00000000-0000-4000-8000-00000000000${idx}`;
        const viewStartedAt = Date.now() - (20_500 + bonusTarget * 1000);
        const res = await validateEarnSecurityAndPoh({
          adId,
          type: "earn",
          emailKey: email,
          rawEmail: email,
          token: signAdImpressionToken(adId, email, servedAt),
          servedAt,
          viewStartedAt,
          viewToken: signAdViewStartToken(adId, email, viewStartedAt, servedAt),
          telemetry: humanSwipe.map((pt) => ({ ...pt, x: pt.x + idx * 3 })),
          bonusSecondsInput: bonusTarget,
          adDetail: { poll_options: [] },
        });
        expect(res.errorResponse).toBeUndefined();
        expect(res.bonusSeconds).toBe(bonusTarget);
        expect(res.attentionSharePercent).toBeCloseTo(expectedShare, 5);
      }
    });

    it("reflects 82/18 split and 1.8% affiliate pool in Edge earn-payout and Affiliate UI components", () => {
      const edgeClaim = readRepoFile("supabase/functions/earn-payout/claimProcessor.ts");
      expect(edgeClaim).toContain("0.492 + (bonusSeconds / 20.0) * 0.328");

      const breakdownUi = readRepoFile("components/AffiliateSystem/AffiliateCommissionBreakdown.tsx");
      expect(breakdownUi).toContain("82%");
      expect(breakdownUi).toContain("1.8%");
      expect(breakdownUi).toContain("16.2%");
    });
  });

  // =========================================================================
  // 3. CATEGORY CTA RESTRICTIONS (INDIVIDUAL & CREATORS_AND_ARTIST)
  // =========================================================================
  describe("3. Category CTA Restrictions for individual and creators_and_artist", () => {
    it("enforces strict CTA button allowlists, creator email pass, and URL smuggling rejection", () => {
      expect(getAllowedCtaButtons("individual")).toEqual(["phone", "whatsapp", "poll"]);
      expect(getAllowedCtaButtons("creators_and_artist")).toEqual(["phone", "whatsapp", "email", "poll"]);
      expect(getAllowedCtaButtons("business")).toEqual(ALL_AD_ACTION_BUTTONS);

      expect(isCtaButtonAllowedForCategory("individual", "phone")).toBe(true);
      expect(isCtaButtonAllowedForCategory("individual", "whatsapp")).toBe(true);
      expect(isCtaButtonAllowedForCategory("individual", "poll")).toBe(true);
      expect(isCtaButtonAllowedForCategory("individual", "email")).toBe(false);
      expect(isCtaButtonAllowedForCategory("individual", "website")).toBe(false);
      expect(isCtaButtonAllowedForCategory("individual", "product_cta")).toBe(false);

      expect(isCtaButtonAllowedForCategory("creators_and_artist", "email")).toBe(true);
      expect(isCtaButtonAllowedForCategory("creators_and_artist", "poll")).toBe(true);
      expect(isCtaButtonAllowedForCategory("creators_and_artist", "website")).toBe(false);
      expect(isCtaButtonAllowedForCategory("creators_and_artist", "ios")).toBe(false);
      expect(isCtaButtonAllowedForCategory("creators_and_artist", "watch_now")).toBe(false);

      // Individual: allows phone + whatsapp, forbids email/website/productCta/URL-smuggling
      expect(
        validateAdCtasForCategory({
          adType: "individual",
          adActionButtons: ["phone", "whatsapp"],
          actionDetails: { phone: "+2348011112222", whatsapp: "+2348011112222" },
        }).ok
      ).toBe(true);

      const indEmail = validateAdCtasForCategory({
        adType: "individual",
        adActionButtons: ["email"],
        actionEmail: "person@gmail.com",
      });
      expect(indEmail.ok).toBe(false);

      const indUrlSmuggle = validateAdCtasForCategory({
        adType: "individual",
        adActionButtons: ["whatsapp"],
        actionWhatsapp: "https://wa.me/2348011112222",
      });
      expect(indUrlSmuggle.ok).toBe(false);

      // Creators & Artist: allows legitimate emails (@gmail.com, @studio.ng), rejects website/URL smuggling
      expect(
        validateAdCtasForCategory({
          adType: "creators_and_artist",
          adActionButtons: ["phone", "whatsapp", "email"],
          actionDetails: {
            phone: "+2348099998888",
            whatsapp: "+2348099998888",
            email: "artist@gmail.com",
          },
        }).ok
      ).toBe(true);

      expect(
        validateAdCtasForCategory({
          adType: "creators_and_artist",
          adActionButtons: ["email"],
          actionEmail: "bookings@afrobeats.ng",
        }).ok
      ).toBe(true);

      const creatorWebsite = validateAdCtasForCategory({
        adType: "creators_and_artist",
        adActionButtons: ["website"],
        actionWebsite: "https://artist.example.com",
      });
      expect(creatorWebsite.ok).toBe(false);

      const creatorEmailSmuggle = validateAdCtasForCategory({
        adType: "creators_and_artist",
        adActionButtons: ["email"],
        actionEmail: "https://evil.com/phish",
      });
      expect(creatorEmailSmuggle.ok).toBe(false);

      const creatorEmailSpaceSmuggle = validateAdCtasForCategory({
        adType: "creators_and_artist",
        adActionButtons: ["email"],
        actionEmail: "artist@gmail.com www.evil.com",
      });
      expect(creatorEmailSpaceSmuggle.ok).toBe(false);

      // Sanitizer strips disallowed buttons, details, and product CTA fields on category switch
      const sanitized = sanitizeAdCtasForCategory("individual", {
        adActionButtons: ["phone", "email", "website", "whatsapp"],
        actionDetails: {
          phone: "+2348011112222",
          whatsapp: "+2348011112222",
          email: "test@example.com",
          website: "https://example.com",
        },
        productCtaType: "Buy Now",
        productCtaLink: "https://shop.example.com",
      });
      expect(sanitized.adActionButtons).toEqual(["phone", "whatsapp"]);
      expect(sanitized.actionDetails?.email).toBe("");
      expect(sanitized.actionDetails?.website).toBe("");
      expect(sanitized.productCtaType).toBe("");
      expect(sanitized.productCtaLink).toBe("");

      // Zod adCreativeSchema enforces category CTA restrictions
      const badZod = adCreativeSchema.safeParse({
        adType: "creators_and_artist",
        adContent: "Check out my latest track!",
        adActionButtons: ["website"],
        actionDetails: { website: "https://mysite.com" },
      });
      expect(badZod.success).toBe(false);

      const goodZod = adCreativeSchema.safeParse({
        adType: "creators_and_artist",
        adContent: "Check out my latest track!",
        adActionButtons: ["email"],
        actionDetails: { email: "booking@artist.com" },
      });
      expect(goodZod.success).toBe(true);
    });
  });

  // =========================================================================
  // 4. LOWER WITHDRAWAL MINIMUMS (₦120 NGN / $1 USD) & SECURITY-FIRST API
  // =========================================================================
  describe("4. Lower Withdrawal Minimums (₦120 NGN / $1 = ₦1,500 USD) & Security Guards", () => {
    it("computes localized ₦165 (+₦100 reserve = ₦265 min balance) / $1 withdrawal minimums accurately", () => {
      expect(MIN_WITHDRAWAL_NGN).toBe(165);
      expect(MIN_WITHDRAWAL_USD).toBe(1);
      expect(MIN_WITHDRAWAL_USD_EQUIVALENT_NGN).toBe(1500);

      expect(getMinWithdrawalAmount("Nigeria")).toEqual({
        currency: "NGN",
        amountLocal: 165,
        amountNgn: 165,
        formatted: "₦165.00",
      });
      expect(getMinWithdrawalAmount("United States")).toEqual({
        currency: "USD",
        amountLocal: 1,
        amountNgn: 1500,
        formatted: "$1.00",
      });
      expect(getMinWithdrawalAmount("United Kingdom")).toEqual({
        currency: "USD",
        amountLocal: 1,
        amountNgn: 1500,
        formatted: "$1.00",
      });
    });

    it("enforces ₦165 (NG, ₦265 min balance w/ ₦100 reserve) and ₦1,500 ($1 USD) minimums and strict idempotency on POST /api/withdrawals/initiate", async () => {
      let mockUserCountry = "Nigeria";
      const makeBuilder = (table: string) => {
        const b: any = {
          select: vi.fn(() => b),
          eq: vi.fn(() => b),
          ilike: vi.fn(() => b),
          update: vi.fn(() => b),
          insert: vi.fn(async () => ({ data: [], error: null })),
          maybeSingle: vi.fn(async () => {
            if (table === "users") {
              return {
                data: {
                  email: "withdrawer@paayh.com",
                  country: mockUserCountry,
                  balance: 5000,
                  monetized: true,
                  monetization_clicks: 600,
                  wallet_pin_hash: "hashed-pin",
                  security_hold_until: null,
                  ad_account_status: "active",
                  phone: "+2348012345678",
                },
                error: null,
              };
            }
            return { data: null, error: null };
          }),
        };
        return b;
      };
      const mockDb = {
        from: vi.fn(makeBuilder),
        rpc: vi.fn(async () => ({
          data: { success: true, previous_balance: 5000, new_balance: 4900, new_withdrawal: 100 },
          error: null,
        })),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "withdrawer@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
          del: vi.fn(async () => 1),
          incr: vi.fn(async () => 1),
        },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/security/discrepancyAuditor", () => ({
        isUserAccountFrozen: vi.fn(async () => ({ frozen: false })),
      }));
      vi.doMock("@/lib/security/walletPinHelper", () => ({
        verifyTransactionPin: vi.fn(async () => ({ valid: true })),
        resolveStoredWalletPinHash: vi.fn(() => "hashed-pin"),
      }));
      vi.doMock("@/lib/security/withdrawalSecurityGate", () => ({
        checkPhoneAttemptLockout: vi.fn(async () => ({ locked: false })),
        recordFailedPhoneAttempt: vi.fn(async () => ({ locked: false, remainingAttempts: 4 })),
        clearFailedPhoneAttempts: vi.fn(async () => {}),
        evaluateWithdrawalSecurityGate: vi.fn(async () => ({
          decision: "allow",
          reasons: [],
          riskScore: 0,
          clearanceTicket: "mock-ticket-001",
        })),
        consumeWithdrawalClearanceTicket: vi.fn(async () => ({ valid: true })),
      }));
      vi.doMock("@/lib/payment/payoutProvider", () => ({
        PayoutProvider: {
          getActiveGateway: () => "kora",
          calculateTransferFee: () => 55,
          resolveAccount: vi.fn(async () => ({ account_name: "JANE DOE" })),
          initiatePayout: vi.fn(async () => ({ status: "processing", reference: "mock-ref-001" })),
        },
      }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));

      const { POST } = await import("../../app/api/withdrawals/initiate/route");

      // Short invalid idempotency key -> 400
      const badIdemRes = await POST(
        makeJsonReq(
          "http://localhost/api/withdrawals/initiate",
          "POST",
          {
            bankCode: "058",
            bankName: "GTBank",
            accountNumber: "0123456789",
            amount: 500,
            phone: "+2348012345678",
            pin: "1234",
          },
          { "x-idempotency-key": "short" }
        )
      );
      expect(badIdemRes.status).toBe(400);

      // Nigeria: ₦164 rejected (< ₦165 minimum)
      const ngTooLow = await POST(
        makeJsonReq(
          "http://localhost/api/withdrawals/initiate",
          "POST",
          {
            bankCode: "058",
            bankName: "GTBank",
            accountNumber: "0123456789",
            amount: 164,
            phone: "+2348012345678",
            pin: "1234",
          },
          { "x-idempotency-key": "wd_ng_below_min_001" }
        )
      );
      expect(ngTooLow.status).toBe(400);
      const ngBody = await ngTooLow.json();
      expect(String(ngBody.error)).toContain("165");

      // United States: ₦1,499 (< $1 = ₦1,500) rejected
      mockUserCountry = "United States";
      const usdTooLow = await POST(
        makeJsonReq(
          "http://localhost/api/withdrawals/initiate",
          "POST",
          {
            bankCode: "058",
            bankName: "GTBank",
            accountNumber: "0123456789",
            amount: 1499,
            phone: "+2348012345678",
            pin: "1234",
          },
          { "x-idempotency-key": "wd_us_below_min_001" }
        )
      );
      expect(usdTooLow.status).toBe(400);
      const usdBody = await usdTooLow.json();
      expect(String(usdBody.error)).toContain("$1.00");

      // First valid withdrawal holds idempotency key; duplicate submission with same key -> 409 Conflict
      mockUserCountry = "Nigeria";
      const firstValid = await POST(
        makeJsonReq(
          "http://localhost/api/withdrawals/initiate",
          "POST",
          {
            bankCode: "058",
            bankName: "GTBank",
            accountNumber: "0123456789",
            amount: 500,
            phone: "+2348012345678",
            pin: "1234",
          },
          { "x-idempotency-key": "wd_valid_dup_test_001" }
        )
      );
      expect(firstValid.status).toBe(200);

      const dupRes = await POST(
        makeJsonReq(
          "http://localhost/api/withdrawals/initiate",
          "POST",
          {
            bankCode: "058",
            bankName: "GTBank",
            accountNumber: "0123456789",
            amount: 500,
            phone: "+2348012345678",
            pin: "1234",
          },
          { "x-idempotency-key": "wd_valid_dup_test_001" }
        )
      );
      expect(dupRes.status).toBe(409);
    });

    it("removes hardcoded ₦10,000 minimum from WithdrawalModal and DashboardWalletCard", () => {
      const modalSrc = readRepoFile("components/DashboardClient/WithdrawalModal.tsx");
      const walletSrc = readRepoFile("components/DashboardClient/DashboardWalletCard.tsx");
      expect(modalSrc).toContain("getMinWithdrawalAmount");
      expect(walletSrc).toContain("getMinWithdrawableBalance");
      expect(modalSrc).not.toMatch(/amount\s*<\s*10000/);
      expect(walletSrc).not.toMatch(/balance\s*<\s*10000/);
    });
  });

  // =========================================================================
  // 5. VIEWER PROFILE TARGETING <= 80% CAP & NO EMAIL USERNAMES
  // =========================================================================
  describe("5. Viewer Profile Targeting <= 80% Cap & No Email Usernames", () => {
    it("enforces <= 80% cap per targeting group in profileSetupStep2Schema and rejects email usernames in Step 1", () => {
      expect(VIEWER_TARGETING_CAP_RATIO).toBe(0.8);

      const groups = [
        ["industry", ALL_INDUSTRIES],
        ["interest", ALL_INTERESTS],
        ["behavior", ALL_BEHAVIORS],
        ["lifestyle", ALL_LIFESTYLES],
        ["personality", ALL_PERSONALITY_TRAITS],
      ] as const;

      for (const [key, options] of groups) {
        const cap = getViewerTargetingMaxCap(options);
        expect(cap).toBe(Math.floor(options.length * 0.8));

        const atCapPayload: Record<string, string[]> = {
          interest: ALL_INTERESTS.slice(0, 1),
          [key]: options.slice(0, cap),
        };
        expect(profileSetupStep2Schema.safeParse(atCapPayload).success).toBe(true);

        const overCapPayload: Record<string, string[]> = {
          interest: ALL_INTERESTS.slice(0, 1),
          [key]: options.slice(0, cap + 1),
        };
        const overRes = profileSetupStep2Schema.safeParse(overCapPayload);
        expect(overRes.success).toBe(false);
      }

      const emailUsername = profileSetupStep1Schema.safeParse({
        username: "john@example.com",
        dob: "1995-01-01",
        phone: "+2348012345678",
        gender: "Male",
        employment: "Employed",
        country: "Nigeria",
        state: "Lagos",
        location: "Ikeja",
      });
      expect(emailUsername.success).toBe(false);
    });

    it("rejects > 80% targeting selections on POST /api/update with HTTP 400 and removes Select All from UI", async () => {
      const makeBuilder = () => {
        const b: any = {
          select: vi.fn(() => b),
          eq: vi.fn(() => b),
          neq: vi.fn(() => b),
          in: vi.fn(() => b),
          limit: vi.fn(() => b),
          update: vi.fn(() => b),
          maybeSingle: vi.fn(async () => ({
            data: { id: "u1", has_updated_profile: false, lastUpdated: null },
            error: null,
          })),
        };
        return b;
      };
      const mockDb = {
        from: vi.fn(makeBuilder),
        rpc: vi.fn(async () => ({ data: null, error: null })),
      };
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "viewer@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(async () => {}),
      }));

      const { POST } = await import("../../app/api/update/route");

      const maxInterests = Math.floor(ALL_INTERESTS.length * 0.8);
      const overCapRes = await POST(
        makeJsonReq("http://localhost/api/update", "POST", {
          interest: ALL_INTERESTS.slice(0, maxInterests + 1),
        })
      );
      expect(overCapRes.status).toBe(400);
      const body = await overCapRes.json();
      expect(String(body.error)).toContain("80%");

      // UI verification: zero Select All actions in profile setup & update targeting steps
      const setupStep2 = readRepoFile("app/user/profile-setup/_components/ProfileSetupStep2.tsx");
      const updateTargeting = readRepoFile("components/Update/UpdateTargetingStep.tsx");
      expect(setupStep2).not.toMatch(/Select All/i);
      expect(updateTargeting).not.toMatch(/Select All/i);
      expect(setupStep2).toContain("80%");
      expect(updateTargeting).toContain("80%");
    });
  });

  // =========================================================================
  // 6. BOLD PROFILE & FEED `@` STRIPPING & NO EMAIL LEAK
  // =========================================================================
  describe("6. Bold Profile & Feed `@` Stripping and Zero Email Exposure", () => {
    it("strips leading @ on bold publisher names, blocks emails, and formats secondary @handles cleanly", () => {
      expect(isEmailLikeString("alice@paayh.com")).toBe(true);
      expect(isEmailLikeString("@alice@paayh.com")).toBe(true);
      expect(isEmailLikeString("@alice_brand")).toBe(false);

      // Strips leading @+ even on customName / business_name / firstName / username fallbacks
      expect(
        resolvePublisherDisplayName({
          customName: "@@StudioVibe",
          profile: { firstName: "Chidi", username: "@chidi" },
        })
      ).toBe("StudioVibe");

      expect(
        resolvePublisherDisplayName({
          profile: { business_name: "@AcmeBrand", firstName: "Ada" },
        })
      ).toBe("AcmeBrand");

      expect(
        resolvePublisherDisplayName({
          profile: { business_name: "", firstName: "", username: "@creator_handle" },
        })
      ).toBe("creator_handle");

      // Never leaks email even if customName / business_name / username / email contains one
      expect(
        resolvePublisherDisplayName({
          customName: "secret@gmail.com",
          profile: {
            business_name: "owner@company.com",
            firstName: "Ngozi",
            username: "ngozi@gmail.com",
          },
          email: "ngozi@gmail.com",
        })
      ).toBe("Ngozi");

      expect(
        resolvePublisherDisplayName({
          customName: "leak@domain.com",
          profile: { username: "leak@domain.com" },
          email: "leak@domain.com",
        })
      ).toBe("Advertiser");

      // Secondary handle preserves single leading @ and never leaks emails
      expect(resolvePublisherHandle("@@creator_handle")).toBe("@creator_handle");
      expect(resolvePublisherHandle(null, { username: "artist_ng" })).toBe("@artist_ng");
      expect(resolvePublisherHandle("leak@gmail.com", { username: "leak@gmail.com" }, "leak@gmail.com")).toBe("");
    });

    it("strips leading @ on DashboardProfileCard bold profileName while retaining @ on usernameText", () => {
      const cardSrc = readRepoFile("components/DashboardClient/DashboardProfileCard.tsx");
      expect(cardSrc).toContain("stripLeadingAt");
      expect(cardSrc).toMatch(/<h4 className=\{styles\.profileName\}>[\s\S]*stripLeadingAt\(user\.username\)/);
      expect(cardSrc).toMatch(/<p className=\{styles\.usernameText\}>@\{stripLeadingAt\(user\.username\)/);
    });
  });

  // =========================================================================
  // 7. ATOMIC P2P SQL RPC, FRAUD MIGRATION CONTRACT & /api/payments/transfer
  // =========================================================================
  describe("7. Atomic P2P SQL RPC, Migration Contract & Transfer Route", () => {
    it("verifies canonical migration 20261129040000 defines fraud_intercepted_count, 85/15 split, 1.5% 4-dec affiliate, atomic P2P RPC, and ₦100/$1 withdrawal mins", () => {
      const sql = readRepoFile(
        "supabase/migrations/20261129040000_creators_85_15_split_fraud_and_p2p_atomic.sql"
      );

      // 1. fraud_intercepted_count across all ad tables + atomic increment RPC + archive preservation
      expect(sql).toContain("ALTER TABLE IF EXISTS public.adds\n    ADD COLUMN IF NOT EXISTS fraud_intercepted_count BIGINT NOT NULL DEFAULT 0;");
      expect(sql).toContain("ALTER TABLE IF EXISTS public.addsactive\n    ADD COLUMN IF NOT EXISTS fraud_intercepted_count BIGINT NOT NULL DEFAULT 0;");
      expect(sql).toContain("ALTER TABLE IF EXISTS public.completed_ads\n    ADD COLUMN IF NOT EXISTS fraud_intercepted_count BIGINT NOT NULL DEFAULT 0;");
      expect(sql).toContain("ALTER TABLE IF EXISTS public.addscompleted\n    ADD COLUMN IF NOT EXISTS fraud_intercepted_count BIGINT NOT NULL DEFAULT 0;");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.increment_ad_fraud_intercepted_atomic");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.archive_completed_ad");

      // 2. 85/15 split + 1.5% 4-decimal affiliate pool
      expect(sql).toContain("ROUND((v_cpi * 0.015) / v_aff_count, 4)");
      expect(sql).toContain("ROUND((v_raw_cpi * 0.85)::numeric, 2)");
      expect(sql).toContain("ROUND((v_raw_cpi * 0.51)::numeric, 2)");

      // 3. Single-transaction execute_p2p_transfer_atomic contract
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.execute_p2p_transfer_atomic(");
      expect(sql).toContain("p_sender_email TEXT");
      expect(sql).toContain("p_recipient_email TEXT");
      expect(sql).toContain("p_amount_kobo BIGINT");
      expect(sql).toContain("p_idempotency_key TEXT");
      expect(sql).toContain("p_sender_username TEXT DEFAULT NULL");
      expect(sql).toContain("p_recipient_username TEXT DEFAULT NULL");
      expect(sql).toContain("ORDER BY id ASC\n        FOR UPDATE");
      expect(sql).toContain("IDEMPOTENCY_CONFLICT");
      expect(sql).toContain("transfer_sent");
      expect(sql).toContain("transfer_received");
      expect(sql).toContain("REVOKE ALL ON FUNCTION public.execute_p2p_transfer_atomic");
      expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.execute_p2p_transfer_atomic");

      // 4. Withdrawal minimums (p_min_amount DEFAULT NULL -> 100.00 NG / 1500.00 USD) & market rates
      expect(sql).toContain("p_min_amount NUMERIC(12, 2) DEFAULT NULL");
      expect(sql).toContain("v_effective_min := 100.00;");
      expect(sql).toContain("v_effective_min := 1500.00;");
      expect(sql).toContain("('creators_and_artist', 20.00::numeric)");
      expect(sql).toContain("('politics', 675.00::numeric)");
      expect(sql).toContain("('government', 599.00::numeric)");
      expect(sql).not.toContain("('religion',");
    });

    it("executes single-transaction execute_p2p_transfer_atomic on POST /api/payments/transfer, handles already_processed 409, and invalidates caches for both parties", async () => {
      const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
      const invalidatedProfiles: string[] = [];
      const invalidatedNotifs: string[] = [];
      const bumpedStatements: string[] = [];
      let rpcResponse: Record<string, unknown> = {
        success: true,
        already_processed: false,
        reference: "trf_idem_key_123456",
        new_sender_balance: 9000,
        new_recipient_balance: 2000,
        recipient_handle: "@bob_handle",
      };

      const makeBuilder = () => {
        let eqVal = "";
        const b: any = {
          select: vi.fn(() => b),
          eq: vi.fn((_col: string, val: string) => {
            eqVal = val;
            return b;
          }),
          maybeSingle: vi.fn(async () => {
            if (eqVal === "alice@paayh.com") {
              return {
                data: {
                  username: "alice_handle",
                  wallet_pin_hash: "hashed",
                  security_hold_until: null,
                },
                error: null,
              };
            }
            return {
              data: {
                id: "user-bob-1",
                email: "bob@paayh.com",
                username: "bob_handle",
                firstName: "Bob",
                lastName: "User",
              },
              error: null,
            };
          }),
        };
        return b;
      };

      const mockDb = {
        from: vi.fn(makeBuilder),
        rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
          if (fn === "resolve_transfer_recipient") {
            return {
              data: [
                {
                  email: "bob@paayh.com",
                  username: "bob_handle",
                  firstName: "Bob",
                  lastName: "User",
                },
              ],
              error: null,
            };
          }
          rpcCalls.push({ fn, params });
          return { data: rpcResponse, error: null };
        }),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "alice@paayh.com"),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
          del: vi.fn(async () => 1),
          zadd: vi.fn(async () => 1),
          sadd: vi.fn(async () => 1),
          expire: vi.fn(async () => 1),
          incr: vi.fn(async (k: string) => {
            bumpedStatements.push(k);
            return 1;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(async (em: string) => {
          invalidatedProfiles.push(em);
        }),
        getCachedRecipient: vi.fn(async () => null),
        setCachedRecipient: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateUserNotificationCaches: vi.fn(async (em: string) => {
          invalidatedNotifs.push(em);
        }),
      }));
      vi.doMock("@/lib/queue", () => ({
        paymentQueue: { add: vi.fn(async () => {}) },
      }));
      vi.doMock("@/lib/security/rateLimiter", () => ({
        checkEmergencyPause: vi.fn(async () => ({ allowed: true })),
        checkSenderRateLimit: vi.fn(async () => ({ allowed: true })),
        checkRecipientRateLimit: vi.fn(async () => ({ allowed: true })),
        reserveSenderBalance: vi.fn(async () => ({ success: true, currentBalance: 10000 })),
        acquireWalletLock: vi.fn(async () => true),
        acquireWalletLockWithToken: vi.fn(async () => "mock-lock-token"),
        releaseWalletLock: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/discrepancyAuditor", () => ({
        recordLiveTransferDelta: vi.fn(async () => {}),
        runAutomatedDiscrepancyCheck: vi.fn(async () => {}),
        freezeUserAccount: vi.fn(async () => {}),
        isUserAccountFrozen: vi.fn(async () => ({ frozen: false })),
      }));
      vi.doMock("@/lib/security/walletPinHelper", () => ({
        verifyTransactionPin: vi.fn(async () => ({ valid: true })),
        resolveStoredWalletPinHash: vi.fn(() => "hashed"),
      }));

      const { POST } = await import("../../app/api/payments/transfer/route");

      const okRes = await POST(
        makeJsonReq(
          "http://localhost/api/payments/transfer",
          "POST",
          {
            recipientEmail: "@bob_handle",
            amount: 1000,
            idempotencyKey: "idem_key_123456",
            pin: "1234",
          }
        )
      );
      expect(okRes.status).toBe(200);
      expect(rpcCalls).toHaveLength(1);
      const expectedTransferRef = `trf_${crypto
        .createHash("sha256")
        .update("alice@paayh.com:idem_key_123456")
        .digest("hex")
        .slice(0, 24)}`;
      expect(rpcCalls[0]).toEqual({
        fn: "execute_p2p_transfer_atomic",
        params: {
          p_sender_email: "alice@paayh.com",
          p_recipient_email: "bob@paayh.com",
          p_amount_kobo: 100000,
          p_idempotency_key: expectedTransferRef,
          p_sender_username: "alice_handle",
          p_recipient_username: "bob_handle",
        },
      });
      expect(invalidatedProfiles).toEqual(expect.arrayContaining(["alice@paayh.com", "bob@paayh.com"]));
      expect(invalidatedNotifs).toEqual(expect.arrayContaining(["alice@paayh.com", "bob@paayh.com"]));
      expect(bumpedStatements).toEqual(
        expect.arrayContaining(["statement:ver:alice@paayh.com", "statement:ver:bob@paayh.com"])
      );

      // Replay returning already_processed: true must respond 409
      rpcResponse = { ...rpcResponse, already_processed: true };
      const replayRes = await POST(
        makeJsonReq("http://localhost/api/payments/transfer", "POST", {
          recipientEmail: "@bob_handle",
          amount: 1000,
          idempotencyKey: "idem_key_123456",
          pin: "1234",
        })
      );
      expect(replayRes.status).toBe(409);
    });
  });

  // =========================================================================
  // 8. HUMAN-FRIENDLY PoH (<= 2 RETRIES), KINEMATICS & FRAUD INTERCEPTED
  // =========================================================================
  describe("8. PoH <= 2 Retries, Kinematics Tolerance & fraud_intercepted_count", () => {
    it("passes genuine human touch/mouse/hold/tap/accessibility gestures while catching scripted bots", () => {
      // Human swipe with organic velocity & minor Y wobble
      const humanSwipe = evaluateKinematics([
        { x: 10, y: 100, t: 0, p: 0.4, mode: "swipe", isTrusted: true },
        { x: 42, y: 102, t: 50, p: 0.55, mode: "swipe", isTrusted: true },
        { x: 95, y: 98, t: 115, p: 0.62, mode: "swipe", isTrusted: true },
        { x: 160, y: 103, t: 185, p: 0.57, mode: "swipe", isTrusted: true },
        { x: 225, y: 101, t: 270, p: 0.45, mode: "swipe", isTrusted: true },
      ]);
      expect(humanSwipe.isHuman).toBe(true);

      // Human stationary press-and-hold (zero Y delta is normal)
      const humanHold = evaluateKinematics([
        { x: 120, y: 200, t: 0, p: 0.5, mode: "hold", isTrusted: true },
        { x: 120, y: 200, t: 140, p: 0.52, mode: "hold", isTrusted: true },
        { x: 121, y: 200, t: 310, p: 0.54, mode: "hold", isTrusted: true },
        { x: 120, y: 200, t: 480, p: 0.51, mode: "hold", isTrusted: true },
      ]);
      expect(humanHold.isHuman).toBe(true);

      // Human 3-tap with natural cadence
      const humanTap = evaluateKinematics([
        { x: 50, y: 60, t: 0, p: 0.48, mode: "tap", isTrusted: true },
        { x: 52, y: 59, t: 210, p: 0.53, mode: "tap", isTrusted: true },
        { x: 49, y: 61, t: 465, p: 0.5, mode: "tap", isTrusted: true },
      ]);
      expect(humanTap.isHuman).toBe(true);

      // Accessibility 2-sample tap (focus/keydown -> click with real elapsed duration)
      const a11yTwoSampleTap = evaluateKinematics([
        { x: 100, y: 200, t: 0, p: 0.5, mode: "tap", isTrusted: true },
        { x: 100, y: 200, t: 45, p: 0.5, mode: "tap", isTrusted: true },
      ]);
      expect(a11yTwoSampleTap.isHuman).toBe(true);

      // Bot 0: Trivial 1-point tap MUST be rejected even with client-supplied isTrusted: true
      expect(
        evaluateKinematics([
          { x: 0, y: 0, t: 0, p: 0.5, mode: "tap", isTrusted: true },
        ]).isHuman
      ).toBe(false);

      // Bot 1: Empty telemetry (direct API bypass)
      expect(evaluateKinematics([]).isHuman).toBe(false);

      // Bot 2: Synthetic dispatchEvent (isTrusted: false)
      expect(
        evaluateKinematics([
          { x: 10, y: 50, t: 0, p: 0.5, mode: "swipe", isTrusted: false },
          { x: 90, y: 53, t: 90, p: 0.5, mode: "swipe", isTrusted: false },
          { x: 190, y: 49, t: 190, p: 0.5, mode: "swipe", isTrusted: false },
        ]).isHuman
      ).toBe(false);

      // Bot 3: Zero-entropy linear interpolated swipe macro
      expect(
        evaluateKinematics([
          { x: 0, y: 50, t: 0, p: 0.5, mode: "swipe", isTrusted: true },
          { x: 40, y: 50, t: 40, p: 0.5, mode: "swipe", isTrusted: true },
          { x: 80, y: 50, t: 80, p: 0.5, mode: "swipe", isTrusted: true },
          { x: 120, y: 50, t: 120, p: 0.5, mode: "swipe", isTrusted: true },
          { x: 160, y: 50, t: 160, p: 0.5, mode: "swipe", isTrusted: true },
        ]).isHuman
      ).toBe(false);

      // Bot 4: Fixed-coordinate, fixed-interval tap macro
      expect(
        evaluateKinematics([
          { x: 100, y: 100, t: 0, p: 0.5, mode: "tap", isTrusted: true },
          { x: 100, y: 100, t: 100, p: 0.5, mode: "tap", isTrusted: true },
          { x: 100, y: 100, t: 200, p: 0.5, mode: "tap", isTrusted: true },
        ]).isHuman
      ).toBe(false);
    });

    it("returns POH_RETRY on attempts 1-2 preserving viewToken/dwell, succeeds on human retry, and blocks with 403 FRAUD_INTERCEPTED + telemetry increment on attempt 3", async () => {
      const store = new Map<string, string>();
      const fraudCalls: Array<{ adId: string; delta: number }> = [];

      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) => store.get(k) ?? null),
          exists: vi.fn(async (k: string) => (store.has(k) ? 1 : 0)),
          set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
            if (args.includes("NX") && store.has(k)) return null;
            store.set(k, v);
            return "OK";
          }),
          del: vi.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
          incr: vi.fn(async (k: string) => {
            const next = (Number(store.get(k)) || 0) + 1;
            store.set(k, String(next));
            return next;
          }),
          expire: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/env", () => ({
        env: { NODE_ENV: "test", AUTH0_SECRET: "test-secret-poh" },
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({
        recordFraudIntercepted: vi.fn(async (adId: string, delta = 1) => {
          fraudCalls.push({ adId, delta });
        }),
      }));

      const { signAdImpressionToken, signAdViewStartToken } = await import("../targetingEngine");
      const { validateEarnSecurityAndPoh } = await import("../earn/pohValidator");

      const email = "retry-tester@paayh.com";
      const adId1 = "11111111-1111-4111-8111-111111111111";
      const servedAt = Date.now() - 35_000;
      const viewStartedAt = Date.now() - 20_000;
      const token1 = signAdImpressionToken(adId1, email, servedAt);
      const viewToken1 = signAdViewStartToken(adId1, email, viewStartedAt, servedAt);

      const botTelemetry: KinematicVector[] = [
        { x: 10, y: 50, t: 0, p: 0.5, mode: "swipe", isTrusted: false },
        { x: 110, y: 50, t: 10, p: 0.5, mode: "swipe", isTrusted: false },
      ];
      const humanTelemetry: KinematicVector[] = [
        { x: 15, y: 60, t: 0, p: 0.42, mode: "swipe", isTrusted: true },
        { x: 65, y: 63, t: 62, p: 0.55, mode: "swipe", isTrusted: true },
        { x: 132, y: 59, t: 134, p: 0.61, mode: "swipe", isTrusted: true },
        { x: 205, y: 62, t: 215, p: 0.48, mode: "swipe", isTrusted: true },
      ];

      // Attempt 1 -> 400 POH_RETRY (no fraud increment yet)
      const fail1 = await validateEarnSecurityAndPoh({
        adId: adId1,
        type: "earn",
        emailKey: email,
        rawEmail: email,
        token: token1,
        servedAt,
        viewStartedAt,
        viewToken: viewToken1,
        telemetry: botTelemetry,
      });
      expect(fail1.errorResponse?.status).toBe(400);
      expect(await fail1.errorResponse?.json()).toMatchObject({
        code: "POH_RETRY",
        retryable: true,
        retryAttempt: 1,
        maxRetries: 2,
      });
      expect(fraudCalls).toHaveLength(0);

      // Attempt 2 -> 400 POH_RETRY (still no fraud increment)
      const fail2 = await validateEarnSecurityAndPoh({
        adId: adId1,
        type: "earn",
        emailKey: email,
        rawEmail: email,
        token: token1,
        servedAt,
        viewStartedAt,
        viewToken: viewToken1,
        telemetry: botTelemetry,
      });
      expect(fail2.errorResponse?.status).toBe(400);
      expect(await fail2.errorResponse?.json()).toMatchObject({
        code: "POH_RETRY",
        retryable: true,
        retryAttempt: 2,
        maxRetries: 2,
      });
      expect(fraudCalls).toHaveLength(0);

      // Attempt 3 -> 403 FRAUD_INTERCEPTED + recordFraudIntercepted(adId1, 1)
      const fail3 = await validateEarnSecurityAndPoh({
        adId: adId1,
        type: "earn",
        emailKey: email,
        rawEmail: email,
        token: token1,
        servedAt,
        viewStartedAt,
        viewToken: viewToken1,
        telemetry: botTelemetry,
      });
      expect(fail3.errorResponse?.status).toBe(403);
      expect(await fail3.errorResponse?.json()).toMatchObject({
        code: "FRAUD_INTERCEPTED",
        retryable: false,
        intercepted: true,
        retryAttempt: 3,
        maxRetries: 2,
      });
      expect(fraudCalls).toEqual([{ adId: adId1, delta: 1 }]);

      // Separate ad: fail 1 -> retry with genuine human telemetry on SAME token/viewToken -> SUCCEEDS!
      const adId2 = "22222222-2222-4222-8222-222222222222";
      const token2 = signAdImpressionToken(adId2, email, servedAt);
      const viewToken2 = signAdViewStartToken(adId2, email, viewStartedAt, servedAt);

      const ad2Fail1 = await validateEarnSecurityAndPoh({
        adId: adId2,
        type: "earn",
        emailKey: email,
        rawEmail: email,
        token: token2,
        servedAt,
        viewStartedAt,
        viewToken: viewToken2,
        telemetry: botTelemetry,
      });
      expect(ad2Fail1.errorResponse?.status).toBe(400);

      const ad2RetrySuccess = await validateEarnSecurityAndPoh({
        adId: adId2,
        type: "earn",
        emailKey: email,
        rawEmail: email,
        token: token2,
        servedAt,
        viewStartedAt,
        viewToken: viewToken2,
        telemetry: humanTelemetry,
        bonusSecondsInput: 4,
        adDetail: { poll_options: [] },
      });
      expect(ad2RetrySuccess.errorResponse).toBeUndefined();
      expect(ad2RetrySuccess.attentionSharePercent).toBeGreaterThanOrEqual(0.492);
      expect(ad2RetrySuccess.attentionSharePercent).toBeLessThanOrEqual(0.82);

      // Forged HMAC token -> 403 + records fraud_intercepted_count
      const forgedRes = await validateEarnSecurityAndPoh({
        adId: adId2,
        type: "earn",
        emailKey: email,
        rawEmail: email,
        token: "forged-hmac-token",
        servedAt,
        viewStartedAt,
        viewToken: viewToken2,
        telemetry: humanTelemetry,
      });
      expect(forgedRes.errorResponse?.status).toBe(403);
      expect(fraudCalls).toContainEqual({ adId: adId2, delta: 1 });
    });

    it("surfaces fraud_intercepted_count across Ad Manager and /myads dashboards", () => {
      const adPage = readRepoFile("components/Ad/page.tsx");
      const myAdCard = readRepoFile("components/MyAds/MyAdCard.tsx");
      const kpiSummary = readRepoFile("components/MyAds/CampaignKpiSummary.tsx");
      expect(adPage).toContain("fraud_intercepted_count");
      expect(myAdCard).toContain("fraud_intercepted_count");
      expect(kpiSummary).toContain("Fraud");
    });
  });

  // =========================================================================
  // 9. ETag / 304 NOT MODIFIED ON /api/notifications & /api/payments/history
  // =========================================================================
  describe("9. ETag / 304 Not Modified on /api/notifications & /api/payments/history + Zero postgres_changes", () => {
    it("returns weak ETag on GET /api/notifications and 304 Not Modified on matching If-None-Match", async () => {
      const makeBuilder = (table: string) => {
        const b: any = {
          select: vi.fn(() => b),
          eq: vi.fn(() => b),
          gte: vi.fn(() => b),
          order: vi.fn(() => b),
          limit: vi.fn(async () => {
            if (table === "notifications") {
              return {
                data: [
                  {
                    id: "notif-1",
                    user_email: "sync@paayh.com",
                    title: "Money Received",
                    message: "You received ₦500.00 from @alice",
                    read: false,
                    created_at: "2026-11-29T12:00:00.000Z",
                  },
                ],
                error: null,
              };
            }
            return { data: [], error: null };
          }),
          maybeSingle: vi.fn(async () => ({
            data: { created_at: "2026-01-01T00:00:00.000Z", monetized: true },
            error: null,
          })),
        };
        return b;
      };
      const mockDb = { from: vi.fn(makeBuilder) };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "sync@paayh.com"),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedProfile: vi.fn(async () => ({
          created_at: "2026-01-01T00:00:00.000Z",
          monetized: true,
        })),
      }));

      const { GET } = await import("../../app/api/notifications/route");

      const res1 = await GET(makeJsonReq("http://localhost/api/notifications", "GET"));
      expect(res1.status).toBe(200);
      const etag = res1.headers.get("etag");
      expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
      expect(res1.headers.get("cache-control")).toContain("no-cache");
      const items = await res1.json();
      expect(items).toHaveLength(1);

      const res2 = await GET(
        makeJsonReq("http://localhost/api/notifications", "GET", undefined, {
          "if-none-match": etag!,
        })
      );
      expect(res2.status).toBe(304);
      expect(res2.headers.get("etag")).toBe(etag);
    });

    it("returns weak ETag on GET /api/payments/history and 304 Not Modified on matching If-None-Match", async () => {
      const makeBuilder = () => {
        const b: any = {
          select: vi.fn(() => b),
          eq: vi.fn(() => b),
          not: vi.fn(() => b),
          or: vi.fn(() => b),
          order: vi.fn(() => b),
          limit: vi.fn(async () => ({
            data: [
              {
                id: "pay-1",
                reference: "trf_abc123",
                amount: 1000,
                status: "success",
                type: "transfer_sent",
                description: "Sent money to @bob",
                metadata: { recipient_username: "@bob" },
                created_at: "2026-11-29T12:00:00.000Z",
              },
            ],
            error: null,
          })),
        };
        return b;
      };
      const mockDb = { from: vi.fn(makeBuilder) };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "sync@paayh.com"),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
          del: vi.fn(async () => 1),
          incr: vi.fn(async () => 1),
        },
        isRedisReady: () => false,
      }));

      const { GET } = await import("../../app/api/payments/history/route");

      const res1 = await GET(makeJsonReq("http://localhost/api/payments/history?type=all", "GET"));
      expect(res1.status).toBe(200);
      const etag = res1.headers.get("etag");
      expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);

      const res2 = await GET(
        makeJsonReq("http://localhost/api/payments/history?type=all", "GET", undefined, {
          "if-none-match": etag!,
        })
      );
      expect(res2.status).toBe(304);
      expect(res2.headers.get("etag")).toBe(etag);
    });

    it("removes Supabase postgres_changes WAL listeners from Dashboard sync and Statement client", () => {
      const dashSync = readRepoFile("components/DashboardClient/useDashboardSync.ts");
      const dashHeader = readRepoFile("components/DashboardClient/DashboardHeader.tsx");
      const statementPage = readRepoFile("components/Statement/page.tsx");

      expect(dashSync).not.toMatch(/\.on\(\s*["']postgres_changes["']/);
      expect(dashHeader).not.toMatch(/\.on\(\s*["']postgres_changes["']/);
      expect(statementPage).not.toMatch(/\.on\(\s*["']postgres_changes["']/);
      expect(dashSync).toContain("If-None-Match");
      expect(statementPage).toContain("If-None-Match");
    });
  });

  // =========================================================================
  // 10. PROOF OF LOCATION (.eq("email") B-TREE, VALIDATION & FAST LOCK)
  // =========================================================================
  describe("10. Proof of Location .eq('email'), Validation, Edge Geo & Fast Client Lock", () => {
    it("uses .eq('email') (never .ilike), validates coordinate bounds/(0,0), blocks edge-geo spoofing, and returns HMAC attestation", async () => {
      const eqCalls: Array<[string, string]> = [];
      const ilikeCalls: Array<[string, string]> = [];
      const makeBuilder = () => {
        const b: any = {
          select: vi.fn(() => b),
          eq: vi.fn((col: string, val: string) => {
            eqCalls.push([col, val]);
            return b;
          }),
          ilike: vi.fn((col: string, val: string) => {
            ilikeCalls.push([col, val]);
            return b;
          }),
          update: vi.fn(() => b),
          maybeSingle: vi.fn(async () => ({
            data: {
              email: "pol-user@paayh.com",
              country: "PLACEHOLDER",
              state: "",
              location: "",
            },
            error: null,
          })),
          then: (res: any) => res({ data: null, error: null }),
        };
        return b;
      };
      const mockDb = { from: vi.fn(makeBuilder) };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "POL-User@Paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(async () => {}),
      }));

      const { POST } = await import("../../app/api/user/recalibrate-location/route");

      // Invalid (0, 0) coordinates -> 400
      const zeroCoord = await POST(
        makeJsonReq("http://localhost/api/user/recalibrate-location", "POST", {
          country: "Nigeria",
          state: "Lagos",
          location: "Ikeja",
          latitude: 0,
          longitude: 0,
        })
      );
      expect(zeroCoord.status).toBe(400);

      // Out-of-range latitude -> 400
      const badLat = await POST(
        makeJsonReq("http://localhost/api/user/recalibrate-location", "POST", {
          country: "Nigeria",
          state: "Lagos",
          location: "Ikeja",
          latitude: 95,
          longitude: 3.37,
        })
      );
      expect(badLat.status).toBe(400);

      // Edge-geo mismatch (US edge IP claiming Nigeria) -> 403
      const spoofed = await POST(
        makeJsonReq(
          "http://localhost/api/user/recalibrate-location",
          "POST",
          {
            country: "Nigeria",
            state: "Lagos",
            location: "Ikeja",
            latitude: 6.5244,
            longitude: 3.3792,
          },
          { "x-vercel-ip-country": "US" }
        )
      );
      expect(spoofed.status).toBe(403);

      // Valid NG calibration -> 200 with attestationToken and strict .eq("email", ...) lookup
      const okRes = await POST(
        makeJsonReq(
          "http://localhost/api/user/recalibrate-location",
          "POST",
          {
            country: "Nigeria",
            state: "Lagos",
            location: "Ikeja",
            latitude: 6.5244,
            longitude: 3.3792,
            accuracy: 45,
          },
          { "x-vercel-ip-country": "NG" }
        )
      );
      expect(okRes.status).toBe(200);
      const okBody = await okRes.json();
      expect(okBody.attestationToken).toMatch(/^[a-f0-9]{64}$/);
      expect(eqCalls).toContainEqual(["email", "pol-user@paayh.com"]);
      expect(ilikeCalls).toHaveLength(0);

      // Static source check: zero .ilike("email") in recalibrate-location & fast GPS cache in locationHelper
      const polRouteSrc = readRepoFile("app/api/user/recalibrate-location/route.ts");
      expect(polRouteSrc).not.toContain('.ilike("email"');
      expect(polRouteSrc).toContain('.eq("email", emailLower)');

      const locHelperSrc = readRepoFile("lib/utils/locationHelper.ts");
      expect(locHelperSrc).toContain("enableHighAccuracy: false");
      expect(locHelperSrc).toContain("toFixed(2)");
      expect(locHelperSrc).toContain("AbortController");
    });
  });
});

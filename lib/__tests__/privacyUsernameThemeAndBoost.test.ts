import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import {
  isEmailLikeString,
  resolvePublisherDisplayName,
  resolvePublisherHandle,
} from "../utils/profileDisplay";
import {
  getOpaquePublisherKey,
  sanitizePublicFeedItems,
  sanitizePublicPublisherProfile,
} from "../feed/publisherProfiles";
import { computeAdBoostQuote, computeHighlightBoostQuote } from "../ads/boostQuote";
import { profileSetupStep1Schema } from "../validationSchemas";

describe("Feed Privacy (First Name Only + Zero Public Email Exposure)", () => {
  it("shows business_name when set, otherwise ONLY firstName (never lastName or email)", () => {
    expect(
      resolvePublisherDisplayName({
        profile: {
          business_name: "Acme Studio",
          firstName: "Ada",
          lastName: "Okafor",
          username: "ada_studio",
        },
      })
    ).toBe("Acme Studio");

    // No brand name -> firstName ONLY (no lastName!)
    expect(
      resolvePublisherDisplayName({
        profile: {
          business_name: "",
          firstName: "Ada",
          lastName: "Okafor",
          username: "ada_ok",
        },
      })
    ).toBe("Ada");

    // Never leaks email even if passed in business_name / username / fallback
    expect(
      resolvePublisherDisplayName({
        profile: {
          business_name: "secret@example.com",
          firstName: "",
          lastName: "Okafor",
          username: "ada@example.com",
        },
        email: "ada@example.com",
      })
    ).toBe("Advertiser");

    expect(
      resolvePublisherHandle(null, { username: "ada@example.com" }, "ada@example.com")
    ).toBe("");

    expect(
      resolvePublisherHandle(null, { username: "ada_creator" }, "ada@example.com")
    ).toBe("@ada_creator");

    expect(isEmailLikeString("user@domain.com")).toBe(true);
    expect(isEmailLikeString("not-an-email")).toBe(false);
  });

  it("sanitizePublicFeedItems strips all raw emails, lastName, and mutual_targets while preserving opaque publisher_key & flags", () => {
    const rawAds: Array<Record<string, any>> = [
      {
        id: "ad-1",
        user_email: "Ada@Example.com",
        email: "Ada@Example.com",
        ad_content: "Hello feed",
        mutual_targets: ["viewer@paayh.com"],
      },
      {
        id: "ad-2",
        user_email: "viewer@paayh.com",
        ad_content: "My own ad",
      },
    ];
    const profiles = {
      "ada@example.com": {
        email: "ada@example.com",
        firstName: "Ada",
        lastName: "Okafor",
        username: "ada@example.com",
        business_name: "",
        monetized: true,
      },
      "viewer@paayh.com": {
        email: "viewer@paayh.com",
        firstName: "Chidi",
        lastName: "Eze",
        username: "chidi_v",
        business_name: "Chidi Co",
      },
    };

    const { items, profiles: safeProfiles } = sanitizePublicFeedItems(rawAds, profiles, {
      viewerEmail: "viewer@paayh.com",
      viewerMutuals: ["ada@example.com"],
    });

    const adaKey = getOpaquePublisherKey("ada@example.com");
    const viewerKey = getOpaquePublisherKey("viewer@paayh.com");
    expect(adaKey).toMatch(/^pub_[a-f0-9]{16}$/);

    // No raw email or mutual_targets anywhere in serialized response
    const serialized = JSON.stringify({ items, safeProfiles });
    expect(serialized).not.toContain("ada@example.com");
    expect(serialized).not.toContain("Ada@Example.com");
    expect(serialized).not.toContain("viewer@paayh.com");
    expect(serialized).not.toContain("Okafor");
    expect(serialized).not.toContain("Eze");

    expect(items[0].publisher_key).toBe(adaKey);
    expect(items[0].is_own_ad).toBe(false);
    expect(items[0].is_mutual).toBe(true);
    expect(items[0].is_mutual_target).toBe(true);
    expect(items[0].user_email).toBeUndefined();
    expect(items[0].mutual_targets).toBeUndefined();

    expect(items[1].publisher_key).toBe(viewerKey);
    expect(items[1].is_own_ad).toBe(true);

    expect(safeProfiles[adaKey]).toMatchObject({
      publisher_key: adaKey,
      firstName: "Ada",
      monetized: true,
    });
    expect(safeProfiles[adaKey].email).toBeUndefined();
    expect(safeProfiles[adaKey].lastName).toBeUndefined();
    expect(safeProfiles[adaKey].username).toBeUndefined();

    const directSanitized = sanitizePublicPublisherProfile(profiles["ada@example.com"], adaKey);
    expect(directSanitized.email).toBeUndefined();
    expect(directSanitized.lastName).toBeUndefined();
  });
});

describe("Username Validation & Removal of Email-Username Error", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("profileSetupStep1Schema enforces standard characters without explicit email-username error text", () => {
    const baseFields = {
      dob: "1998-05-10",
      phone: "+2348012345678",
      gender: "female",
      employment: "Employed",
      country: "Nigeria",
      state: "Lagos",
      location: "Ikeja",
    };

    const emailRes = profileSetupStep1Schema.safeParse({
      ...baseFields,
      username: "ada@example.com",
    });
    expect(emailRes.success).toBe(false);
    if (!emailRes.success) {
      expect(emailRes.error.issues[0]?.message || "").not.toMatch(/email/i);
    }

    const okRes = profileSetupStep1Schema.safeParse({
      ...baseFields,
      username: "ada_ok_99",
    });
    expect(okRes.success).toBe(true);
  });

  it("GET /api/profile/check-username does not emit the removed email-username error", async () => {
    const { GET } = await import("../../app/api/profile/check-username/route");
    const res = await GET(
      new NextRequest("https://paayh.com/api/profile/check-username?username=ada@example.com")
    );
    const json = await res.json();
    expect(res.status).toBe(400);
    expect(json.available).toBe(false);
    expect(String(json.message || "")).not.toMatch(/email addresses? cannot be used/i);
  });

  it("Edge profileUpdate.ts, Web /api/update, Setup, and Update UI have removed email-username error checks", () => {
    const webUpdateSrc = fs.readFileSync(
      path.join(process.cwd(), "app/api/update/route.ts"),
      "utf8"
    );
    const edgeUpdateSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/user-action/profileUpdate.ts"),
      "utf8"
    );
    const setupSrc = fs.readFileSync(
      path.join(process.cwd(), "app/user/profile-setup/page.tsx"),
      "utf8"
    );
    const updateUiSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Update/page.tsx"),
      "utf8"
    );
    expect(webUpdateSrc).not.toMatch(/email addresses? cannot be used/i);
    expect(edgeUpdateSrc).not.toMatch(/email addresses? cannot be used/i);
    expect(setupSrc).not.toMatch(/email addresses? cannot be used/i);
    expect(updateUiSrc).not.toMatch(/email addresses? cannot be used/i);
  });
});

describe("Boost Calculations Accuracy (NGN, USD, Combined Upgrades & Completed Ads)", () => {
  it("computes exact additive cost for extra attentions + priority bid upgrade on remaining attentions", () => {
    // 500 total, 100 delivered -> 400 remaining @ ₦25/attention
    // Boost: +100 attentions AND raise bid to ₦35/attention
    // Extra attentions: 100 * 35 = ₦3,500
    // Bid upgrade on remaining: (35 - 25) * 400 = ₦4,000
    // Total: ₦7,500
    const quote = computeAdBoostQuote({
      adType: "individual",
      pricingCountry: "Nigeria",
      currentImpressions: 500,
      deliveredImpressions: 100,
      currentCostPerImpressionNgn: 25,
      additionalImpressions: 100,
      requestedBidLocal: 35,
    });
    expect(quote.currentCostNgn).toBe(25);
    expect(quote.effectiveCostNgn).toBe(35);
    expect(quote.remainingImpressions).toBe(400);
    expect(quote.extraImpressionsCostNgn).toBe(3500);
    expect(quote.bidUpgradeCostNgn).toBe(4000);
    expect(quote.totalCostNgn).toBe(7500);
  });

  it("does NOT charge a phantom impression on completed ads when upgrading bid", () => {
    const quote = computeAdBoostQuote({
      adType: "individual",
      pricingCountry: "Nigeria",
      currentImpressions: 200,
      deliveredImpressions: 200,
      currentCostPerImpressionNgn: 25,
      additionalImpressions: 500,
      requestedBidLocal: 35,
    });
    expect(quote.remainingImpressions).toBe(0);
    expect(quote.bidUpgradeCostNgn).toBe(0);
    expect(quote.extraImpressionsCostNgn).toBe(17500);
    expect(quote.totalCostNgn).toBe(17500);
  });

  it("handles USD global advertisers cleanly without 1,500x unit mismatch", () => {
    // Global business floor: $0.12 = ₦180; user upgrades to $0.20 = ₦300
    // 100 remaining + 100 added:
    // Extra: 100 * 300 = ₦30,000 ($20.00)
    // Upgrade: (300 - 180) * 100 = ₦12,000 ($8.00)
    // Total: ₦42,000 ($28.00)
    const quote = computeAdBoostQuote({
      adType: "business",
      pricingCountry: "United States",
      currentImpressions: 100,
      deliveredImpressions: 0,
      currentCostPerImpressionNgn: 180,
      additionalImpressions: 100,
      requestedBidLocal: 0.2,
    });
    expect(quote.isUsd).toBe(true);
    expect(quote.currentCostLocal).toBeCloseTo(0.12, 4);
    expect(quote.effectiveCostNgn).toBe(300);
    expect(quote.extraImpressionsCostNgn).toBe(30000);
    expect(quote.bidUpgradeCostNgn).toBe(12000);
    expect(quote.totalCostNgn).toBe(42000);
  });

  it("enforces full standard product_sales floor rate (48 NGN) on boost without subscriber subsidy", () => {
    const quote = computeAdBoostQuote({
      adType: "product_sales",
      pricingCountry: "Nigeria",
      currentImpressions: 100,
      deliveredImpressions: 0,
      currentCostPerImpressionNgn: 48,
      additionalImpressions: 100,
      requestedBidLocal: 33.6,
    });
    expect(quote.adFloorNgn).toBe(48);
    expect(quote.currentCostNgn).toBe(48);
    expect(quote.totalCostNgn).toBe(4800);
  });

  it("computes exact Highlight boost totals in both NGN and USD", () => {
    // Global highlight: floor $3.00/day = ₦4,500/day, existing 3d, +2d, upgrade to $5.00/day = ₦7,500/day
    // Extension: 2 * 7500 = 15000 ($10)
    // Bid upgrade: (7500 - 4500) * 3 = 9000 ($6)
    // Total: 24000 ($16)
    const usdQuote = computeHighlightBoostQuote({
      pricingCountry: "United Kingdom",
      campaignDays: 3,
      isBidded: false,
      additionalDays: 2,
      requestedDailyBidLocal: 5,
    });
    expect(usdQuote.highlightFloorNgn).toBe(4500);
    expect(usdQuote.extensionCostNgn).toBe(15000);
    expect(usdQuote.bidUpgradeCostNgn).toBe(9000);
    expect(usdQuote.totalCostNgn).toBe(24000);

    // Nigeria highlight: floor ₦1,000/day, existing 5d, +4d, no bid change
    const ngnQuote = computeHighlightBoostQuote({
      pricingCountry: "Nigeria",
      campaignDays: 5,
      isBidded: false,
      additionalDays: 4,
      requestedDailyBidLocal: 1000,
    });
    expect(ngnQuote.totalCostNgn).toBe(4000);
  });

  it("Web boost modals enforce Wallet PIN on ₦0 targeting updates and CSS supports both dark & white themes", () => {
    const adBoostModalSrc = fs.readFileSync(
      path.join(process.cwd(), "components/MyAds/CampaignBoosterModal.tsx"),
      "utf8"
    );
    const hlBoostModalSrc = fs.readFileSync(
      path.join(process.cwd(), "components/MyNews/HighlightBoosterModal.tsx"),
      "utf8"
    );
    const myAdsCss = fs.readFileSync(
      path.join(process.cwd(), "components/MyAds/page.module.css"),
      "utf8"
    );
    const customSelectCss = fs.readFileSync(
      path.join(process.cwd(), "components/ui/CustomSelect.module.css"),
      "utf8"
    );

    expect(adBoostModalSrc).toMatch(/totalCostNgn === 0 \|\| boosterPaymentMethod === "wallet"/);
    expect(hlBoostModalSrc).toMatch(/totalCost === 0 \|\| boosterPaymentMethod === "wallet"/);
    expect(myAdsCss).toContain("[data-theme='white'] .modalContent");
    expect(myAdsCss).toContain("[data-theme='dark'] .boosterGenderBtnActive");
    expect(myAdsCss).toContain("[data-theme='white'] .boosterCostCard");
    expect(customSelectCss).toContain('[data-theme="white"]');
    expect(customSelectCss).toContain('[data-theme="dark"]');
  });
});

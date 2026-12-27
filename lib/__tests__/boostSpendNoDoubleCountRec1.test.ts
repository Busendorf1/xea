import fs from "fs";
import path from "path";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { computeAdSpendMetrics } from "../ads/campaignAnalytics";

function readFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

describe("Recommendation #1 (P0 #1): Eliminate boost spend double-counting", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("lib/ads/boostHelpers.ts never mutates total_cost on ad or highlight boosts and accumulates boosted_amount", async () => {
    const { computeBoostPricingAndPayload } = await import("../ads/boostHelpers");

    // Ad initial: 1000 imps @ ₦25 = ₦25,000 base
    const adBoost1 = await computeBoostPricingAndPayload({
      ad: {
        id: "ad-1",
        ad_type: "individual",
        impressions: 1000,
        impression_count: 200,
        cost_per_impression: 25,
        total_cost: 25000,
        boosted_amount: 0,
      },
      isHighlight: false,
      userCountry: "Nigeria",
      addImpressionsNum: 200,
      addDaysNum: 1,
    });
    expect(adBoost1.error).toBeUndefined();
    expect(adBoost1.totalCost).toBe(5000);
    expect(adBoost1.updatePayload?.total_cost).toBeUndefined();
    expect(adBoost1.updatePayload?.is_boosted).toBe(true);
    expect(adBoost1.updatePayload?.boosted_amount).toBe(5000);
    expect(typeof adBoost1.updatePayload?.boosted_at).toBe("string");

    // Second boost on same ad: total_cost stays 25000, boosted_amount accumulates to 10000
    const adBoost2 = await computeBoostPricingAndPayload({
      ad: {
        id: "ad-1",
        ad_type: "individual",
        impressions: 1200,
        impression_count: 200,
        cost_per_impression: 25,
        total_cost: 25000,
        boosted_amount: 5000,
      },
      isHighlight: false,
      userCountry: "Nigeria",
      addImpressionsNum: 200,
      addDaysNum: 0,
    });
    expect(adBoost2.error).toBeUndefined();
    expect(adBoost2.totalCost).toBe(5000);
    expect(adBoost2.updatePayload?.total_cost).toBeUndefined();
    expect(adBoost2.updatePayload?.boosted_amount).toBe(10000);

    // Canonical total_spend = 25000 + 10000 = 35000 (NOT 45000!)
    const adMetrics = computeAdSpendMetrics({
      total_cost: 25000,
      boosted_amount: adBoost2.updatePayload?.boosted_amount,
      impression_count: 500,
      clicks_website: 10,
    });
    expect(adMetrics.total_spend).toBe(35000);
    expect(adMetrics.effective_cpc).toBe(3500);

    // Highlight initial: 3 days @ ₦1,000 = ₦3,000 base
    const hlBoost1 = await computeBoostPricingAndPayload({
      ad: {
        id: "hl-1",
        campaign_days: 3,
        bid_price: 1000,
        total_cost: 3000,
        boosted_amount: 0,
        created_at: new Date().toISOString(),
      },
      isHighlight: true,
      userCountry: "Nigeria",
      addImpressionsNum: 0,
      addDaysNum: 2,
    });
    expect(hlBoost1.error).toBeUndefined();
    expect(hlBoost1.totalCost).toBe(2000);
    expect(hlBoost1.updatePayload?.total_cost).toBeUndefined();
    expect(hlBoost1.updatePayload?.is_boosted).toBe(true);
    expect(hlBoost1.updatePayload?.boosted_amount).toBe(2000);

    const hlMetrics = computeAdSpendMetrics({
      total_cost: 3000,
      boosted_amount: hlBoost1.updatePayload?.boosted_amount,
      impression_count: 100,
      clicks_website: 5,
    });
    expect(hlMetrics.total_spend).toBe(5000);

    // Admin boosts always zero out total_cost & boosted_amount
    const adminAdBoost = await computeBoostPricingAndPayload({
      ad: {
        id: "ad-admin",
        ad_type: "individual",
        impressions: 1000,
        cost_per_impression: 25,
        total_cost: 0,
        boosted_amount: 0,
      },
      isHighlight: false,
      userCountry: "Nigeria",
      isAdmin: true,
      addImpressionsNum: 500,
      addDaysNum: 1,
    });
    expect(adminAdBoost.updatePayload?.total_cost).toBe(0);
    expect(adminAdBoost.updatePayload?.boosted_amount).toBe(0);
  });

  it("applyHighlightBoostUpdate leaves total_cost untouched and increments only boosted_amount", async () => {
    const updatedRows: Array<{ table: string; payload: Record<string, any> }> = [];
    const mockDb = {
      from: vi.fn((table: string) => {
        const chain: any = {
          update: vi.fn((payload: Record<string, any>) => {
            updatedRows.push({ table, payload });
            return chain;
          }),
          eq: vi.fn(() => chain),
          then: (resolve: any) => resolve({ error: null }),
        };
        return chain;
      }),
    };
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateAllHighlights: vi.fn(async () => {}),
    }));

    const { applyHighlightBoostUpdate } = await import("../payment/processPaymentHighlights");
    await applyHighlightBoostUpdate({
      ad_id: "hl-card-1",
      user_email: "adv@paayh.com",
      hl: {
        id: "hl-card-1",
        total_cost: 3000,
        boosted_amount: 1000,
        campaign_days: 3,
        bid_price: 1000,
        created_at: new Date().toISOString(),
      },
      nextRetargetCap: 1,
      hlFloorNgn: 1000,
      effectiveRate: 1000,
      additional_days: 2,
      hlBoostPaid: 2000,
      country: "Nigeria",
      state: undefined,
      province: undefined,
      interest: undefined,
    });

    expect(updatedRows.length).toBeGreaterThanOrEqual(2);
    for (const row of updatedRows) {
      expect(row.payload.total_cost).toBeUndefined();
      expect(row.payload.boosted_amount).toBe(3000);
      expect(row.payload.is_boosted).toBe(true);
    }

    // Admin highlight card boost zeros total_cost & boosted_amount
    updatedRows.length = 0;
    await applyHighlightBoostUpdate({
      ad_id: "hl-admin-1",
      user_email: "admin@paayh.com",
      hl: {
        id: "hl-admin-1",
        is_admin_post: true,
        total_cost: 0,
        boosted_amount: 0,
        campaign_days: 3,
        bid_price: 0,
        created_at: new Date().toISOString(),
      },
      nextRetargetCap: 1,
      hlFloorNgn: 1000,
      effectiveRate: 0,
      additional_days: 2,
      hlBoostPaid: 0,
      country: "Nigeria",
      state: undefined,
      province: undefined,
      interest: undefined,
    });
    for (const row of updatedRows) {
      expect(row.payload.total_cost).toBe(0);
      expect(row.payload.boosted_amount).toBe(0);
    }

    // Zero-amount non-admin highlight update does not falsely mark is_boosted=true or bump boosted_amount
    updatedRows.length = 0;
    await applyHighlightBoostUpdate({
      ad_id: "hl-zero-1",
      user_email: "adv@paayh.com",
      hl: {
        id: "hl-zero-1",
        is_admin_post: false,
        total_cost: 3000,
        boosted_amount: 0,
        campaign_days: 3,
        bid_price: 1000,
        created_at: new Date().toISOString(),
      },
      nextRetargetCap: 1,
      hlFloorNgn: 1000,
      effectiveRate: 1000,
      additional_days: 0,
      hlBoostPaid: 0,
      country: "Nigeria",
      state: undefined,
      province: undefined,
      interest: undefined,
    });
    for (const row of updatedRows) {
      expect(row.payload.total_cost).toBeUndefined();
      expect(row.payload.boosted_amount).toBeUndefined();
      expect(row.payload.is_boosted).toBeUndefined();
    }
  });

  it("Edge writers and payment activators never add boost spend into total_cost", () => {
    const manageBoostPlan = readFile("supabase/functions/campaigns-action/manageBoostPlan.ts");
    expect(manageBoostPlan).not.toContain("Number(item.total_cost || 0) + totalCost");
    expect(manageBoostPlan).toContain("Number(item.boosted_amount || 0) + totalCost");

    const processPayment = readFile("lib/payment/processPayment.ts");
    expect(processPayment).not.toContain("Number(ad.total_cost || 0) + boostPaidAmount");
    expect(processPayment).toContain("Number(ad.boosted_amount || 0) + boostPaidAmount");
    expect(processPayment).toContain("Number(hl.total_cost || 0) + Number(hl.boosted_amount || 0) + hlBoostPaidNgn");

    const activator = readFile("supabase/functions/_shared/paymentResourceActivator.ts");
    expect(activator).not.toContain("Number(ad.total_cost || 0) + amountPaid");
    expect(activator).not.toContain("Number(hl.total_cost || 0) + amountPaid");
    expect(activator).toContain("Number(ad.boosted_amount || 0) + amountPaid");
    expect(activator).toContain("Number(hl.boosted_amount || 0) + amountPaid");
    expect(activator).toContain(
      "Number(hl.total_cost || 0) + Number(hl.boosted_amount || 0) + Math.max(0, amountPaid)"
    );
  });

  it("API payment overlay merges via Math.max (never double-adding), and preserves DB boosted_amount", () => {
    const webCampaignsRoute = readFile("app/api/campaigns/route.ts");
    expect(webCampaignsRoute).toContain("Math.max(existingBoosted, boostInfo?.boosted_amount || 0)");
    expect(webCampaignsRoute).toContain("item.is_admin_post");

    const edgeListRoute = readFile("supabase/functions/campaigns-action/manageBoostAndList.ts");
    expect(edgeListRoute).toContain("Math.max(");
    expect(edgeListRoute).toContain("boost?.boosted_amount || 0");
    expect(edgeListRoute).toContain("item.is_admin_post");
  });

  it("Archival paths preserve boosted_amount and SQL migration updates budget guards & uses idempotent backfill ledger", () => {
    const tokenAndArchive = readFile("supabase/functions/earn-payout/tokenAndArchive.ts");
    expect(tokenAndArchive).toContain("boosted_amount: Number(liveRow.boosted_amount || 0)");

    const engagementManage = readFile("supabase/functions/campaigns-action/engagementManage.ts");
    expect(engagementManage).toContain("boosted_amount: Number(activeAd.boosted_amount || 0)");

    const campaignReport = readFile("lib/ads/campaignReport.ts");
    expect(campaignReport).toContain("boosted_amount:");

    const insightsTab = readFile("components/AdminDashboardClient/AdminCampaignInsightsTab.tsx");
    expect(insightsTab).toContain("getAdTotalSpend(row)");
    expect(insightsTab).not.toContain("Number(row.total_cost || 0)");

    const migration = readFile("supabase/migrations/20261224000000_fix_boost_spend_double_counting_rec1.sql");
    expect(migration).toContain("guard_newsactive_bid_paid_budget");
    expect(migration).toContain("guard_addsactive_cpi_paid_budget");
    expect(migration).toContain("COALESCE(NEW.total_cost, 0)");
    expect(migration).toContain("COALESCE(NEW.boosted_amount, 0)");
    expect(migration).toContain("_migration_rec1_boost_backfill");
    expect(migration).toContain("PRIMARY KEY (table_name, row_id)");
    expect(migration).toContain("archive_completed_ad");
  });

  it("MyHighlightCard reads canonical total_spend / total_cost + boosted_amount", () => {
    const src = readFile("components/MyNews/MyHighlightCard.tsx");
    expect(src).toContain("explicitTotalSpend");
    expect(src).toContain("hasStoredBase ? rawBaseCost : 0");
    expect(src).toContain("Math.max(0, boostedAmount)");
  });

  it("Active-edit, details, and composer paths use total_cost + boosted_amount (no phantom budget increase or double-count)", () => {
    const submitRoute = readFile("app/api/campaigns/submit/route.ts");
    expect(submitRoute).toContain("total_cost, boosted_amount, is_boosted, boosted_at, impressions, cost_per_impression, campaign_days");
    expect(submitRoute).toContain("const activeFundedTotal =");
    expect(submitRoute).toContain("Math.max(0, Number(activeAd.boosted_amount || 0) || 0)");
    expect(submitRoute).toContain("isDeliveringActive && !isBudgetIncreased && activeAdForPreserve");

    const adminAdActions = readFile("lib/admin/adminCampaignAdActions.ts");
    expect(adminAdActions).toContain("const activeTotalSpend =");
    expect(adminAdActions).toContain("const pendingTotalSpend =");
    expect(adminAdActions).toContain("Number(activeAd?.boosted_amount || 0)");
    expect(adminAdActions).toContain("Number(pendingAd.boosted_amount || 0)");

    const adDetails = readFile("app/api/campaigns/details/route.ts");
    expect(adDetails).toContain("overlaidAd.is_admin_post");
    expect(adDetails).toContain("overlaidAd.boosted_amount");

    const hlDetails = readFile("app/api/highlights/details/route.ts");
    expect(hlDetails).toContain("overlaidHighlight.is_admin_post");
    expect(hlDetails).toContain("overlaidHighlight as any).boosted_amount");
    expect(hlDetails).toContain("getCanonicalHighlightFloorRateNgn(");
    expect(hlDetails).toContain('isFeedHl ? "feed" : "status"');

    const newsComposer = readFile("components/News/useNewsComposer.ts");
    expect(newsComposer).toContain("hlBoostCost");
    expect(newsComposer).toContain("hl.is_admin_post");
    expect(newsComposer).toContain("hlBaseCost + hlBoostCost");

    const activator = readFile("supabase/functions/_shared/paymentResourceActivator.ts");
    expect(activator).toContain(": amountPaid > 0");

    const webCampaigns = readFile("app/api/campaigns/route.ts");
    expect(webCampaigns).toContain("const payAmt = Number(rawAmt);");
    expect(webCampaigns).toContain("if (!Number.isFinite(payAmt) || payAmt <= 0) continue;");
    expect(webCampaigns).toContain("{ is_boosted: false, boosted_amount: 0 }");

    const edgeList = readFile("supabase/functions/campaigns-action/manageBoostAndList.ts");
    expect(edgeList).toContain("const payAmt = Number(rawAmt);");
    expect(edgeList).toContain("if (!Number.isFinite(payAmt) || payAmt <= 0) continue;");
    expect(edgeList).toContain("{ is_boosted: false, boosted_amount: 0 }");

    const migration = readFile("supabase/migrations/20261224000000_fix_boost_spend_double_counting_rec1.sql");
    expect(migration).toContain("LOWER(COALESCE(metadata->>'is_highlight', 'false')) <> 'true'");
    expect(migration).toContain("target_boost");
    expect(migration).toContain("ELSE orig_boost");
    expect(migration).toContain("WHEN r.new_boosted_amount > 0 THEN TRUE");
    expect(migration).not.toContain("is_boosted = TRUE,");
  });

  it("GET /api/campaigns/details and GET /api/highlights/details return canonical total_cost + boosted_amount", async () => {
    const mockDb = {
      from: vi.fn((table: string) => ({
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            maybeSingle: vi.fn(async () => {
              if (table === "addsactive") {
                return {
                  data: {
                    id: "ad-boosted-1",
                    user_email: "adv@paayh.com",
                    total_cost: 25000,
                    boosted_amount: 12500,
                    impressions: 1500,
                    cost_per_impression: 25,
                    is_admin_post: false,
                  },
                  error: null,
                };
              }
              if (table === "newsactive") {
                return {
                  data: {
                    id: "hl-boosted-1",
                    user_email: "adv@paayh.com",
                    highlight_type: "feed",
                    campaign_days: 2,
                    bid_price: 25500,
                    is_bidded: true,
                    total_cost: 50000,
                    boosted_amount: 1000,
                    is_admin_post: false,
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            }),
          })),
        })),
      })),
    };
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com"),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
      overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
    }));

    const { GET: getAdDetails } = await import("../../app/api/campaigns/details/route");
    const adRes = await getAdDetails(new Request("http://localhost/api/campaigns/details?id=ad-boosted-1") as any);
    const adJson = await adRes.json();
    expect(adRes.status).toBe(200);
    expect(adJson.originalTotalCost).toBe(37500);

    const { GET: getHlDetails } = await import("../../app/api/highlights/details/route");
    const hlRes = await getHlDetails(new Request("http://localhost/api/highlights/details?id=hl-boosted-1") as any);
    const hlJson = await hlRes.json();
    expect(hlRes.status).toBe(200);
    expect(hlJson.originalTotalCost).toBe(51000);
  });

  it("Admin approve_ad does not flag boosted creative-only edit as unpaid budget increase", async () => {
    const updatedActive: Array<Record<string, any>> = [];
    const deletedAdds: string[] = [];
    const mockDb = {
      from: vi.fn((table: string) => ({
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            maybeSingle: vi.fn(async () => {
              if (table === "adds") {
                return {
                  data: {
                    id: "ad-edit-1",
                    user_email: "adv@paayh.com",
                    ad_content: "Updated copy",
                    total_cost: 37500, // legacy pending row with full boosted spend in total_cost
                    boosted_amount: 0,
                    impressions: 1500,
                    campaign_days: 3,
                    payment_status: "unpaid",
                    admin_statement: "Status: Pending review",
                  },
                  error: null,
                };
              }
              if (table === "addsactive") {
                return {
                  data: {
                    id: "ad-edit-1",
                    user_email: "adv@paayh.com",
                    ad_content: "Old copy",
                    total_cost: 25000,
                    boosted_amount: 12500,
                    impressions: 1500,
                    campaign_days: 3,
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            }),
          })),
        })),
        update: vi.fn((payload: Record<string, any>) => {
          updatedActive.push(payload);
          return {
            eq: vi.fn(() => ({
              select: vi.fn(() => ({
                maybeSingle: vi.fn(async () => ({ data: { id: "ad-edit-1", ...payload }, error: null })),
              })),
            })),
          };
        }),
        delete: vi.fn(() => ({
          eq: vi.fn(async (_col: string, val: string) => {
            if (table === "adds") deletedAdds.push(val);
            return { error: null };
          }),
        })),
        insert: vi.fn(async () => ({ error: null })),
      })),
    };
    vi.doMock("../utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));
    vi.doMock("../notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("../webhookDispatcher", () => ({
      dispatchNotificationWebhook: vi.fn(async () => {}),
      dispatchFeedDropWebhook: vi.fn(async () => {}),
    }));
    vi.doMock("../admin/adminCampaignShared", async () => {
      const actual = await vi.importActual<any>("../admin/adminCampaignShared");
      return {
        ...actual,
        invalidateAdminCampaignCache: vi.fn(async () => {}),
      };
    });
    vi.doMock("../admin/adminCampaignEditAndDirect", () => ({
      handleDirectPostAd: vi.fn(),
      handleSaveAdEdit: vi.fn(),
      syncActiveAdBiddedState: vi.fn(async () => {}),
    }));

    const { handleAdminAdCampaignAction } = await import("../admin/adminCampaignAdActions");
    const res = await handleAdminAdCampaignAction(
      "approve_ad",
      "admin@paayh.com",
      new Date().toISOString(),
      "ad-edit-1"
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.message).toContain("Active ad edit approved");
    expect(updatedActive.length).toBe(1);
    expect(updatedActive[0].ad_content).toBe("Updated copy");
    expect(updatedActive[0].total_cost).toBeUndefined();
    expect(updatedActive[0].boosted_amount).toBeUndefined();
    expect(deletedAdds).toEqual(["ad-edit-1"]);
  });
});

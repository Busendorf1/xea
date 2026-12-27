import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { normalizeStringArray } from "../targeting/tokensAndGeo";
import { evaluateAdTargeting } from "../targeting/matchEvaluator";

function makeJsonReq(url: string, body: Record<string, unknown>) {
  return new NextRequest(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("Targeting & Category Persistence + Matching Regression", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("normalizes Unicode non-breaking hyphens (U+2011) and semicolon-separated tokens", () => {
    const tokens = normalizeStringArray(["Career\u2011Driven", "Tech\u2011Savvy", "Ikeja; Lekki"]);
    expect(tokens).toEqual(["career-driven", "tech-savvy", "ikeja", "lekki"]);
  });

  it("matches psychographic targets with Unicode hyphen against ASCII-hyphen viewer profile", () => {
    const result = evaluateAdTargeting(
      {
        id: "ad-hyphen-1",
        user_email: "advertiser@example.com",
        country: "Nigeria",
        state: "Lagos",
        lifestyle: ["Career\u2011Driven", "Tech\u2011Savvy"],
        targeting_all: false,
        impressions: 1000,
        impression_count: 10,
      },
      {
        email: "viewer@example.com",
        country: "Nigeria",
        state: "Lagos",
        lifestyle: ["Career-Driven"],
      }
    );
    expect(result.matches).toBe(true);
    expect(result.matchedDimensions).toContain("lifestyle");
  });

  it("enforces ad.country when ad.province has semicolon-separated cities without country suffixes", () => {
    const ghanaViewer = evaluateAdTargeting(
      {
        id: "ad-multiloc-1",
        user_email: "advertiser@example.com",
        country: "Nigeria",
        province: "Ikeja; Lekki",
        targeting_all: false,
        impressions: 1000,
        impression_count: 0,
      },
      {
        email: "viewer@ghana.com",
        country: "Ghana",
        state: "Greater Accra",
        location: "Ikeja",
      }
    );
    expect(ghanaViewer.matches).toBe(false);
    expect(ghanaViewer.reason).toBe("country_mismatch");

    const lagosViewer = evaluateAdTargeting(
      {
        id: "ad-multiloc-1",
        user_email: "advertiser@example.com",
        country: "Nigeria",
        province: "Ikeja; Lekki",
        targeting_all: false,
        impressions: 1000,
        impression_count: 0,
      },
      {
        email: "viewer@ng.com",
        country: "Nigeria",
        state: "Lagos",
        location: "Lekki",
      }
    );
    expect(lagosViewer.matches).toBe(true);
  });

  it("POST /api/campaigns/submit persists snake_case category, targeting arrays, and targetLocations -> province", async () => {
    const upsertedRows: Record<string, any>[] = [];

    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === "users") {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: { ad_account_status: "active", country: "Nigeria" } }),
              }),
            }),
          };
        }
        if (table === "adds") {
          return {
            select: () => ({
              eq: () => ({
                is: async () => ({ data: [], error: null }),
              }),
            }),
            upsert: vi.fn(async (row: Record<string, any>) => {
              upsertedRows.push(row);
              return { error: null };
            }),
          };
        }
        return {
          insert: vi.fn(async () => ({ error: null })),
        };
      }),
    };

    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockSupabase }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "adv@example.com"),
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
    vi.doMock("@/lib/ads/capacityEstimator", () => ({
      assessAdDeliveryCapacity: vi.fn(async () => ({ telemetryAvailable: true, allowed: true })),
      toPublicAdCapacityResponse: vi.fn(() => ({})),
    }));
    vi.doMock("@/lib/ads/pricingEnforcement", () => ({
      validateAndComputeAdPricing: vi.fn(async (_db: unknown, args: any) => ({
        ok: true,
        adCategory: String(args.adType || "business"),
        impressionsCount: Number(args.impressions || 100),
        canonicalRateNgn: 33,
        canonicalTotalCostNgn: 3300,
        isBidded: false,
        isAdminFreePost: false,
      })),
    }));

    const { POST } = await import("../../app/api/campaigns/submit/route");
    const res = await POST(
      makeJsonReq("http://localhost:3000/api/campaigns/submit", {
        adData: {
          ad_type: "product_sales",
          industry: ["Technology", "Finance"],
          interest: ["Tech", "Business"],
          lifestyle: ["Career\u2011Driven"],
          behavior: ["Early Adopter"],
          personality: ["Innovative"],
          age_range: [21, 45],
          targeting_all: false,
          impressions: 100,
          campaign_days: 5,
          user_frequency_cap: 2,
          country: "Nigeria",
          state: "Lagos",
          targetLocations: ["Ikeja, Lagos, Nigeria", "Lekki, Lagos, Nigeria"],
          gender: "female",
          employment_status: ["Employed", "Self-Employed"],
          ad_media_type: "text",
          ad_content: "New product launch!",
        },
      })
    );

    expect(res.status).toBe(200);
    expect(upsertedRows.length).toBe(1);
    const saved = upsertedRows[0];
    expect(saved.ad_type).toBe("product_sales");
    expect(saved.industry).toEqual(["Technology", "Finance"]);
    expect(saved.interest).toEqual(["Tech", "Business"]);
    expect(saved.lifestyle).toEqual(["Career\u2011Driven"]);
    expect(saved.behavior).toEqual(["Early Adopter"]);
    expect(saved.personality).toEqual(["Innovative"]);
    expect(saved.age_range).toEqual([21, 45]);
    expect(saved.targeting_all).toBe(false);
    expect(saved.country).toBe("Nigeria");
    expect(saved.state).toBe("Lagos");
    expect(saved.province).toBe("Ikeja, Lagos, Nigeria; Lekki, Lagos, Nigeria");
    expect(saved.gender).toBe("female");
    expect(saved.employment_status).toBe("Employed, Self-Employed");
  });

  it("POST /api/highlights/submit persists interest category and geo targeting (including targetLocations -> province)", async () => {
    const insertedRows: Record<string, any>[] = [];

    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === "users") {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: { ad_account_status: "active" } }),
              }),
            }),
          };
        }
        if (table === "news") {
          const selectChain: any = {
            eq: () => selectChain,
            limit: async () => ({ data: [], error: null }),
            then: (resolve: (val: any) => void) => resolve({ data: [], error: null }),
          };
          return {
            select: () => selectChain,
            insert: vi.fn((rows: Record<string, any>[]) => {
              insertedRows.push(...rows);
              return {
                select: () => ({
                  single: async () => ({ data: { id: "hl-123" }, error: null }),
                }),
              };
            }),
          };
        }
        if (table === "newsactive") {
          return {
            delete: () => ({ eq: async () => ({ error: null }) }),
          };
        }
        return {
          insert: vi.fn(async () => ({ error: null })),
        };
      }),
    };

    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockSupabase }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "adv@example.com"),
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

    const { POST } = await import("../../app/api/highlights/submit/route");
    const res = await POST(
      makeJsonReq("http://localhost:3000/api/highlights/submit", {
        highlightData: {
          title: "Tech Summit Lagos",
          content: "Join builders and founders across Lagos this weekend.",
          image_url: "https://cdn.paayh.com/news/banner.jpg",
          category: "Tech",
          country: "Nigeria",
          state: "Lagos",
          targetLocations: ["Ikeja, Lagos, Nigeria", "Yaba, Lagos, Nigeria"],
          campaign_days: 3,
          is_bidded: true,
          bid_price: 2000,
        },
      })
    );

    expect(res.status).toBe(200);
    expect(insertedRows.length).toBe(1);
    const saved = insertedRows[0];
    expect(saved.interest).toBe("Tech");
    expect(saved.country).toBe("Nigeria");
    expect(saved.state).toBe("Lagos");
    expect(saved.province).toBe("Ikeja, Lagos, Nigeria; Yaba, Lagos, Nigeria");
    expect(saved.campaign_days).toBe(3);
    expect(saved.is_bidded).toBe(true);
    expect(saved.bid_price).toBe(2000);
  });

  it("wallet publish_ad and publish_highlight trigger full L1 + Redis feed/highlight cache invalidation", async () => {
    const evictCalls: Array<string | undefined> = [];
    const invalidateHighlightsCalls: number[] = [];
    const scanPatterns: string[] = [];

    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === "addsactive" || table === "newsactive") {
          return {
            select: vi.fn(() => ({
              eq: vi.fn(() => ({
                maybeSingle: async () => ({ data: null, error: null }),
              })),
            })),
            upsert: vi.fn((rows: any[]) => ({
              select: async () => ({ data: rows, error: null }),
            })),
          };
        }
        if (table === "adds" || table === "news") {
          return {
            delete: () => ({
              eq: () => ({ eq: async () => ({ error: null }) }),
            }),
          };
        }
        return {
          insert: vi.fn(async () => ({ error: null })),
        };
      }),
    };

    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockSupabase }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        incr: vi.fn(async () => 1),
        del: vi.fn(async () => 1),
      },
      isRedisReady: vi.fn(() => true),
      scanDeletePattern: vi.fn(async (pattern: string) => {
        scanPatterns.push(pattern);
      }),
    }));
    vi.doMock("@/lib/ads/biddedAdsSync", () => ({
      syncBiddedAdActivation: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchFeedDropWebhook: vi.fn(async () => {}),
      dispatchNotificationWebhook: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
      invalidateCachedProfile: vi.fn(async () => {}),
      evictAdFromL1FeedCaches: vi.fn((id?: string) => {
        evictCalls.push(id);
      }),
      invalidateAllHighlights: vi.fn(async () => {
        invalidateHighlightsCalls.push(1);
      }),
      invalidateSharedHighlightsPool: vi.fn(),
    }));

    const { executeWalletActivation } = await import("../payment/walletPayActivations");
    const approvedStmt = `APPROVED:${new Date().toISOString()}`;

    const adRes = await executeWalletActivation({
      type: "publish_ad",
      email: "adv@example.com",
      emailLower: "adv@example.com",
      isAdmin: false,
      amountNum: 3300,
      reference: "ref-ad-1",
      body: { adId: "ad-pub-1" },
      metadata: { adId: "ad-pub-1" },
      prevalidatedAd: {
        id: "ad-pub-1",
        user_email: "adv@example.com",
        ad_type: "business",
        industry: ["Technology"],
        country: "Nigeria",
        admin_statement: approvedStmt,
      },
      prevalidatedHl: null,
      rollbackWallet: vi.fn(async () => {}),
      markDeductionCompleted: vi.fn(),
    });
    expect(adRes?.status).toBe(200);
    expect(evictCalls).toContain("ad-pub-1");
    expect(evictCalls).toContain(undefined);
    expect(scanPatterns).toContain("feed:ads:*");
    expect(scanPatterns).toContain("feed:ad_ids:*");

    const hlRes = await executeWalletActivation({
      type: "publish_highlight",
      email: "adv@example.com",
      emailLower: "adv@example.com",
      isAdmin: false,
      amountNum: 1000,
      reference: "ref-hl-1",
      body: { highlightId: "hl-pub-1" },
      metadata: { highlightId: "hl-pub-1" },
      prevalidatedAd: null,
      prevalidatedHl: {
        id: "hl-pub-1",
        user_email: "adv@example.com",
        title: "Live Highlight",
        content: "Content",
        interest: "Tech",
        country: "Nigeria",
        admin_statement: approvedStmt,
      },
      rollbackWallet: vi.fn(async () => {}),
      markDeductionCompleted: vi.fn(),
    });
    expect(hlRes?.status).toBe(200);
    expect(invalidateHighlightsCalls.length).toBe(1);
    // O(1) version bump in invalidateAllHighlights replaces O(N) Redis SCAN highlights:*
    expect(scanPatterns).not.toContain("highlights:*");
  });
});

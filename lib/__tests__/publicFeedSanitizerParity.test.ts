import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PUBLIC_FEED_STRIPPED_FIELDS as WEB_STRIPPED_FIELDS,
  sanitizePublicFeedItems,
  getOpaquePublisherKey,
} from "../feed/publisherProfiles";
import { computeOptimisticEarnContext } from "../hooks/feedActions/earnHelpers";

const ROOT = process.cwd();
const readRepoFile = (relPath: string) =>
  fs.readFileSync(path.join(ROOT, relPath), "utf8");

const EXPECTED_STRIPPED_FIELDS = [
  // Original 37 Edge fields
  "user_email",
  "email",
  "user_id",
  "mutual_targets",
  "target_user_emails",
  "target_behavior_segments",
  "bid_price",
  "is_bidded",
  "is_boosted",
  "boosted_amount",
  "boosted_at",
  "daily_impression_count",
  "daily_impression_cap",
  "rollover_balance",
  "rollover_started_at",
  "last_reset_date",
  "is_rollover",
  "admin_statement",
  "mutual_impression_count",
  "broadening_stage",
  "is_paused",
  "scheduled_start_at",
  "scheduled_end_at",
  "expires_at",
  "completed_at",
  "approved_at",
  "interest",
  "industry",
  "behavior",
  "lifestyle",
  "personality",
  "state",
  "province",
  "gender",
  "employment_status",
  "age_range",
  "targeting_all",
  // P0 #4 newly stripped public metrics
  "cost_per_impression",
  "impressions",
  "impression_count",
  "clicks_poll",
  "bookmark_count",
  "pin_count",
  "mutual_adds_count",
  // Highlight alias for impression_count
  "views",
  // Highlight bid-status leaks
  "is_highest_bidder",
  "guaranteed_hold_mins",
] as const;

interface EdgeFeedProfilesModule {
  PUBLIC_FEED_STRIPPED_FIELDS: readonly string[];
  sanitizeEdgePublicFeedItems: <T extends Record<string, unknown>>(
    items: T[],
    viewerEmail?: string | null,
    viewerMutuals?: string[] | null,
    profilesMap?: Record<string, Record<string, unknown>> | null,
  ) => Promise<T[]>;
}

async function loadEdgeFeedProfiles(): Promise<EdgeFeedProfilesModule> {
  vi.resetModules();
  vi.doMock("../../supabase/functions/_shared/crypto.ts", () => ({
    decryptSensitiveFieldEdge: vi.fn(async (v: string) => v),
  }));
  vi.doMock("../../supabase/functions/_shared/cors.ts", () => ({
    isAdminEmail: (email: string) =>
      ["admin@paayh.com", "system@paayh.com"].includes(String(email || "").toLowerCase().trim()),
  }));
  vi.doMock("../../supabase/functions/_shared/rateLimit.ts", () => ({
    upstashPipeline: vi.fn(async () => []),
  }));
  const edgePath = "../../supabase/functions/campaigns-action/feedProfiles.ts";
  return (await import(/* @vite-ignore */ edgePath)) as EdgeFeedProfilesModule;
}

function buildFullRawAd(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "ad-full-1",
    user_email: "brand@secret-adv.example",
    email: "brand@secret-adv.example",
    user_id: "usr-uuid-secret-999",
    ad_content: "Discover our new collection",
    ad_type: "business",
    post_style: "standard",
    product_name: "Air Sneaker",
    product_price: 45000,
    product_cta_type: "Shop Now",
    product_cta_link: "https://shop.example.com/air",
    ad_action_buttons: ["website"],
    action_website: "https://shop.example.com",
    allow_bookmark: true,
    is_bookmarked: true,
    poll_question: "Favorite colorway?",
    poll_options: ["Black", "White"],
    poll_vote_counts: [14, 9],
    poll_total_votes: 23,
    user_poll_vote: 0,
    display_mutual_button: true,
    verification_token: "tok-hmac-123",
    served_at: 1735115000000,
    is_admin_post: false,
    // All sensitive / internal fields that MUST be stripped:
    mutual_targets: ["friend1@secret.example"],
    target_user_emails: ["vip1@secret.example"],
    target_behavior_segments: ["high_value_spenders"],
    bid_price: 75,
    is_bidded: true,
    is_boosted: true,
    boosted_amount: 50000,
    boosted_at: "2026-12-20T10:00:00.000Z",
    daily_impression_count: 120,
    daily_impression_cap: 500,
    rollover_balance: 12500,
    rollover_started_at: "2026-12-19T00:00:00.000Z",
    last_reset_date: "2026-12-25",
    is_rollover: true,
    admin_statement: "Approved internally by mod-4",
    mutual_impression_count: 18,
    broadening_stage: 2,
    is_paused: false,
    scheduled_start_at: "2026-12-18T00:00:00.000Z",
    scheduled_end_at: "2026-12-28T00:00:00.000Z",
    expires_at: "2026-12-28T00:00:00.000Z",
    completed_at: null,
    approved_at: "2026-12-18T01:00:00.000Z",
    interest: ["Fashion", "Sports"],
    industry: ["Retail"],
    behavior: ["Online Shoppers"],
    lifestyle: ["Urban"],
    personality: ["Trendsetter"],
    state: "Lagos",
    province: "Ikeja",
    gender: "Female",
    employment_status: ["Employed"],
    age_range: [21, 40],
    targeting_all: false,
    cost_per_impression: 45,
    impressions: 2000,
    impression_count: 842,
    clicks_poll: 27,
    bookmark_count: 64,
    pin_count: 9,
    mutual_adds_count: 11,
    views: 842,
    is_highest_bidder: true,
    guaranteed_hold_mins: 30,
    ...overrides,
  };
}

describe("P0 #4: Web & Edge public feed sanitizer parity and metric stripping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps exact parity between Web and Edge PUBLIC_FEED_STRIPPED_FIELDS (all 47 fields)", async () => {
    const edgeMod = await loadEdgeFeedProfiles();
    const expectedSet = new Set<string>(EXPECTED_STRIPPED_FIELDS);
    const webSet = new Set<string>(WEB_STRIPPED_FIELDS);
    const edgeSet = new Set<string>(edgeMod.PUBLIC_FEED_STRIPPED_FIELDS);

    expect(EXPECTED_STRIPPED_FIELDS.length).toBe(47);
    expect(WEB_STRIPPED_FIELDS.length).toBe(47);
    expect(edgeMod.PUBLIC_FEED_STRIPPED_FIELDS.length).toBe(47);
    expect(webSet).toEqual(expectedSet);
    expect(edgeSet).toEqual(expectedSet);
  });

  it("strips all 47 internal fields on BOTH Web and Edge while preserving safe UX fields", async () => {
    const edgeMod = await loadEdgeFeedProfiles();
    const rawAd = buildFullRawAd();
    const pubKey = getOpaquePublisherKey("brand@secret-adv.example");
    const rawProfiles = {
      "brand@secret-adv.example": {
        email: "brand@secret-adv.example",
        firstName: "Brand",
        lastName: "SecretLastName",
        business_name: "Sneaker Lab",
        username: "sneakerlab",
        monetized: true,
      },
    };

    const webRes = sanitizePublicFeedItems([rawAd], rawProfiles, {
      viewerEmail: "viewer@paayh.example",
      viewerMutuals: [],
    });
    const edgeItems = await edgeMod.sanitizeEdgePublicFeedItems(
      [rawAd],
      "viewer@paayh.example",
      [],
      { [pubKey]: { ...rawProfiles["brand@secret-adv.example"], publisher_key: pubKey } },
    );

    const webItem = webRes.items[0] as Record<string, unknown>;
    const edgeItem = edgeItems[0] as Record<string, unknown>;

    for (const field of EXPECTED_STRIPPED_FIELDS) {
      expect(field in webItem, `Web leaked field: ${field}`).toBe(false);
      expect(webItem[field], `Web field not undefined: ${field}`).toBeUndefined();
      expect(field in edgeItem, `Edge leaked field: ${field}`).toBe(false);
      expect(edgeItem[field], `Edge field not undefined: ${field}`).toBeUndefined();
    }

    for (const serialized of [JSON.stringify(webRes), JSON.stringify(edgeItems)]) {
      expect(serialized).not.toContain("brand@secret-adv.example");
      expect(serialized).not.toContain("usr-uuid-secret-999");
      expect(serialized).not.toContain("friend1@secret.example");
      expect(serialized).not.toContain("vip1@secret.example");
      expect(serialized).not.toContain("high_value_spenders");
      expect(serialized).not.toContain("Approved internally by mod-4");
      expect(serialized).not.toContain("SecretLastName");
    }

    // Safe UX fields preserved on BOTH Web and Edge
    for (const item of [webItem, edgeItem]) {
      expect(item.id).toBe("ad-full-1");
      expect(item.publisher_key).toBe(pubKey);
      expect(item.is_own_ad).toBe(false);
      expect(item.is_platform_post).toBe(false);
      expect(item.is_mutual).toBe(false);
      expect(item.is_mutual_target).toBe(false);
      expect(item.display_mutual_button).toBe(true);
      expect(item.allow_bookmark).toBe(true);
      expect(item.is_bookmarked).toBe(true);
      expect(item.poll_question).toBe("Favorite colorway?");
      expect(item.poll_options).toEqual(["Black", "White"]);
      expect(item.poll_vote_counts).toEqual([14, 9]);
      expect(item.poll_total_votes).toBe(23);
      expect(item.user_poll_vote).toBe(0);
      expect(item.product_name).toBe("Air Sneaker");
      expect(item.product_cta_link).toBe("https://shop.example.com/air");
      expect(item.verification_token).toBe("tok-hmac-123");
      expect(item.served_at).toBe(1735115000000);
    }
  });

  it("derives is_platform_post accurately before stripping cost_per_impression & impressions", async () => {
    const prevAdminEmail = process.env.ADMIN_EMAIL;
    process.env.ADMIN_EMAIL = "admin@paayh.com";
    try {
      const edgeMod = await loadEdgeFeedProfiles();
      const cases = [
        { name: "paid standard ad", ad: buildFullRawAd(), expectedPlatform: false },
        { name: "zero CPI ad", ad: buildFullRawAd({ cost_per_impression: 0 }), expectedPlatform: true },
        { name: "zero impressions ad", ad: buildFullRawAd({ impressions: 0 }), expectedPlatform: true },
        { name: "plain style post", ad: buildFullRawAd({ post_style: "plain" }), expectedPlatform: true },
        { name: "branded style post", ad: buildFullRawAd({ post_style: "branded" }), expectedPlatform: true },
        { name: "admin email post", ad: buildFullRawAd({ user_email: "admin@paayh.com" }), expectedPlatform: true },
        {
          name: "highlight without CPI/impressions",
          ad: {
            id: "hl-1",
            user_email: "creator@brand.example",
            title: "Launch Highlight",
            impression_count: 321,
            views: 321,
            bid_price: 25000,
            is_bidded: true,
          },
          expectedPlatform: false,
        },
        {
          name: "own ad still sets is_own_ad while stripping internal fields",
          ad: buildFullRawAd({ user_email: "viewer@paayh.example" }),
          expectedPlatform: false,
          expectedOwn: true,
        },
      ];

      for (const c of cases) {
        const webOut = sanitizePublicFeedItems([c.ad], {}, { viewerEmail: "viewer@paayh.example" }).items[0] as Record<string, unknown>;
        const edgeOut = (await edgeMod.sanitizeEdgePublicFeedItems([c.ad], "viewer@paayh.example"))[0] as Record<string, unknown>;

        expect(webOut.is_platform_post, `Web is_platform_post mismatch for ${c.name}`).toBe(c.expectedPlatform);
        expect(edgeOut.is_platform_post, `Edge is_platform_post mismatch for ${c.name}`).toBe(c.expectedPlatform);
        expect(webOut.cost_per_impression).toBeUndefined();
        expect(edgeOut.cost_per_impression).toBeUndefined();
        expect(webOut.impressions).toBeUndefined();
        expect(edgeOut.impressions).toBeUndefined();
        expect(webOut.impression_count).toBeUndefined();
        expect(edgeOut.impression_count).toBeUndefined();
        expect(webOut.views).toBeUndefined();
        expect(edgeOut.views).toBeUndefined();

        if (c.expectedOwn) {
          expect(webOut.is_own_ad).toBe(true);
          expect(edgeOut.is_own_ad).toBe(true);
        }
      }
    } finally {
      if (prevAdminEmail === undefined) delete process.env.ADMIN_EMAIL;
      else process.env.ADMIN_EMAIL = prevAdminEmail;
    }
  });

  it("resolvePublicSharedAdDetail strips all 46 fields on unauthenticated /ad/[id] responses", async () => {
    vi.resetModules();
    const rawRow = buildFullRawAd({ id: "ad_sanitized_shared_1" });
    vi.doMock("../redis", () => ({
      isRedisReady: () => false,
      redisConnection: { get: vi.fn(), set: vi.fn() },
    }));
    vi.doMock("../utils/dbAdmin", () => ({
      supabaseReadOnly: {
        from: vi.fn((table: string) => {
          if (table === "addsactive") {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn(async () => ({ data: rawRow, error: null })),
            };
          }
          if (table === "users") {
            return {
              select: vi.fn().mockReturnThis(),
              in: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              limit: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn(async () => ({
                data: {
                  email: "brand@secret-adv.example",
                  business_name: "Sneaker Lab",
                  monetized: true,
                },
                error: null,
              })),
            };
          }
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          };
        }),
      },
    }));

    const { resolvePublicSharedAdDetail } = await import("../ads/publicAdResolver");
    const res = await resolvePublicSharedAdDetail("ad_sanitized_shared_1");
    expect(res.available).toBe(true);
    if (!res.available) return;

    const adRecord = res.ad as unknown as Record<string, unknown>;
    for (const field of EXPECTED_STRIPPED_FIELDS) {
      expect(field in adRecord, `publicAdResolver leaked field: ${field}`).toBe(false);
    }
    expect(adRecord.is_platform_post).toBe(false);
    expect(adRecord.allow_bookmark).toBe(true);
    expect(adRecord.poll_question).toBe("Favorite colorway?");
    expect(adRecord.poll_total_votes).toBe(23);
    expect(adRecord.publisher_key).toMatch(/^pub_[a-f0-9]{16}$/);
  });

  it("computeOptimisticEarnContext falls back safely to category floor when CPI is stripped", () => {
    const webSanitized = sanitizePublicFeedItems([buildFullRawAd()], {}, {
      viewerEmail: "viewer@paayh.example",
    }).items[0] as any;
    expect(webSanitized.cost_per_impression).toBeUndefined();

    const ctx = computeOptimisticEarnContext(
      webSanitized,
      "viewer@paayh.example",
      {
        balance: 100,
        monetized: true,
        monetization_clicks: 600,
        has_cancelled_monetization: false,
      } as any,
      { bonusSeconds: 0 },
    );

    expect(Number.isFinite(ctx.expectedRate)).toBe(true);
    expect(ctx.expectedRate).toBeGreaterThan(0);
    expect(ctx.isMonetized).toBe(true);
    expect(ctx.effectiveRate).toBe(ctx.expectedRate);
  });

  it("guards Edge feedHighlights from re-attaching views/impression_count and leaves owner/admin endpoints unsanitized", () => {
    const edgeHighlights = readRepoFile("supabase/functions/campaigns-action/feedHighlights.ts");
    const sanitizedMapIdx = edgeHighlights.indexOf("sanitizedBase.map(");
    expect(sanitizedMapIdx).toBeGreaterThan(-1);
    const postSanitizeSlice = edgeHighlights.slice(sanitizedMapIdx);
    expect(postSanitizeSlice).not.toContain("impression_count:");
    expect(postSanitizeSlice).not.toContain("views:");

    // Owner My Ads & Admin endpoints must NEVER call public feed sanitizers
    for (const relPath of [
      "app/api/campaigns/route.ts",
      "supabase/functions/campaigns-action/manageBoostAndList.ts",
      "app/api/admin/campaigns/route.ts",
      "app/api/admin/ad-details/route.ts",
      "app/api/highlights/details/route.ts",
    ]) {
      const src = readRepoFile(relPath);
      expect(src, `${relPath} must not sanitize owner/admin responses`).not.toContain("sanitizePublicFeedItems");
      expect(src, `${relPath} must not sanitize owner/admin responses`).not.toContain("sanitizeEdgePublicFeedItems");
    }
  });

  it("Web AdCard, AdInteractionHandler, and handleAdSeenAction handle stripped CPI/impressions without breaking earn UX", () => {
    const adCardSrc = readRepoFile("components/ui/AdCard.tsx");
    const handlerSrc = readRepoFile("components/ui/AdInteractionHandler.tsx");
    const seenActionSrc = readRepoFile("lib/hooks/feedActions/handleAdSeenAction.ts");

    for (const [name, src] of [
      ["AdCard.tsx", adCardSrc],
      ["AdInteractionHandler.tsx", handlerSrc],
      ["handleAdSeenAction.ts", seenActionSrc],
    ] as const) {
      expect(src, `${name} must not reject undefined cost_per_impression`).not.toContain("!ad.cost_per_impression");
      expect(src, `${name} must not reject undefined impressions`).not.toContain("!ad.impressions");
      expect(src, `${name} must guard legacy zero-metric fallback with is_platform_post !== false`).toContain("is_platform_post !== false");
    }

    for (const relPath of [
      "app/api/feed/route.ts",
      "app/logged-in/page.tsx",
      "lib/getUserProfileForDashboard.ts",
      "lib/ads/publicAdResolver.ts",
    ]) {
      const src = readRepoFile(relPath);
      expect(src, `${relPath} must not inject cost_per_impression: 0 before sanitizing`).not.toContain("cost_per_impression: isPlatformPost ? 0");
      expect(src, `${relPath} must not inject impressions: 0 before sanitizing`).not.toContain("impressions: isPlatformPost ? 0");
    }
  });

  it("matches Edge mutual_targets string parsing (PG array literal & JSON array) on Web", async () => {
    const edgeMod = await loadEdgeFeedProfiles();
    const formats = [
      "{other@example.com,viewer@paayh.example}",
      '["other@example.com","viewer@paayh.example"]',
      ["other@example.com", "viewer@paayh.example"],
    ];

    for (const mutualTargets of formats) {
      const ad = buildFullRawAd({ mutual_targets: mutualTargets, display_mutual_button: true });
      const webOut = sanitizePublicFeedItems([ad], {}, { viewerEmail: "viewer@paayh.example" }).items[0] as Record<string, unknown>;
      const edgeOut = (await edgeMod.sanitizeEdgePublicFeedItems([ad], "viewer@paayh.example"))[0] as Record<string, unknown>;

      expect(webOut.is_mutual_target).toBe(true);
      expect(edgeOut.is_mutual_target).toBe(true);
      expect(webOut.is_mutual).toBe(true);
      expect(edgeOut.is_mutual).toBe(true);
      expect(webOut.display_mutual_button).toBe(false);
      expect(edgeOut.display_mutual_button).toBe(false);
      expect("mutual_targets" in webOut).toBe(false);
      expect("mutual_targets" in edgeOut).toBe(false);
    }
  });

  it("uses publisher_key for highlight brand dedup and preserves server bid order when bid fields are stripped", async () => {
    const { resolveHighlightBrandKey, interleaveSafeFeedHighlights } = await import(
      "../highlights/highlightLifecycle"
    );

    expect(
      resolveHighlightBrandKey({ id: "hl-1", publisher_key: "pub_abc123" })
    ).toBe("pub:pub_abc123");
    expect(
      resolveHighlightBrandKey({ id: "hl-2", publisher_key: "pub_abc123" })
    ).toBe("pub:pub_abc123");

    const now = Date.now();
    const ads = Array.from({ length: 12 }, (_, i) => ({ id: `ad-${i}`, feedType: "ad" }));
    // Server returned highest-bid highlight first (older created_at) and unpaid second (newer created_at)
    const strippedHighlights = [
      {
        id: "hl-top-bid-server-first",
        highlight_type: "feed",
        publisher_key: "pub_bidder",
        created_at: new Date(now - 6 * 3600_000).toISOString(),
        campaign_days: 2,
        daily_retarget_cap: 1,
      },
      {
        id: "hl-newer-unpaid-server-second",
        highlight_type: "feed",
        publisher_key: "pub_other",
        created_at: new Date(now - 10_000).toISOString(),
        campaign_days: 2,
        daily_retarget_cap: 1,
      },
    ];
    const interleaved = interleaveSafeFeedHighlights(ads, strippedHighlights, { nowMs: now });
    const hlOrder = interleaved
      .filter((x: any) => x.feedType === "highlight")
      .map((x: any) => x.id);
    expect(hlOrder[0]).toBe("hl-top-bid-server-first");
  });
});

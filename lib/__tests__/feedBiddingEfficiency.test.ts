import fs from "fs";
import path from "path";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  evictAdFromRedisCategoryPools,
  getAllCategoryBidZsetKeys,
  getAuctionPoolScore,
  getCategoryAuctionPoolScore,
  getCategoryPoolZsetKey,
  isBiddedAdCandidate,
  resolveAdPoolCategory,
  resolveBidZsetCategory,
  resolveViewerRelevantCategories,
} from "../feed/categoryPoolKeys";
import { buildOrderedCandidateFeed } from "../feed/feedRankerAndInterleaver";
import {
  l1AdDetailsCache,
  l1SharedCampaignsPool,
  inFlightCampaignPoolPromises,
} from "../feed/feedCaches";
import { rankAndFilterTargetedAds } from "../targeting/ranker";

const NOW_MS = Date.now();
const TODAY = new Date(NOW_MS).toISOString().slice(0, 10);

function makeAd(overrides: Record<string, any>): Record<string, any> & { id: string } {
  return {
    id: "ad-default",
    user_email: "adv@example.com",
    country: "Nigeria",
    targeting_all: false,
    impressions: 1000,
    impression_count: 10,
    user_frequency_cap: 1,
    campaign_days: 7,
    cost_per_impression: 76,
    bid_price: null,
    is_bidded: false,
    created_at: new Date(NOW_MS - 3600_000).toISOString(),
    ...overrides,
  };
}

function loadEdgeModule(fullPath: string): Record<string, any> {
  const src = fs.readFileSync(fullPath, "utf8");
  const dir = path.dirname(fullPath);
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });
  const mod: { exports: Record<string, any> } = { exports: {} };
  const localReq = (spec: string) => {
    if (spec.startsWith(".") && spec.endsWith(".ts")) {
      return loadEdgeModule(path.resolve(dir, spec));
    }
    throw new Error(`Unexpected require: ${spec}`);
  };
  new Function("exports", "require", "module", transpiled.outputText)(mod.exports, localReq, mod);
  return mod.exports;
}

describe("Rec #12: Strictly per-category bidding pool, ranking & Web/Edge parity", () => {
  beforeEach(() => {
    l1SharedCampaignsPool.clear();
    l1AdDetailsCache.clear();
    inFlightCampaignPoolPromises.clear();
    vi.restoreAllMocks();
  });

  it("never drops ads and deduplicates advertisers case-insensitively in buildOrderedCandidateFeed", () => {
    const rawAds = [
      makeAd({ id: "a1", user_email: "Alpha@example.com", is_bidded: true, bid_price: 200 }),
      makeAd({ id: "a2", user_email: "alpha@example.com", is_bidded: true, bid_price: 190 }),
      makeAd({ id: "a3", user_email: "ALPHA@example.com", is_bidded: true, bid_price: 180 }),
      makeAd({ id: "b1", user_email: "beta@example.com", is_bidded: true, bid_price: 100 }),
    ];

    const res = buildOrderedCandidateFeed({
      rawAds,
      viewerProfile: { email: "viewer@example.com", country: "Nigeria" },
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate: TODAY,
      nowMs: NOW_MS,
    });

    const ids = res.orderedCandidateAds.map((a) => a.id);
    expect(ids).toHaveLength(4);
    expect(new Set(ids)).toEqual(new Set(["a1", "a2", "a3", "b1"]));
    expect(ids).toEqual(["a1", "b1", "a2", "a3"]);
  });

  it("Scenario 1: 260 bidded individual ads do NOT starve 5 unbidded politics floor ads for a Politics-interested viewer", async () => {
    vi.resetModules();
    const indAds = Array.from({ length: 260 }, (_, idx) =>
      makeAd({
        id: `ind-${idx + 1}`,
        user_email: `ind-${idx + 1}@example.com`,
        ad_type: "individual",
        interest: ["Dating"],
        cost_per_impression: 25,
        bid_price: 26 + (idx % 75),
        is_bidded: true,
        targeting_all: idx < 30,
      })
    );
    const polAds = Array.from({ length: 5 }, (_, idx) =>
      makeAd({
        id: `pol-${idx + 1}`,
        user_email: `pol-${idx + 1}@example.com`,
        ad_type: "politics",
        interest: ["Politics"],
        cost_per_impression: 748,
        bid_price: null,
        is_bidded: false,
      })
    );
    const allDbRows = [...indAds, ...polAds];
    const zaddKeys: string[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        zrevrange: vi.fn(async () => []),
        mget: vi.fn(async () => []),
        smismember: vi.fn(async () => []),
        pipeline: vi.fn(() => {
          const pipe: any = {
            del: vi.fn(() => pipe),
            zadd: vi.fn((key: string) => {
              zaddKeys.push(key);
              return pipe;
            }),
            set: vi.fn(() => pipe),
            expire: vi.fn(() => pipe),
            exec: vi.fn(async () => []),
          };
          return pipe;
        }),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      registerL1FeedEvictionHandler: vi.fn(),
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      supabaseReadOnly: {
        from: vi.fn(() => {
          const eqFilters: Array<[string, any]> = [];
          const orFilters: string[] = [];
          const chain: any = {
            select: () => chain,
            is: () => chain,
            eq: (col: string, val: any) => {
              eqFilters.push([col, val]);
              return chain;
            },
            or: (expr: string) => {
              orFilters.push(expr);
              return chain;
            },
            order: () => chain,
            limit: async (n: number) => {
              let filtered = [...allDbRows];
              for (const [col, val] of eqFilters) {
                if (col === "ad_type") filtered = filtered.filter((a) => a.ad_type === val);
                if (col === "targeting_all" && val === true) filtered = filtered.filter((a) => a.targeting_all === true);
                if (col === "is_admin_post" && val === true) filtered = filtered.filter((a) => Boolean(a.is_admin_post));
                if (col === "is_rollover" && val === true) filtered = filtered.filter((a) => Boolean(a.is_rollover));
              }
              if (orFilters.some((f) => f.includes("ad_type.eq.politics"))) {
                filtered = filtered.filter((a) => a.ad_type === "politics" || a.ad_type === "religion");
              }
              if (orFilters.some((f) => f.includes("ad_type.is.null"))) {
                filtered = filtered.filter((a) => !a.ad_type);
              }
              if (orFilters.some((f) => f.includes("is_bidded.eq.false"))) {
                filtered = filtered.filter((a) => !a.is_bidded);
              }
              filtered.sort((a, b) => Number(b.bid_price || 0) - Number(a.bid_price || 0));
              return { data: filtered.slice(0, n), error: null };
            },
          };
          return chain;
        }),
      },
    }));

    const viewerProfile = {
      email: "voter@example.com",
      country: "Nigeria",
      interest: ["Politics"],
    };
    const viewerCategories = resolveViewerRelevantCategories(viewerProfile);
    expect(viewerCategories).toContain("politics");
    expect(viewerCategories).toContain("platform");
    expect(viewerCategories).toContain("general");
    expect(viewerCategories).not.toContain("individual");

    const { loadSharedActiveAdsForCountry } = await import("../feed/poolLoader");
    const pool = await loadSharedActiveAdsForCountry("Nigeria", viewerCategories);
    const poolPolIds = pool.filter((a: any) => a.ad_type === "politics").map((a: any) => a.id);
    expect(poolPolIds).toHaveLength(5);
    expect(zaddKeys).toContain("pool:cat:zset:nigeria:politics");

    const built = buildOrderedCandidateFeed({
      rawAds: pool,
      viewerProfile,
      emailKey: "voter@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate: TODAY,
      nowMs: NOW_MS,
    }).orderedCandidateAds;

    // All 5 politics ads must appear right inside the top 10 slots (zero starvation!)
    const top10Pol = built.slice(0, 10).filter((a: any) => a.ad_type === "politics");
    expect(top10Pol).toHaveLength(5);
  });

  it("Scenario 2: within individual, bidded individual (₦26) outranks unbidded individual floor (₦25)", () => {
    const biddedInd = makeAd({
      id: "ind-bidded-26",
      user_email: "ind1@example.com",
      ad_type: "individual",
      cost_per_impression: 25,
      bid_price: 26,
      is_bidded: true,
    });
    const floorInd = makeAd({
      id: "ind-floor-25",
      user_email: "ind2@example.com",
      ad_type: "individual",
      cost_per_impression: 25,
      bid_price: null,
      is_bidded: false,
    });

    expect(getCategoryAuctionPoolScore(biddedInd)).toBeGreaterThan(
      getCategoryAuctionPoolScore(floorInd)
    );

    const ordered = buildOrderedCandidateFeed({
      rawAds: [floorInd, biddedInd],
      viewerProfile: { email: "viewer@example.com", country: "Nigeria" },
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate: TODAY,
      nowMs: NOW_MS,
    }).orderedCandidateAds;
    expect(ordered.map((a) => a.id)).toEqual(["ind-bidded-26", "ind-floor-25"]);
  });

  it("Scenario 3: within politics, bidded politics (₦750) outranks unbidded politics floor (₦748)", () => {
    const biddedPol = makeAd({
      id: "pol-bidded-750",
      user_email: "pol1@example.com",
      ad_type: "politics",
      cost_per_impression: 748,
      bid_price: 750,
      is_bidded: true,
    });
    const floorPol = makeAd({
      id: "pol-floor-748",
      user_email: "pol2@example.com",
      ad_type: "politics",
      cost_per_impression: 748,
      bid_price: null,
      is_bidded: false,
    });

    expect(getCategoryAuctionPoolScore(biddedPol)).toBeGreaterThan(
      getCategoryAuctionPoolScore(floorPol)
    );

    const ordered = buildOrderedCandidateFeed({
      rawAds: [floorPol, biddedPol],
      viewerProfile: { email: "viewer@example.com", country: "Nigeria" },
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate: TODAY,
      nowMs: NOW_MS,
    }).orderedCandidateAds;
    expect(ordered.map((a) => a.id)).toEqual(["pol-bidded-750", "pol-floor-748"]);
  });

  it("Scenario 4: bidded individual (₦26) does NOT outrank unbidded politics floor (₦748) globally or steal its category slot", () => {
    const biddedIndividual = makeAd({
      id: "ind-bidded-26",
      user_email: "ind@example.com",
      ad_type: "individual",
      cost_per_impression: 25,
      bid_price: 26,
      is_bidded: true,
    });
    const floorPolitics = makeAd({
      id: "pol-floor-748",
      user_email: "pol@example.com",
      ad_type: "politics",
      cost_per_impression: 748,
      bid_price: null,
      is_bidded: false,
    });

    // Category-neutral global score must NEVER let ₦26 beat ₦748
    expect(getAuctionPoolScore(floorPolitics)).toBeGreaterThan(
      getAuctionPoolScore(biddedIndividual)
    );

    const ordered = buildOrderedCandidateFeed({
      rawAds: [biddedIndividual, floorPolitics],
      viewerProfile: { email: "viewer@example.com", country: "Nigeria" },
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate: TODAY,
      nowMs: NOW_MS,
    }).orderedCandidateAds;
    expect(ordered.map((a) => a.id)).toEqual(["pol-floor-748", "ind-bidded-26"]);

    const targetedRanked = rankAndFilterTargetedAds(
      [biddedIndividual, floorPolitics],
      { email: "viewer@example.com", country: "Nigeria" },
      { allowNearestFallback: false }
    );
    expect(targetedRanked.map((a) => a.id)).toEqual(["pol-floor-748", "ind-bidded-26"]);
  });

  it("Scenario 5: multi-category viewer gets fair cross-category interleaving with per-category bids on top, advertiser dedup & retarget-first", () => {
    const viewer = {
      email: "multi@example.com",
      country: "Nigeria",
      interest: ["Politics", "Dating"],
    };
    const rawAds = [
      makeAd({ id: "ind-bid-1", user_email: "dup@example.com", ad_type: "individual", interest: ["Dating"], cost_per_impression: 25, bid_price: 40, is_bidded: true }),
      makeAd({ id: "ind-bid-2", user_email: "ind2@example.com", ad_type: "individual", interest: ["Dating"], cost_per_impression: 25, bid_price: 30, is_bidded: true }),
      makeAd({ id: "ind-floor-1", user_email: "ind3@example.com", ad_type: "individual", interest: ["Dating"], cost_per_impression: 25, bid_price: null, is_bidded: false }),
      makeAd({ id: "pol-bid-1", user_email: "DUP@example.com", ad_type: "politics", interest: ["Politics"], cost_per_impression: 748, bid_price: 800, is_bidded: true }),
      makeAd({ id: "pol-floor-1", user_email: "pol2@example.com", ad_type: "politics", interest: ["Politics"], cost_per_impression: 748, bid_price: null, is_bidded: false }),
      makeAd({ id: "retarget-ind", user_email: "ret@example.com", ad_type: "individual", interest: ["Dating"], cost_per_impression: 25, bid_price: null, is_bidded: false, user_frequency_cap: 3, campaign_days: 3 }),
    ];

    const impMap = new Map([
      [
        "retarget-ind",
        {
          view_count: 1,
          today_view_count: 0,
          last_viewed_at: new Date(NOW_MS - 26 * 3_600_000).toISOString(),
        },
      ],
    ]);

    const ordered = buildOrderedCandidateFeed({
      rawAds,
      viewerProfile: viewer,
      emailKey: "multi@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: impMap,
      todayPacingMap: {},
      todayDate: TODAY,
      nowMs: NOW_MS,
    }).orderedCandidateAds;

    const ids = ordered.map((a) => a.id);
    // Retarget-completion-first
    expect(ids[0]).toBe("retarget-ind");
    // No back-to-back duplicate advertiser (case-insensitive)
    for (let i = 1; i < ordered.length; i++) {
      expect(String(ordered[i].user_email || "").toLowerCase()).not.toBe(
        String(ordered[i - 1].user_email || "").toLowerCase()
      );
    }
    // Within each category, bids appear strictly ahead of floor ads
    expect(ids.indexOf("pol-bid-1")).toBeLessThan(ids.indexOf("pol-floor-1"));
    expect(ids.indexOf("ind-bid-1")).toBeLessThan(ids.indexOf("ind-floor-1"));
    expect(ids.indexOf("ind-bid-2")).toBeLessThan(ids.indexOf("ind-floor-1"));
    // Both politics and individual appear in the first 3 fresh slots
    expect(ordered.slice(1, 3).map((a: any) => a.ad_type).sort()).toEqual(["individual", "politics"]);
  });

  it("Scenario 6: Web and Edge produce exact category-scoped ranking parity", () => {
    const edgeTargeting = loadEdgeModule(
      path.resolve(__dirname, "../../supabase/functions/_shared/targeting.ts")
    );
    const sharedAds = [
      makeAd({ id: "ind-bid-26", user_email: "a@x.com", ad_type: "individual", cost_per_impression: 25, bid_price: 26, is_bidded: true }),
      makeAd({ id: "ind-floor-25", user_email: "b@x.com", ad_type: "individual", cost_per_impression: 25, bid_price: null, is_bidded: false }),
      makeAd({ id: "pol-bid-750", user_email: "c@x.com", ad_type: "politics", cost_per_impression: 748, bid_price: 750, is_bidded: true }),
      makeAd({ id: "pol-floor-748", user_email: "d@x.com", ad_type: "politics", cost_per_impression: 748, bid_price: null, is_bidded: false }),
      makeAd({ id: "ind-bid-30", user_email: "e@x.com", ad_type: "individual", cost_per_impression: 25, bid_price: 30, is_bidded: true }),
    ];

    const webOrder = buildOrderedCandidateFeed({
      rawAds: sharedAds,
      viewerProfile: { email: "v@x.com", country: "Nigeria" },
      emailKey: "v@x.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate: TODAY,
      nowMs: NOW_MS,
    }).orderedCandidateAds.map((a) => a.id);

    const edgeOrder = edgeTargeting
      .interleaveBiddedAndStandardAds(edgeTargeting.rankAndSpaceAds(sharedAds))
      .map((a: any) => a.id);

    expect(webOrder).toEqual([
      "pol-bid-750",
      "ind-bid-30",
      "pol-floor-748",
      "ind-bid-26",
      "ind-floor-25",
    ]);
    expect(edgeOrder).toEqual(webOrder);

    const feedAdsSrc = fs.readFileSync(
      path.resolve(__dirname, "../../supabase/functions/campaigns-action/feedAds.ts"),
      "utf8"
    );
    expect(feedAdsSrc).toContain("resolveViewerRelevantCategoriesEdge");
    expect(feedAdsSrc).toContain("buildCategoryPoolQuery");
  });

  it("Scenario 7: category ZSET key derivation & cache eviction target pool:cat:zset:${country}:${category} cleanly", async () => {
    expect(getCategoryPoolZsetKey("nigeria", "politics")).toBe("pool:cat:zset:nigeria:politics");
    expect(getCategoryPoolZsetKey("nigeria", "religion")).toBe("pool:cat:zset:nigeria:politics");
    expect(resolveAdPoolCategory({ ad_type: "religion" })).toBe("politics");
    expect(resolveAdPoolCategory({ ad_type: "politics", is_admin_post: true })).toBe("platform");
    expect(getAllCategoryBidZsetKeys()).toContain("bids:zset:politics");
    expect(getAllCategoryBidZsetKeys()).not.toContain("bids:zset:global");

    const zremCalls: Array<[string, string]> = [];
    const mockRedis = {
      pipeline: () => {
        const pipe: any = {
          zrem: (key: string, member: string) => {
            zremCalls.push([key, member]);
            return pipe;
          },
          exec: async () => [],
        };
        return pipe;
      },
    };

    await evictAdFromRedisCategoryPools(mockRedis, "ad-pol-99", {
      adType: "politics",
      country: "Nigeria",
    });

    expect(zremCalls).toContainEqual(["bids:zset:politics", "ad-pol-99"]);
    expect(zremCalls).toContainEqual(["pool:cat:zset:nigeria:politics", "ad-pol-99"]);
    expect(zremCalls).toContainEqual(["pool:cat:zset:__global__:politics", "ad-pol-99"]);
    expect(zremCalls).toContainEqual(["pool:cat:zset:nigeria:targeting_all", "ad-pol-99"]);
  });

  it("ensures highestBid+1 strictly beats highestBid even when older than 24h within a category", () => {
    const olderHigherBid = makeAd({
      id: "bid-101-old",
      user_email: "old@example.com",
      ad_type: "individual",
      cost_per_impression: 25,
      bid_price: 101,
      is_bidded: true,
      created_at: new Date(NOW_MS - 3 * 86_400_000).toISOString(),
    });
    const newerLowerBid = makeAd({
      id: "bid-100-new",
      user_email: "new@example.com",
      ad_type: "individual",
      cost_per_impression: 25,
      bid_price: 100,
      is_bidded: true,
      created_at: new Date(NOW_MS - 60_000).toISOString(),
    });

    const ordered = buildOrderedCandidateFeed({
      rawAds: [newerLowerBid, olderHigherBid],
      viewerProfile: { email: "viewer@example.com", country: "Nigeria" },
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate: TODAY,
      nowMs: NOW_MS,
    }).orderedCandidateAds;

    expect(ordered.map((a) => a.id)).toEqual(["bid-101-old", "bid-100-new"]);
  });

  it("enforces 3:1 bidded-to-floor anti-starvation interleaving within each category", () => {
    const rawAds = [
      makeAd({ id: "b1", user_email: "u1@example.com", ad_type: "business", is_bidded: true, bid_price: 500 }),
      makeAd({ id: "b2", user_email: "u2@example.com", ad_type: "business", is_bidded: true, bid_price: 400 }),
      makeAd({ id: "b3", user_email: "u3@example.com", ad_type: "business", is_bidded: true, bid_price: 300 }),
      makeAd({ id: "b4", user_email: "u4@example.com", ad_type: "business", is_bidded: true, bid_price: 200 }),
      makeAd({ id: "f1", user_email: "u5@example.com", ad_type: "business", is_bidded: false, cost_per_impression: 76 }),
      makeAd({ id: "f2", user_email: "u6@example.com", ad_type: "business", is_bidded: false, cost_per_impression: 76 }),
    ];

    const ordered = buildOrderedCandidateFeed({
      rawAds,
      viewerProfile: { email: "viewer@example.com", country: "Nigeria" },
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate: TODAY,
      nowMs: NOW_MS,
    }).orderedCandidateAds;

    expect(ordered.map((a) => a.id)).toEqual(["b1", "b2", "b3", "f1", "b4", "f2"]);
  });

  it("SQL migration 20261220030000 orders bidded tier strictly by auction_bid DESC before raw_score (pending Rec #26 category surgery)", () => {
    const sql = fs
      .readFileSync(
        path.resolve(__dirname, "../../supabase/migrations/20261220030000_fix_feed_bidding_ranking.sql"),
        "utf8"
      )
      .replace(/\r\n/g, "\n");
    expect(sql).toContain("COALESCE(ba.bid_price::DOUBLE PRECISION, 0) AS ba_bid_price");
    expect(sql).toContain("CASE WHEN f.is_bidded_tier THEN f.auction_bid ELSE 0 END DESC");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.get_user_feed(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.get_user_feed(TEXT, INTEGER, INTEGER) TO service_role;");
    expect(sql).toContain("NOTIFY pgrst, 'reload schema';");
    expect(sql).not.toContain("LEAST(300.0, m.auction_bid * 0.25)");
  });

  it("propagates _relevanceScore from rankAndFilterTargetedAds into buildOrderedCandidateFeed (Web/Edge parity) and strips it from output", () => {
    const edgeTargeting = loadEdgeModule(
      path.resolve(__dirname, "../../supabase/functions/_shared/targeting.ts")
    );
    const viewer = {
      email: "voter@example.com",
      country: "Nigeria",
      interest: ["Politics"],
    };
    const strictPoliticsFloor = makeAd({
      id: "pol-strict-748",
      user_email: "pol@example.com",
      ad_type: "politics",
      interest: ["Politics"],
      cost_per_impression: 748,
      bid_price: null,
      is_bidded: false,
    });
    const broadIndividualBid = makeAd({
      id: "ind-broad-800",
      user_email: "ind@example.com",
      ad_type: "individual",
      targeting_all: true,
      cost_per_impression: 25,
      bid_price: 800,
      is_bidded: true,
    });

    const webOrdered = buildOrderedCandidateFeed({
      rawAds: [broadIndividualBid, strictPoliticsFloor],
      viewerProfile: viewer,
      emailKey: "voter@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate: TODAY,
      nowMs: NOW_MS,
    }).orderedCandidateAds;

    const edgeScored = [broadIndividualBid, strictPoliticsFloor].map((ad) => {
      const check = edgeTargeting.evaluateAdTargeting(ad, viewer, {
        allowRolloverPsychographics: false,
        broadeningStage: 0,
      });
      return { ...ad, _relevanceScore: check.relevanceScore };
    });
    const edgeOrdered = edgeTargeting
      .interleaveBiddedAndStandardAds(edgeTargeting.rankAndSpaceAds(edgeScored))
      .map((a: any) => a.id);

    // Strict Politics interest match must outrank lower-relevance broad-reach Individual bid on BOTH Web & Edge
    expect(webOrdered.map((a) => a.id)).toEqual(["pol-strict-748", "ind-broad-800"]);
    expect(edgeOrdered).toEqual(webOrdered.map((a) => a.id));
    // Internal _relevanceScore must NOT leak into returned feed ad objects
    for (const ad of webOrdered) {
      expect("_relevanceScore" in ad).toBe(false);
    }

    // Equal-bid intra-category tie-break must also respect relevance score
    const higherRel = makeAd({
      id: "pol-rel-high",
      user_email: "p1@example.com",
      ad_type: "politics",
      interest: ["Politics"],
      cost_per_impression: 748,
      bid_price: 800,
      is_bidded: true,
      created_at: new Date(NOW_MS - 3_600_000).toISOString(),
    });
    const lowerRelNewer = makeAd({
      id: "pol-rel-low",
      user_email: "p2@example.com",
      ad_type: "politics",
      targeting_all: true,
      cost_per_impression: 748,
      bid_price: 800,
      is_bidded: true,
      created_at: new Date(NOW_MS - 60_000).toISOString(),
    });
    const tieOrdered = buildOrderedCandidateFeed({
      rawAds: [lowerRelNewer, higherRel],
      viewerProfile: viewer,
      emailKey: "voter@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate: TODAY,
      nowMs: NOW_MS,
    }).orderedCandidateAds;
    expect(tieOrdered.map((a) => a.id)).toEqual(["pol-rel-high", "pol-rel-low"]);
  });

  it("normalizes legacy/ampersand ad_type aliases consistently across Web & Edge and excludes admin posts from bidding", () => {
    const edgeCategoryPool = loadEdgeModule(
      path.resolve(__dirname, "../../supabase/functions/_shared/categoryPool.ts")
    );
    const cases: Array<[Record<string, any>, string]> = [
      [{ ad_type: "Creators & Artist" }, "creators_and_artist"],
      [{ ad_type: "Creators&Artist" }, "creators_and_artist"],
      [{ ad_type: "creators_and_artists" }, "creators_and_artist"],
      [{ ad_type: "creator" }, "creators_and_artist"],
      [{ ad_type: "product" }, "product_sales"],
      [{ ad_type: "Religion" }, "politics"],
      [{ ad_type: "admin_broadcast", is_admin_post: false }, "platform"],
      [{ ad_type: "politics", is_admin_post: true }, "platform"],
    ];
    for (const [ad, expected] of cases) {
      expect(resolveAdPoolCategory(ad)).toBe(expected);
      expect(edgeCategoryPool.resolveAdPoolCategoryEdge(ad)).toBe(expected);
    }

    const adminWithStaleBid = {
      is_admin_post: true,
      is_bidded: true,
      bid_price: 999,
      cost_per_impression: 0,
    };
    expect(isBiddedAdCandidate(adminWithStaleBid)).toBe(false);
    expect(edgeCategoryPool.isBiddedAdCandidateEdge(adminWithStaleBid)).toBe(false);

    // bidded_ads.industry & Redis bids:zset:${cat} agree even when adType is omitted
    expect(resolveBidZsetCategory(null, ["Technology"], false)).toBe("business");
    expect(edgeCategoryPool.resolveBidZsetCategoryEdge(null, ["Technology"], false)).toBe("business");
    expect(resolveBidZsetCategory("Creators & Artist", ["Art"], false)).toBe("creators_and_artist");
    expect(edgeCategoryPool.resolveBidZsetCategoryEdge("Creators & Artist", ["Art"], false)).toBe("creators_and_artist");
    expect(resolveBidZsetCategory("Religion", null, false)).toBe("politics");
    expect(edgeCategoryPool.resolveBidZsetCategoryEdge("Religion", null, false)).toBe("politics");
  });

  it("evictAdFromRedisCategoryPools non-pipeline fallback clears targeting_all and category-only keys", async () => {
    const zremCalls: Array<[string, string]> = [];
    const nonPipeRedis = {
      zrem: async (key: string, member: string) => {
        zremCalls.push([key, member]);
        return 1;
      },
    };
    await evictAdFromRedisCategoryPools(nonPipeRedis, "ad-pol-7", {
      adType: "politics",
      country: "Nigeria",
    });
    expect(zremCalls).toContainEqual(["bids:zset:politics", "ad-pol-7"]);
    expect(zremCalls).toContainEqual(["pool:cat:zset:nigeria:politics", "ad-pol-7"]);
    expect(zremCalls).toContainEqual(["pool:cat:zset:politics", "ad-pol-7"]);
    expect(zremCalls).toContainEqual(["pool:cat:zset:nigeria:targeting_all", "ad-pol-7"]);
    expect(zremCalls).toContainEqual(["pool:cat:zset:__global__:targeting_all", "ad-pol-7"]);
  });

  it("loadSharedActiveAdsForCountry rejects stale wrong-category entries on L2 Redis ZSET hit and refreshes from DB", async () => {
    vi.resetModules();
    let dbCalls = 0;
    const staleIndividual = makeAd({ id: "wrong-cat-1", ad_type: "individual", bid_price: 500, is_bidded: true });
    const realPolitics = makeAd({ id: "pol-real-1", ad_type: "politics", cost_per_impression: 748, is_bidded: false });

    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        zrevrange: vi.fn(async (key: string) => (key.endsWith(":politics") ? ["wrong-cat-1"] : [])),
        mget: vi.fn(async (keys: string[]) =>
          keys[0] === "ad:detail:wrong-cat-1" ? [JSON.stringify(staleIndividual)] : []
        ),
        smismember: vi.fn(async () => []),
        pipeline: vi.fn(() => {
          const pipe: any = {
            del: vi.fn(() => pipe),
            zadd: vi.fn(() => pipe),
            set: vi.fn(() => pipe),
            expire: vi.fn(() => pipe),
            exec: vi.fn(async () => []),
          };
          return pipe;
        }),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      registerL1FeedEvictionHandler: vi.fn(),
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      supabaseReadOnly: {
        from: vi.fn(() => {
          let isPolitics = false;
          const chain: any = {
            select: () => chain,
            is: () => chain,
            eq: () => chain,
            or: (expr: string) => {
              if (expr.includes("ad_type.eq.politics")) isPolitics = true;
              return chain;
            },
            order: () => chain,
            limit: async () => {
              dbCalls++;
              return { data: isPolitics ? [realPolitics] : [], error: null };
            },
          };
          return chain;
        }),
      },
    }));

    const { loadSharedActiveAdsForCountry } = await import("../feed/poolLoader");
    const pool = await loadSharedActiveAdsForCountry("Nigeria", ["politics"]);
    expect(dbCalls).toBeGreaterThan(0);
    expect(pool.map((a: any) => a.id)).toEqual(["pol-real-1"]);
  });
});

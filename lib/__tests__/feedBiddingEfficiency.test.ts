import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { buildOrderedCandidateFeed } from "../feed/feedRankerAndInterleaver";
import { getAuctionPoolScore } from "../feed/poolLoader";
import { rankAndFilterTargetedAds } from "../targeting/ranker";

const NOW_MS = Date.now();
const TODAY = new Date(NOW_MS).toISOString().slice(0, 10);

function makeAd(overrides: Record<string, any>) {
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

describe("Feed bidding efficiency, lossless advertiser dedup & SQL parity", () => {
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
    // Previously `a2` was permanently dropped and `a1, a3` appeared back-to-back!
    expect(ids).toHaveLength(4);
    expect(new Set(ids)).toEqual(new Set(["a1", "a2", "a3", "b1"]));
    expect(ids).toEqual(["a1", "b1", "a2", "a3"]);
  });

  it("ranks floor+1 bidded ads strictly above unbidded higher-tier floor ads in ZSET pool score and feed ranker", () => {
    const biddedIndividual = makeAd({
      id: "ind-bidded-26",
      user_email: "ind@example.com",
      cost_per_impression: 25,
      bid_price: 26,
      is_bidded: true,
    });
    const floorPolitics = makeAd({
      id: "pol-floor-748",
      user_email: "pol@example.com",
      cost_per_impression: 748,
      bid_price: null,
      is_bidded: false,
    });

    expect(getAuctionPoolScore(biddedIndividual)).toBeGreaterThan(
      getAuctionPoolScore(floorPolitics)
    );

    const ordered = buildOrderedCandidateFeed({
      rawAds: [floorPolitics, biddedIndividual],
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

    expect(ordered.map((a) => a.id)).toEqual(["ind-bidded-26", "pol-floor-748"]);

    const targetedRanked = rankAndFilterTargetedAds(
      [floorPolitics, biddedIndividual],
      { email: "viewer@example.com", country: "Nigeria" },
      { allowNearestFallback: false }
    );
    expect(targetedRanked.map((a) => a.id)).toEqual(["ind-bidded-26", "pol-floor-748"]);
  });

  it("ensures highestBid+1 strictly beats highestBid even when older than 24h", () => {
    const olderHigherBid = makeAd({
      id: "bid-101-old",
      user_email: "old@example.com",
      cost_per_impression: 25,
      bid_price: 101,
      is_bidded: true,
      created_at: new Date(NOW_MS - 3 * 86_400_000).toISOString(),
    });
    const newerLowerBid = makeAd({
      id: "bid-100-new",
      user_email: "new@example.com",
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

  it("enforces 3:1 bidded-to-floor anti-starvation interleaving", () => {
    const rawAds = [
      makeAd({ id: "b1", user_email: "u1@example.com", is_bidded: true, bid_price: 500 }),
      makeAd({ id: "b2", user_email: "u2@example.com", is_bidded: true, bid_price: 400 }),
      makeAd({ id: "b3", user_email: "u3@example.com", is_bidded: true, bid_price: 300 }),
      makeAd({ id: "b4", user_email: "u4@example.com", is_bidded: true, bid_price: 200 }),
      makeAd({ id: "f1", user_email: "u5@example.com", is_bidded: false, cost_per_impression: 748 }),
      makeAd({ id: "f2", user_email: "u6@example.com", is_bidded: false, cost_per_impression: 76 }),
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

  it("Edge targetingRank fixes the same ad-drop swap bug and ranks bidded above floor", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../../supabase/functions/_shared/targetingRank.ts"),
      "utf8"
    );
    expect(src).toContain("pickNextDeduped");
    expect(src).not.toContain("biddedTier[bIdx] = candidate;");
    expect(src).toContain("isBiddedCandidate");
  });

  it("SQL migration 20261220030000 orders bidded tier strictly by auction_bid DESC before raw_score", () => {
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
});

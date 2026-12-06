import { NGN_AD_RATES, getCanonicalHighlightFloorRateNgn } from "@/lib/utils/currency";
import type {
  AdFinancialSummary,
  BoostHighlightPriceIndex,
  CategoryMarketBoardRow,
  DemandHeatLevel,
  MarketRateSnapshot,
} from "./adminMarketTypes";
import { computeHighlightFinancials, round2, toPosInt, toPosNum } from "./adminMarketPrimitives";

const MARKET_BOARD_CATEGORY_ORDER: Array<{ category: string; label: string }> = [
  { category: "business", label: "Business" },
  { category: "product_sales", label: "Product Sales" },
  { category: "creators_and_artist", label: "Creators & Artists" },
  { category: "individual", label: "Individual" },
  { category: "government", label: "Government" },
  { category: "politics", label: "Politics" },
  { category: "highlights", label: "Highlights" },
];

export function normalizeMarketCategorySlug(raw: unknown): string {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "business" || s === "corporate" || s === "general") return "business";
  if (["product", "product_sales", "products", "sales"].includes(s)) return "product_sales";
  if (["creator", "creators", "creators_artist", "creators_and_artist", "artist"].includes(s)) {
    return "creators_and_artist";
  }
  if (s === "individual" || s === "personal") return "individual";
  if (s === "government" || s === "gov") return "government";
  if (s === "politics" || s === "political") return "politics";
  if (s === "highlights" || s === "business_highlights") return "highlights";
  return s || "business";
}

export function computeDemandHeat(
  activeBidsCount: number,
  highestRate: number,
  floorRate: number,
  activeBoostSpend: number = 0
): DemandHeatLevel {
  const safeFloor = floorRate > 0 ? floorRate : 1;
  const premiumRatio = Math.max(0, (highestRate - safeFloor) / safeFloor);
  if (activeBidsCount >= 8 || premiumRatio >= 0.5) return "Surging";
  if (activeBidsCount >= 3 || premiumRatio >= 0.15) return "High";
  if (activeBidsCount >= 1 || premiumRatio > 0 || activeBoostSpend > 0) return "Steady";
  return "Quiet";
}

/**
 * Computes Admin-only Category Attention Market Board rows for
 * Business, Product Sales, Creators & Artists, Individual, Government, Politics, and Highlights.
 */
export function computeCategoryMarketBoard(input: {
  marketRates?: Record<string, MarketRateSnapshot>;
  activeAds?: AdFinancialSummary[];
  activeHighlights?: Array<Record<string, any>>;
}): CategoryMarketBoardRow[] {
  const rates = input.marketRates || {};
  const activeAds = input.activeAds || [];
  const activeHighlights = input.activeHighlights || [];

  const adStatsByCat = new Map<
    string,
    { maxBid: number; bidsCount: number; boostSpend: number }
  >();
  for (const ad of activeAds) {
    if (ad.isAdminPost || ad.status === "concluded") continue;
    const cat = normalizeMarketCategorySlug(ad.adType);
    const cur = adStatsByCat.get(cat) || { maxBid: 0, bidsCount: 0, boostSpend: 0 };
    if (ad.isBidded) {
      cur.bidsCount += 1;
      if (ad.bidPrice > cur.maxBid) cur.maxBid = ad.bidPrice;
    }
    cur.boostSpend = round2(cur.boostSpend + toPosNum(ad.boostedAmount));
    adStatsByCat.set(cat, cur);
  }

  let hlMaxBid = 0;
  let hlBidsCount = 0;
  let hlBoostSpend = 0;
  const hlFloor = getCanonicalHighlightFloorRateNgn("Nigeria", "status");
  for (const hl of activeHighlights) {
    const fin = computeHighlightFinancials(hl);
    if (fin.isAdminPost) continue;
    if (fin.isBidded) {
      hlBidsCount += 1;
      const effBid = fin.bidPrice > 0 ? fin.bidPrice : hlFloor;
      if (effBid > hlMaxBid) hlMaxBid = effBid;
    }
    hlBoostSpend = round2(hlBoostSpend + fin.boostedSpend);
  }

  return MARKET_BOARD_CATEGORY_ORDER.map(({ category, label }) => {
    if (category === "highlights") {
      const floorRate = round2(hlFloor);
      const highestBid = round2(Math.max(floorRate, hlMaxBid));
      const changePct =
        floorRate > 0 ? round2(((highestBid - floorRate) / floorRate) * 100) : 0;
      return {
        category,
        label,
        floorRate,
        highestBid,
        activeBidsCount: hlBidsCount,
        demandHeat: computeDemandHeat(hlBidsCount, highestBid, floorRate, hlBoostSpend),
        changePct,
        activeBoostSpend: hlBoostSpend,
      };
    }

    const rpcRate = rates[category] || rates[normalizeMarketCategorySlug(category)];
    const catAds = adStatsByCat.get(category) || { maxBid: 0, bidsCount: 0, boostSpend: 0 };
    const defaultFloor = NGN_AD_RATES[category] ?? 15;
    const floorRate = round2(
      toPosNum(rpcRate?.floorPrice) > 0 ? toPosNum(rpcRate?.floorPrice) : defaultFloor
    );
    const activeBidsCount = Math.max(toPosInt(rpcRate?.totalBids), catAds.bidsCount);
    const rpcHighest = toPosNum(rpcRate?.highestBid);
    const highestBid = round2(Math.max(floorRate, rpcHighest, catAds.maxBid));
    const changePct =
      floorRate > 0 ? round2(((highestBid - floorRate) / floorRate) * 100) : 0;

    return {
      category,
      label,
      floorRate,
      highestBid,
      activeBidsCount,
      demandHeat: computeDemandHeat(
        activeBidsCount,
        highestBid,
        floorRate,
        catAds.boostSpend
      ),
      changePct,
      activeBoostSpend: catAds.boostSpend,
    };
  });
}

/**
 * Computes Admin-only Boost & Highlight Price Index comparing canonical highlight floor
 * against live active highlight & boost clearing rates.
 */
export function computeBoostHighlightPriceIndex(input: {
  activeAds?: AdFinancialSummary[];
  activeHighlights?: Array<Record<string, any>>;
}): BoostHighlightPriceIndex {
  const highlightFloorRate = round2(getCanonicalHighlightFloorRateNgn("Nigeria", "status"));
  const activeAds = input.activeAds || [];
  const activeHighlights = input.activeHighlights || [];

  const clearingSamples: number[] = [];
  let activeBoostedCount = 0;
  let totalBoostSpend = 0;

  for (const hl of activeHighlights) {
    const fin = computeHighlightFinancials(hl);
    if (fin.isAdminPost) continue;
    const days = Math.max(1, toPosInt(hl?.campaign_days) || 1);
    const dailyClearing = round2(Math.max(highlightFloorRate, fin.spend / days));
    if (fin.boostedSpend > 0 || fin.isBidded) {
      activeBoostedCount += 1;
    }
    totalBoostSpend = round2(totalBoostSpend + fin.boostedSpend);
    clearingSamples.push(dailyClearing);
  }

  for (const ad of activeAds) {
    if (ad.isAdminPost || ad.status === "concluded") continue;
    if (ad.boostedAmount > 0) {
      activeBoostedCount += 1;
      totalBoostSpend = round2(totalBoostSpend + ad.boostedAmount);
      if (clearingSamples.length === 0) {
        clearingSamples.push(round2(highlightFloorRate + ad.boostedAmount));
      }
    }
  }

  const activeBoostClearingRate =
    clearingSamples.length > 0
      ? round2(clearingSamples.reduce((a, b) => a + b, 0) / clearingSamples.length)
      : highlightFloorRate;
  const changePct =
    highlightFloorRate > 0
      ? round2(((activeBoostClearingRate - highlightFloorRate) / highlightFloorRate) * 100)
      : 0;

  return {
    highlightFloorRate,
    activeBoostClearingRate,
    activeBoostedCount,
    demandHeat: computeDemandHeat(
      activeBoostedCount,
      activeBoostClearingRate,
      highlightFloorRate,
      totalBoostSpend
    ),
    changePct,
  };
}

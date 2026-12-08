import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { getCachedUserCampaigns, setCachedUserCampaigns } from "@/lib/utils/cache";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { cleanupExpiredApprovedCampaigns } from "@/lib/services/cleanupService";
import { triggerSelfHealingJobsIfDue } from "@/lib/services/cronOrchestrator";
import {
  overlayPendingCampaignMetrics,
  overlayPendingHighlightMetrics,
  getPendingImpressionDeltas,
  getPendingClickDeltas,
  CanonicalClickType,
} from "@/lib/impressionBuffer";
import {
  overlayCampaignBookmarkCounts,
} from "@/lib/bookmarks/bookmarkService";
import { signBookmarkSendToken } from "@/lib/bookmarks/sendToken";
import { getBookmarkRestrictionStatus } from "@/lib/bookmarks/bookmarkRestrictionGuard";
import { buildCampaignAnalyticsPayload } from "@/lib/ads/campaignAnalytics";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

function computeWeakEtag(payload: unknown): string {
  const hash = crypto.createHash("sha384").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
  return `W/"${hash}"`;
}

function normalizeAdminStatement(item: any): any {
  if (!item || typeof item !== "object") return item;
  const stmt = item.admin_statement;
  if (typeof stmt === "string") {
    const trimmed = stmt.trim();
    if (/^status:\s*pending_review$/i.test(trimmed) || trimmed === "pending_review" || trimmed === "STATUS:pending_review") {
      return { ...item, admin_statement: "Status: Pending review" };
    }
    if (trimmed.startsWith("STATUS:")) {
      const rest = trimmed.replace(/^STATUS:\s*/i, "").trim();
      return { ...item, admin_statement: rest === "pending_review" ? "Status: Pending review" : `Status: ${rest}` };
    }
  }
  return item;
}

function stripInternalFlags<T extends Record<string, any>>(items: T[]): T[] {
  return items.map((item) => {
    if (!item || typeof item !== "object" || !("_pendingMetricsOverlaid" in item)) return item;
    const { _pendingMetricsOverlaid: _ignored, ...clean } = item;
    return clean as T;
  });
}

async function applyLiveOverlaysAndAnalytics(base: {
  adsQueue: any[];
  adsActive: any[];
  highlightsQueue: any[];
  highlightsActive: any[];
  ratedAdIds: string[];
  reportsMap: Record<string, number>;
  dismissalsMap: Record<string, number>;
  advertiserBlockCount: number;
  adIds: string[];
}, ownerEmail?: string) {
  const todayUtc = new Date().toISOString().slice(0, 10);
  const [
    overlaidAdsQueue,
    overlaidAdsActive,
    overlaidHighlightsQueue,
    overlaidHighlightsActive,
    pendingImpressionDeltas,
    pendingClickDeltas,
  ] = await Promise.all([
    overlayPendingCampaignMetrics(base.adsQueue, { includeFraud: true, includeL1: true, todayUtc }),
    overlayPendingCampaignMetrics(base.adsActive, { includeFraud: true, includeL1: true, todayUtc }),
    overlayPendingHighlightMetrics(base.highlightsQueue),
    overlayPendingHighlightMetrics(base.highlightsActive),
    getPendingImpressionDeltas(base.adIds, { includeL1: true }).catch(() => ({} as Record<string, number>)),
    getPendingClickDeltas(base.adIds, { includeL1: true }).catch(
      () => ({} as Record<string, Partial<Record<CanonicalClickType, number>>>)
    ),
  ]);

  const { analyticsSeries, analyticsSummary, adAnalyticsMap } = await buildCampaignAnalyticsPayload({
    supabase: supabaseReadOnly,
    adIds: base.adIds,
    adsQueue: overlaidAdsQueue,
    adsActive: overlaidAdsActive,
    pendingImpressionDeltas,
    pendingClickDeltas,
  });

    const [
      finalAdsQueue,
      finalAdsActive,
      bookmarkRestriction,
    ] = await Promise.all([
      overlayCampaignBookmarkCounts(stripInternalFlags(overlaidAdsQueue)),
      overlayCampaignBookmarkCounts(stripInternalFlags(overlaidAdsActive)),
      ownerEmail ? getBookmarkRestrictionStatus(ownerEmail).catch(() => null) : Promise.resolve(null),
    ]);

  const adsActiveWithSendTokens = ownerEmail
    ? finalAdsActive.map((ad: any) => {
        if (!ad || !ad.id) return ad;
        const bookmarkCount = Number(ad.bookmark_count || 0);
        const targetImps = Number(ad.impressions || 0);
        const deliveredImps = Number(ad.impression_count || 0);
        const isActive =
          !ad.completed_at &&
          !ad.is_paused &&
          (targetImps <= 0 || deliveredImps < targetImps);
        if (!isActive || bookmarkCount <= 0) return ad;
        const token = signBookmarkSendToken(String(ad.id), ownerEmail, bookmarkCount);
        return token ? { ...ad, bookmark_send_token: token } : ad;
      })
    : finalAdsActive;

  return {
    adsQueue: finalAdsQueue,
    adsActive: adsActiveWithSendTokens,
    highlightsQueue: overlaidHighlightsQueue,
    highlightsActive: overlaidHighlightsActive,
    ratedAdIds: base.ratedAdIds,
    reportsMap: base.reportsMap,
    dismissalsMap: base.dismissalsMap,
    advertiserBlockCount: base.advertiserBlockCount,
    bookmarkRestriction,
    analyticsSeries,
    analyticsSummary,
    adAnalyticsMap,
  };
}

export async function GET(req: NextRequest) {
  // Edge Rate Limiting: max 60 requests/minute per IP
  const rateLimit = await checkRateLimit(req, {
    limit: 60,
    windowSeconds: 60,
    identifierPrefix: "campaigns",
  });
  if (!rateLimit.allowed && rateLimit.response) {
    return rateLimit.response;
  }

  try {
    const url = new URL(req.url);
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });

    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const forceRefresh = url.searchParams.get("refresh") === "true";
    const ifNoneMatch = req.headers.get("if-none-match");

    // 1. Check Redis Cache, ALWAYS re-overlaying live un-flushed Redis/L1 counters so counts never snap back or lag
    if (!forceRefresh) {
      const cachedData: any = await getCachedUserCampaigns(emailLower);
      if (cachedData) {
        const livePayload = cachedData.__rawCampaignCacheV2
          ? await applyLiveOverlaysAndAnalytics(cachedData.base, emailLower)
          : cachedData;
        const etag = computeWeakEtag(livePayload);
        if (ifNoneMatch && ifNoneMatch === etag) {
          return new NextResponse(null, {
            status: 304,
            headers: { ...NO_STORE_HEADERS, ETag: etag, "X-Cache": "HIT" },
          });
        }
        return NextResponse.json(livePayload, {
          headers: {
            ...NO_STORE_HEADERS,
            ETag: etag,
            "X-Cache": "HIT",
          },
        });
      }
    }

    // Self-healing JIT background cleanup only runs on cache miss or forceRefresh
    if (forceRefresh) {
      cleanupExpiredApprovedCampaigns().catch(() => {});
      triggerSelfHealingJobsIfDue().catch(() => {});
    }

    // 2. Query all queues in parallel on read replica database using B-tree indexed lookups
    // Only completed ads from the last 72 hours are relevant (older are omitted from UI)
    const seventyTwoHoursAgo = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();

    const [
      adsQueue,
      adsActiveReal,
      adsCompleted,
      highlightsQueue,
      highlightsActive,
      ratingsData,
      advBlockRes,
      boostPaymentsRes,
    ] = await Promise.all([
      supabaseReadOnly
        .from("adds")
        .select("*")
        .eq("user_email", emailLower)
        .is("completed_at", null)
        .order("created_at", { ascending: false })
        .limit(100),
      supabaseReadOnly
        .from("addsactive")
        .select("*")
        .eq("user_email", emailLower)
        .order("created_at", { ascending: false })
        .limit(100),
      supabaseReadOnly
        .from("completed_ads")
        .select("*")
        .eq("user_email", emailLower)
        .gte("completed_at", seventyTwoHoursAgo)
        .order("completed_at", { ascending: false })
        .limit(50),
      supabaseReadOnly
        .from("news")
        .select("*")
        .eq("user_email", emailLower)
        .order("created_at", { ascending: false })
        .limit(100),
      supabaseReadOnly
        .from("newsactive")
        .select("*")
        .eq("user_email", emailLower)
        .order("created_at", { ascending: false })
        .limit(100),
      supabaseReadOnly
        .from("completed_ads_ratings")
        .select("ad_id")
        .eq("advertiser_email", emailLower)
        .limit(200),
      supabaseReadOnly
        .from("blocked_advertisers")
        .select("id", { count: "exact", head: true })
        .eq("advertiser_email", emailLower),
      supabaseReadOnly
        .from("payments")
        .select("amount, created_at, type, metadata")
        .eq("user_email", emailLower)
        .eq("status", "success")
        .in("type", ["boost_campaign", "boost_highlight", "boost"])
        .order("created_at", { ascending: false })
        .limit(200),
    ]);

    // Sum all boost payments per targetId (parity with Edge manageBoostAndList.ts)
    const boostMap: Record<string, { boosted_amount: number; boosted_at: string; is_boosted: boolean }> = {};
    if (boostPaymentsRes.data) {
      for (const p of boostPaymentsRes.data) {
        const meta = typeof p.metadata === "object" && p.metadata !== null ? (p.metadata as Record<string, any>) : {};
        const targetId = String(meta.ad_id || meta.adId || meta.highlight_id || meta.highlightId || "");
        if (!targetId) continue;
        const prev = boostMap[targetId];
        boostMap[targetId] = {
          boosted_amount: Math.round(((prev?.boosted_amount || 0) + Number(p.amount || 0)) * 100) / 100,
          boosted_at: prev?.boosted_at || p.created_at,
          is_boosted: true,
        };
      }
    }

    // Deduplicate active + recently completed ads by ID (preferring addsactive row)
    const seenActiveIds = new Set<string>();
    const combinedActive: any[] = [];
    for (const ad of [...(adsActiveReal.data || []), ...(adsCompleted.data || [])]) {
      const id = ad?.id ? String(ad.id) : "";
      if (id) {
        if (seenActiveIds.has(id)) continue;
        seenActiveIds.add(id);
      }
      combinedActive.push(ad);
    }

    const adIds: string[] = Array.from(
      new Set(
        [
          ...(adsQueue.data || []).map((a: any) => a.id),
          ...combinedActive.map((a: any) => a.id),
        ].filter(Boolean)
      )
    );

    const reportsMap: Record<string, number> = {};
    const dismissalsMap: Record<string, number> = {};
    const advertiserBlockCount = advBlockRes.count || 0;

    if (adIds.length > 0) {
      let usedModerationRpc = false;
      if (typeof supabaseReadOnly.rpc === "function") {
        try {
          const { data: modData, error: modErr } = await supabaseReadOnly.rpc(
            "get_campaign_moderation_counts",
            { p_ad_ids: adIds.slice(0, 500) }
          );
          if (!modErr && modData && typeof modData === "object") {
            const rawReports = (modData as any).reportsMap || {};
            const rawDismissals = (modData as any).dismissalsMap || {};
            for (const [k, v] of Object.entries(rawReports)) {
              const cnt = Math.max(0, Number(v || 0));
              if (k && cnt > 0) reportsMap[k] = cnt;
            }
            for (const [k, v] of Object.entries(rawDismissals)) {
              const cnt = Math.max(0, Number(v || 0));
              if (k && cnt > 0) dismissalsMap[k] = cnt;
            }
            usedModerationRpc = true;
          }
        } catch {}
      }

      if (!usedModerationRpc) {
        const [reportsRes, blockedAdsRes] = await Promise.all([
          supabaseReadOnly.from("ad_reports").select("ad_id").in("ad_id", adIds).limit(5000),
          supabaseReadOnly.from("blocked_ads").select("ad_id").in("ad_id", adIds).limit(5000),
        ]);
        if (reportsRes.data) {
          for (const r of reportsRes.data) {
            if (r.ad_id) reportsMap[r.ad_id] = (reportsMap[r.ad_id] || 0) + 1;
          }
        }
        if (blockedAdsRes.data) {
          for (const b of blockedAdsRes.data) {
            if (b.ad_id) dismissalsMap[b.ad_id] = (dismissalsMap[b.ad_id] || 0) + 1;
          }
        }
      }
    }

    const ratedAdIds = (ratingsData.data || []).map((r: { ad_id: string }) => r.ad_id);

    const attachBaseBoostAndStatement = (item: any) => {
      if (!item) return item;
      const boostInfo = item.id ? boostMap[String(item.id)] : undefined;
      const rawStyle = String(item.post_style || "").trim().toLowerCase();
      const postStyle = rawStyle === "plain" || rawStyle === "branded" ? rawStyle : "standard";
      const customBrandName =
        typeof item.custom_brand_name === "string" && item.custom_brand_name.trim()
          ? item.custom_brand_name.trim()
          : typeof item.custom_sponsor_name === "string" && item.custom_sponsor_name.trim()
          ? item.custom_sponsor_name.trim()
          : null;
      const customLogoUrl =
        typeof item.custom_logo_url === "string" && item.custom_logo_url.trim()
          ? item.custom_logo_url.trim()
          : typeof item.custom_sponsor_logo === "string" && item.custom_sponsor_logo.trim()
          ? item.custom_sponsor_logo.trim()
          : null;
      const withBoost = {
        ...item,
        post_style: postStyle,
        custom_brand_name: customBrandName,
        custom_logo_url: customLogoUrl,
        ...(boostInfo
          ? {
              is_boosted: true,
              boosted_amount: boostInfo.boosted_amount,
              boosted_at: boostInfo.boosted_at,
            }
          : {}),
      };
      return normalizeAdminStatement(withBoost);
    };

    const baseSnapshot = {
      adsQueue: (adsQueue.data || []).map(attachBaseBoostAndStatement),
      adsActive: combinedActive.map(attachBaseBoostAndStatement),
      highlightsQueue: (highlightsQueue.data || []).map(attachBaseBoostAndStatement),
      highlightsActive: (highlightsActive.data || []).map(attachBaseBoostAndStatement),
      ratedAdIds,
      reportsMap,
      dismissalsMap,
      advertiserBlockCount,
      adIds,
    };

    const result = await applyLiveOverlaysAndAnalytics(baseSnapshot, emailLower);

    // 3. Cache the pre-overlay DB snapshot in Redis (30s TTL) so subsequent HITs re-overlay fresh Redis/L1 deltas
    setCachedUserCampaigns(emailLower, {
      __rawCampaignCacheV2: true,
      base: baseSnapshot,
    }).catch(() => {});

    const etag = computeWeakEtag(result);
    if (!forceRefresh && ifNoneMatch && ifNoneMatch === etag) {
      return new NextResponse(null, {
        status: 304,
        headers: { ...NO_STORE_HEADERS, ETag: etag, "X-Cache": "MISS" },
      });
    }

    return NextResponse.json(result, {
      headers: {
        ...NO_STORE_HEADERS,
        ETag: etag,
        "X-Cache": "MISS",
      },
    });
  } catch (err: any) {
    console.error("❌ Unexpected error in GET /api/campaigns:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}

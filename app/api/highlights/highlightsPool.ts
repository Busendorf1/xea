import { NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { registerL1HighlightsEvictionHandler } from "@/lib/utils/cache";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { isHighlightCurrentlyActive } from "@/lib/highlights/highlightLifecycle";
import { hydratePublisherProfiles } from "../../../lib/feed/publisherProfiles";
import type { AdvertiserProfile } from "@/types/ads";

const SHARED_POOL_REDIS_KEY = "highlights:active_pool:v3";
const SHARED_POOL_TTL_SECONDS = 45;
const SHARED_POOL_L1_TTL_MS = 30 * 1000;

let l1SharedHighlightsPool: { rows: any[]; expiresAt: number } | null = null;
let inFlightPoolPromise: Promise<any[]> | null = null;
let lastExpiredHighlightCleanupMs = 0;

export async function hydrateHighlightProfiles(
  highlights: Array<{ user_email?: string | null }>
): Promise<Record<string, AdvertiserProfile>> {
  const publisherEmails = Array.from(
    new Set(
      (highlights || [])
        .map((h) => (typeof h?.user_email === "string" ? h.user_email.trim() : ""))
        .filter(Boolean)
    )
  );
  const profilesMap: Record<string, AdvertiserProfile> = {};
  if (publisherEmails.length > 0 && typeof hydratePublisherProfiles === "function") {
    try {
      await hydratePublisherProfiles(publisherEmails, profilesMap);
    } catch (profileErr) {
      console.warn("⚠️ Highlight publisher profile hydration notice:", profileErr);
    }
  }
  return profilesMap;
}

/**
 * Immediately invalidates the shared L1 and L2 highlights pool when a highlight is created, approved, or boosted.
 */
function invalidateSharedHighlightsPoolInternal() {
  l1SharedHighlightsPool = null;
  if (isRedisReady()) {
    redisConnection.del(SHARED_POOL_REDIS_KEY).catch(() => {});
  }
}
registerL1HighlightsEvictionHandler(invalidateSharedHighlightsPoolInternal);

/**
 * Single-Flight Shared Active Highlights Pool Loader (L1 Memory -> L2 Redis -> Bounded Indexed DB Query).
 * Collapses millions of unique user interest permutations into 1 shared DB query every 45 seconds.
 */
export async function loadActiveHighlightsPool(): Promise<any[]> {
  const now = Date.now();
  if (l1SharedHighlightsPool && now < l1SharedHighlightsPool.expiresAt) {
    return l1SharedHighlightsPool.rows;
  }

  if (inFlightPoolPromise) {
    return inFlightPoolPromise;
  }

  inFlightPoolPromise = (async () => {
    try {
      if (isRedisReady()) {
        try {
          const cachedPoolStr = await redisConnection.get(SHARED_POOL_REDIS_KEY);
          if (cachedPoolStr) {
            const parsed = JSON.parse(cachedPoolStr);
            if (Array.isArray(parsed)) {
              l1SharedHighlightsPool = {
                rows: parsed,
                expiresAt: Date.now() + SHARED_POOL_L1_TTL_MS,
              };
              return parsed;
            }
          }
        } catch {}
      }

      // Query up to 90 days back to match max allowed campaign_days (90)
      const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();

      let rawHighlights: any[] = [];
      const { data: primaryData, error } = await supabaseReadOnly
        .from("newsactive")
        .select(
          "id, title, content, image_url, interest, created_at, scheduled_start_at, scheduled_end_at, expires_at, user_email, country, state, province, is_bidded, bid_price, is_boosted, boosted_amount, boosted_at, campaign_days, is_paused, admin_statement, is_ai_content, impression_count, is_admin_post, post_style, custom_brand_name, custom_logo_url, custom_sponsor_name, custom_sponsor_handle, custom_sponsor_logo, highlight_type, daily_retarget_cap, broadening_stage, target_behavior_segments, target_user_emails"
        )
        .or("is_paused.eq.false,is_paused.is.null")
        .gte("created_at", ninetyDaysAgo)
        .order("is_bidded", { ascending: false })
        .order("bid_price", { ascending: false })
        .order("created_at", { ascending: false })
        .limit(300);

      if (error && (error.code === "42703" || error.message?.includes("does not exist"))) {
        const fallbackRes = await supabaseReadOnly
          .from("newsactive")
          .select(
            "id, title, content, image_url, interest, created_at, user_email, country, state, province, is_bidded, bid_price, campaign_days, is_paused, admin_statement, is_ai_content, highlight_type, daily_retarget_cap, broadening_stage"
          )
          .or("is_paused.eq.false,is_paused.is.null")
          .gte("created_at", ninetyDaysAgo)
          .order("is_bidded", { ascending: false })
          .order("bid_price", { ascending: false })
          .order("created_at", { ascending: false })
          .limit(300);
        rawHighlights = fallbackRes.data || [];
      } else if (error) {
        console.error("❌ Error fetching highlights pool:", error);
        return l1SharedHighlightsPool?.rows || [];
      } else {
        rawHighlights = primaryData || [];
      }

      const nowMs = Date.now();
      const expiredIds: string[] = [];
      const activeHighlights = rawHighlights.filter((h: any) => {
        const createdMs = h.created_at ? new Date(h.created_at).getTime() : nowMs;
        const scheduledMs = h.scheduled_start_at ? new Date(h.scheduled_start_at).getTime() : NaN;
        const startMs = !isNaN(scheduledMs) && scheduledMs > 0 ? Math.max(createdMs, scheduledMs) : createdMs;
        const explicitEndMs = h.expires_at
          ? new Date(h.expires_at).getTime()
          : h.scheduled_end_at
          ? new Date(h.scheduled_end_at).getTime()
          : NaN;
        const days = Math.max(1, Math.min(90, Number(h.campaign_days || 1)));
        const endMs = !isNaN(explicitEndMs) && explicitEndMs > startMs ? explicitEndMs : startMs + days * 86_400_000;
        if (nowMs >= startMs && nowMs > endMs) {
          if (h.id) expiredIds.push(String(h.id));
          return false;
        }
        return true;
      });

      // Smooth non-blocking cleanup of expired highlights from newsactive (at most once per 60s)
      if (expiredIds.length > 0 && nowMs - lastExpiredHighlightCleanupMs > 60_000) {
        lastExpiredHighlightCleanupMs = nowMs;
        Promise.resolve()
          .then(async () => {
            const { data: fullExpired } = await supabaseAdmin
              .from("newsactive")
              .select("*")
              .in("id", expiredIds);
            if (Array.isArray(fullExpired) && fullExpired.length > 0) {
              const { archiveRowsToRecoveryTrash } = await import("@/lib/services/recoveryService");
              await archiveRowsToRecoveryTrash({
                actionType: "live_expired_highlight",
                sourceTable: "newsactive",
                rows: fullExpired,
                deletedBy: "pool:loadActiveHighlightsPool",
                reason: "Highlight expired during live feed read",
              });
            }
            await supabaseAdmin.from("newsactive").delete().in("id", expiredIds);
            if (Array.isArray(fullExpired) && fullExpired.length > 0) {
              const { purgeStorageMedia } = await import("@/lib/utils/storageCleaner");
              const mediaByOwner = new Map<string, string[]>();
              for (const row of fullExpired as any[]) {
                if (!row?.image_url) continue;
                const ownerKey = String(row.user_email || "__orphan_expired_hl__").toLowerCase().trim();
                const list = mediaByOwner.get(ownerKey) || [];
                list.push(String(row.image_url));
                mediaByOwner.set(ownerKey, list);
              }
              for (const [ownerKey, urls] of mediaByOwner.entries()) {
                await purgeStorageMedia(urls, "news", ownerKey).catch(() => {});
              }
            }
          })
          .catch(() => {});
      }

      l1SharedHighlightsPool = {
        rows: activeHighlights,
        expiresAt: Date.now() + SHARED_POOL_L1_TTL_MS,
      };

      if (isRedisReady()) {
        redisConnection
          .set(SHARED_POOL_REDIS_KEY, JSON.stringify(activeHighlights), "EX", SHARED_POOL_TTL_SECONDS)
          .catch(() => {});
      }

      return activeHighlights;
    } catch (poolErr) {
      console.error("❌ Unexpected error in loadActiveHighlightsPool:", poolErr);
      return l1SharedHighlightsPool?.rows || [];
    } finally {
      inFlightPoolPromise = null;
    }
  })();

  return inFlightPoolPromise;
}

/**
 * Query highest bid price for an interest to guide advertisers (cached 15s in Redis + Vercel Edge CDN).
 */
export async function handleHighestBidQuery(
  interestQuery: string,
  requestedTypeParam: string
): Promise<NextResponse> {
  const normalizedInterest = interestQuery.toLowerCase().trim();
  const typeFilter = requestedTypeParam === "feed" ? "feed" : requestedTypeParam === "status" ? "status" : "";
  const defaultFloor = typeFilter === "feed" ? 25000 : 1000;
  const interestKey = `hl:highest_bid:${typeFilter || "all"}:${normalizedInterest}`;
  const cdnHeaders = {
    "Cache-Control": "public, max-age=10, s-maxage=15, stale-while-revalidate=30",
    "CDN-Cache-Control": "public, s-maxage=15, stale-while-revalidate=30",
  };
  try {
    if (isRedisReady()) {
      const cachedBid = await redisConnection.get(interestKey);
      if (cachedBid !== null) {
        return NextResponse.json(
          { highestBid: parseFloat(cachedBid), interest: normalizedInterest },
          { headers: cdnHeaders }
        );
      }
    }

    const titleCaseInterest = normalizedInterest.replace(/\b\w/g, (ch) => ch.toUpperCase());
    const interestCandidates = Array.from(
      new Set([interestQuery.trim(), normalizedInterest, titleCaseInterest].filter(Boolean))
    );
    let topQuery = supabaseReadOnly
      .from("newsactive")
      .select(
        "bid_price, highlight_type, created_at, scheduled_start_at, scheduled_end_at, expires_at, campaign_days, is_paused, admin_statement"
      )
      .in("interest", interestCandidates)
      .eq("is_bidded", true)
      .or("is_paused.eq.false,is_paused.is.null")
      .order("bid_price", { ascending: false })
      .limit(15);
    if (typeFilter) {
      topQuery = topQuery.eq("highlight_type", typeFilter);
    }
    const { data: topBidRows } = await topQuery;

    const nowBidMs = Date.now();
    const activeTopBid = (topBidRows || []).find((row: any) => isHighlightCurrentlyActive(row, nowBidMs));
    const highestBid = activeTopBid?.bid_price
      ? Math.max(defaultFloor, parseFloat(activeTopBid.bid_price))
      : defaultFloor;
    if (isRedisReady()) {
      await redisConnection.set(interestKey, String(highestBid), "EX", 15).catch(() => {});
    }
    return NextResponse.json({ highestBid, interest: normalizedInterest }, { headers: cdnHeaders });
  } catch {
    return NextResponse.json({ highestBid: defaultFloor, interest: normalizedInterest }, { headers: cdnHeaders });
  }
}

import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { getCachedProfile, getCachedHighlights, setCachedHighlights, registerL1HighlightsEvictionHandler } from "@/lib/utils/cache";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { safeParseArray } from "@/lib/utils/parsers";
import { isHighlightCurrentlyActive, sortHighlightsByBidAndRecency } from "@/lib/highlights/highlightLifecycle";
import { hydratePublisherProfiles, sanitizePublicFeedItems } from "../../../lib/feed/publisherProfiles";
import { overlayPendingHighlightMetrics } from "@/lib/impressionBuffer";
import type { AdvertiserProfile } from "@/types/ads";
import {
  getUserBehavioralSnapshot,
  matchesBehavioralTargeting,
  UserBehavioralSnapshot,
} from "@/lib/targeting/behavioralSegments";

export const dynamic = "force-dynamic";

async function hydrateHighlightProfiles(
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

const SHARED_POOL_REDIS_KEY = "highlights:active_pool:v3";
const SHARED_POOL_TTL_SECONDS = 45;
const SHARED_POOL_L1_TTL_MS = 30 * 1000;

let l1SharedHighlightsPool: { rows: any[]; expiresAt: number } | null = null;
let inFlightPoolPromise: Promise<any[]> | null = null;
let lastExpiredHighlightCleanupMs = 0;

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
async function loadActiveHighlightsPool(): Promise<any[]> {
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
      const expiredMediaUrls: string[] = [];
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
          if (h.image_url) expiredMediaUrls.push(String(h.image_url));
          return false;
        }
        return true;
      });

      // Smooth non-blocking cleanup of expired highlights from newsactive (at most once per 60s)
      if (expiredIds.length > 0 && nowMs - lastExpiredHighlightCleanupMs > 60_000) {
        lastExpiredHighlightCleanupMs = nowMs;
        Promise.resolve()
          .then(async () => {
            if (expiredMediaUrls.length > 0) {
              const { purgeStorageMedia } = await import("@/lib/utils/storageCleaner");
              await purgeStorageMedia(expiredMediaUrls, "news").catch(() => {});
            }
            await supabaseAdmin.from("newsactive").delete().in("id", expiredIds);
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

export async function GET(req: NextRequest) {
  try {
    const rl = await checkRateLimit(req, {
      limit: 120,
      windowSeconds: 60,
      identifierPrefix: "highlights_get",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const { searchParams } = new URL(req.url);
    const highestBidQuery = searchParams.get("highestBid");
    const interestQuery = searchParams.get("interest");
    const requestedTypeParam = String(searchParams.get("highlightType") || "").trim().toLowerCase();

    // 0. Query highest bid price for an interest to guide advertisers (cached 15s in Redis + Vercel Edge CDN)
    if (highestBidQuery === "true" && interestQuery) {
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
          .select("bid_price, highlight_type, created_at, scheduled_start_at, scheduled_end_at, expires_at, campaign_days, is_paused, admin_statement")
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
        const highestBid = activeTopBid?.bid_price ? Math.max(defaultFloor, parseFloat(activeTopBid.bid_price)) : defaultFloor;
        if (isRedisReady()) {
          await redisConnection.set(interestKey, String(highestBid), "EX", 15).catch(() => {});
        }
        return NextResponse.json({ highestBid, interest: normalizedInterest }, { headers: cdnHeaders });
      } catch {
        return NextResponse.json({ highestBid: defaultFloor, interest: normalizedInterest }, { headers: cdnHeaders });
      }
    }

    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const interestsParam = searchParams.get("interests");
    const countryParam = searchParams.get("country");
    const stateParam = searchParams.get("state");
    const limitParam = searchParams.get("limit");
    const offsetParam = searchParams.get("offset");

    let limit: number | null = null;
    let offset = 0;
    if (limitParam) {
      const parsedLimit = parseInt(limitParam, 10);
      if (!isNaN(parsedLimit) && parsedLimit > 0) {
        limit = parsedLimit;
      }
    }
    if (offsetParam) {
      const parsedOffset = parseInt(offsetParam, 10);
      if (!isNaN(parsedOffset) && parsedOffset >= 0) {
        offset = parsedOffset;
      }
    }

    let interests: string[] = [];
    let resolvedCountry = countryParam ? countryParam.trim() : "";
    let resolvedState = stateParam ? stateParam.trim() : "";
    let resolvedCity = "";

    const emailKey = email.toLowerCase().trim();
    const dateStr = new Date().toISOString().split("T")[0];

    // Parallelize cached profile read & Redis daily highlight views hash read (<1ms)
    const [user, viewsHash] = await Promise.all([
      getCachedProfile(emailKey),
      isRedisReady()
        ? redisConnection.hgetall(`hl:views:${emailKey}:${dateStr}`).catch(() => null)
        : Promise.resolve(null),
    ]);

    let profileSource: any = user;
    if (!profileSource && !interestsParam) {
      const { data: dbUser } = await supabaseReadOnly
        .from("users")
        .select("interest, country, state, location, monetized")
        .eq("email", emailKey)
        .maybeSingle();
      if (dbUser) profileSource = dbUser;
    }

    const isViewerMonetized =
      profileSource?.monetized === "yes" ||
      profileSource?.monetized === "true" ||
      profileSource?.monetized === true;

    let behaviorSnapPromise: Promise<UserBehavioralSnapshot | null> | null = null;
    const filterBehavioralHighlights = async <T extends Record<string, any>>(rows: T[]): Promise<T[]> => {
      if (!Array.isArray(rows) || rows.length === 0) return rows;
      const needsSnap = rows.some(
        (r) => Array.isArray(r?.target_behavior_segments) && r.target_behavior_segments.length > 0
      );
      const needsAny =
        needsSnap ||
        rows.some((r) => Array.isArray(r?.target_user_emails) && r.target_user_emails.length > 0);
      if (!needsAny) return rows;

      if (!behaviorSnapPromise) {
        behaviorSnapPromise = getUserBehavioralSnapshot(emailKey).catch(() => null);
      }
      const snap = needsSnap ? await behaviorSnapPromise : null;
      return rows.filter((r) =>
        matchesBehavioralTargeting({
          segments: r.target_behavior_segments,
          targetEmails: r.target_user_emails,
          viewerEmail: emailKey,
          isMonetized: isViewerMonetized,
          snapshot: snap,
        })
      );
    };

    if (interestsParam) {
      interests = interestsParam.split(",").map((i) => i.trim()).filter(Boolean);
    } else if (profileSource?.interest) {
      interests = safeParseArray(profileSource.interest);
    }

    if (
      !resolvedCountry &&
      profileSource?.country &&
      String(profileSource.country).trim().toLowerCase() !== "placeholder"
    ) {
      resolvedCountry = String(profileSource.country).trim();
    }
    if (!resolvedState && profileSource?.state) {
      resolvedState = String(profileSource.state).trim();
    }
    if (profileSource?.location) {
      resolvedCity = String(profileSource.location).trim();
    }

    const userViewsMap: Record<string, number> = {};
    if (viewsHash && typeof viewsHash === "object") {
      Object.keys(viewsHash).forEach((hlId) => {
        userViewsMap[hlId] = parseInt(viewsHash[hlId] || "0", 10) || 0;
      });
    }

    // 1. Check L1/L2 Cache for exact targeting slice (filter out newly expired items + per-viewer behavioral targets)
    const cachedData = await getCachedHighlights(interests, resolvedCountry || null, resolvedState || null);
    if (cachedData) {
      const cacheNowMs = Date.now();
      const liveCached = await filterBehavioralHighlights(
        cachedData
          .filter((h: any) => isHighlightCurrentlyActive(h, cacheNowMs))
          .sort(sortHighlightsByBidAndRecency)
      );
      const personalizedCached = await overlayPendingHighlightMetrics(
        liveCached.map((h: any) => ({
          ...h,
          user_render_count: userViewsMap[h.id] || 0,
        }))
      );
      const sliced = limit !== null ? personalizedCached.slice(offset, offset + limit) : personalizedCached;
      const rawProfiles = await hydrateHighlightProfiles(sliced);
      const sanitizedCached = sanitizePublicFeedItems(sliced, rawProfiles, { viewerEmail: emailKey });
      return NextResponse.json(
        { highlights: sanitizedCached.items, profiles: sanitizedCached.profiles },
        {
          headers: {
            "Cache-Control": "no-store, max-age=0",
          },
        }
      );
    }

    // 2. Load from Single-Flight Shared Active Highlights Pool (1 DB query per 45s across all users)
    const rawHighlights = await loadActiveHighlightsPool();

    // Normalize viewer targeting tokens for accurate case-insensitive interest + LocationSelector matching
    const normalizedViewerInterests = new Set(interests.map((i) => i.toLowerCase().trim()).filter(Boolean));
    const normCountry = resolvedCountry.toLowerCase().trim();
    const normState = resolvedState.toLowerCase().replace(/\b(state|province|region|county|district|lga)\b/g, "").trim();
    const normCity = resolvedCity.toLowerCase().replace(/\b(state|province|region|county|district|lga)\b/g, "").trim();

    // Find max bid_price for each interest group to identify highest bidders
    const maxBidsByInterest: Record<string, number> = {};
    (rawHighlights || []).forEach((h: any) => {
      const bid = parseFloat(h.bid_price || 0);
      if ((h.is_bidded || bid > 0) && h.interest) {
        const categories = safeParseArray(h.interest);
        for (const rawCat of categories) {
          const cat = String(rawCat).toLowerCase().trim();
          if (cat && (!maxBidsByInterest[cat] || bid > maxBidsByInterest[cat])) {
            maxBidsByInterest[cat] = bid;
          }
        }
      }
    });

    // Filter highlights strictly based on expiration rules, with Progressive Nearest-Match fallback so 0% of active highlights are stranded
    const nowMs = Date.now();
    const strictHighlights: any[] = [];
    const fallbackHighlights: Array<{ hl: any; affinityScore: number }> = [];

    for (const h of rawHighlights || []) {
      if (h.is_paused) continue;
      const createdAtMs = new Date(h.created_at).getTime();
      const scheduledMs = h.scheduled_start_at ? new Date(h.scheduled_start_at).getTime() : NaN;
      if (!isNaN(scheduledMs) && scheduledMs > nowMs) {
        // Highlight is scheduled for a future start time; do not serve yet
        continue;
      }

      const startMs = !isNaN(scheduledMs) && scheduledMs > 0 ? Math.max(createdAtMs, scheduledMs) : createdAtMs;
      const explicitEndMs = h.expires_at
        ? new Date(h.expires_at).getTime()
        : h.scheduled_end_at
        ? new Date(h.scheduled_end_at).getTime()
        : NaN;
      const fallbackDurationHours = Math.max(1, Math.min(90, Number(h.campaign_days || 1))) * 24;
      const endMs =
        !isNaN(explicitEndMs) && explicitEndMs > startMs
          ? explicitEndMs
          : startMs + fallbackDurationHours * 3600_000;

      const diffHours = Math.max(0, (nowMs - startMs) / (1000 * 60 * 60));
      const totalDurationHours = Math.max(1, (endMs - startMs) / (1000 * 60 * 60));
      const durationRatio = diffHours / totalDurationHours;

      const isNotExpired = nowMs <= endMs;
      if (!isNotExpired) continue;

      const stage = Math.max(
        Number(h.broadening_stage || 0),
        durationRatio >= 0.8 ? 2 : durationRatio >= 0.5 ? 1 : 0
      );
      const isBroadened50Pct = stage >= 1;
      const isBroadened80Pct = stage >= 2;

      let interestMatched = true;
      if (normalizedViewerInterests.size > 0 && h.interest) {
        const hlInterest = String(h.interest).toLowerCase().trim();
        if (hlInterest && hlInterest !== "all" && hlInterest !== "general" && !normalizedViewerInterests.has(hlInterest)) {
          interestMatched = false;
        }
      }

      let countryMatched = true;
      const hlCountry = h.country ? String(h.country).toLowerCase().trim() : "";
      if (hlCountry && hlCountry !== "all" && hlCountry !== "global" && normCountry) {
        if (hlCountry !== normCountry) countryMatched = false;
      }

      let stateMatched = true;
      const hlState = h.state ? String(h.state).toLowerCase().replace(/\b(state|province|region|county|district|lga)\b/g, "").trim() : "";
      const hlProvince = h.province ? String(h.province).toLowerCase().replace(/\b(state|province|region|county|district|lga)\b/g, "").trim() : "";

      if (hlState && hlState !== "all" && (normState || normCity)) {
        const stHit =
          (normState && (normState.includes(hlState) || hlState.includes(normState))) ||
          (normCity && (normCity.includes(hlState) || hlState.includes(normCity)));
        if (!stHit) stateMatched = false;
      }

      if (stateMatched && hlProvince && hlProvince !== "all" && (normState || normCity)) {
        const provTokens = hlProvince.split(/[;,]/).map((s: string) => s.trim()).filter(Boolean);
        const provHit = provTokens.some(
          (tok: string) =>
            (normCity && (normCity.includes(tok) || tok.includes(normCity))) ||
            (normState && (normState.includes(tok) || tok.includes(normState)))
        );
        if (!provHit) stateMatched = false;
      }

      // Gradual target broadening: >=50% duration relaxes state/interest within country;
      // >=80% duration distributes broadly across unsaturated users so feed highlights fulfill their 24h window.
      if (
        (interestMatched && countryMatched && stateMatched) ||
        (isBroadened50Pct && countryMatched) ||
        isBroadened80Pct
      ) {
        strictHighlights.push({ ...h, broadening_stage: stage });
      } else {
        let affinityScore = 0;
        if (countryMatched) affinityScore += 40;
        if (stateMatched) affinityScore += 25;
        if (interestMatched) affinityScore += 20;
        if (isBroadened80Pct) affinityScore += 15;
        if (h.is_bidded) affinityScore += Math.min(50, parseFloat(h.bid_price || 0) / 100);
        fallbackHighlights.push({ hl: { ...h, broadening_stage: stage }, affinityScore });
      }
    }

    // Rank Bidded highlights at the top sorted by bid_price DESC, then standard highlights by created_at DESC
    const sortedHighlights = [...strictHighlights.sort(sortHighlightsByBidAndRecency)];
    const minHighlightPoolSize = limit ?? 15;
    if (sortedHighlights.length < minHighlightPoolSize && fallbackHighlights.length > 0) {
      fallbackHighlights.sort(
        (a, b) => b.affinityScore - a.affinityScore || sortHighlightsByBidAndRecency(a.hl, b.hl)
      );
      sortedHighlights.push(
        ...fallbackHighlights.slice(0, minHighlightPoolSize - sortedHighlights.length).map((f) => f.hl)
      );
    }

    // Build shared cacheable highlights (without user-specific render counts)
    const sharedHighlights = sortedHighlights.map((h: any) => {
      const cats = safeParseArray(h.interest).map((c: string) => c.toLowerCase().trim());
      const bid = parseFloat(h.bid_price || 0);
      const isBidded = Boolean(h.is_bidded || bid > 0);
      const isHighestBidder =
        isBidded &&
        bid > 0 &&
        cats.some((cat: string) => maxBidsByInterest[cat] !== undefined && bid >= maxBidsByInterest[cat]);

      let holdMins = 10;
      if (isBidded) {
        holdMins = isHighestBidder ? 30 : 25;
      }

      return {
        id: h.id,
        title: h.title,
        content: h.content,
        image_url: h.image_url,
        interest: h.interest,
        user_email: h.user_email,
        created_at: h.created_at,
        expires_at: h.expires_at || null,
        scheduled_start_at: h.scheduled_start_at || null,
        scheduled_end_at: h.scheduled_end_at || null,
        country: h.country || null,
        state: h.state || null,
        province: h.province || null,
        is_bidded: isBidded,
        bid_price: h.bid_price || null,
        highlight_type: String(h.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status",
        daily_retarget_cap: Math.max(1, Math.min(3, Math.floor(Number(h.daily_retarget_cap || 1)))),
        broadening_stage: Number(h.broadening_stage || 0),
        is_boosted: h.is_boosted || false,
        boosted_amount: h.boosted_amount || null,
        boosted_at: h.boosted_at || null,
        campaign_days: h.campaign_days || 1,
        is_paused: h.is_paused || false,
        admin_statement: h.admin_statement || null,
        is_ai_content: !!h.is_ai_content,
        is_admin_post: !!h.is_admin_post,
        post_style: h.post_style || "standard",
        custom_brand_name: h.custom_brand_name || h.custom_sponsor_name || null,
        custom_logo_url: h.custom_logo_url || h.custom_sponsor_logo || null,
        custom_sponsor_name: h.custom_sponsor_name || h.custom_brand_name || null,
        custom_sponsor_handle: h.custom_sponsor_handle || null,
        custom_sponsor_logo: h.custom_sponsor_logo || h.custom_logo_url || null,
        is_highest_bidder: isHighestBidder,
        impression_count: Math.max(0, Number(h.impression_count || 0)),
        views: Math.max(0, Number(h.impression_count || 0)),
        user_render_count: 0,
        guaranteed_hold_mins: holdMins,
        target_behavior_segments: Array.isArray(h.target_behavior_segments)
          ? h.target_behavior_segments
          : null,
        target_user_emails: Array.isArray(h.target_user_emails) ? h.target_user_emails : null,
      };
    });

    // Cache the shared candidate list in L1 + L2 Redis
    await setCachedHighlights(interests, sharedHighlights, resolvedCountry || null, resolvedState || null);

    // Filter per-viewer behavioral/account targeting AFTER populating the shared cache
    const viewerMatchedHighlights = await filterBehavioralHighlights(sharedHighlights);

    // Overlay per-user render count & live highlight impressions for this specific viewer
    const personalizedHighlights = await overlayPendingHighlightMetrics(
      viewerMatchedHighlights.map((h: any) => ({
        ...h,
        user_render_count: userViewsMap[h.id] || 0,
      }))
    );

    const pagedHighlights = limit !== null ? personalizedHighlights.slice(offset, offset + limit) : personalizedHighlights;
    const rawProfiles = await hydrateHighlightProfiles(pagedHighlights);
    const sanitizedFresh = sanitizePublicFeedItems(pagedHighlights, rawProfiles, { viewerEmail: emailKey });

    return NextResponse.json(
      { highlights: sanitizedFresh.items, profiles: sanitizedFresh.profiles },
      {
        headers: {
          "Cache-Control": "no-store, max-age=0",
        },
      }
    );
  } catch (err: any) {
    console.error("❌ Error in GET /api/highlights:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}

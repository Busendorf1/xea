import { NextRequest, NextResponse } from "next/server";
import * as authHelper from "@/lib/authHelper";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit, isRateLimitExceeded } from "@/lib/edgeRateLimit";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { getCachedProfile, getCachedHighlights, setCachedHighlights } from "@/lib/utils/cache";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { getHighlightDailyViewsKey } from "@/lib/redis/clusterKeys";
import { safeParseArray } from "@/lib/utils/parsers";
import {
  isHighlightCurrentlyActive,
  normalizeHighlightSurfaceFilter,
  normalizeHighlightType,
  sortHighlightsByBidAndRecency,
} from "@/lib/highlights/highlightLifecycle";
import { signHighlightImpressionToken } from "@/lib/highlights/highlightImpressionToken";
import * as publisherProfiles from "../../../lib/feed/publisherProfiles";
import { sanitizePublicFeedItems } from "../../../lib/feed/publisherProfiles";
import { overlayPendingHighlightMetrics } from "@/lib/impressionBuffer";
import {
  getUserBehavioralSnapshot,
  matchesBehavioralTargeting,
  UserBehavioralSnapshot,
} from "@/lib/targeting/behavioralSegments";
import {
  handleHighestBidQuery,
  hydrateHighlightProfiles,
  loadActiveHighlightsPoolWithStatus,
} from "./highlightsPool";
import { matchAndFormatSharedHighlights } from "./highlightsMatcher";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  // Generous pre-auth IP DDoS shield (CGNAT-safe; per-user limit applies when authenticated below)
  const ipGuard = await checkRateLimit(req, {
    limit: 3000,
    windowSeconds: 60,
    identifierPrefix: "highlights_ip_guard",
  });
  if (!ipGuard.allowed && ipGuard.response) {
    return ipGuard.response;
  }

  try {
    const { searchParams } = new URL(req.url);
    const highestBidQuery = searchParams.get("highestBid");
    const interestQuery = searchParams.get("interest");
    const requestedTypeParam = String(
      searchParams.get("highlightType") || searchParams.get("type") || ""
    )
      .trim()
      .toLowerCase();

    // 0. Query highest bid price for an interest to guide advertisers (cached 15s in Redis + Vercel Edge CDN)
    if (highestBidQuery === "true" && interestQuery) {
      // CGNAT-safe: key by authenticated user if signed in; otherwise fall back to IP limit for anonymous viewers.
      // Guard against invalid Bearer token floods triggering Auth0 /userinfo 3,000/min on this public endpoint.
      const rawAuth = req.headers.get("authorization") || "";
      const hasBearer = rawAuth.toLowerCase().startsWith("bearer ") && rawAuth.slice(7).trim().length > 0;
      const skipAuthDueToBadBearerFlood =
        hasBearer &&
        (await isRateLimitExceeded(req, {
          limit: 60,
          windowSeconds: 60,
          identifierPrefix: "highlights_bid_bad_bearer",
        }));

      let bidViewerEmail: string | null = null;
      if (!skipAuthDueToBadBearerFlood) {
        try {
          if (typeof getAuthenticatedEmail === "function") {
            bidViewerEmail = await getAuthenticatedEmail(req, { allowMobileHeader: true }).catch(() => null);
          }
        } catch {}
      }

      const bidEmailKey =
        typeof bidViewerEmail === "string" ? bidViewerEmail.toLowerCase().trim() : "";

      if (hasBearer && !bidEmailKey && !skipAuthDueToBadBearerFlood) {
        await checkRateLimit(req, {
          limit: 60,
          windowSeconds: 60,
          identifierPrefix: "highlights_bid_bad_bearer",
        }).catch(() => {});
      }

      const bidRl = await checkRateLimit(
        req,
        bidEmailKey
          ? {
              limit: 120,
              windowSeconds: 60,
              identifierPrefix: "highlights_get",
              identifier: bidEmailKey,
            }
          : {
              limit: 120,
              windowSeconds: 60,
              identifierPrefix: "highlights_get_anon",
            }
      );
      if (!bidRl.allowed && bidRl.response) {
        return bidRl.response;
      }
      return handleHighestBidQuery(
        interestQuery,
        requestedTypeParam,
        searchParams.get("country")
      );
    }

    let email: string | null = null;
    let getEmailWithBlockInfoFn: typeof authHelper.getAuthenticatedEmailWithBlockInfo | undefined;
    try {
      getEmailWithBlockInfoFn = authHelper.getAuthenticatedEmailWithBlockInfo;
    } catch {}
    if (typeof getEmailWithBlockInfoFn === "function") {
      const authRes = await getEmailWithBlockInfoFn(req, {
        allowMobileHeader: true,
      });
      if (authRes?.blocked) {
        return NextResponse.json(
          {
            code: "ACCOUNT_BLOCKED",
            blocked: true,
            blockType: authRes.blocked.blockType || "permanent",
            blockedUntil: authRes.blocked.blockedUntil ?? null,
            reason: authRes.blocked.reason ?? null,
            error:
              authRes.blocked.message ||
              "Your account is currently blocked from accessing Paayh.",
          },
          { status: 403 }
        );
      }
      email = authRes?.email ?? null;
    } else {
      email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    }
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailKey = (email || "").toLowerCase().trim();
    if (!emailKey) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // User-keyed rate limit (CGNAT-safe): max 120 requests/minute per authenticated user
    const rl = await checkRateLimit(req, {
      limit: 120,
      windowSeconds: 60,
      identifierPrefix: "highlights_get",
      identifier: emailKey,
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const interestsParam = searchParams.get("interests");
    const countryParam = searchParams.get("country");
    const stateParam = searchParams.get("state");
    const cityParam = searchParams.get("city");
    const surfaceTypeFilter = normalizeHighlightSurfaceFilter(
      searchParams.get("type") || searchParams.get("highlightType")
    );
    const limitParam = searchParams.get("limit");
    const offsetParam = searchParams.get("offset");

    const MAX_HIGHLIGHTS_LIMIT = 50;
    const MAX_HIGHLIGHTS_OFFSET = 500;
    let limit: number | null = null;
    let offset = 0;
    if (limitParam) {
      const parsedLimit = parseInt(limitParam, 10);
      if (!isNaN(parsedLimit) && parsedLimit > 0) {
        limit = Math.min(parsedLimit, MAX_HIGHLIGHTS_LIMIT);
      }
    }
    if (offsetParam) {
      const parsedOffset = parseInt(offsetParam, 10);
      if (!isNaN(parsedOffset) && parsedOffset >= 0) {
        offset = Math.min(parsedOffset, MAX_HIGHLIGHTS_OFFSET);
      }
    }

    let interests: string[] = [];
    const rawCountryParam = countryParam ? countryParam.trim() : "";
    let resolvedCountry =
      rawCountryParam && rawCountryParam.toLowerCase() !== "placeholder" ? rawCountryParam : "";
    let resolvedState = stateParam ? stateParam.trim() : "";
    let resolvedCity = cityParam ? cityParam.trim() : "";

    const dateStr = new Date().toISOString().split("T")[0];
    const blockedAdsSetKey = `blocked:ads:${emailKey}`;
    const blockedAdvertisersSetKey = `blocked:advertisers:${emailKey}`;

    // Parallelize cached profile read, Redis daily highlight views hash read, & personal blocklists (<1ms)
    const [user, viewsHash, blockedAdIdsList, blockedAdvertisersList] = await Promise.all([
      getCachedProfile(emailKey),
      isRedisReady()
        ? redisConnection.hgetall(getHighlightDailyViewsKey(emailKey, dateStr)).catch(() => null)
        : Promise.resolve(null),
      isRedisReady() && typeof (redisConnection as any).smembers === "function"
        ? (redisConnection as any).smembers(blockedAdsSetKey).catch(() => [])
        : Promise.resolve([]),
      isRedisReady() && typeof (redisConnection as any).smembers === "function"
        ? (redisConnection as any).smembers(blockedAdvertisersSetKey).catch(() => [])
        : Promise.resolve([]),
    ]);

    const blockedAdIdsSet = new Set<string>(
      Array.isArray(blockedAdIdsList)
        ? blockedAdIdsList.map((id) => String(id || "").trim()).filter(Boolean)
        : []
    );
    const blockedAdvertisersSet = new Set<string>(
      Array.isArray(blockedAdvertisersList)
        ? blockedAdvertisersList.map((em) => String(em || "").toLowerCase().trim()).filter(Boolean)
        : []
    );

    const filterViewerBlockedHighlights = <T extends Record<string, any>>(rows: T[]): T[] => {
      if (blockedAdIdsSet.size === 0 && blockedAdvertisersSet.size === 0) return rows;
      return rows.filter((h) => {
        const hlId = String(h?.id || "").trim();
        if (hlId && blockedAdIdsSet.has(hlId)) return false;
        const owner = String(h?.user_email || "").toLowerCase().trim();
        if (owner && blockedAdvertisersSet.has(owner)) return false;
        return true;
      });
    };

    let profileSource: any = user;
    if (!profileSource) {
      const { data: dbUser } = await supabaseReadOnly
        .from("users")
        .select(
          "interest, country, state, location, monetized, monetization_clicks, has_cancelled_monetization, is_career, is_affiliate"
        )
        .eq("email", emailKey)
        .maybeSingle();
      if (dbUser) profileSource = dbUser;
    }

    const rawViewerMonetized = String(profileSource?.monetized ?? "").toLowerCase().trim();
    let isAdminViewer = false;
    try {
      if (typeof authHelper.isAdminEmail === "function") {
        isAdminViewer = Boolean(authHelper.isAdminEmail(emailKey));
      }
    } catch {}
    const isViewerMonetized =
      !Boolean(profileSource?.has_cancelled_monetization) &&
      rawViewerMonetized !== "no" &&
      (rawViewerMonetized === "yes" ||
        rawViewerMonetized === "true" ||
        rawViewerMonetized === "1" ||
        rawViewerMonetized === "t" ||
        profileSource?.monetized === true ||
        Number(profileSource?.monetization_clicks || 0) >= 500 ||
        Boolean(profileSource?.is_career) ||
        Boolean(profileSource?.is_affiliate) ||
        isAdminViewer);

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
    if (!resolvedCity && profileSource?.location) {
      resolvedCity = String(profileSource.location).trim();
    }

    const filterBySurface = <T extends Record<string, any>>(rows: T[]): T[] => {
      if (surfaceTypeFilter === "all") return rows;
      return rows.filter((h) => normalizeHighlightType(h?.highlight_type) === surfaceTypeFilter);
    };

    const attachImpressionTokens = <T extends Record<string, any>>(rows: T[]): T[] =>
      rows.map((h) => {
        const token = h?.id ? signHighlightImpressionToken(String(h.id), emailKey) : null;
        return token ? { ...h, impression_token: token } : h;
      });

    const userViewsMap: Record<string, number> = {};
    if (viewsHash && typeof viewsHash === "object") {
      Object.keys(viewsHash).forEach((hlId) => {
        userViewsMap[hlId] = parseInt(viewsHash[hlId] || "0", 10) || 0;
      });
    }

    // 1. Check L1/L2 Cache for exact targeting slice including resolvedCity & surfaceTypeFilter
    const cachedData = await getCachedHighlights(
      interests,
      resolvedCountry || null,
      resolvedState || null,
      resolvedCity || null,
      surfaceTypeFilter
    );
    if (cachedData) {
      const cacheNowMs = Date.now();
      const liveCached = filterViewerBlockedHighlights(
        filterBySurface(
          await filterBehavioralHighlights(
            cachedData
              .filter((h: any) => isHighlightCurrentlyActive(h, cacheNowMs))
              .sort(sortHighlightsByBidAndRecency)
          )
        )
      );
      const personalizedCached = await overlayPendingHighlightMetrics(
        liveCached.map((h: any) => ({
          ...h,
          user_render_count: userViewsMap[h.id] || 0,
        }))
      );
      const rawProfilesAll = await hydrateHighlightProfiles(personalizedCached);
      let isPublisherBlockedFn: typeof publisherProfiles.isPublisherAccountBlocked | undefined;
      try {
        isPublisherBlockedFn = publisherProfiles.isPublisherAccountBlocked;
      } catch {}
      const unblockedCached =
        typeof isPublisherBlockedFn === "function"
          ? personalizedCached.filter((h: any) => !isPublisherBlockedFn!(h?.user_email))
          : personalizedCached;
      const sliced = limit !== null ? unblockedCached.slice(offset, offset + limit) : unblockedCached;
      const sanitizedCached = sanitizePublicFeedItems(sliced, rawProfilesAll, { viewerEmail: emailKey });
      return NextResponse.json(
        {
          highlights: attachImpressionTokens(sanitizedCached.items),
          profiles: sanitizedCached.profiles,
        },
        {
          headers: {
            "Cache-Control": "no-store, max-age=0",
          },
        }
      );
    }

    // 2. Load from Single-Flight Sharded Active Highlights Pool (country + narrowed highlight_type shards)
    const {
      rows: rawHighlights,
      failed: poolLoadFailed,
      partialFailure: poolPartialFailure,
    } = await loadActiveHighlightsPoolWithStatus({
      country: resolvedCountry || null,
      highlightType: surfaceTypeFilter,
    });

    // 3. Match, broaden, rank, and build shared cacheable highlights (without user-specific render counts)
    const sharedHighlights = matchAndFormatSharedHighlights({
      rawHighlights,
      interests,
      resolvedCountry,
      resolvedState,
      resolvedCity,
      limit,
    });

    // Cache the complete shared candidate list in L1 + L2 Redis (never poison caches on full or partial shard failure)
    if (!poolLoadFailed && !poolPartialFailure) {
      await setCachedHighlights(
        interests,
        sharedHighlights,
        resolvedCountry || null,
        resolvedState || null,
        resolvedCity || null,
        surfaceTypeFilter
      );
    }

    // Filter per-viewer blocklists, behavioral/account targeting & surface AFTER populating the shared cache
    const viewerMatchedHighlights = filterViewerBlockedHighlights(
      filterBySurface(await filterBehavioralHighlights(sharedHighlights))
    );

    // Overlay per-user render count & live highlight impressions for this specific viewer
    const personalizedHighlights = await overlayPendingHighlightMetrics(
      viewerMatchedHighlights.map((h: any) => ({
        ...h,
        user_render_count: userViewsMap[h.id] || 0,
      }))
    );

    const rawProfilesAll = await hydrateHighlightProfiles(personalizedHighlights);
    let isPublisherBlockedFn: typeof publisherProfiles.isPublisherAccountBlocked | undefined;
    try {
      isPublisherBlockedFn = publisherProfiles.isPublisherAccountBlocked;
    } catch {}
    const unblockedHighlights =
      typeof isPublisherBlockedFn === "function"
        ? personalizedHighlights.filter((h: any) => !isPublisherBlockedFn!(h?.user_email))
        : personalizedHighlights;
    const pagedHighlights = limit !== null ? unblockedHighlights.slice(offset, offset + limit) : unblockedHighlights;
    const sanitizedFresh = sanitizePublicFeedItems(pagedHighlights, rawProfilesAll, { viewerEmail: emailKey });

    return NextResponse.json(
      {
        highlights: attachImpressionTokens(sanitizedFresh.items),
        profiles: sanitizedFresh.profiles,
      },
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

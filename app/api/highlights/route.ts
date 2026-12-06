import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { getCachedProfile, getCachedHighlights, setCachedHighlights } from "@/lib/utils/cache";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { safeParseArray } from "@/lib/utils/parsers";
import { isHighlightCurrentlyActive, sortHighlightsByBidAndRecency } from "@/lib/highlights/highlightLifecycle";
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
  loadActiveHighlightsPool,
} from "./highlightsPool";
import { matchAndFormatSharedHighlights } from "./highlightsMatcher";

export const dynamic = "force-dynamic";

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
      return handleHighestBidQuery(interestQuery, requestedTypeParam);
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

    // 3. Match, broaden, rank, and build shared cacheable highlights (without user-specific render counts)
    const sharedHighlights = matchAndFormatSharedHighlights({
      rawHighlights,
      interests,
      resolvedCountry,
      resolvedState,
      resolvedCity,
      limit,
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

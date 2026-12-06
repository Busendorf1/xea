import crypto from "crypto";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { hydratePublisherProfiles, sanitizePublicFeedItems } from "@/lib/feed/publisherProfiles";
import { hydrateFeedPollAndStyleMetadata } from "@/lib/feed/pollVoteCache";
import { signAdImpressionToken } from "@/lib/targeting/tokensAndGeo";
import { computeCampaignBroadeningPlan } from "@/lib/targetingEngine";
import {
  BOOKMARK_SUMMARY_TTL_SEC,
  type BookmarkMessageSummary,
  invalidateBookmarkSummaryCache,
  normalizeEmail,
  summaryCacheKey,
} from "./bookmarkSummaryAndToggle";

export {
  type BookmarkSummary,
  type BookmarkMessageSummary,
  invalidateBookmarkSummaryCache,
  getBookmarkSummaryForUser,
  toggleBookmarkForUser,
} from "./bookmarkSummaryAndToggle";

export {
  sendBookmarkSalesMessage,
  clearAdBookmarks,
  overlayCampaignBookmarkCounts,
} from "./bookmarkCampaignActions";

export async function getBookmarkedFeedForUser(
  email: string,
  options: { markViewed?: boolean } = {}
): Promise<{
  ads: any[];
  profiles: Record<string, any>;
  bookmarkedAdIds: string[];
  unreadCount: number;
}> {
  const emailLower = normalizeEmail(email);
  const markViewed = options.markViewed !== false;
  if (!emailLower) {
    return { ads: [], profiles: {}, bookmarkedAdIds: [], unreadCount: 0 };
  }

  const [bookmarksRes, primaryViewerRes] = await Promise.all([
    supabaseReadOnly
      .from("ad_bookmarks")
      .select("ad_id, created_at")
      .eq("user_email", emailLower)
      .order("created_at", { ascending: false })
      .limit(100),
    supabaseReadOnly
      .from("users")
      .select("mutuals, bookmarks_last_viewed_at")
      .eq("email", emailLower)
      .maybeSingle(),
  ]);

  let viewerRes = primaryViewerRes;
  if (viewerRes.error) {
    viewerRes = (await supabaseReadOnly
      .from("users")
      .select("mutuals")
      .eq("email", emailLower)
      .maybeSingle()) as typeof primaryViewerRes;
  }

  if (bookmarksRes.error) {
    return { ads: [], profiles: {}, bookmarkedAdIds: [], unreadCount: 0 };
  }

  const bookmarkRows = Array.isArray(bookmarksRes.data) ? bookmarksRes.data : [];
  if (bookmarkRows.length === 0) {
    if (markViewed) {
      try {
        await supabaseAdmin.rpc("mark_bookmarks_viewed_atomic", { p_user_email: emailLower });
      } catch {
        await Promise.resolve(
          supabaseAdmin
            .from("users")
            .update({ bookmarks_last_viewed_at: new Date().toISOString() })
            .eq("email", emailLower)
        ).catch(() => {});
      }
      await invalidateBookmarkSummaryCache(emailLower);
    }
    return { ads: [], profiles: {}, bookmarkedAdIds: [], unreadCount: 0 };
  }

  const candidateIds = bookmarkRows.map((r: any) => String(r.ad_id)).filter(Boolean);
  const seenIdsSet = new Set<string>();
  const earnedIdsSet = new Set<string>();
  const redisReady = isRedisReady();
  const [activeAdsRes, messagesRes, redisSeenRes, redisEarnedRes, impressionsRes] = await Promise.all([
    supabaseReadOnly.from("addsactive").select("*").in("id", candidateIds),
    supabaseReadOnly
      .from("ad_bookmark_messages")
      .select("id, ad_id, message, created_at")
      .in("ad_id", candidateIds)
      .order("created_at", { ascending: false })
      .limit(200),
    redisReady && typeof (redisConnection as any).smembers === "function"
      ? (redisConnection as any).smembers(`seen:ads:${emailLower}`).catch(() => [])
      : Promise.resolve([]),
    redisReady && typeof (redisConnection as any).smembers === "function"
      ? (redisConnection as any).smembers(`earned:ads:${emailLower}`).catch(() => [])
      : Promise.resolve([]),
    !redisReady
      ? supabaseReadOnly
          .from("ad_impressions")
          .select("ad_id, view_count, total_earned")
          .eq("user_email", emailLower)
          .in("ad_id", candidateIds)
          .limit(500)
      : Promise.resolve({ data: null }),
  ]);

  if (Array.isArray(redisSeenRes)) {
    redisSeenRes.forEach((id: unknown) => {
      if (id) seenIdsSet.add(String(id));
    });
  }
  if (Array.isArray(redisEarnedRes)) {
    redisEarnedRes.forEach((id: unknown) => {
      if (id) {
        earnedIdsSet.add(String(id));
        seenIdsSet.add(String(id));
      }
    });
  }
  if (Array.isArray((impressionsRes as any)?.data)) {
    for (const imp of (impressionsRes as any).data) {
      const adId = String(imp?.ad_id || "");
      if (!adId) continue;
      if (Number(imp?.total_earned || 0) > 0) {
        earnedIdsSet.add(adId);
        seenIdsSet.add(adId);
      } else if (Number(imp?.view_count || 0) > 0) {
        seenIdsSet.add(adId);
      }
    }
  }

  const nowMs = Date.now();
  const activeMap = new Map<string, any>();
  for (const ad of activeAdsRes.data || []) {
    const target = Number(ad.impressions || 0);
    const count = Number(ad.impression_count || 0);
    const plan = computeCampaignBroadeningPlan(ad as any, nowMs);
    const expired =
      Boolean(ad.completed_at) ||
      Boolean(ad.is_paused) ||
      plan.isExpiredPlatformPost ||
      (target > 0 && count >= target);
    if (!expired) {
      activeMap.set(String(ad.id), ad);
    }
  }

  const latestMessageByAd = new Map<string, BookmarkMessageSummary>();
  for (const msg of messagesRes.data || []) {
    const id = String(msg.ad_id || "");
    if (!id || latestMessageByAd.has(id)) continue;
    latestMessageByAd.set(id, {
      id: String(msg.id || crypto.randomUUID()),
      message: String(msg.message || ""),
      created_at: String(msg.created_at || new Date().toISOString()),
    });
  }

  const orderedActiveAds: any[] = [];
  const bookmarkedAdIds: string[] = [];
  const servedAt = Date.now();

  for (const row of bookmarkRows) {
    const adId = String(row.ad_id || "");
    const ad = activeMap.get(adId);
    if (!ad) continue;

    bookmarkedAdIds.push(adId);
    const token = signAdImpressionToken(adId, emailLower, servedAt);
    const bmMsg = latestMessageByAd.get(adId) || null;
    orderedActiveAds.push({
      ...ad,
      _token: token,
      _served_at: servedAt,
      verification_token: token,
      served_at: servedAt,
      is_bookmarked: true,
      is_seen: seenIdsSet.has(adId),
      is_earned: earnedIdsSet.has(adId),
      bookmarked_at: row.created_at,
      bookmark_message: bmMsg,
    });
  }

  const pubEmails = Array.from(
    new Set(
      orderedActiveAds
        .map((ad) => String(ad.user_email || ad.email || "").trim())
        .filter(Boolean)
    )
  );
  const hydratedProfiles: Record<string, any> = {};
  if (pubEmails.length > 0) {
    await hydratePublisherProfiles(pubEmails, hydratedProfiles).catch(() => {});
  }

  const rawMutuals = (viewerRes.data as any)?.mutuals;
  const viewerMutuals: string[] | null = Array.isArray(rawMutuals)
    ? rawMutuals
    : typeof rawMutuals === "string" && rawMutuals.trim()
      ? rawMutuals.split(",").map((m: string) => m.trim()).filter(Boolean)
      : null;

  const hydratedAds = await hydrateFeedPollAndStyleMetadata(supabaseAdmin, orderedActiveAds, emailLower);
  const sanitized = sanitizePublicFeedItems(hydratedAds, hydratedProfiles, {
    viewerEmail: emailLower,
    viewerMutuals,
  });

  if (markViewed) {
    try {
      await supabaseAdmin.rpc("mark_bookmarks_viewed_atomic", { p_user_email: emailLower });
    } catch {
      await Promise.resolve(
        supabaseAdmin
          .from("users")
          .update({ bookmarks_last_viewed_at: new Date().toISOString() })
          .eq("email", emailLower)
      ).catch(() => {});
    }
    if (isRedisReady()) {
      await redisConnection
        .set(
          summaryCacheKey(emailLower),
          JSON.stringify({ unreadCount: 0, bookmarkedAdIds }),
          "EX",
          BOOKMARK_SUMMARY_TTL_SEC
        )
        .catch(() => {});
    }
  }

  return {
    ads: sanitized.items,
    profiles: sanitized.profiles,
    bookmarkedAdIds,
    unreadCount: 0,
  };
}

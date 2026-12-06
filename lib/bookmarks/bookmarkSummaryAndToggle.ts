import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { computeCampaignBroadeningPlan } from "@/lib/targetingEngine";

export interface BookmarkSummary {
  unreadCount: number;
  bookmarkedAdIds: string[];
}

export interface BookmarkMessageSummary {
  id: string;
  message: string;
  created_at: string;
}

export const BOOKMARK_SUMMARY_TTL_SEC = 20;
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeEmail(email: string): string {
  return String(email || "").toLowerCase().trim();
}

export function summaryCacheKey(emailLower: string): string {
  return `bookmark:summary:${emailLower}`;
}

export async function invalidateBookmarkSummaryCache(emailLower: string): Promise<void> {
  if (!emailLower || !isRedisReady()) return;
  await redisConnection.del(summaryCacheKey(emailLower)).catch(() => {});
}

export async function getBookmarkSummaryForUser(
  email: string,
  options: { usePrimaryDb?: boolean; bypassCache?: boolean } = {}
): Promise<BookmarkSummary> {
  const emailLower = normalizeEmail(email);
  if (!emailLower) return { unreadCount: 0, bookmarkedAdIds: [] };

  const db = options.usePrimaryDb ? supabaseAdmin : supabaseReadOnly;

  if (!options.bypassCache && isRedisReady()) {
    try {
      const cached = await redisConnection.get(summaryCacheKey(emailLower));
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && Array.isArray(parsed.bookmarkedAdIds)) {
          return {
            unreadCount: Math.max(0, Number(parsed.unreadCount || 0)),
            bookmarkedAdIds: parsed.bookmarkedAdIds.map((id: unknown) => String(id)),
          };
        }
      }
    } catch {}
  }

  let unreadCount = 0;
  let bookmarkedAdIds: string[] = [];

  try {
    const { data: rpcData, error: rpcErr } = await db.rpc("get_user_bookmark_summary_atomic", {
      p_user_email: emailLower,
    });
    if (!rpcErr && rpcData && typeof rpcData === "object") {
      unreadCount = Math.max(0, Number((rpcData as any).unreadCount || 0));
      bookmarkedAdIds = Array.isArray((rpcData as any).bookmarkedAdIds)
        ? (rpcData as any).bookmarkedAdIds.map((id: unknown) => String(id))
        : [];
    } else {
      throw rpcErr || new Error("RPC unavailable");
    }
  } catch {
    // Indexed fallback if migration RPC isn't applied yet in local dev
    const [bookmarksRes, userRes] = await Promise.all([
      db
        .from("ad_bookmarks")
        .select("ad_id, created_at")
        .eq("user_email", emailLower)
        .order("created_at", { ascending: false })
        .limit(100),
      db
        .from("users")
        .select("bookmarks_last_viewed_at")
        .eq("email", emailLower)
        .maybeSingle(),
    ]);

    const rows = Array.isArray(bookmarksRes.data) ? bookmarksRes.data : [];
    const candidateIds = rows.map((r: any) => String(r.ad_id)).filter(Boolean);
    if (candidateIds.length > 0) {
      const [activeRes, msgRes] = await Promise.all([
        db
          .from("addsactive")
          .select(
            "id, user_email, is_admin_post, post_style, cost_per_impression, created_at, completed_at, is_paused, impressions, impression_count, campaign_days"
          )
          .in("id", candidateIds),
        db
          .from("ad_bookmark_messages")
          .select("ad_id, created_at")
          .in("ad_id", candidateIds)
          .order("created_at", { ascending: false })
          .limit(200),
      ]);

      const nowMs = Date.now();
      const activeIdSet = new Set<string>();
      for (const a of activeRes.data || []) {
        const target = Number(a.impressions || 0);
        const count = Number(a.impression_count || 0);
        const plan = computeCampaignBroadeningPlan(a as any, nowMs);
        const expired =
          Boolean(a.completed_at) ||
          Boolean(a.is_paused) ||
          plan.isExpiredPlatformPost ||
          (target > 0 && count >= target);
        if (!expired) activeIdSet.add(String(a.id));
      }

      const bookmarkCreatedMap = new Map<string, number>();
      for (const r of rows) {
        const id = String(r.ad_id);
        if (activeIdSet.has(id)) {
          bookmarkedAdIds.push(id);
          bookmarkCreatedMap.set(id, new Date(r.created_at || 0).getTime());
        }
      }

      const lastViewedMs = userRes.data?.bookmarks_last_viewed_at
        ? new Date(userRes.data.bookmarks_last_viewed_at).getTime()
        : 0;

      for (const m of msgRes.data || []) {
        const adId = String(m.ad_id || "");
        if (!activeIdSet.has(adId)) continue;
        const msgMs = new Date(m.created_at || 0).getTime();
        const bmMs = bookmarkCreatedMap.get(adId) || 0;
        if (msgMs > Math.max(bmMs, lastViewedMs)) {
          unreadCount += 1;
        }
      }
    }
  }

  const summary = { unreadCount, bookmarkedAdIds };
  if (isRedisReady()) {
    await redisConnection
      .set(summaryCacheKey(emailLower), JSON.stringify(summary), "EX", BOOKMARK_SUMMARY_TTL_SEC)
      .catch(() => {});
  }
  return summary;
}

export async function toggleBookmarkForUser(
  email: string,
  adId: string,
  action: "toggle" | "add" | "remove" = "toggle"
): Promise<{
  success: boolean;
  bookmarked?: boolean;
  bookmarkCount?: number;
  bookmarkedAdIds?: string[];
  code?: string;
  error?: string;
  status?: number;
}> {
  const emailLower = normalizeEmail(email);
  const cleanAdId = String(adId || "").trim();
  if (!emailLower || !UUID_REGEX.test(cleanAdId)) {
    return { success: false, code: "INVALID_INPUT", error: "Invalid ad identifier.", status: 400 };
  }

  try {
    const { data, error } = await supabaseAdmin.rpc("toggle_ad_bookmark_atomic", {
      p_user_email: emailLower,
      p_ad_id: cleanAdId,
      p_action: action,
    });

    if (!error && data && typeof data === "object") {
      if ((data as any).success === false) {
        return {
          success: false,
          code: String((data as any).code || "BOOKMARK_FAILED"),
          error: String((data as any).error || "Unable to update bookmark."),
          status: (data as any).code === "AD_EXPIRED" ? 410 : 400,
        };
      }
      await invalidateBookmarkSummaryCache(emailLower);
      const summary = await getBookmarkSummaryForUser(emailLower, {
        usePrimaryDb: true,
        bypassCache: true,
      });
      const isBookmarked = Boolean((data as any).bookmarked);
      const nextIds = isBookmarked
        ? summary.bookmarkedAdIds.includes(cleanAdId)
          ? summary.bookmarkedAdIds
          : [cleanAdId, ...summary.bookmarkedAdIds]
        : summary.bookmarkedAdIds.filter((id) => id !== cleanAdId);
      if (isRedisReady()) {
        await redisConnection
          .set(
            summaryCacheKey(emailLower),
            JSON.stringify({ unreadCount: summary.unreadCount, bookmarkedAdIds: nextIds }),
            "EX",
            BOOKMARK_SUMMARY_TTL_SEC
          )
          .catch(() => {});
      }
      return {
        success: true,
        bookmarked: isBookmarked,
        bookmarkCount: Number((data as any).bookmarkCount || 0),
        bookmarkedAdIds: nextIds,
      };
    }
  } catch {}

  // Fallback direct table toggle
  const { data: existing, error: existingErr } = await supabaseAdmin
    .from("ad_bookmarks")
    .select("id")
    .eq("user_email", emailLower)
    .eq("ad_id", cleanAdId)
    .maybeSingle();

  if (existingErr) {
    return {
      success: false,
      code: "DB_ERROR",
      error: existingErr.message || "Unable to verify bookmark state.",
      status: 500,
    };
  }

  let bookmarked = false;
  if (action === "remove" || (action === "toggle" && existing)) {
    if (existing) {
      const { error: delErr } = await supabaseAdmin
        .from("ad_bookmarks")
        .delete()
        .eq("user_email", emailLower)
        .eq("ad_id", cleanAdId);
      if (delErr) {
        return {
          success: false,
          code: "DB_ERROR",
          error: delErr.message || "Unable to remove bookmark.",
          status: 500,
        };
      }
    }
    bookmarked = false;
  } else {
    const primaryActiveRes = await supabaseAdmin
      .from("addsactive")
      .select(
        "id, user_email, is_admin_post, post_style, cost_per_impression, created_at, completed_at, is_paused, impressions, impression_count, campaign_days, allow_bookmark"
      )
      .eq("id", cleanAdId)
      .maybeSingle();
    let activeAd: Record<string, any> | null = primaryActiveRes.data as Record<string, any> | null;
    if (primaryActiveRes.error) {
      const fb = await supabaseAdmin
        .from("addsactive")
        .select(
          "id, user_email, is_admin_post, post_style, cost_per_impression, created_at, completed_at, is_paused, impressions, impression_count, campaign_days"
        )
        .eq("id", cleanAdId)
        .maybeSingle();
      activeAd = fb.data as Record<string, any> | null;
    }
    if (activeAd && (activeAd as any).allow_bookmark === false) {
      return {
        success: false,
        code: "BOOKMARK_DISABLED",
        error: "Bookmarks are disabled for this campaign.",
        status: 403,
      };
    }
    const target = Number(activeAd?.impressions || 0);
    const count = Number(activeAd?.impression_count || 0);
    const plan = activeAd ? computeCampaignBroadeningPlan(activeAd as any, Date.now()) : null;
    if (
      !activeAd ||
      activeAd.completed_at ||
      activeAd.is_paused ||
      plan?.isExpiredPlatformPost ||
      (target > 0 && count >= target)
    ) {
      return {
        success: false,
        code: "AD_EXPIRED",
        error: "This ad is no longer active and cannot be bookmarked.",
        status: 410,
      };
    }
    const { error: upsertErr } = await supabaseAdmin
      .from("ad_bookmarks")
      .upsert([{ user_email: emailLower, ad_id: cleanAdId }], { onConflict: "user_email,ad_id" });
    if (upsertErr) {
      return {
        success: false,
        code: "DB_ERROR",
        error: upsertErr.message || "Unable to save bookmark.",
        status: 500,
      };
    }
    bookmarked = true;
  }

  const { count } = await supabaseAdmin
    .from("ad_bookmarks")
    .select("id", { count: "exact", head: true })
    .eq("ad_id", cleanAdId);
  const nextCount = Number(count || 0);
  await supabaseAdmin.from("addsactive").update({ bookmark_count: nextCount }).eq("id", cleanAdId);

  await invalidateBookmarkSummaryCache(emailLower);
  const summary = await getBookmarkSummaryForUser(emailLower, {
    usePrimaryDb: true,
    bypassCache: true,
  });
  const nextIds = bookmarked
    ? summary.bookmarkedAdIds.includes(cleanAdId)
      ? summary.bookmarkedAdIds
      : [cleanAdId, ...summary.bookmarkedAdIds]
    : summary.bookmarkedAdIds.filter((id) => id !== cleanAdId);
  if (isRedisReady()) {
    await redisConnection
      .set(
        summaryCacheKey(emailLower),
        JSON.stringify({ unreadCount: summary.unreadCount, bookmarkedAdIds: nextIds }),
        "EX",
        BOOKMARK_SUMMARY_TTL_SEC
      )
      .catch(() => {});
  }
  return {
    success: true,
    bookmarked,
    bookmarkCount: nextCount,
    bookmarkedAdIds: nextIds,
  };
}

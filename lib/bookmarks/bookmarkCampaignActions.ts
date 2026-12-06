import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import { validateBookmarkSalesMessage, BOOKMARK_MESSAGE_COOLDOWN_MS } from "./messageValidation";
import { normalizeEmail, summaryCacheKey, UUID_REGEX } from "./bookmarkSummaryAndToggle";

export async function sendBookmarkSalesMessage(
  advertiserEmail: string,
  adId: string,
  rawMessage: unknown
): Promise<{
  success: boolean;
  adId?: string;
  message?: string;
  sentAt?: string;
  recipientCount?: number;
  nextAllowedAt?: string;
  code?: string;
  error?: string;
  status?: number;
}> {
  const emailLower = normalizeEmail(advertiserEmail);
  const cleanAdId = String(adId || "").trim();
  if (!emailLower || !UUID_REGEX.test(cleanAdId)) {
    return { success: false, code: "INVALID_INPUT", error: "Invalid campaign ID.", status: 400 };
  }

  const validation = validateBookmarkSalesMessage(rawMessage);
  if (!validation.valid) {
    return {
      success: false,
      code: "INVALID_MESSAGE",
      error: validation.error || "Invalid sales message.",
      status: 400,
    };
  }

  const cdKey = `bookmark:msg_cd:${cleanAdId}`;
  if (isRedisReady()) {
    try {
      const existingCd = await redisConnection.get(cdKey);
      if (existingCd) {
        return {
          success: false,
          code: "COOLDOWN_24H",
          nextAllowedAt: existingCd,
          error: "You can only send 1 bookmark sales message every 24 hours per ad.",
          status: 429,
        };
      }
    } catch {}
  }

  const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc("send_ad_bookmark_message_atomic", {
    p_advertiser_email: emailLower,
    p_ad_id: cleanAdId,
    p_message: validation.sanitized,
  });

  if (rpcErr || !rpcData || typeof rpcData !== "object") {
    return {
      success: false,
      code: "SEND_FAILED",
      error: rpcErr?.message || "Unable to send bookmark message right now.",
      status: 500,
    };
  }

  if ((rpcData as any).success === false) {
    const code = String((rpcData as any).code || "SEND_FAILED");
    return {
      success: false,
      code,
      nextAllowedAt: (rpcData as any).nextAllowedAt,
      error: String((rpcData as any).error || "Unable to send bookmark message."),
      status: code === "COOLDOWN_24H" ? 429 : 400,
    };
  }

  const sentAt = String((rpcData as any).sentAt || new Date().toISOString());
  const nextAllowedAt = new Date(new Date(sentAt).getTime() + BOOKMARK_MESSAGE_COOLDOWN_MS).toISOString();

  if (isRedisReady()) {
    await redisConnection.set(cdKey, nextAllowedAt, "EX", 86400).catch(() => {});
    // Bust cached badge summary for up to 250 bookmarked viewers immediately (others expire within 20s)
    try {
      const { data: recipients } = await supabaseReadOnly
        .from("ad_bookmarks")
        .select("user_email")
        .eq("ad_id", cleanAdId)
        .limit(250);
      if (Array.isArray(recipients) && recipients.length > 0) {
        const keys = recipients
          .map((r: any) => normalizeEmail(r.user_email))
          .filter(Boolean)
          .map((em: string) => summaryCacheKey(em));
        if (keys.length > 0) {
          await redisConnection.del(...keys).catch(() => {});
        }
      }
    } catch {}
  }

  await invalidateCachedUserCampaigns(emailLower).catch(() => {});

  return {
    success: true,
    adId: cleanAdId,
    message: validation.sanitized,
    sentAt,
    nextAllowedAt,
    recipientCount: Number((rpcData as any).recipientCount || 0),
  };
}

export async function clearAdBookmarks(adId: string): Promise<void> {
  const cleanAdId = String(adId || "").trim();
  if (!cleanAdId) return;
  try {
    if (isRedisReady()) {
      const { data: recipients } = await supabaseReadOnly
        .from("ad_bookmarks")
        .select("user_email")
        .eq("ad_id", cleanAdId)
        .limit(250);
      if (Array.isArray(recipients) && recipients.length > 0) {
        const keys = recipients
          .map((r: any) => normalizeEmail(r.user_email))
          .filter(Boolean)
          .map((em: string) => summaryCacheKey(em));
        if (keys.length > 0) {
          await redisConnection.del(...keys).catch(() => {});
        }
      }
    }
  } catch {}

  try {
    await supabaseAdmin.rpc("clear_ad_bookmarks_atomic", { p_ad_id: cleanAdId });
  } catch {
    await Promise.allSettled([
      supabaseAdmin.from("ad_bookmark_messages").delete().eq("ad_id", cleanAdId),
      supabaseAdmin.from("ad_bookmarks").delete().eq("ad_id", cleanAdId),
    ]);
  }
}

export async function overlayCampaignBookmarkCounts(ads: any[]): Promise<any[]> {
  if (!Array.isArray(ads) || ads.length === 0) return ads;
  // addsactive / completed_ads maintain bookmark_count atomically via toggle_ad_bookmark_atomic
  // and clear_ad_bookmarks_atomic RPCs. Avoid full-row ad_bookmarks scans (breaks >10k and misses decrements).
  const missingIds = Array.from(
    new Set(
      ads
        .filter((a) => a?.id && (a.bookmark_count === undefined || a.bookmark_count === null))
        .map((a) => String(a.id))
    )
  ).slice(0, 50);

  const countMap = new Map<string, number>();
  if (missingIds.length > 0) {
    try {
      const results = await Promise.all(
        missingIds.map((id) =>
          Promise.resolve(
            supabaseReadOnly
              .from("ad_bookmarks")
              .select("ad_id", { count: "exact", head: true })
              .eq("ad_id", id)
          )
            .then((res) => ({ id, count: Number(res.count ?? 0) }))
            .catch(() => ({ id, count: 0 }))
        )
      );
      for (const r of results) {
        countMap.set(r.id, Math.max(0, r.count));
      }
    } catch {
      // ignore fallback errors and rely on existing values
    }
  }

  return ads.map((ad) => {
    const id = String(ad?.id || "");
    const fallbackCount = countMap.get(id);
    const resolved =
      ad?.bookmark_count !== undefined && ad?.bookmark_count !== null
        ? Math.max(0, Number(ad.bookmark_count || 0))
        : fallbackCount !== undefined
          ? fallbackCount
          : 0;
    return {
      ...ad,
      bookmark_count: resolved,
    };
  });
}

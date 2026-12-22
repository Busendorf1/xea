import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import { computeCampaignBroadeningPlan } from "@/lib/targetingEngine";
import { validateBookmarkSalesMessage, BOOKMARK_MESSAGE_COOLDOWN_MS } from "./messageValidation";
import {
  getL1MessageCooldown,
  isBookmarkDbCircuitOpen,
  recordBookmarkDbFailure,
  recordBookmarkDbSuccess,
  setL1MessageCooldown,
  tryAcquireBookmarkDbSlot,
} from "./bookmarkCostGuard";
import {
  atomicEnqueueBookmarkSalesMessage,
  enqueueDeletedAdBookmarkCleanup,
  getPendingBookmarkCountDeltas,
} from "./bookmarkBuffers";
import { verifyBookmarkSendToken } from "./sendToken";
import { isMissingRpcError, normalizeEmail, UUID_REGEX } from "./bookmarkSummaryAndToggle";
import { getBookmarkRestrictionStatus } from "./bookmarkRestrictionGuard";

const COOLDOWN_ERROR_MSG = "You can only send 1 bookmark sales message every 24 hours per ad.";

export async function sendBookmarkSalesMessage(
  advertiserEmail: string,
  adId: string,
  rawMessage: unknown,
  sendToken?: unknown
): Promise<{
  success: boolean;
  queued?: boolean;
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

  const restriction = await getBookmarkRestrictionStatus(emailLower);
  if (restriction.restricted) {
    return {
      success: false,
      code: "BOOKMARK_RESTRICTED",
      error:
        restriction.message ||
        (restriction.permanent
          ? "Your bookmark privileges have been permanently restricted."
          : "Your bookmark privileges are temporarily restricted."),
      status: 403,
    };
  }

  const l1Cd = getL1MessageCooldown(cleanAdId);
  if (l1Cd) {
    return {
      success: false,
      code: "COOLDOWN_24H",
      nextAllowedAt: l1Cd,
      error: COOLDOWN_ERROR_MSG,
      status: 429,
    };
  }

  const cdKey = `bookmark:msg_cd:${cleanAdId}`;
  const redisReady = isRedisReady();

  if (redisReady) {
    const tokenCheck = verifyBookmarkSendToken(sendToken, cleanAdId, emailLower);
    let recipientCount = 0;

    if (tokenCheck.valid && tokenCheck.recipientCount > 0) {
      recipientCount = tokenCheck.recipientCount;
    } else {
      try {
        const existingCd = await redisConnection.get(cdKey);
        if (existingCd) {
          setL1MessageCooldown(cleanAdId, existingCd);
          return {
            success: false,
            code: "COOLDOWN_24H",
            nextAllowedAt: existingCd,
            error: COOLDOWN_ERROR_MSG,
            status: 429,
          };
        }
      } catch {}

      let adRow: Record<string, any> | null = null;
      try {
        const cachedAdRaw = await redisConnection.get(`ad:detail:${cleanAdId}`);
        if (cachedAdRaw) {
          const parsed = JSON.parse(cachedAdRaw);
          if (parsed && parsed.id) {
            adRow = parsed;
          }
        }
      } catch {}

      if (!adRow) {
        if (isBookmarkDbCircuitOpen()) {
          return {
            success: false,
            code: "SERVICE_UNAVAILABLE",
            error: "Bookmark message service is temporarily busy. Please retry shortly.",
            status: 503,
          };
        }
        const { data, error } = await supabaseReadOnly
          .from("addsactive")
          .select(
            "id, user_email, is_admin_post, post_style, cost_per_impression, created_at, completed_at, is_paused, impressions, impression_count, campaign_days, bookmark_count, last_bookmark_message_at"
          )
          .eq("id", cleanAdId)
          .maybeSingle();

        if (error) {
          recordBookmarkDbFailure(error);
          return {
            success: false,
            code: "SEND_FAILED",
            error: error.message || "Unable to verify campaign right now.",
            status: 503,
          };
        }
        recordBookmarkDbSuccess();
        adRow = (data as Record<string, any> | null) ?? null;
      }

      if (!adRow || normalizeEmail(String(adRow.user_email || "")) !== emailLower) {
        return {
          success: false,
          code: "CAMPAIGN_NOT_ACTIVE",
          error: "Only active campaigns you own can send bookmark reminders.",
          status: 400,
        };
      }

      const nowMs = Date.now();
      const target = Number(adRow.impressions || 0);
      const count = Number(adRow.impression_count || 0);
      const plan = computeCampaignBroadeningPlan(adRow as any, nowMs);
      if (
        Boolean(adRow.completed_at) ||
        Boolean(adRow.is_paused) ||
        plan.isExpiredPlatformPost ||
        (target > 0 && count >= target)
      ) {
        return {
          success: false,
          code: "CAMPAIGN_EXPIRED",
          error: "This campaign is paused or completed. Active campaigns only.",
          status: 400,
        };
      }

      if (adRow.last_bookmark_message_at) {
        const lastSentMs = new Date(adRow.last_bookmark_message_at).getTime();
        if (Number.isFinite(lastSentMs) && lastSentMs > nowMs - BOOKMARK_MESSAGE_COOLDOWN_MS) {
          const nextAllowedAt = new Date(lastSentMs + BOOKMARK_MESSAGE_COOLDOWN_MS).toISOString();
          const remainingSec = Math.max(
            1,
            Math.ceil((lastSentMs + BOOKMARK_MESSAGE_COOLDOWN_MS - nowMs) / 1000)
          );
          setL1MessageCooldown(cleanAdId, nextAllowedAt);
          await redisConnection.set(cdKey, nextAllowedAt, "EX", remainingSec).catch(() => {});
          return {
            success: false,
            code: "COOLDOWN_24H",
            nextAllowedAt,
            error: COOLDOWN_ERROR_MSG,
            status: 429,
          };
        }
      }

      const pendingDeltas = await getPendingBookmarkCountDeltas([cleanAdId]).catch(
        () => ({} as Record<string, number>)
      );
      const delta = Number(pendingDeltas[cleanAdId] || 0);
      recipientCount = Math.max(0, Number(adRow.bookmark_count || 0) + delta);

      if (recipientCount <= 0) {
        if (isBookmarkDbCircuitOpen()) {
          return {
            success: false,
            code: "SERVICE_UNAVAILABLE",
            error: "Bookmark message service is temporarily busy. Please retry shortly.",
            status: 503,
          };
        }
        const { count: realCount, error: probeErr } = await supabaseReadOnly
          .from("ad_bookmarks")
          .select("ad_id", { count: "exact", head: true })
          .eq("ad_id", cleanAdId);

        if (probeErr) {
          recordBookmarkDbFailure(probeErr);
          return {
            success: false,
            code: "SEND_FAILED",
            error: probeErr.message || "Unable to verify campaign bookmarks right now.",
            status: 503,
          };
        }
        recordBookmarkDbSuccess();
        const actualCount = Math.max(0, Number(realCount || 0));
        if (actualCount <= 0) {
          return {
            success: false,
            code: "NO_BOOKMARKS",
            error: "No users have bookmarked this ad yet.",
            status: 400,
          };
        }
        recipientCount = actualCount;
      }
    }

    const sentAtMs = Date.now();
    const sentAt = new Date(sentAtMs).toISOString();
    const nextAllowedAt = new Date(sentAtMs + BOOKMARK_MESSAGE_COOLDOWN_MS).toISOString();

    const enq = await atomicEnqueueBookmarkSalesMessage({
      adId: cleanAdId,
      advertiserEmail: emailLower,
      message: validation.sanitized,
      sentAt,
      nextAllowedAt,
    }).catch(() => ({ ok: false as const, reason: "redis_offline" as const }));

    if (enq.ok) {
      setL1MessageCooldown(cleanAdId, nextAllowedAt);
      await invalidateCachedUserCampaigns(emailLower).catch(() => {});

      return {
        success: true,
        queued: true,
        adId: cleanAdId,
        message: validation.sanitized,
        sentAt,
        nextAllowedAt,
        recipientCount,
      };
    }

    if (enq.reason === "cooldown") {
      const cdNext = enq.nextAllowedAt || nextAllowedAt;
      setL1MessageCooldown(cleanAdId, cdNext);
      return {
        success: false,
        code: "COOLDOWN_24H",
        nextAllowedAt: cdNext,
        error: COOLDOWN_ERROR_MSG,
        status: 429,
      };
    }

    if (enq.reason === "queue_full") {
      return {
        success: false,
        code: "QUEUE_FULL",
        error: "Bookmark message queue is temporarily full. Please retry shortly.",
        status: 503,
      };
    }

    // enq.reason === "redis_offline": fall through to synchronous primary RPC fallback
  }

  // Redis offline fallback: guarded primary RPC
  if (isBookmarkDbCircuitOpen()) {
    return {
      success: false,
      code: "SERVICE_UNAVAILABLE",
      error: "Bookmark message service is temporarily busy. Please retry shortly.",
      status: 503,
    };
  }

  const releaseSlot = tryAcquireBookmarkDbSlot("write");
  if (!releaseSlot) {
    return {
      success: false,
      code: "RATE_SHED",
      error: "Bookmark message service is temporarily busy. Please retry shortly.",
      status: 503,
    };
  }

  try {
    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc(
      "send_ad_bookmark_message_atomic",
      {
        p_advertiser_email: emailLower,
        p_ad_id: cleanAdId,
        p_message: validation.sanitized,
      }
    );

    if (rpcErr || !rpcData || typeof rpcData !== "object") {
      recordBookmarkDbFailure(rpcErr);
      return {
        success: false,
        code: "SEND_FAILED",
        error: rpcErr?.message || "Unable to send bookmark message right now.",
        status: 500,
      };
    }

    recordBookmarkDbSuccess();

    if ((rpcData as any).success === false) {
      const code = String((rpcData as any).code || "SEND_FAILED");
      if (code === "COOLDOWN_24H" && (rpcData as any).nextAllowedAt) {
        setL1MessageCooldown(cleanAdId, String((rpcData as any).nextAllowedAt));
      }
      return {
        success: false,
        code,
        nextAllowedAt: (rpcData as any).nextAllowedAt,
        error: String((rpcData as any).error || "Unable to send bookmark message."),
        status: code === "COOLDOWN_24H" ? 429 : code === "BOOKMARK_RESTRICTED" ? 403 : 400,
      };
    }

    const sentAt = String((rpcData as any).sentAt || new Date().toISOString());
    const nextAllowedAt = new Date(
      new Date(sentAt).getTime() + BOOKMARK_MESSAGE_COOLDOWN_MS
    ).toISOString();
    setL1MessageCooldown(cleanAdId, nextAllowedAt);

    await invalidateCachedUserCampaigns(emailLower).catch(() => {});

    return {
      success: true,
      adId: cleanAdId,
      message: validation.sanitized,
      sentAt,
      nextAllowedAt,
      recipientCount: Number((rpcData as any).recipientCount || 0),
    };
  } catch (err) {
    recordBookmarkDbFailure(err);
    return {
      success: false,
      code: "SEND_FAILED",
      error: (err as any)?.message || "Unable to send bookmark message right now.",
      status: 500,
    };
  } finally {
    releaseSlot();
  }
}

export async function clearAdBookmarks(adId: string): Promise<void> {
  const cleanAdId = String(adId || "").trim();
  if (!cleanAdId) return;

  try {
    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc(
      "clear_ad_bookmarks_atomic",
      {
        p_ad_id: cleanAdId,
        p_batch_limit: 5000,
      }
    );

    if (rpcErr && isMissingRpcError(rpcErr)) {
      await Promise.allSettled([
        supabaseAdmin.from("ad_bookmark_messages").delete().eq("ad_id", cleanAdId),
        supabaseAdmin.from("ad_bookmarks").delete().eq("ad_id", cleanAdId),
      ]);
    } else if (!rpcErr && (rpcData as any)?.hasMore === true) {
      await enqueueDeletedAdBookmarkCleanup(cleanAdId).catch(() => false);
    }
  } catch {
    await Promise.allSettled([
      supabaseAdmin.from("ad_bookmark_messages").delete().eq("ad_id", cleanAdId),
      supabaseAdmin.from("ad_bookmarks").delete().eq("ad_id", cleanAdId),
    ]);
  }

  if (isRedisReady()) {
    await redisConnection.del(`ad:detail:${cleanAdId}`).catch(() => {});
  }
}

export async function overlayCampaignBookmarkCounts(ads: any[]): Promise<any[]> {
  if (!Array.isArray(ads) || ads.length === 0) return ads;
  // addsactive / completed_ads maintain bookmark_count atomically via toggle_ad_bookmark_atomic
  // and clear_ad_bookmarks_atomic RPCs, plus write-behind Redis deltas.
  const allAdIds = Array.from(
    new Set(ads.map((a) => String(a?.id || "")).filter(Boolean))
  );
  const missingIds = Array.from(
    new Set(
      ads
        .filter((a) => a?.id && (a.bookmark_count === undefined || a.bookmark_count === null))
        .map((a) => String(a.id))
    )
  ).slice(0, 50);

  const countMap = new Map<string, number>();
  const [pendingDeltas] = await Promise.all([
    allAdIds.length > 0
      ? getPendingBookmarkCountDeltas(allAdIds).catch(() => ({} as Record<string, number>))
      : Promise.resolve({} as Record<string, number>),
    missingIds.length > 0
      ? Promise.all(
          missingIds.map((id) =>
            Promise.resolve(
              supabaseReadOnly
                .from("ad_bookmarks")
                .select("ad_id", { count: "exact", head: true })
                .eq("ad_id", id)
            )
              .then((res) => {
                countMap.set(id, Math.max(0, Number(res.count ?? 0)));
              })
              .catch(() => {
                countMap.set(id, 0);
              })
          )
        ).catch(() => {})
      : Promise.resolve(),
  ]);

  return ads.map((ad) => {
    const id = String(ad?.id || "");
    const fallbackCount = countMap.get(id);
    const baseCount =
      ad?.bookmark_count !== undefined && ad?.bookmark_count !== null
        ? Math.max(0, Number(ad.bookmark_count || 0))
        : fallbackCount !== undefined
          ? fallbackCount
          : 0;
    const delta = Number(pendingDeltas[id] || 0);
    return {
      ...ad,
      bookmark_count: Math.max(0, baseCount + delta),
    };
  });
}

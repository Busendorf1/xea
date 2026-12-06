import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { streamImpressionsToClickHouse } from "@/lib/clickhouse";
import {
  recordCoalescedAdClick,
  recordCoalescedAdSeen,
  CanonicalClickType,
} from "@/lib/impressionBuffer";
import { dispatchImpressionWebhook } from "@/lib/webhookDispatcher";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { getEarnTokenSecret, verifyHmacSignature } from "@/lib/targetingEngine";
import { env } from "@/lib/env";
import { recordFraudIntercepted } from "@/lib/security/fraudTelemetry";
import { evaluateKinematics } from "@/lib/security/kinematicsEvaluator";
import { isCtaButtonAllowedForCategory } from "@/lib/ads/ctaRestrictions";
import {
  consumeEightHourWindowQuota,
  resolveDailyRetargetMultiplier,
} from "@/lib/ads/eightHourWindowCap";

const FALLBACK_CLICK_AD_SELECT_FIELDS =
  "id, ad_type, user_email, is_paused, completed_at, is_admin_post, impressions, impression_count, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, allow_bookmark";
const FALLBACK_CLICK_AD_SELECT_FIELDS_MIN =
  "id, ad_type, user_email, is_paused, completed_at, is_admin_post, impressions, impression_count, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at";
const l1BookmarkUniqueClicks = new Map<string, number>();
import { recordUserClickProgress } from "@/lib/monetization/recordUserClickProgress";
import { bufferAdCtaClick } from "@/lib/admin/marketTelemetryBuffer";

// L1 In-Memory click deduplication map (15s TTL) so CTA clicks never fail when Redis is in quota cooldown
const l1ClickLocks = new Map<string, number>();
// L1 per-token progress burn fallback so rapid click-type cycling cannot farm monetization clicks
const l1ProgressBurn = new Map<string, number>();

const AD_DETAIL_TTL_MS = 120_000;
const AD_DETAIL_TTL_S = 300;

const CLICK_TYPE_CANONICAL_MAP: Record<string, string> = {
  phone: "phone",
  whatsapp: "whatsapp",
  website: "website",
  visit_website: "website",
  brand_visit: "website",
  share: "website",
  email: "email",
  ios: "ios",
  android: "android",
  read_more: "read_more",
  watch_now: "watch_now",
  action_watch_now: "watch_now",
  poll: "poll",
  poll_vote: "poll",
  product_cta: "product_cta",
  card: "product_cta",
  buy: "product_cta",
  buy_now: "product_cta",
  shop: "product_cta",
  order: "product_cta",
  get: "product_cta",
  add: "product_cta",
  book: "product_cta",
  comment: "product_cta",
  learn_more: "product_cta",
  sign_up: "product_cta",
  download: "product_cta",
  apply: "product_cta",
  contact: "product_cta",
};

export async function POST(request: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();

    // 0. Per-user strict rate limit (C-13)
    const rateLimit = await checkRateLimit(request, {
      limit: 20,
      windowSeconds: 60,
      identifierPrefix: "campaign_click",
      identifier: emailLower,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const body = await request.json();
    const { adId, clickType, token, servedAt } = body;

    if (!adId || !clickType) {
      return NextResponse.json({ error: "Missing adId or clickType" }, { status: 400 });
    }

    // 1. Cryptographic signed feed token verification + 30m expiry (C-13)
    if (!token || !servedAt) {
      await recordFraudIntercepted(String(adId)).catch(() => {});
      return NextResponse.json(
        { error: "Verification token and timestamp are required.", code: "FRAUD_INTERCEPTED", intercepted: true },
        { status: 403 }
      );
    }

    const secretKey = getEarnTokenSecret();
    const fallbackAuth0Key = env.AUTH0_SECRET || process.env.AUTH0_SECRET || "";
    const candidateKeys = Array.from(new Set([secretKey, fallbackAuth0Key].filter(Boolean)));
    if (candidateKeys.length === 0) {
      return NextResponse.json({ error: "Server configuration error" }, { status: 500 });
    }

    const rawEmail = email.trim();
    const payloads = [`${adId}:${emailLower}:${servedAt}`, `${adId}:${rawEmail}:${servedAt}`];
    if (!verifyHmacSignature(payloads, String(token), candidateKeys)) {
      await recordFraudIntercepted(String(adId)).catch(() => {});
      return NextResponse.json(
        { error: "Cryptographic token verification failed.", code: "FRAUD_INTERCEPTED", intercepted: true },
        { status: 403 }
      );
    }

    if (
      body?.isTrusted === false ||
      (Array.isArray(body?.telemetry) && body.telemetry.length > 0 && !evaluateKinematics(body.telemetry).isHuman)
    ) {
      await recordFraudIntercepted(String(adId)).catch(() => {});
      return NextResponse.json(
        { error: "Automated or fraudulent click blocked.", code: "FRAUD_INTERCEPTED", intercepted: true },
        { status: 403 }
      );
    }

    const now = Date.now();
    const parsedServedAt = Number.parseInt(String(servedAt), 10);
    if (!Number.isFinite(parsedServedAt) || parsedServedAt > now + 60_000 || now - parsedServedAt > 1_800_000) {
      return NextResponse.json(
        { error: "Feed token expired. Please refresh feed." },
        { status: 403 }
      );
    }

    const rawClickType = String(clickType).toLowerCase().trim();
    const canonicalClickType = CLICK_TYPE_CANONICAL_MAP[rawClickType] || "product_cta";
    const lockKey = `lock:click:${emailLower}:${adId}:${canonicalClickType}`;

    // 2. Check L1 & Redis 15s deduplication BEFORE hitting Postgres
    const existingL1 = l1ClickLocks.get(lockKey);
    if (existingL1 && existingL1 > now) {
      return NextResponse.json({ success: true, duplicate: true });
    }
    l1ClickLocks.set(lockKey, now + 15_000);
    if (l1ClickLocks.size > 5000) {
      for (const [k, exp] of l1ClickLocks) {
        if (exp <= now) l1ClickLocks.delete(k);
      }
    }

    if (isRedisReady()) {
      const lockAcquired = await redisConnection.set(lockKey, "1", "EX", 15, "NX").catch(() => null);
      if (!lockAcquired) {
        return NextResponse.json({ success: true, duplicate: true });
      }
    }

    // 3. Resolve ad metadata from L1 l1AdDetailsCache -> Redis ad:detail -> Postgres fallback
    let targetAd: any = null;
    let isRecentlyCompleted = false;
    let feedCachesRef: {
      l1AdDetailsCache?: Map<string, { ad: any; expiresAt: number }>;
      AD_SELECT_FIELDS?: string;
      AD_SELECT_FIELDS_FALLBACK?: string;
    } | null = null;
    try {
      feedCachesRef = await import("@/lib/feed/feedCaches");
    } catch {
      feedCachesRef = null;
    }
    const selectFieldsPrimary = feedCachesRef?.AD_SELECT_FIELDS || FALLBACK_CLICK_AD_SELECT_FIELDS;
    const selectFieldsFallback = feedCachesRef?.AD_SELECT_FIELDS_FALLBACK || FALLBACK_CLICK_AD_SELECT_FIELDS_MIN;

    const l1Entry = feedCachesRef?.l1AdDetailsCache?.get(String(adId));
    if (l1Entry && l1Entry.expiresAt > now && l1Entry.ad) {
      targetAd = l1Entry.ad;
    }

    if (!targetAd && isRedisReady()) {
      const cachedAdRaw = await redisConnection.get(`ad:detail:${adId}`).catch(() => null);
      if (cachedAdRaw) {
        try {
          const parsedAd = JSON.parse(cachedAdRaw);
          if (parsedAd && parsedAd.id) {
            targetAd = parsedAd;
            feedCachesRef?.l1AdDetailsCache?.set(String(adId), {
              ad: parsedAd,
              expiresAt: now + AD_DETAIL_TTL_MS,
            });
          }
        } catch {}
      }
    }

    if (!targetAd) {
      let activeAdRow: Record<string, any> | null = null;
      const { data: fullActiveAd, error: fullActiveErr } = await supabaseAdmin
        .from("addsactive")
        .select(selectFieldsPrimary)
        .eq("id", adId)
        .maybeSingle();

      if (!fullActiveErr && fullActiveAd) {
        activeAdRow = fullActiveAd;
      } else if (fullActiveErr) {
        const { data: fallbackActiveAd } = await supabaseAdmin
          .from("addsactive")
          .select(selectFieldsFallback)
          .eq("id", adId)
          .maybeSingle();
        activeAdRow = fallbackActiveAd || null;
      }

      if (activeAdRow) {
        targetAd = activeAdRow;
        if (!activeAdRow.is_paused && !activeAdRow.completed_at) {
          feedCachesRef?.l1AdDetailsCache?.set(String(adId), {
            ad: activeAdRow as any,
            expiresAt: now + AD_DETAIL_TTL_MS,
          });
          if (isRedisReady()) {
            redisConnection
              .set(`ad:detail:${adId}`, JSON.stringify(activeAdRow), "EX", AD_DETAIL_TTL_S)
              .catch(() => {});
          }
        }
      } else {
        const { data: completedAdRow } = await supabaseAdmin
          .from("completed_ads")
          .select("id, ad_type, user_email, completed_at, impressions, impression_count")
          .eq("id", adId)
          .maybeSingle();
        if (completedAdRow?.completed_at) {
          const completedAgeMs = now - new Date(String(completedAdRow.completed_at)).getTime();
          if (Number.isFinite(completedAgeMs) && completedAgeMs >= -60_000 && completedAgeMs <= 24 * 60 * 60 * 1000) {
            targetAd = {
              ...completedAdRow,
              is_paused: false,
              is_admin_post: false,
              user_frequency_cap: 1,
            };
            isRecentlyCompleted = true;
          }
        }
      }
    }

    if (!targetAd || targetAd.is_paused || (!isRecentlyCompleted && targetAd.completed_at)) {
      return NextResponse.json({ error: "Active campaign not found." }, { status: 404 });
    }
    const activeAd = targetAd;

    const adOwnerEmail = activeAd.user_email ? String(activeAd.user_email).toLowerCase().trim() : null;
    if (adOwnerEmail && adOwnerEmail === emailLower) {
      return NextResponse.json({
        success: true,
        isOwner: true,
        message: "Owner CTA click ignored to preserve campaign metrics.",
      });
    }

    if (rawClickType !== "share" && !isCtaButtonAllowedForCategory((activeAd as any).ad_type, canonicalClickType)) {
      await recordFraudIntercepted(String(adId)).catch(() => {});
      return NextResponse.json(
        { error: "Disallowed CTA click for this ad category.", code: "FRAUD_INTERCEPTED", intercepted: true },
        { status: 403 }
      );
    }

    const isBookmarkSource =
      String((body as any)?.source || "").toLowerCase().trim() === "bookmark" ||
      Boolean((body as any)?.isBookmarkView);
    const bmUniqueKey = `ad:bm_click:${emailLower}:${adId}:${canonicalClickType}`;
    let acquiredBmRedisLock = false;
    let acquiredBmDbLock = false;

    // 4a. In Bookmarks, each CTA/contact button click per (user, ad, channel) is unique:
    //     registered once and never registered again, without awarding views/seen or monetization credit.
    //     If the 8h window quota (Step 4b) rejects this request, we roll back the lock acquired here so
    //     hitting the 8h feed cap never permanently burns the user's unique bookmark slot.
    if (isBookmarkSource) {
      let alreadyRecordedInBookmark = false;
      const l1BmExp = l1BookmarkUniqueClicks.get(bmUniqueKey);
      if (l1BmExp && l1BmExp > now) {
        alreadyRecordedInBookmark = true;
      } else {
        let usedRedisDedup = false;
        if (isRedisReady()) {
          let redisFailed = false;
          const nx = await redisConnection
            .set(bmUniqueKey, "1", "EX", 86400 * 90, "NX")
            .catch(() => {
              redisFailed = true;
              return null;
            });
          if (!redisFailed) {
            usedRedisDedup = true;
            if (!nx) {
              alreadyRecordedInBookmark = true;
            } else {
              acquiredBmRedisLock = true;
            }
          }
        }
        if (!usedRedisDedup) {
          const { data: bmRpcData } = await supabaseAdmin.rpc("consume_ad_8h_window_quota", {
            p_ad_id: adId,
            p_user_email: emailLower,
            p_channel: `bm:${canonicalClickType}`,
            p_limit: 1,
            p_window_seconds: 86400 * 90,
          });
          if (bmRpcData && bmRpcData.allowed === false) {
            alreadyRecordedInBookmark = true;
          } else {
            acquiredBmDbLock = true;
          }
        }
        if (!alreadyRecordedInBookmark) {
          l1BookmarkUniqueClicks.set(bmUniqueKey, now + 86_400_000 * 30);
          if (l1BookmarkUniqueClicks.size > 10000) {
            for (const [k, exp] of l1BookmarkUniqueClicks) {
              if (exp <= now) l1BookmarkUniqueClicks.delete(k);
            }
          }
        }
      }
      if (alreadyRecordedInBookmark) {
        return NextResponse.json(
          {
            success: true,
            duplicate: true,
            bookmarkUniqueRecorded: true,
            windowCapped: true,
            clickType: canonicalClickType,
          },
          { headers: { "Cache-Control": "no-store, max-age=0" } }
        );
      }
    }

    // 4b. Enforce 8-hour anti-farming cap per (user, ad, CTA channel):
    //     default X = 1 -> max 2 clicks per channel per 8h; if retargeted Xx/day -> max 2 * X per channel per 8h.
    //     When exceeded, do NOT record the click for the advertiser (/myAds & Ad Manager) or user (/monetization).
    const dailyRetargetMultiplier = resolveDailyRetargetMultiplier(activeAd as Record<string, any>);
    const clickWindowQuota = await consumeEightHourWindowQuota({
      adId,
      userEmail: emailLower,
      channel: canonicalClickType,
      dailyRetargetMultiplier,
      supabaseAdmin,
    });

    if (!clickWindowQuota.allowed) {
      if (isBookmarkSource && (acquiredBmRedisLock || acquiredBmDbLock)) {
        l1BookmarkUniqueClicks.delete(bmUniqueKey);
        if (acquiredBmRedisLock && isRedisReady() && typeof redisConnection.del === "function") {
          await redisConnection.del(bmUniqueKey).catch(() => {});
        }
        if (acquiredBmDbLock) {
          try {
            await supabaseAdmin
              .from("ad_8h_engagement_windows")
              .delete()
              .eq("user_email", emailLower)
              .eq("ad_id", adId)
              .eq("channel", `bm:${canonicalClickType}`);
          } catch {}
        }
      }
      return NextResponse.json(
        {
          success: true,
          duplicate: true,
          windowCapped: true,
          clickType: canonicalClickType,
          windowCap: clickWindowQuota.limit,
          windowCount: clickWindowQuota.count,
          resetInSeconds: clickWindowQuota.resetInSeconds,
        },
        { headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }

    // 5. Burn unified `used:feed_progress:<tokenHash>` so at most ONE progression/seen credit
    //    is ever awarded per ad view across /earn, /seen, /monetize, and all CTA click types
    const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 32);
    const progressBurnKey = `used:feed_progress:${tokenHash}`;
    let canCreditProgress = false;
    const l1BurnExp = l1ProgressBurn.get(progressBurnKey);
    if (!isBookmarkSource && !isRecentlyCompleted && (!l1BurnExp || l1BurnExp <= now)) {
      l1ProgressBurn.set(progressBurnKey, now + 1_800_000);
      if (l1ProgressBurn.size > 5000) {
        for (const [k, exp] of l1ProgressBurn) {
          if (exp <= now) l1ProgressBurn.delete(k);
        }
      }
      if (isRedisReady()) {
        const burned = await redisConnection.set(progressBurnKey, "1", "EX", 1800, "NX").catch(() => null);
        canCreditProgress = Boolean(burned);
      } else {
        const { data: impRow } = await supabaseAdmin
          .from("ad_impressions")
          .select("view_count")
          .eq("ad_id", adId)
          .eq("user_email", emailLower)
          .maybeSingle();
        canCreditProgress = Number(impRow?.view_count || 0) < Math.max(1, Number(activeAd.user_frequency_cap || 1));
      }
    }

    let canRecordSeenProgress = false;
    if (canCreditProgress && !isBookmarkSource) {
      const seenWindowQuota = await consumeEightHourWindowQuota({
        adId,
        userEmail: emailLower,
        channel: "seen",
        dailyRetargetMultiplier,
        supabaseAdmin,
      });
      canRecordSeenProgress = seenWindowQuota.allowed;
    }

    const ua = request.headers.get("user-agent") || "";
    const deviceType = /Mobile|Android|iP(hone|od|ad)/i.test(ua) ? "mobile" : "desktop";
    const geoCountry =
      request.headers.get("x-vercel-ip-country") ||
      request.headers.get("cf-ipcountry") ||
      "Global";

    // 6. Buffer CTA click in Redis when ready; ONLY credit seen impression & monetization click once per ad view within 8h cap
    let clicksCount: number | undefined;
    let isMonetized: boolean | undefined;
    let impressionCount: number | undefined;
    let resolvedAtwTier: string | null | undefined;
    let resolvedAtwScore: number | null | undefined;
    let resolvedIsExempt = false;
    let milestoneNotified = false;
    let monetizationUnlocked = false;
    let atwUpgraded = false;
    const nowIso = new Date(now).toISOString();

    await Promise.all([
      recordCoalescedAdClick(adId, canonicalClickType as CanonicalClickType, adOwnerEmail),
      bufferAdCtaClick(adId, emailLower, canonicalClickType).catch(() => {}),
      ...(canRecordSeenProgress
        ? [
            (async () => {
              try {
                const updatedImp = await recordCoalescedAdSeen(adId, emailLower, {
                  userCap: Math.max(1, Number(activeAd.user_frequency_cap || 1)),
                  isPlatformPost: Boolean(activeAd.is_admin_post),
                  adOwnerEmail,
                  dbImpressionsTarget: Number(activeAd.impressions || 0),
                  dbImpressionCount: Number(activeAd.impression_count || 0),
                });
                if (typeof updatedImp === "number") {
                  impressionCount = updatedImp;
                }
              } catch {}
            })(),
            (async () => {
              const progressResult = await recordUserClickProgress({
                email: emailLower,
                count: 1,
                nowIso,
              });
              clicksCount = progressResult.clicksCount;
              isMonetized = progressResult.isMonetized;
              resolvedAtwTier = progressResult.atwTier;
              resolvedAtwScore = progressResult.attentionWorthScore;
              resolvedIsExempt = progressResult.isExempt;
              monetizationUnlocked = progressResult.monetizationUnlocked;
              atwUpgraded = progressResult.atwUpgraded;
              milestoneNotified = progressResult.milestoneNotified;
            })(),
          ]
        : []),
    ]);

    const tierDetails = computeAtwTierDetails(clicksCount || 0, resolvedAtwTier, resolvedIsExempt, resolvedAtwScore);
    if (typeof clicksCount === "number") {
      dispatchImpressionWebhook({
        event: "ad.seen",
        timestamp: Date.now(),
        data: {
          userEmail: emailLower,
          adId,
          clicksCount,
          isMonetized: Boolean(isMonetized || resolvedIsExempt),
          impressionCount,
          atwTier: tierDetails.tierCode,
        },
      }).catch(() => {});
    }

    streamImpressionsToClickHouse([
      {
        ad_id: adId,
        user_email: emailLower,
        cost_per_impression: 0,
        interaction_type: canonicalClickType,
        device_type: deviceType,
        country: geoCountry,
      },
    ]).catch(() => {});

    return NextResponse.json(
      {
        success: true,
        clickType: canonicalClickType,
        clicksCount,
        isMonetized: Boolean(isMonetized || resolvedIsExempt),
        atwTier: tierDetails.tierCode,
        holdingCap: tierDetails.isUnlimited ? null : tierDetails.holdingCap,
        impressionCount,
        seen: impressionCount,
        milestoneNotified,
        monetizationUnlocked,
        atwUpgraded,
      },
      {
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  } catch (err) {
    console.error("❌ Error in POST /api/campaigns/click:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}

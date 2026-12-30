import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import redisConnection, * as redisModule from "@/lib/redis";
import { isRedisReady } from "@/lib/redis";
import { dbAcquireReplayGuard, dbReleaseReplayGuard } from "@/lib/security/replayGuardDb";

function runStrictRedisClick<T>(fn: () => Promise<T>): Promise<T> {
  let runner: (<R>(cb: () => Promise<R>) => Promise<R>) | undefined;
  try {
    runner = (redisModule as { runWithRedisErrorsThrown?: <R>(cb: () => Promise<R>) => Promise<R> })
      .runWithRedisErrorsThrown;
  } catch {
    runner = undefined;
  }
  return typeof runner === "function" ? runner(fn) : fn();
}
import { deleteRedisKeysClusterSafe } from "@/lib/redis/clusterKeys";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { streamImpressionsToClickHouse } from "@/lib/clickhouse";
import { resolveClickHouseCountry, resolveClickHouseDeviceType } from "@/lib/utils/deviceType";
import { extractViewerGeoFromHeaders } from "@/lib/ads/geoDistribution";
import * as impressionBuffer from "@/lib/impressionBuffer";
import {
  recordCoalescedAdClick,
  recordCoalescedAdSeen,
  CanonicalClickType,
} from "@/lib/impressionBuffer";
import { getMutualTargetCount, isEmailInMutualTargets } from "@/lib/ads/mutualTargets";
import { dispatchImpressionWebhook } from "@/lib/webhookDispatcher";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import {
  computeCampaignBroadeningPlan,
  getEarnTokenCandidateSecrets,
  verifyScopedImpressionToken,
} from "@/lib/targetingEngine";
import { env } from "@/lib/env";
import { recordFraudIntercepted } from "@/lib/security/fraudTelemetry";
import {
  consumeAccessibleTriggerGuard,
  parseAccessibleTrigger,
} from "@/lib/security/accessibleTrigger";
import { buildTelemetryReplayKeySet } from "@/lib/earn/pohValidator";
import { isCtaButtonAllowedForCategory } from "@/lib/ads/ctaRestrictions";
import {
  consumeEightHourWindowQuota,
  resolveDailyRetargetMultiplier,
} from "@/lib/ads/eightHourWindowCap";

const FALLBACK_CLICK_AD_SELECT_FIELDS =
  "id, ad_type, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, mutual_impression_count, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, allow_bookmark, retarget_spec, is_ad_credit_campaign, unmonetized_only";
const FALLBACK_CLICK_AD_SELECT_FIELDS_MIN =
  "id, ad_type, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, allow_bookmark";
const FALLBACK_CLICK_AD_SELECT_FIELDS_LEGACY =
  "id, ad_type, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at";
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
  share: "share",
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
  let releasePendingLocks: (() => Promise<void>) | null = null;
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

    const candidateKeys = getEarnTokenCandidateSecrets();
    if (candidateKeys.length === 0) {
      return NextResponse.json({ error: "Server configuration error" }, { status: 500 });
    }

    const rawEmail = email.trim();
    const verifiedToken = verifyScopedImpressionToken({
      adId: String(adId),
      emails: [emailLower, rawEmail],
      servedAt,
      token: String(token),
      candidateKeys,
    });
    if (!verifiedToken.valid) {
      await recordFraudIntercepted(String(adId)).catch(() => {});
      return NextResponse.json(
        { error: "Cryptographic token verification failed.", code: "FRAUD_INTERCEPTED", intercepted: true },
        { status: 403 }
      );
    }

    const now = Date.now();
    const parsedServedAt = Number.parseInt(String(servedAt), 10);
    const isExpiredToken =
      !Number.isFinite(parsedServedAt) ||
      parsedServedAt > now + 60_000 ||
      now - parsedServedAt > 1_800_000;

    const accessibleTrigger = parseAccessibleTrigger(body);
    if (!accessibleTrigger) {
      const { evaluateKinematics } = await import("@/lib/security/kinematicsEvaluator");
      if (
        body?.isTrusted === false ||
        !Array.isArray(body?.telemetry) ||
        body.telemetry.length === 0 ||
        !evaluateKinematics(body.telemetry).isHuman
      ) {
        await recordFraudIntercepted(String(adId)).catch(() => {});
        return NextResponse.json(
          { error: "Automated or fraudulent click blocked.", code: "FRAUD_INTERCEPTED", intercepted: true },
          { status: 403 }
        );
      }
    }

    if (isExpiredToken) {
      return NextResponse.json(
        { error: "Feed token expired. Please refresh feed." },
        { status: 403 }
      );
    }

    const rawClickType = String(clickType).toLowerCase().trim();
    const isBookmarkClick = rawClickType === "bookmark";
    const canonicalClickType = Object.prototype.hasOwnProperty.call(
      CLICK_TYPE_CANONICAL_MAP,
      rawClickType
    )
      ? CLICK_TYPE_CANONICAL_MAP[rawClickType]
      : "product_cta";
    const isShareClick = canonicalClickType === "share";
    const lockKey = `lock:click:${emailLower}:${adId}:${canonicalClickType}`;

    // 2. Check L1 & Redis 15s deduplication BEFORE hitting Postgres.
    //    Fail closed (503) on Redis errors and never poison l1ClickLocks before Redis confirms the lock.
    const existingL1 = l1ClickLocks.get(lockKey);
    if (existingL1 && existingL1 > now) {
      return NextResponse.json({ success: true, duplicate: true });
    }

    const clickLockOwner = crypto.randomUUID();
    let redisClickLockAcquired = false;
    let dbClickLockAcquired = false;
    const tryDbClickLockFallback = async (): Promise<NextResponse | null> => {
      const dbRes = await dbAcquireReplayGuard({
        setNx: [{ key: lockKey, value: clickLockOwner, ttlSeconds: 15 }],
      });
      if (dbRes.ok) {
        dbClickLockAcquired = true;
        return null;
      }
      if (!dbRes.unavailable) {
        return NextResponse.json({ success: true, duplicate: true });
      }
      return NextResponse.json(
        {
          error: "Click verification service temporarily unavailable. Please retry shortly.",
          code: "CLICK_DEDUP_UNAVAILABLE",
        },
        { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    };

    if (!isRedisReady()) {
      if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
        const fbRes = await tryDbClickLockFallback();
        if (fbRes) return fbRes;
      }
    } else {
      let lockAcquired: string | null = null;
      let lockErrOccurred = false;
      try {
        lockAcquired = (await runStrictRedisClick(() =>
          redisConnection.set(lockKey, clickLockOwner, "EX", 15, "NX")
        )) as string | null;
      } catch (redisErr) {
        lockErrOccurred = true;
        console.error("[campaigns/click] Redis dedup lock error; trying DB fallback:", redisErr);
      }
      if (lockErrOccurred || (!lockAcquired && !isRedisReady())) {
        const fbRes = await tryDbClickLockFallback();
        if (fbRes) return fbRes;
      } else if (!lockAcquired) {
        return NextResponse.json({ success: true, duplicate: true });
      } else {
        redisClickLockAcquired = true;
      }
    }

    l1ClickLocks.set(lockKey, now + 15_000);
    if (l1ClickLocks.size > 5000) {
      for (const [k, exp] of l1ClickLocks) {
        if (exp <= now) l1ClickLocks.delete(k);
      }
    }

    const releaseClickDedupLock = async () => {
      l1ClickLocks.delete(lockKey);
      if (dbClickLockAcquired) {
        dbClickLockAcquired = false;
        await dbReleaseReplayGuard([lockKey], clickLockOwner);
        return;
      }
      if (redisClickLockAcquired && isRedisReady() && typeof (redisConnection as any).del === "function") {
        redisClickLockAcquired = false;
        await redisConnection.del(lockKey).catch(() => {});
      }
    };

    // 2b. Full-trajectory dual primary + coarse (plus global for n>=3) telemetry replay lock
    //     matching Edge engagementSeenClick.ts & lib/earn/pohValidator.ts (EX 7500, fail-closed 503).
    const RELEASE_TELEMETRY_OWNER_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;
    const telemetryKeySet = accessibleTrigger
      ? { primary: "", coarse: "", extraKeys: [] as string[] }
      : buildTelemetryReplayKeySet(emailLower, String(adId), body.telemetry);
    const telemetryKeys = [
      telemetryKeySet.primary,
      telemetryKeySet.coarse,
      ...telemetryKeySet.extraKeys,
    ].filter((k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx);
    const telemetryLockOwner = crypto.randomUUID();
    const acquiredTelemetryKeys: string[] = [];
    let telemetryInDb = false;

    const releaseTelemetryLock = async () => {
      if (acquiredTelemetryKeys.length === 0) return;
      const toRelease = acquiredTelemetryKeys.splice(0, acquiredTelemetryKeys.length);
      if (telemetryInDb) {
        telemetryInDb = false;
        await dbReleaseReplayGuard(toRelease, telemetryLockOwner);
        return;
      }
      if (!isRedisReady()) return;
      if (typeof (redisConnection as any).eval === "function") {
        await Promise.allSettled(
          toRelease.map((k) =>
            (redisConnection as any).eval(RELEASE_TELEMETRY_OWNER_LUA, 1, k, telemetryLockOwner).catch(() => {})
          )
        );
      } else if (typeof (redisConnection as any).del === "function") {
        await Promise.allSettled(toRelease.map((k) => redisConnection.del(k).catch(() => {})));
      }
    };

    let releaseAccessibleLock: () => Promise<void> = async () => {};
    const releaseLocks = async () => {
      await Promise.allSettled([
        releaseTelemetryLock(),
        releaseAccessibleLock(),
        releaseClickDedupLock(),
      ]);
    };
    releasePendingLocks = releaseLocks;

    if (accessibleTrigger) {
      const accGuard = await consumeAccessibleTriggerGuard({
        emailLower,
        token: String(token),
        channel: canonicalClickType,
      });
      if (!accGuard.ok) {
        await releaseClickDedupLock();
        releasePendingLocks = null;
        if (accGuard.intercepted) {
          await recordFraudIntercepted(String(adId)).catch(() => {});
        }
        return NextResponse.json(
          {
            error: accGuard.error || "Automated or fraudulent click blocked.",
            ...(accGuard.code ? { code: accGuard.code } : {}),
            ...(accGuard.intercepted ? { intercepted: true } : {}),
          },
          { status: accGuard.status || 403, headers: { "Cache-Control": "no-store, max-age=0" } }
        );
      }
      releaseAccessibleLock = accGuard.release;
    } else if (!telemetryKeySet.primary) {
      await releaseClickDedupLock();
      releasePendingLocks = null;
      return NextResponse.json(
        {
          error: "Replay verification temporarily unavailable. Please try again in a moment.",
          code: "REPLAY_GUARD_UNAVAILABLE",
        },
        { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }

    let prefetchedAdDetailRaw: string | null | undefined = undefined;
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
    const l1PreEntry = feedCachesRef?.l1AdDetailsCache?.get(String(adId));
    const hasFreshL1Ad = Boolean(l1PreEntry && l1PreEntry.expiresAt > now && l1PreEntry.ad);

    const tryDbTelemetryFallback = async (): Promise<NextResponse | null> => {
      const dbTel = await dbAcquireReplayGuard({
        setNx: telemetryKeys.map((k) => ({ key: k, value: telemetryLockOwner, ttlSeconds: 7500 })),
      });
      if (dbTel.ok) {
        telemetryInDb = true;
        acquiredTelemetryKeys.push(...telemetryKeys);
        return null;
      }
      if (dbTel.unavailable) {
        await releaseClickDedupLock();
        releasePendingLocks = null;
        return NextResponse.json(
          {
            error: "Replay verification temporarily unavailable. Please try again in a moment.",
            code: "REPLAY_GUARD_UNAVAILABLE",
          },
          { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
        );
      }
      await releaseClickDedupLock();
      releasePendingLocks = null;
      await recordFraudIntercepted(String(adId)).catch(() => {});
      return NextResponse.json(
        { error: "Automated or fraudulent click blocked.", code: "FRAUD_INTERCEPTED", intercepted: true },
        { status: 403 }
      );
    };

    if (accessibleTrigger) {
      // Single-use replay key and strict per-user rate limit already verified above.
    } else if (!isRedisReady()) {
      if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
        const fbTelRes = await tryDbTelemetryFallback();
        if (fbTelRes) return fbTelRes;
      }
    } else {
      let replayDetected = false;
      let telemetryRedisFailed = false;
      try {
        const pipe =
          typeof (redisConnection as any).pipeline === "function"
            ? (redisConnection as any).pipeline()
            : null;
        if (pipe && typeof pipe.set === "function" && typeof pipe.exec === "function") {
          for (const tKey of telemetryKeys) {
            pipe.set(tKey, telemetryLockOwner, "EX", 7500, "NX");
          }
          const prefetchDetail = !hasFreshL1Ad && typeof pipe.get === "function";
          if (prefetchDetail) {
            pipe.get(`ad:detail:${adId}`);
          }
          const pipeRes = await runStrictRedisClick(() => pipe.exec());
          if (!Array.isArray(pipeRes) || pipeRes.length < telemetryKeys.length) {
            throw new Error("Incomplete telemetry replay pipeline response");
          }
          let hadPipeErr = false;
          for (let i = 0; i < telemetryKeys.length; i++) {
            const entry = pipeRes[i];
            const entryErr = Array.isArray(entry) ? entry[0] : entry?.error;
            const entryVal = Array.isArray(entry) ? entry[1] : entry?.result;
            if (entryErr) {
              hadPipeErr = true;
            } else if (entryVal) {
              acquiredTelemetryKeys.push(telemetryKeys[i]);
            } else {
              replayDetected = true;
            }
          }
          if (prefetchDetail && pipeRes.length > telemetryKeys.length) {
            const detailEntry = pipeRes[telemetryKeys.length];
            const detailErr = Array.isArray(detailEntry) ? detailEntry[0] : detailEntry?.error;
            const detailVal = Array.isArray(detailEntry) ? detailEntry[1] : detailEntry?.result;
            if (!detailErr) {
              prefetchedAdDetailRaw = detailVal != null ? String(detailVal) : null;
            }
          }
          if (hadPipeErr) {
            throw new Error("Telemetry replay pipeline entry error");
          }
        } else {
          for (const tKey of telemetryKeys) {
            const tAcquired = await runStrictRedisClick(() =>
              redisConnection.set(tKey, telemetryLockOwner, "EX", 7500, "NX")
            );
            if (!tAcquired) {
              if (!isRedisReady()) {
                telemetryRedisFailed = true;
              } else {
                replayDetected = true;
              }
              break;
            }
            acquiredTelemetryKeys.push(tKey);
          }
        }
      } catch (telemetryErr) {
        telemetryRedisFailed = true;
        console.error("[campaigns/click] Redis telemetry replay lock error; trying DB fallback:", telemetryErr);
      }
      if (telemetryRedisFailed) {
        await releaseTelemetryLock();
        const fbTelRes = await tryDbTelemetryFallback();
        if (fbTelRes) return fbTelRes;
      } else if (replayDetected) {
        await releaseLocks();
        releasePendingLocks = null;
        await recordFraudIntercepted(String(adId)).catch(() => {});
        return NextResponse.json(
          { error: "Automated or fraudulent click blocked.", code: "FRAUD_INTERCEPTED", intercepted: true },
          { status: 403 }
        );
      }
    }

    // 3. Resolve ad metadata from L1 l1AdDetailsCache -> Redis ad:detail (prefetched if pipelined) -> Postgres fallback
    let targetAd: any = null;
    let isRecentlyCompleted = false;
    const selectFieldsPrimary = feedCachesRef?.AD_SELECT_FIELDS || FALLBACK_CLICK_AD_SELECT_FIELDS;
    const selectFieldsFallback = feedCachesRef?.AD_SELECT_FIELDS_FALLBACK || FALLBACK_CLICK_AD_SELECT_FIELDS_MIN;

    if (hasFreshL1Ad && l1PreEntry?.ad) {
      targetAd = l1PreEntry.ad;
    }

    if (!targetAd && isRedisReady()) {
      const cachedAdRaw =
        prefetchedAdDetailRaw !== undefined
          ? prefetchedAdDetailRaw
          : await redisConnection.get(`ad:detail:${adId}`).catch(() => null);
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
        const selectFallbackWithBookmark =
          selectFieldsFallback.includes("allow_bookmark")
            ? selectFieldsFallback
            : `${selectFieldsFallback}, allow_bookmark`;
        const { data: fallbackActiveAd, error: fbErr } = await supabaseAdmin
          .from("addsactive")
          .select(selectFallbackWithBookmark)
          .eq("id", adId)
          .maybeSingle();
        if (!fbErr && fallbackActiveAd) {
          activeAdRow = fallbackActiveAd;
        } else if (fbErr) {
          const { data: legacyActiveAd } = await supabaseAdmin
            .from("addsactive")
            .select(FALLBACK_CLICK_AD_SELECT_FIELDS_LEGACY)
            .eq("id", adId)
            .maybeSingle();
          activeAdRow = legacyActiveAd || null;
        }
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
          .select("id, ad_type, user_email, completed_at, impressions, impression_count, allow_bookmark")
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
      await releaseLocks();
      releasePendingLocks = null;
      return NextResponse.json({ error: "Active campaign not found." }, { status: 404 });
    }
    const activeAd = targetAd;

    const adOwnerEmail = activeAd.user_email ? String(activeAd.user_email).toLowerCase().trim() : null;
    if (adOwnerEmail && adOwnerEmail === emailLower) {
      await releaseLocks();
      releasePendingLocks = null;
      return NextResponse.json({
        success: true,
        isOwner: true,
        message: "Owner CTA click ignored to preserve campaign metrics.",
      });
    }

    const isCreditAdClick =
      (activeAd as any).is_ad_credit_campaign === true ||
      (activeAd as any).unmonetized_only === true;
    if (isCreditAdClick) {
      const { data: viewerMonRow } = await supabaseAdmin
        .from("users")
        .select("monetized, monetization_clicks")
        .eq("email", emailLower)
        .maybeSingle();
      const { isViewerMonetizedAccount } = await import("@/lib/ads/adCredits");
      if (viewerMonRow && isViewerMonetizedAccount(viewerMonRow)) {
        await releaseLocks();
        releasePendingLocks = null;
        return NextResponse.json(
          {
            error: "Ad-credit campaigns are shown only to unmonetized users.",
            code: "AD_CREDIT_UNMONETIZED_ONLY",
          },
          { status: 403, headers: { "Cache-Control": "no-store, max-age=0" } }
        );
      }
    }

    const isBookmarkSource =
      verifiedToken.scope === "bookmark" ||
      String((body as any)?.source || "").toLowerCase().trim() === "bookmark" ||
      Boolean((body as any)?.isBookmarkView);

    if ((isBookmarkClick || isBookmarkSource) && activeAd.allow_bookmark === false) {
      await releaseLocks();
      releasePendingLocks = null;
      return NextResponse.json(
        { error: "Bookmarking is disabled for this campaign.", code: "BOOKMARK_DISABLED" },
        { status: 403 }
      );
    }

    if (isBookmarkClick) {
      await releaseLocks();
      releasePendingLocks = null;
      return NextResponse.json(
        { error: "Use the bookmark endpoint to save or remove bookmarks.", code: "INVALID_CLICK_TYPE" },
        { status: 400 }
      );
    }

    if (!isShareClick && !isCtaButtonAllowedForCategory((activeAd as any).ad_type, canonicalClickType)) {
      await releaseLocks();
      releasePendingLocks = null;
      await recordFraudIntercepted(String(adId)).catch(() => {});
      return NextResponse.json(
        { error: "Disallowed CTA click for this ad category.", code: "FRAUD_INTERCEPTED", intercepted: true },
        { status: 403 }
      );
    }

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
          let bmRpcData: unknown = null;
          let bmRpcError: unknown = null;
          try {
            const bmRpcRes = await supabaseAdmin.rpc("consume_ad_8h_window_quota", {
              p_ad_id: adId,
              p_user_email: emailLower,
              p_channel: `bm:${canonicalClickType}`,
              p_limit: 1,
              p_window_seconds: 86400 * 90,
            });
            bmRpcData = bmRpcRes?.data;
            bmRpcError = bmRpcRes?.error;
          } catch (rpcErr) {
            bmRpcError = rpcErr;
          }
          if (
            bmRpcError ||
            !bmRpcData ||
            typeof bmRpcData !== "object" ||
            typeof (bmRpcData as Record<string, unknown>).allowed !== "boolean"
          ) {
            console.error("[campaigns/click] Bookmark unique-click DB quota fallback failed:", {
              adId,
              clickType: canonicalClickType,
              error: bmRpcError,
            });
            await releaseLocks();
            releasePendingLocks = null;
            return NextResponse.json(
              {
                error: "Click quota verification temporarily unavailable. Please try again shortly.",
                code: "QUOTA_GUARD_UNAVAILABLE",
              },
              { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
            );
          }
          if ((bmRpcData as Record<string, unknown>).allowed === false) {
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
        await releaseLocks();
        releasePendingLocks = null;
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

    // 4b. Enforce 8-hour anti-farming cap on ALL clicks (feed & bookmark) per (user, ad, CTA channel):
    //     default X = 1 -> max 2 clicks per channel per 8h; if retargeted Xx/day -> max 2 * X per channel per 8h.
    const dailyRetargetMultiplier = resolveDailyRetargetMultiplier(activeAd as Record<string, any>);
    const clickWindowQuota = await consumeEightHourWindowQuota({
      adId,
      userEmail: emailLower,
      channel: canonicalClickType,
      dailyRetargetMultiplier,
      supabaseAdmin,
    });

    if (clickWindowQuota.unavailable) {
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
      await releaseLocks();
      releasePendingLocks = null;
      return NextResponse.json(
        {
          error: "Click quota verification temporarily unavailable. Please try again shortly.",
          code: "QUOTA_GUARD_UNAVAILABLE",
        },
        { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }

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
      await releaseLocks();
      releasePendingLocks = null;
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
    //    is ever awarded per ad view across /earn, /seen, /monetize, and all CTA click types.
    //    Rec #15/#16: Compute broadening plan + mutual status + effective cap, and reserve paid
    //    ad:budget_rem slot BEFORE burning used:feed_progress so mutual clicks never touch paid
    //    impressions and exhausted ads never burn used:feed_progress or double-count impressions.
    const clickPlan = computeCampaignBroadeningPlan(activeAd as any, now);
    const isClickPlatformPost = Boolean(
      activeAd.is_admin_post ||
        (activeAd.cost_per_impression !== undefined &&
          activeAd.cost_per_impression !== null &&
          Number(activeAd.cost_per_impression) <= 0) ||
        !activeAd.impressions ||
        Number(activeAd.impressions) <= 0
    );
    const isClickMutualView = isEmailInMutualTargets((activeAd as any).mutual_targets, emailLower);
    const clickEffectiveUserCap = isClickMutualView
      ? 1
      : Math.max(1, Number(clickPlan.effectiveUserCap || activeAd.user_frequency_cap || 1));
    const clickMaxPossibleCap = isClickMutualView
      ? 1
      : Math.max(clickEffectiveUserCap, Number(clickPlan.maxPossibleUserCap || clickEffectiveUserCap));
    const clickDbImpressionsTarget = Number(activeAd.impressions || 0);
    const clickDbImpressionCount = Number(activeAd.impression_count || 0);
    const clickDbMutualImpressionCount = Number((activeAd as any).mutual_impression_count || 0);
    const clickDbMutualTargetCount = getMutualTargetCount(activeAd as any);

    const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");
    const progressBurnKey = `used:feed_progress:${tokenHash}`;
    const progressNonViewKey = `used:feed_progress_nonview:${tokenHash}`;
    let canCreditProgress = false;
    let budgetReservedForClick = false;
    let clickCurrentViews = 0;
    let reserveClickSlotFn: typeof impressionBuffer.reserveAdBudgetSlot | undefined;
    let releaseClickSlotFn: typeof impressionBuffer.releaseAdBudgetSlot | undefined;
    try {
      reserveClickSlotFn =
        typeof impressionBuffer.reserveAdBudgetSlot === "function"
          ? impressionBuffer.reserveAdBudgetSlot
          : undefined;
      releaseClickSlotFn =
        typeof impressionBuffer.releaseAdBudgetSlot === "function"
          ? impressionBuffer.releaseAdBudgetSlot
          : undefined;
    } catch {}

    const l1BurnExp = l1ProgressBurn.get(progressBurnKey);
    if (!isBookmarkSource && !isRecentlyCompleted && (!l1BurnExp || l1BurnExp <= now)) {
      let alreadyBurnedInRedis = false;
      let cachedViewsMissing = true;
      let hadCorruptCachedViews = false;
      if (isRedisReady()) {
        const canExists = typeof (redisConnection as any).exists === "function";
        const canHget = typeof (redisConnection as any).hget === "function";
        let cachedViewsRaw: unknown = null;
        let hasCachedViewsResult = !canHget;

        const checkPipe =
          canExists && canHget && typeof (redisConnection as any).pipeline === "function"
            ? (redisConnection as any).pipeline()
            : null;
        if (
          checkPipe &&
          typeof checkPipe.exists === "function" &&
          typeof checkPipe.hget === "function" &&
          typeof checkPipe.exec === "function"
        ) {
          checkPipe.exists(progressBurnKey);
          checkPipe.hget(`user:freq_lifetime:${emailLower}`, String(adId));
          const checkRes = await checkPipe.exec().catch(() => null);
          if (Array.isArray(checkRes) && checkRes.length >= 2) {
            const existsEntry = checkRes[0];
            const hgetEntry = checkRes[1];
            alreadyBurnedInRedis =
              Array.isArray(existsEntry) && !existsEntry[0] ? Number(existsEntry[1] || 0) > 0 : false;
            if (Array.isArray(hgetEntry) && !hgetEntry[0]) {
              cachedViewsRaw = hgetEntry[1];
              hasCachedViewsResult = true;
            }
          }
        } else {
          const [existsVal, hgetVal] = await Promise.all([
            canExists ? (redisConnection as any).exists(progressBurnKey).catch(() => 0) : Promise.resolve(0),
            canHget
              ? (redisConnection as any).hget(`user:freq_lifetime:${emailLower}`, String(adId)).catch(() => null)
              : Promise.resolve(undefined),
          ]);
          alreadyBurnedInRedis = Number(existsVal || 0) > 0;
          if (canHget) {
            cachedViewsRaw = hgetVal;
            hasCachedViewsResult = true;
          }
        }

        if (!canHget) {
          cachedViewsMissing = false;
        } else if (hasCachedViewsResult && cachedViewsRaw !== null && cachedViewsRaw !== undefined) {
          if (String(cachedViewsRaw).trim() !== "") {
            const parsedViews = Number(cachedViewsRaw);
            if (Number.isFinite(parsedViews) && parsedViews >= 0) {
              cachedViewsMissing = false;
              clickCurrentViews = Math.floor(parsedViews);
            } else {
              hadCorruptCachedViews = true;
            }
          } else {
            hadCorruptCachedViews = true;
          }
        }
      }
      // Always verify exact (ad_id, user_email) on per-ad cache miss (never trust user:freq_seeded=1
      // after potential Redis LRU eviction) and backfill with HSETNX (or HSET to self-heal corrupt values) including "0".
      let lifetimeFreqCheckFailed = false;
      if (!alreadyBurnedInRedis && cachedViewsMissing) {
        try {
          const userId = await resolveUserIdByEmail(emailLower);
          let impQuery = supabaseAdmin
            .from("ad_impressions")
            .select("view_count")
            .eq("ad_id", adId);
          impQuery = userId
            ? impQuery.eq("user_id", userId)
            : impQuery.eq("user_email", emailLower);
          const { data: impRow, error: impErr } = await impQuery.maybeSingle();
          if (impErr) {
            lifetimeFreqCheckFailed = true;
            console.warn("[campaigns/click] ad_impressions lifetime freq lookup failed (skipping paid credit):", {
              adId,
              email: emailLower,
              error: impErr,
            });
          } else {
            clickCurrentViews = impRow
              ? Math.max(0, Math.floor(Number(impRow.view_count || 0)))
              : 0;
            if (isRedisReady()) {
              const freqKey = `user:freq_lifetime:${emailLower}`;
              const valStr = String(clickCurrentViews);
              if (typeof (redisConnection as any).pipeline === "function") {
                const pipe = (redisConnection as any).pipeline();
                if (!hadCorruptCachedViews && typeof pipe?.hsetnx === "function") {
                  pipe.hsetnx(freqKey, String(adId), valStr);
                } else if (typeof pipe?.hset === "function") {
                  pipe.hset(freqKey, String(adId), valStr);
                }
                if (typeof pipe?.expire === "function") {
                  pipe.expire(freqKey, 86400 * 30);
                }
                if (typeof pipe?.exec === "function") {
                  void Promise.resolve(pipe.exec()).catch(() => {});
                }
              } else {
                const writeOp =
                  !hadCorruptCachedViews && typeof (redisConnection as any).hsetnx === "function"
                    ? (redisConnection as any).hsetnx(freqKey, String(adId), valStr)
                    : typeof (redisConnection as any).hset === "function"
                    ? (redisConnection as any).hset(freqKey, String(adId), valStr)
                    : Promise.resolve();
                const expireOp =
                  typeof (redisConnection as any).expire === "function"
                    ? (redisConnection as any).expire(freqKey, 86400 * 30)
                    : Promise.resolve();
                Promise.allSettled([
                  Promise.resolve(writeOp).catch(() => {}),
                  Promise.resolve(expireOp).catch(() => {}),
                ]).catch(() => {});
              }
            }
          }
        } catch (freqErr) {
          lifetimeFreqCheckFailed = true;
          console.warn("[campaigns/click] ad_impressions lifetime freq exception (skipping paid credit):", {
            adId,
            email: emailLower,
            error: freqErr,
          });
        }
      }

      const clickWithinCap = !lifetimeFreqCheckFailed && clickCurrentViews < clickEffectiveUserCap;
      let clickBudgetExhausted = false;
      if (
        !alreadyBurnedInRedis &&
        clickWithinCap &&
        !isClickPlatformPost &&
        !isClickMutualView &&
        isRedisReady() &&
        reserveClickSlotFn
      ) {
        const bRes = await reserveClickSlotFn(String(adId));
        const dbExhausted = Boolean(
          bRes?.fallbackToDbCounter &&
            clickDbImpressionsTarget > 0 &&
            clickDbImpressionCount >= clickDbImpressionsTarget
        );
        if (bRes?.exhausted || dbExhausted) {
          clickBudgetExhausted = true;
          try {
            const { evictAdFromL1FeedCaches } = await import("@/lib/utils/cache");
            evictAdFromL1FeedCaches(String(adId));
          } catch {}
          void deleteRedisKeysClusterSafe(redisConnection, [
            `ad:detail:${adId}`,
            `ad:public:status:${adId}`,
            "campaigns:shared_pool:v1",
          ]);
          import("@/lib/feed/categoryPoolKeys")
            .then(({ evictAdFromRedisCategoryPools }) =>
              evictAdFromRedisCategoryPools(redisConnection, String(adId))
            )
            .catch(() => {});
        } else if (bRes?.reserved) {
          budgetReservedForClick = true;
        }
      }
      if (!alreadyBurnedInRedis && clickWithinCap && !clickBudgetExhausted) {
        if (isRedisReady()) {
          let burned: string | null = null;
          let burnFailed = false;
          try {
            burned = await redisConnection.set(progressBurnKey, "1", "EX", 7500, "NX");
          } catch (burnErr) {
            burnFailed = true;
            console.error("[campaigns/click] Redis progressBurnKey SET NX error:", burnErr);
          }
          if (burnFailed || !burned) {
            if (budgetReservedForClick && releaseClickSlotFn) {
              await releaseClickSlotFn(String(adId)).catch(() => {});
              budgetReservedForClick = false;
            }
            canCreditProgress = false;
          } else {
            canCreditProgress = true;
            if (!isCreditAdClick && !isClickPlatformPost && !isClickMutualView) {
              await redisConnection.set(progressNonViewKey, "1", "EX", 7500, "NX").catch(() => {});
            }
            l1ProgressBurn.set(progressBurnKey, now + 7_500_000);
            if (l1ProgressBurn.size > 5000) {
              for (const [k, exp] of l1ProgressBurn) {
                if (exp <= now) l1ProgressBurn.delete(k);
              }
            }
          }
        } else if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
          // Guard against mid-request Redis disconnect: never fall back to L1 progress burn in strict prod.
          if (budgetReservedForClick && releaseClickSlotFn) {
            await releaseClickSlotFn(String(adId)).catch(() => {});
            budgetReservedForClick = false;
          }
          canCreditProgress = false;
        } else {
          l1ProgressBurn.set(progressBurnKey, now + 7_500_000);
          if (l1ProgressBurn.size > 5000) {
            for (const [k, exp] of l1ProgressBurn) {
              if (exp <= now) l1ProgressBurn.delete(k);
            }
          }
          canCreditProgress = true;
        }
      }
    }

    const canRecordSeenProgress = Boolean(canCreditProgress && !isBookmarkSource);
    const clickMarkSeenAds = Boolean(
      isClickMutualView || (!isClickPlatformPost && clickCurrentViews + 1 >= clickMaxPossibleCap)
    );

    const deviceType = resolveClickHouseDeviceType(request);
    const geoCountry = resolveClickHouseCountry(request);
    const viewerGeo = extractViewerGeoFromHeaders(request);

    // 6. Buffer CTA click in Redis when ready (including `share` -> `buffer:{clicks_share}`).
    //    Gate `recordUserClickProgress` strictly behind `recordCoalescedAdSeen` succeeding so a
    //    failed impression write never awards monetization credit or burns progress/budget slots.
    let clicksCount: number | undefined;
    let isMonetized: boolean | undefined;
    let impressionCount: number | undefined;
    let mutualImpressionCount: number | undefined;
    let resolvedAtwTier: string | null | undefined;
    let resolvedAtwScore: number | null | undefined;
    let resolvedIsExempt = false;
    let milestoneNotified = false;
    let monetizationUnlocked = false;
    let atwUpgraded = false;
    let seenViewRecordedOk = false;
    const nowIso = new Date(now).toISOString();

    // Once mutations (click/seen/progress/budget/burn) begin committing, never release dedup or
    // telemetry locks from the outer catch handler to prevent immediate replay.
    releasePendingLocks = null;

    await Promise.all([
      recordCoalescedAdClick(adId, canonicalClickType as CanonicalClickType, adOwnerEmail, viewerGeo),
      bufferAdCtaClick(adId, emailLower, canonicalClickType).catch(() => {}),
      ...(canRecordSeenProgress
        ? isCreditAdClick
          ? [
              (async () => {
                const rollbackCreditBurn = async () => {
                  l1ProgressBurn.delete(progressBurnKey);
                  if (isRedisReady() && typeof (redisConnection as any).del === "function") {
                    await redisConnection.del(progressBurnKey).catch(() => {});
                  }
                };
                try {
                  let { data: cRes, error: cErr } = await (supabaseAdmin as any).rpc(
                    "record_unmonetized_credit_ad_view_atomic",
                    { p_ad_id: adId, p_viewer_email: emailLower, p_use_shards: true }
                  );
                  if (
                    cErr &&
                    (String(cErr.code || "") === "PGRST202" ||
                      String(cErr.code || "") === "42883" ||
                      String(cErr.message || "").toLowerCase().includes("p_use_shards"))
                  ) {
                    const retry = await (supabaseAdmin as any).rpc(
                      "record_unmonetized_credit_ad_view_atomic",
                      { p_ad_id: adId, p_viewer_email: emailLower }
                    );
                    cRes = retry.data;
                    cErr = retry.error;
                  }
                  if (!cErr && cRes && cRes.success !== false) {
                    clicksCount = Number(cRes.liveClicks || 0);
                    isMonetized = Boolean(cRes.monetizationUnlocked);
                    monetizationUnlocked = Boolean(cRes.monetizationUnlocked);
                    impressionCount = Number(cRes.impressionCount || 0);
                    seenViewRecordedOk = true;
                    if (cRes.campaignCompleted) {
                      const { evictExhaustedAdCaches } = await import("@/lib/earn/claimPostProcess");
                      await evictExhaustedAdCaches(adId).catch(() => {});
                    }
                  } else {
                    await rollbackCreditBurn();
                  }
                } catch {
                  await rollbackCreditBurn();
                }
              })(),
            ]
          : [
              (async () => {
              let seenRecordedOk = false;
              try {
                const updatedImp = await recordCoalescedAdSeen(adId, emailLower, {
                  userCap: clickEffectiveUserCap,
                  isPlatformPost: isClickPlatformPost,
                  isMutualView: isClickMutualView,
                  adOwnerEmail,
                  dbImpressionsTarget: clickDbImpressionsTarget,
                  dbImpressionCount: clickDbImpressionCount,
                  dbMutualImpressionCount: clickDbMutualImpressionCount,
                  dbMutualTargetCount: clickDbMutualTargetCount,
                  markSeenAds: clickMarkSeenAds,
                  viewerGeo,
                });
                if (typeof updatedImp === "number") {
                  if (isClickMutualView) {
                    mutualImpressionCount = updatedImp;
                    impressionCount = clickDbImpressionCount;
                  } else {
                    impressionCount = updatedImp;
                  }
                }
                seenRecordedOk = true;
                seenViewRecordedOk = true;
              } catch (seenErr) {
                console.error("[campaigns/click] recordCoalescedAdSeen failed; rolling back progress & budget:", {
                  adId,
                  email: emailLower,
                  error: seenErr,
                });
                l1ProgressBurn.delete(progressBurnKey);
                if (budgetReservedForClick && releaseClickSlotFn) {
                  await releaseClickSlotFn(String(adId)).catch(() => {});
                  budgetReservedForClick = false;
                }
                if (isRedisReady() && typeof (redisConnection as any).del === "function") {
                  await Promise.allSettled([
                    redisConnection.del(progressBurnKey).catch(() => {}),
                    ...(!isClickPlatformPost && !isClickMutualView
                      ? [redisConnection.del(progressNonViewKey).catch(() => {})]
                      : []),
                  ]);
                }
              }

              if (seenRecordedOk) {
                const progressResult = await recordUserClickProgress({
                  email: emailLower,
                  count: 1,
                  nowIso,
                  mode: "buffered",
                });
                clicksCount = progressResult.clicksCount;
                isMonetized = progressResult.isMonetized;
                resolvedAtwTier = progressResult.atwTier;
                resolvedAtwScore = progressResult.attentionWorthScore;
                resolvedIsExempt = progressResult.isExempt;
                monetizationUnlocked = progressResult.monetizationUnlocked;
                atwUpgraded = progressResult.atwUpgraded;
                milestoneNotified = progressResult.milestoneNotified;
              }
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

    const clickEventId = tokenHash
      ? `click_${adId}_${canonicalClickType}_${tokenHash.slice(0, 32)}`
      : undefined;
    const clickHouseEvents: Array<Record<string, any>> = [
      {
        ...(clickEventId ? { event_id: clickEventId } : {}),
        ad_id: adId,
        user_email: emailLower,
        cost_per_impression: 0,
        interaction_type: canonicalClickType,
        device_type: deviceType,
        country: geoCountry,
      },
    ];
    if (canRecordSeenProgress && seenViewRecordedOk) {
      const rawAdCpi = Number(activeAd.cost_per_impression || 0);
      const viewCpi = isClickMutualView || !Number.isFinite(rawAdCpi) ? 0 : rawAdCpi;
      const viewEventId = tokenHash
        ? `${isClickMutualView ? "mutual_view" : "view"}_${adId}_${tokenHash.slice(0, 32)}`
        : undefined;
      clickHouseEvents.push({
        ...(viewEventId ? { event_id: viewEventId } : {}),
        ad_id: adId,
        user_email: emailLower,
        cost_per_impression: viewCpi,
        interaction_type: isClickMutualView ? "mutual_view" : "view",
        device_type: deviceType,
        country: geoCountry,
      });
    }
    streamImpressionsToClickHouse(clickHouseEvents as any).catch(() => {});

    releasePendingLocks = null;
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
        isMutualView: isClickMutualView,
        ...(typeof mutualImpressionCount === "number" ? { mutualImpressionCount } : {}),
        milestoneNotified,
        monetizationUnlocked,
        atwUpgraded,
      },
      {
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  } catch (err) {
    if (releasePendingLocks) {
      await releasePendingLocks().catch(() => {});
      releasePendingLocks = null;
    }
    console.error("❌ Error in POST /api/campaigns/click:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { streamImpressionsToClickHouse } from "@/lib/clickhouse";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { computeCampaignBroadeningPlan, getEarnTokenCandidateSecrets, verifyHmacSignature } from "@/lib/targetingEngine";
import { env } from "@/lib/env";
import { recordCoalescedAdSeen } from "@/lib/impressionBuffer";
import { recordFraudIntercepted } from "@/lib/security/fraudTelemetry";
import { dispatchImpressionWebhook } from "@/lib/webhookDispatcher";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { recordUserClickProgress } from "@/lib/monetization/recordUserClickProgress";
import { bufferAdImpressionTelemetry } from "@/lib/admin/marketTelemetryBuffer";
import { recordLiveTimeseriesTick } from "@/lib/admin/timeseriesBuffer";
import { getMutualTargetCount, isEmailInMutualTargets } from "@/lib/ads/mutualTargets";
import {
  consumeEightHourWindowQuota,
  resolveDailyRetargetMultiplier,
} from "@/lib/ads/eightHourWindowCap";

export const dynamic = "force-dynamic";

// L1 In-Memory deduplication & pacing lock when Redis is in circuit-breaker cooldown
const l1SeenLocks = new Map<string, number>();
const l1PaceLocks = new Map<string, number>();

const DECREMENT_BUDGET_IF_INIT_LUA = `
local cur = redis.call("GET", KEYS[1])
if cur and tonumber(cur) and tonumber(cur) > 0 then
  return redis.call("DECR", KEYS[1])
end
return -1
`;

export async function POST(request: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailKey = email.toLowerCase().trim();

    // 1. User-keyed Edge Rate Limit: Max 60 seen actions per minute (aligned with Edge; supports auto-seen scrolling)
    const rateLimit = await checkRateLimit(request, {
      limit: 60,
      windowSeconds: 60,
      identifierPrefix: "seen",
      identifier: emailKey,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const body = await request.json();
    const { adId, token, servedAt } = body;

    if (!adId) {
      return NextResponse.json({ error: "adId is required" }, { status: 400 });
    }

    const tokenStr = typeof token === "string" ? token.trim() : "";
    const isBookmarkSource =
      tokenStr.startsWith("bm:") ||
      String((body as any)?.source || "").toLowerCase().trim() === "bookmark" ||
      Boolean((body as any)?.isBookmarkView);
    if (isBookmarkSource) {
      return NextResponse.json(
        {
          success: true,
          duplicate: true,
          bookmarkViewsDisabled: true,
          windowCapped: true,
        },
        { headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }

    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    // 2. Cryptographic HMAC Token Verification (timing-safe + 30m expiry — M-09)
    if (token || servedAt || process.env.NODE_ENV === "production") {
      if (!token || !servedAt) {
        return NextResponse.json(
          { error: "Verification token and timestamp required." },
          { status: 403 }
        );
      }
      const candidateKeys = getEarnTokenCandidateSecrets();
      const rawEmail = (email || "").trim();
      const isSharedToken = tokenStr.startsWith("sh:");
      const verifyHex = isSharedToken ? tokenStr.slice(3) : tokenStr;
      const payloads = isSharedToken
        ? [`sh:${adId}:${emailKey}:${servedAt}`, `sh:${adId}:${rawEmail}:${servedAt}`]
        : [`${adId}:${emailKey}:${servedAt}`, `${adId}:${rawEmail}:${servedAt}`];
      const isValidToken = verifyHmacSignature(payloads, verifyHex, candidateKeys);
      if (!isValidToken) {
        console.warn("🚨 Potential fraud: Invalid verification token on ad seen:", adId);
        await recordFraudIntercepted(String(adId)).catch(() => {});
        import("@/lib/security/securitySignals")
          .then((m) =>
            m.recordSecuritySignal("poh_fraud_spoofing", {
              req: request,
              email: emailKey,
              detail: `seen invalid token ad=${adId}`,
            })
          )
          .catch(() => {});
        return NextResponse.json(
          { error: "Cryptographic token verification failed. Seen rejected.", code: "FRAUD_INTERCEPTED", intercepted: true },
          { status: 403 }
        );
      }
      const parsedServedAt = Number.parseInt(String(servedAt), 10);
      if (!Number.isFinite(parsedServedAt) || parsedServedAt > now + 60_000 || now - parsedServedAt > 1_800_000) {
        return NextResponse.json(
          { error: "Feed token expired. Please refresh feed." },
          { status: 403 }
        );
      }
    }

    // L1 In-Memory Anti-Bot Pacing & Deduplication Lock
    const l1SeenKey = `${emailKey}:${adId}`;
    const existingSeenExpiry = l1SeenLocks.get(l1SeenKey);
    const existingPaceExpiry = l1PaceLocks.get(emailKey);
    const isSameAdLocked = Boolean(existingSeenExpiry && existingSeenExpiry > now);
    const isGlobalPaceLocked = !isSameAdLocked && Boolean(existingPaceExpiry && existingPaceExpiry > now);
    if (isSameAdLocked || isGlobalPaceLocked) {
      const fallbackClicks = isRedisReady()
        ? Number(await redisConnection.get(`user:live_clicks:v2:${emailKey}`).catch(() => 0)) || undefined
        : undefined;
      return NextResponse.json({
        success: true,
        duplicate: true,
        ...(isGlobalPaceLocked ? { paceLimited: true } : {}),
        clicksCount: fallbackClicks,
        isMonetized: fallbackClicks !== undefined ? fallbackClicks >= 500 : undefined,
      });
    }
    l1SeenLocks.set(l1SeenKey, now + 2500);
    l1PaceLocks.set(emailKey, now + 250);
    if (l1SeenLocks.size > 5000) {
      for (const [k, exp] of l1SeenLocks) {
        if (exp <= now) l1SeenLocks.delete(k);
      }
    }
    if (l1PaceLocks.size > 5000) {
      for (const [k, exp] of l1PaceLocks) {
        if (exp <= now) l1PaceLocks.delete(k);
      }
    }

    // 3. Server-side Anti-Bot Pacing Lock, Token Burn & Atomic Frequency Cap Enforcement
    let userCap = 1;
    let maxPossibleCap = 3;
    let isPlatformPost = false;
    let checkedFromCache = false;
    let currentLifetimeViews = 0;
    let adOwnerEmail: string | null = null;
    let adCpi = 0;
    let dbImpressionsTarget = 0;
    let dbImpressionCount = 0;
    let dbMutualImpressionCount = 0;
    let dbMutualTargetCount = 0;
    let isMutualView = false;
    let adMetaForCap: Record<string, any> | null = null;

    let existingLifetimeCached: string | null = null;
    let freqSeeded = false;

    if (!isRedisReady() && token && process.env.NODE_ENV === "production" && !process.env.VITEST) {
      return NextResponse.json(
        {
          error: "Replay protection service temporarily unavailable. Please retry shortly.",
          code: "REPLAY_GUARD_UNAVAILABLE",
        },
        { status: 503 }
      );
    }

    if (isRedisReady()) {
      try {
        const lockKey = `lock:click:${emailKey}:${adId}:seen`;
        const globalPaceKey = `lock:seen_pace:${emailKey}`;

        const [
          lockAcquired,
          paceAcquired,
          cached,
          existingLifetimeStr,
          activeCooldownRaw,
          freqSeededRaw,
        ] = await Promise.all([
          redisConnection.set(lockKey, "1", "EX", 3, "NX"),
          redisConnection.set(globalPaceKey, "1", "PX", 250, "NX"),
          redisConnection.get(`ad:detail:${adId}`).catch(() => null),
          redisConnection.hget(`user:freq_lifetime:${emailKey}`, adId).catch(() => null),
          redisConnection.get(`user:cooldown:${emailKey}`).catch(() => null),
          redisConnection.get(`user:freq_seeded:${emailKey}`).catch(() => null),
        ]);
        existingLifetimeCached = existingLifetimeStr;
        freqSeeded = freqSeededRaw === "1";

        if (activeCooldownRaw) {
          try {
            const parsedCooldown = JSON.parse(activeCooldownRaw);
            if (parsedCooldown?.cooldownUntil && new Date(parsedCooldown.cooldownUntil).getTime() > now) {
              return NextResponse.json(
                {
                  success: false,
                  code: "COOLDOWN_ACTIVE",
                  cooldownUntil: parsedCooldown.cooldownUntil,
                  cooldownType: parsedCooldown.cooldownType || "pacing_15m",
                  error: "Account is currently in pacing cooldown.",
                },
                { status: 429 }
              );
            }
          } catch {}
        }

        if (!lockAcquired || !paceAcquired) {
          const fallbackClicks = Number(await redisConnection.get(`user:live_clicks:v2:${emailKey}`).catch(() => 0)) || undefined;
          const isRedisPaceOnly = Boolean(lockAcquired && !paceAcquired);
          if (isRedisPaceOnly) {
            l1SeenLocks.delete(l1SeenKey);
            await redisConnection.del(lockKey).catch(() => {});
          }
          return NextResponse.json({
            success: true,
            duplicate: true,
            ...(isRedisPaceOnly ? { paceLimited: true } : {}),
            clicksCount: fallbackClicks,
            isMonetized: fallbackClicks !== undefined ? fallbackClicks >= 500 : undefined,
          });
        }

        if (token) {
          const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");
          const tokenBurnKey = `used:feed_progress:${tokenHash}`;
          const tokenFresh = await redisConnection.set(tokenBurnKey, "1", "EX", 1800, "NX");
          if (!tokenFresh) {
            return NextResponse.json({ success: true, duplicate: true });
          }
        }

        currentLifetimeViews = Number(existingLifetimeStr || 0);

        if (cached) {
          try {
            const parsed = JSON.parse(cached);
            adMetaForCap = parsed;
            const plan = computeCampaignBroadeningPlan(parsed);
            userCap = plan.effectiveUserCap;
            maxPossibleCap = plan.maxPossibleUserCap ?? userCap;
            adOwnerEmail = parsed.user_email || parsed.email || null;
            adCpi = Number(parsed.cost_per_impression || 0);
            dbImpressionsTarget = Number(parsed.impressions || 0);
            dbImpressionCount = Number(parsed.impression_count || 0);
            dbMutualImpressionCount = Number(parsed.mutual_impression_count || 0);
            dbMutualTargetCount = getMutualTargetCount(parsed);
            isMutualView = isEmailInMutualTargets(parsed.mutual_targets, emailKey);
            isPlatformPost = plan.isPlatformPost ?? Boolean(
              parsed.is_admin_post ||
              !parsed.cost_per_impression ||
              Number(parsed.cost_per_impression) <= 0 ||
              !parsed.impressions ||
              Number(parsed.impressions) <= 0
            );
            checkedFromCache = true;
          } catch {}
        }
      } catch {}
    }

    // Resolve ad metadata BEFORE evaluating frequency cap when cache misses
    if (!checkedFromCache) {
      try {
        const primaryAdRes = await supabaseAdmin
          .from("addsactive")
          .select(
            "is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, mutual_impression_count, user_frequency_cap, user_email, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at"
          )
          .eq("id", adId)
          .maybeSingle();
        let adRow = primaryAdRes.data;
        if (primaryAdRes.error) {
          const fb = await supabaseAdmin
            .from("addsactive")
            .select(
              "is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, user_frequency_cap, user_email, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at"
            )
            .eq("id", adId)
            .maybeSingle();
          adRow = fb.data as any;
        }
        if (adRow) {
          adMetaForCap = adRow as Record<string, any>;
          const plan = computeCampaignBroadeningPlan(adRow as any);
          userCap = plan.effectiveUserCap;
          maxPossibleCap = plan.maxPossibleUserCap ?? userCap;
          adOwnerEmail = adRow.user_email || null;
          adCpi = Number(adRow.cost_per_impression || 0);
          dbImpressionsTarget = Number(adRow.impressions || 0);
          dbImpressionCount = Number(adRow.impression_count || 0);
          dbMutualImpressionCount = Number((adRow as any).mutual_impression_count || 0);
          dbMutualTargetCount = getMutualTargetCount(adRow as any);
          isMutualView = isEmailInMutualTargets((adRow as any).mutual_targets, emailKey);
          isPlatformPost = plan.isPlatformPost ?? Boolean(
            adRow.is_admin_post ||
            !adRow.cost_per_impression ||
            Number(adRow.cost_per_impression) <= 0 ||
            !adRow.impressions ||
            Number(adRow.impressions) <= 0
          );
        }
      } catch {}
    }

    // Server-side guard: Ad owners viewing their own ad do not deplete their impressions or qualify referral bonuses
    if (adOwnerEmail && adOwnerEmail.toLowerCase().trim() === emailKey) {
      return NextResponse.json({
        success: true,
        message: "Owner preview recorded (impressions and budget preserved).",
        isOwner: true,
      });
    }

    // Enforce per-user frequency cap BEFORE incrementing monetization_clicks or ad impressions.
    // Skip Postgres ad_impressions SELECT when Redis freq_lifetime is already seeded for this user!
    if ((existingLifetimeCached === null || existingLifetimeCached === undefined) && !freqSeeded) {
      try {
        const { data: seedRows, error: seedErr } = await supabaseAdmin
          .from("ad_impressions")
          .select("ad_id, view_count")
          .eq("user_email", emailKey)
          .limit(1000);

        if (!seedErr && Array.isArray(seedRows)) {
          const seedMap: Record<string, string> = {};
          for (const row of seedRows) {
            const rowAdId = String((row as any)?.ad_id || "");
            const views = Number((row as any)?.view_count || 0);
            if (rowAdId) {
              seedMap[rowAdId] = String(views);
              if (rowAdId === adId) {
                currentLifetimeViews = views;
              }
            }
          }
          if (isRedisReady()) {
            const freqKey = `user:freq_lifetime:${emailKey}`;
            const entries = Object.entries(seedMap);
            if (typeof (redisConnection as any).pipeline === "function") {
              const pipe = (redisConnection as any).pipeline();
              pipe.set(`user:freq_seeded:${emailKey}`, "1", "EX", 86400 * 30);
              if (entries.length > 0) {
                for (const [k, v] of entries) {
                  pipe.hset(freqKey, k, v);
                }
                pipe.expire(freqKey, 86400 * 30);
              }
              void pipe.exec().catch(() => {});
            } else {
              const tasks: Promise<unknown>[] = [
                redisConnection.set(`user:freq_seeded:${emailKey}`, "1", "EX", 86400 * 30).catch(() => {}),
              ];
              if (entries.length > 0 && typeof (redisConnection as any).hset === "function") {
                for (const [k, v] of entries) {
                  tasks.push(redisConnection.hset(freqKey, k, v).catch(() => {}));
                }
                tasks.push(redisConnection.expire(freqKey, 86400 * 30).catch(() => {}));
              }
              Promise.allSettled(tasks).catch(() => {});
            }
          }
        } else {
          const { data: impRow } = await supabaseAdmin
            .from("ad_impressions")
            .select("view_count")
            .eq("ad_id", adId)
            .eq("user_email", emailKey)
            .maybeSingle();
          if (impRow) {
            currentLifetimeViews = Number(impRow.view_count || 0);
          }
        }
      } catch {}
    }

    // Each mutual target is counted at most once in the separate mutual impression counter
    // so mutual_impression_count accurately reflects unique active mutual reach (0..50).
    const effectiveUserCap = isMutualView ? 1 : userCap;
    const effectiveMaxCap = isMutualView ? 1 : maxPossibleCap;

    if (!isAdminEmail(emailKey) && currentLifetimeViews >= effectiveUserCap) {
      if (isRedisReady()) {
        const ops: Promise<any>[] = [
          redisConnection.hset(`user:freq_lifetime:${emailKey}`, adId, String(currentLifetimeViews)).catch(() => {}),
        ];
        if (isPlatformPost || isMutualView || currentLifetimeViews >= effectiveMaxCap) {
          ops.push(
            redisConnection.sadd(`seen:ads:${emailKey}`, adId).catch(() => {}),
            redisConnection.expire(`seen:ads:${emailKey}`, 86400 * 30).catch(() => {})
          );
        }
        await Promise.all(ops);
      }
      return NextResponse.json({
        success: true,
        duplicate: true,
        frequencyCapped: true,
        isMutualView,
        views: currentLifetimeViews,
        cap: effectiveUserCap,
      });
    }

    // Enforce 8-hour anti-farming cap on /api/seen per (user, ad, "seen"):
    // default X = 1 -> max 2 seen events per 8h; retargeted Xx/day -> max 2 * X per 8h.
    if (!isAdminEmail(emailKey)) {
      const seenRetargetMultiplier = resolveDailyRetargetMultiplier(adMetaForCap);
      const seenQuota = await consumeEightHourWindowQuota({
        adId,
        userEmail: emailKey,
        channel: "seen",
        dailyRetargetMultiplier: seenRetargetMultiplier,
        supabaseAdmin,
      });
      if (!seenQuota.allowed) {
        return NextResponse.json(
          {
            success: true,
            duplicate: true,
            windowCapped: true,
            windowCap: seenQuota.limit,
            windowCount: seenQuota.count,
            resetInSeconds: seenQuota.resetInSeconds,
          },
          { headers: { "Cache-Control": "no-store, max-age=0" } }
        );
      }
    }

    // Token and dwell time soft verification for paid advertiser campaigns
    if (!isPlatformPost && (!token || !servedAt)) {
      console.log("ℹ️ Seen recorded via client feed interaction without verification token for ad:", adId);
    }

    // Extract client device type and geo headers for ClickHouse telemetry
    const ua = request.headers.get("user-agent") || "";
    const deviceType = /Mobile|Android|iP(hone|od|ad)/i.test(ua) ? "mobile" : "desktop";
    const geoCountry =
      request.headers.get("x-vercel-ip-country") ||
      request.headers.get("cf-ipcountry") ||
      "Global";

    const newLifetimeViews = currentLifetimeViews + 1;
    const markSeenAds = isPlatformPost || isMutualView || newLifetimeViews >= effectiveMaxCap;

    // Run impression recording (+ optional budget decrement & referral qualification) and click progress concurrently
    let impressionCount: number | undefined;
    let mutualImpressionCount: number | undefined;

    const [, progressResult] = await Promise.all([
      (async () => {
        try {
          // Mutual target views are tracked separately and MUST NEVER decrement paid ad:budget_rem!
          const budgetTask =
            !isPlatformPost &&
            !isMutualView &&
            isRedisReady() &&
            typeof (redisConnection as any).eval === "function"
              ? (redisConnection as any)
                  .eval(DECREMENT_BUDGET_IF_INIT_LUA, 1, `ad:budget_rem:${adId}`)
                  .catch(() => null)
              : Promise.resolve(null);

          const [updatedCount] = await Promise.all([
            recordCoalescedAdSeen(adId, emailKey, {
              userCap: effectiveUserCap,
              isPlatformPost,
              isMutualView,
              adOwnerEmail,
              dbImpressionsTarget,
              dbImpressionCount,
              dbMutualImpressionCount,
              dbMutualTargetCount,
              markSeenAds,
            }),
            budgetTask,
          ]);
          if (typeof updatedCount === "number") {
            if (isMutualView) {
              mutualImpressionCount = updatedCount;
              impressionCount = dbImpressionCount;
            } else {
              impressionCount = updatedCount;
            }
          }
        } catch {}

        streamImpressionsToClickHouse([
          {
            ad_id: adId,
            user_email: emailKey,
            cost_per_impression: isMutualView ? 0 : adCpi,
            interaction_type: "view",
            device_type: deviceType,
            country: geoCountry,
          },
        ]).catch(() => {});
      })(),
      recordUserClickProgress({
        email: emailKey,
        count: 1,
        nowIso,
      }),
    ]);

    const isViewerMonetized = Boolean(progressResult.isMonetized || progressResult.isExempt);
    if (!isPlatformPost && (!adOwnerEmail || adOwnerEmail.toLowerCase().trim() !== emailKey)) {
      const platformRetainedDelta = !isMutualView && !isViewerMonetized && adCpi > 0 ? adCpi : 0;
      bufferAdImpressionTelemetry(adId, emailKey, 16, 0, 1, platformRetainedDelta).catch(() => {});
      recordLiveTimeseriesTick("views", 1).catch(() => {});
      if (platformRetainedDelta > 0) {
        recordLiveTimeseriesTick("unmonetized_revenue", platformRetainedDelta).catch(() => {});
      }
    }

    const tierDetails = computeAtwTierDetails(
      progressResult.clicksCount,
      progressResult.atwTier,
      progressResult.isExempt,
      progressResult.attentionWorthScore
    );

    dispatchImpressionWebhook({
      event: "ad.seen",
      timestamp: Date.now(),
      data: {
        userEmail: emailKey,
        adId,
        clicksCount: progressResult.clicksCount,
        isMonetized: Boolean(progressResult.isMonetized || progressResult.isExempt),
        impressionCount,
        atwTier: tierDetails.tierCode,
      },
    }).catch(() => {});

    return NextResponse.json(
      {
        success: true,
        queued: false,
        clicksCount: progressResult.clicksCount,
        isMonetized: Boolean(progressResult.isMonetized || progressResult.isExempt),
        atwTier: tierDetails.tierCode,
        holdingCap: tierDetails.isUnlimited ? null : tierDetails.holdingCap,
        impressionCount,
        seen: impressionCount,
        isMutualView,
        ...(typeof mutualImpressionCount === "number" ? { mutualImpressionCount } : {}),
        milestoneNotified: progressResult.milestoneNotified,
        monetizationUnlocked: progressResult.monetizationUnlocked,
        atwUpgraded: progressResult.atwUpgraded,
      },
      {
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/seen:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}

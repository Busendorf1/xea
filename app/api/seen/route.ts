import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { streamImpressionsToClickHouse } from "@/lib/clickhouse";
import { incrementCachedMonetizationClicks } from "@/lib/utils/cache";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { computeCampaignBroadeningPlan, getEarnTokenSecret, verifyHmacSignature } from "@/lib/targetingEngine";
import { env } from "@/lib/env";
import { recordCoalescedAdSeen } from "@/lib/impressionBuffer";
import { recordFraudIntercepted } from "@/lib/security/fraudTelemetry";
import { dispatchImpressionWebhook } from "@/lib/webhookDispatcher";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { checkAndNotifyClickAndAtwMilestones } from "@/lib/notifications/milestoneNotifications";

export const dynamic = "force-dynamic";

// L1 In-Memory deduplication & pacing lock when Redis is in circuit-breaker cooldown
const l1SeenLocks = new Map<string, number>();
const l1PaceLocks = new Map<string, number>();

export async function POST(request: NextRequest) {
  try {
    // 1. Edge Rate Limit: Max 15 seen actions per minute (since each ad requires >= 10-12s attention)
    const rateLimit = await checkRateLimit(request, {
      limit: 15,
      windowSeconds: 60,
      identifierPrefix: "seen",
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const { adId, token, servedAt } = body;

    if (!adId) {
      return NextResponse.json({ error: "adId is required" }, { status: 400 });
    }

    const emailKey = email.toLowerCase().trim();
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
      const secretKey = getEarnTokenSecret();
      const fallbackAuth0Key = env.AUTH0_SECRET || process.env.AUTH0_SECRET || "";
      const candidateKeys = Array.from(new Set([secretKey, fallbackAuth0Key].filter(Boolean)));
      const rawEmail = (email || "").trim();
      const payloads = [
        `${adId}:${emailKey}:${servedAt}`,
        `${adId}:${rawEmail}:${servedAt}`,
      ];
      const isValidToken = verifyHmacSignature(payloads, String(token), candidateKeys);
      if (!isValidToken) {
        console.warn("🚨 Potential fraud: Invalid verification token on ad seen:", adId, "user:", emailKey);
        await recordFraudIntercepted(String(adId)).catch(() => {});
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
    // Pacing per unique ad: 2500ms (prevents double tap). Inter-ad pacing: 500ms (blocks robot flood, allows human feed scrolls)
    const l1SeenKey = `${emailKey}:${adId}`;
    const existingSeenExpiry = l1SeenLocks.get(l1SeenKey);
    const existingPaceExpiry = l1PaceLocks.get(emailKey);
    if ((existingSeenExpiry && existingSeenExpiry > now) || (existingPaceExpiry && existingPaceExpiry > now)) {
      const fallbackClicks = isRedisReady()
        ? Number(await redisConnection.get(`user:live_clicks:v2:${emailKey}`).catch(() => 0)) || undefined
        : undefined;
      return NextResponse.json({
        success: true,
        duplicate: true,
        clicksCount: fallbackClicks,
        isMonetized: fallbackClicks !== undefined ? fallbackClicks >= 500 : undefined,
      });
    }
    l1SeenLocks.set(l1SeenKey, now + 2500);
    l1PaceLocks.set(emailKey, now + 500);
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
    const todayDate = nowIso.slice(0, 10);
    let userCap = 1;
    let maxPossibleCap = 3;
    let isPlatformPost = false;
    let checkedFromCache = false;
    let currentLifetimeViews = 0;
    let adOwnerEmail: string | null = null;
    let adCpi = 0;
    let dbImpressionsTarget = 0;
    let dbImpressionCount = 0;

    let existingLifetimeCached: string | null = null;

    if (isRedisReady()) {
      try {
        const lockKey = `lock:click:${emailKey}:${adId}:seen`;
        const globalPaceKey = `lock:seen_pace:${emailKey}`;

        const [lockAcquired, paceAcquired, cached, existingLifetimeStr, activeCooldownRaw] = await Promise.all([
          redisConnection.set(lockKey, "1", "EX", 3, "NX"),
          redisConnection.set(globalPaceKey, "1", "PX", 500, "NX"),
          redisConnection.get(`ad:detail:${adId}`).catch(() => null),
          redisConnection.hget(`user:freq_lifetime:${emailKey}`, adId).catch(() => null),
          redisConnection.get(`user:cooldown:${emailKey}`).catch(() => null),
        ]);
        existingLifetimeCached = existingLifetimeStr;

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
          return NextResponse.json({
            success: true,
            duplicate: true,
            clicksCount: fallbackClicks,
            isMonetized: fallbackClicks !== undefined ? fallbackClicks >= 500 : undefined,
          });
        }

        if (token) {
          const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 32);
          // Burn unified progress token shared across /earn, /seen, /monetize, /click (C-16)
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
            const plan = computeCampaignBroadeningPlan(parsed);
            userCap = plan.effectiveUserCap;
            maxPossibleCap = plan.maxPossibleUserCap ?? userCap;
            adOwnerEmail = parsed.user_email || parsed.email || null;
            adCpi = Number(parsed.cost_per_impression || 0);
            dbImpressionsTarget = Number(parsed.impressions || 0);
            dbImpressionCount = Number(parsed.impression_count || 0);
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
        const { data: adRow } = await supabaseAdmin
          .from("addsactive")
          .select(
            "is_admin_post, cost_per_impression, impressions, impression_count, user_frequency_cap, user_email, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at"
          )
          .eq("id", adId)
          .maybeSingle();
        if (adRow) {
          const plan = computeCampaignBroadeningPlan(adRow as any);
          userCap = plan.effectiveUserCap;
          maxPossibleCap = plan.maxPossibleUserCap ?? userCap;
          adOwnerEmail = adRow.user_email || null;
          adCpi = Number(adRow.cost_per_impression || 0);
          dbImpressionsTarget = Number(adRow.impressions || 0);
          dbImpressionCount = Number(adRow.impression_count || 0);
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

    // Enforce per-user frequency cap BEFORE incrementing monetization_clicks or ad impressions
    if (existingLifetimeCached === null || existingLifetimeCached === undefined) {
      try {
        const { data: impRow } = await supabaseAdmin
          .from("ad_impressions")
          .select("view_count")
          .eq("ad_id", adId)
          .eq("user_email", emailKey)
          .maybeSingle();
        if (impRow) {
          currentLifetimeViews = Number(impRow.view_count || 0);
        }
      } catch {}
    }

    if (!isAdminEmail(emailKey) && currentLifetimeViews >= userCap) {
      if (isRedisReady()) {
        const ops: Promise<any>[] = [
          redisConnection.hset(`user:freq_lifetime:${emailKey}`, adId, String(currentLifetimeViews)).catch(() => {}),
        ];
        // Only mark in long-lived seen:ads when user reaches max rollover cap (or platform post)
        // so Stage 1 / Stage 2 rollover cap expansion automatically unlocks eligible viewers.
        if (isPlatformPost || currentLifetimeViews >= maxPossibleCap) {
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
        views: currentLifetimeViews,
        cap: userCap,
      });
    }

    // Token and dwell time soft verification for paid advertiser campaigns
    if (!isPlatformPost && (!token || !servedAt)) {
      console.log("ℹ️ Seen recorded via client feed interaction without verification token for ad:", adId);
    }

    if (isRedisReady()) {
      try {
        const newLifetimeViews = currentLifetimeViews + 1;

        // Atomically increment frequency, pacing, and last_viewed_at in a single Redis pipeline
        const freqPipe = redisConnection.pipeline();
        freqPipe.hincrby(`user:freq:${emailKey}:${todayDate}`, adId, 1);
        freqPipe.expire(`user:freq:${emailKey}:${todayDate}`, 86400 * 2);
        freqPipe.hincrby(`user:pacing:${emailKey}:${todayDate}`, adId, 1);
        freqPipe.expire(`user:pacing:${emailKey}:${todayDate}`, 86400);
        freqPipe.hincrby(`user:freq_lifetime:${emailKey}`, adId, 1);
        freqPipe.expire(`user:freq_lifetime:${emailKey}`, 86400 * 30);
        freqPipe.hset(`user:last_viewed:${emailKey}`, adId, nowIso);
        freqPipe.expire(`user:last_viewed:${emailKey}`, 86400 * 30);

        if (isPlatformPost || newLifetimeViews >= maxPossibleCap) {
          freqPipe.sadd(`seen:ads:${emailKey}`, adId);
          freqPipe.expire(`seen:ads:${emailKey}`, 86400 * 30);
        }
        freqPipe.del(`monetize:status:v2:${emailKey}`);
        freqPipe.del(`monetize:status:${emailKey}`);
        await freqPipe.exec().catch(() => {});
      } catch {}
    }

    // Extract client device type and geo headers for ClickHouse telemetry
    const ua = request.headers.get("user-agent") || "";
    const deviceType = /Mobile|Android|iP(hone|od|ad)/i.test(ua) ? "mobile" : "desktop";
    const geoCountry =
      request.headers.get("x-vercel-ip-country") ||
      request.headers.get("cf-ipcountry") ||
      "Global";

    // Run single atomic DB impression record and click progress increment concurrently
    let clicksCount: number | undefined;
    let isMonetized: boolean | undefined;
    let impressionCount: number | undefined;
    let resolvedAtwTier: string | null | undefined;
    let resolvedAtwScore: number | null | undefined;
    let resolvedIsExempt = isExemptFromBarriersAndInactivity(emailKey);
    let milestoneNotified = false;
    let monetizationUnlocked = false;
    let atwUpgraded = false;

    await Promise.all([
      (async () => {
        try {
          const [updatedImpCount] = await Promise.all([
            recordCoalescedAdSeen(adId, emailKey, {
              userCap,
              isPlatformPost,
              adOwnerEmail,
              dbImpressionsTarget,
              dbImpressionCount,
            }),
            supabaseAdmin.rpc("qualify_referral_on_interaction", {
              p_referee_email: emailKey,
            }),
          ]);
          if (typeof updatedImpCount === "number") {
            impressionCount = updatedImpCount;
          }
        } catch {}

        streamImpressionsToClickHouse([
          {
            ad_id: adId,
            user_email: emailKey,
            cost_per_impression: adCpi,
            interaction_type: "view",
            device_type: deviceType,
            country: geoCountry,
          },
        ]).catch(() => {});
      })(),
      (async () => {
        const { data: prevUserRow } = await supabaseAdmin
          .from("users")
          .select("id, monetization_clicks, monetized, has_cancelled_monetization, atw_tier, attention_worth_score, is_affiliate, is_career")
          .eq("email", emailKey)
          .maybeSingle();

        const prevClicks = Number(prevUserRow?.monetization_clicks || 0);
        const prevMonetized =
          prevUserRow?.monetized === true ||
          prevUserRow?.monetized === "true" ||
          prevUserRow?.monetized === "yes" ||
          prevUserRow?.monetized === "1" ||
          prevUserRow?.monetized === "t";
        const hasCancelled = Boolean(prevUserRow?.has_cancelled_monetization);
        const existingAtwTier: string | null | undefined = prevUserRow?.atw_tier;
        const existingAtwScore: number | null | undefined = prevUserRow?.attention_worth_score;
        const isExempt = isExemptFromBarriersAndInactivity(emailKey, prevUserRow as any);
        resolvedIsExempt = isExempt;

        const [rpcRes, liveVal] = await Promise.all([
          supabaseAdmin.rpc("increment_user_click_progress", {
            p_email: emailKey,
            p_count: 1,
          }),
          isRedisReady() ? incrementCachedMonetizationClicks(emailKey, 1).catch(() => 0) : Promise.resolve(0),
        ]);

        const rpcCount =
          !rpcRes.error &&
          rpcRes.data &&
          rpcRes.data.length > 0 &&
          typeof rpcRes.data[0].new_click_count === "number"
            ? Number(rpcRes.data[0].new_click_count)
            : null;

        if (rpcCount !== null && rpcCount > 0) {
          clicksCount = Math.max(rpcCount, liveVal || 0);
          isMonetized = hasCancelled
            ? false
            : Boolean(isExempt || rpcRes.data[0]?.is_now_monetized || prevMonetized || clicksCount >= 500);
        } else {
          const nextDbClicks = Math.max(prevClicks + 1, liveVal || 0);
          const nextMon = hasCancelled
            ? false
            : (isExempt || prevMonetized || nextDbClicks >= 500);

          if (prevUserRow?.id) {
            await supabaseAdmin
              .from("users")
              .update({
                monetization_clicks: nextDbClicks,
                monetized: nextMon ? "true" : "false",
                ...(nextMon && !prevMonetized ? { monetized_at: nowIso } : {}),
              })
              .eq("id", prevUserRow.id);
          }
          clicksCount = nextDbClicks;
          isMonetized = nextMon;
        }

        const tierDetails = computeAtwTierDetails(clicksCount || 0, existingAtwTier, isExempt, existingAtwScore);
        const nextAtwTier = tierDetails.tierCode;

        const needsUserSync =
          (nextAtwTier && nextAtwTier !== existingAtwTier) ||
          (Boolean(isMonetized || isExempt) && !hasCancelled && !prevMonetized) ||
          (rpcCount !== null && clicksCount !== undefined && clicksCount > rpcCount);

        if (needsUserSync) {
          const syncPayload: Record<string, unknown> = {
            atw_tier: nextAtwTier,
          };
          if (rpcCount !== null && clicksCount !== undefined && clicksCount > rpcCount) {
            syncPayload.monetization_clicks = clicksCount;
          }
          if (!hasCancelled && (isMonetized || isExempt) && !prevMonetized) {
            syncPayload.monetized = "true";
            syncPayload.monetized_at = nowIso;
          }
          const updateQuery = prevUserRow?.id
            ? supabaseAdmin.from("users").update(syncPayload).eq("id", prevUserRow.id)
            : supabaseAdmin.from("users").update(syncPayload).eq("email", emailKey);
          await Promise.resolve(updateQuery).catch(() => {});
        }

        const milestoneRes = await checkAndNotifyClickAndAtwMilestones({
          email: emailKey,
          prevClicks,
          prevMonetized,
          prevAtwTier: existingAtwTier,
          nextClicks: clicksCount || 0,
          nextMonetized: Boolean(isMonetized),
          nextAtwTier,
          attentionWorthScore: existingAtwScore,
          isExempt,
          hasCancelled,
        }).catch(() => null);

        if (milestoneRes) {
          monetizationUnlocked = Boolean(milestoneRes.monetizationNotified);
          atwUpgraded = Boolean(milestoneRes.atwNotified);
          milestoneNotified = monetizationUnlocked || atwUpgraded;
        }

        if (clicksCount !== undefined && clicksCount > 0 && isRedisReady()) {
          redisConnection.set(`user:live_clicks:v2:${emailKey}`, String(clicksCount), "EX", 86400 * 30).catch(() => {});
          redisConnection.del(`monetize:status:v2:${emailKey}`).catch(() => {});
          redisConnection.del(`monetize:status:${emailKey}`).catch(() => {});
        }

        resolvedAtwTier = nextAtwTier || existingAtwTier;
        resolvedAtwScore = existingAtwScore;
      })(),
    ]);

    const tierDetails = computeAtwTierDetails(clicksCount || 0, resolvedAtwTier, resolvedIsExempt, resolvedAtwScore);
    if (typeof clicksCount === "number") {
      dispatchImpressionWebhook({
        event: "ad.seen",
        timestamp: Date.now(),
        data: {
          userEmail: emailKey,
          adId,
          clicksCount,
          isMonetized: Boolean(isMonetized || resolvedIsExempt),
          impressionCount,
          atwTier: tierDetails.tierCode,
        },
      }).catch(() => {});
    }

    return NextResponse.json(
      {
        success: true,
        queued: false,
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
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/seen:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}


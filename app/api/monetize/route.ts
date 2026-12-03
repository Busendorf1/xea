import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  computeAtwTierDetails,
  DEFAULT_ATTENTION_WORTH_SCORE,
} from "@/lib/attentionTierEngine";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import { flushPendingAffiliateYield } from "@/lib/affiliateEngine";
import { getEarnTokenSecret, verifyHmacSignature } from "@/lib/targetingEngine";
import { env } from "@/lib/env";
import {
  checkAndNotifyClickAndAtwMilestones,
  clearMonetizationUnlockDedup,
  parseNumericAtwLevel,
} from "@/lib/notifications/milestoneNotifications";
import { getPendingAtwScoreDelta } from "@/lib/atwBuffer";
import { recordCoalescedAdSeen } from "@/lib/impressionBuffer";

export const dynamic = "force-dynamic";

const MONETIZE_STATUS_TTL_SECONDS = 15;
const MONETIZE_NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

function computeMonetizeWeakEtag(payload: unknown): string {
  const hash = crypto.createHash("sha384").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
  return `W/"${hash}"`;
}

export async function GET(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const cacheKey = `monetize:status:v2:${emailLower}`;
    const ifNoneMatch = req.headers.get("if-none-match");
    const pendingAtwDelta = await getPendingAtwScoreDelta(emailLower).catch(() => 0);

    if (isRedisReady()) {
      try {
        const [cached, liveClicksStr] = await redisConnection.mget(
          cacheKey,
          `user:live_clicks:v2:${emailLower}`
        );
        if (cached) {
          const parsed = JSON.parse(cached);
          const liveVal = liveClicksStr ? Number(liveClicksStr) || 0 : 0;
          const isExempt = isExemptFromBarriersAndInactivity(emailLower) || Boolean(parsed.isUnlimited);
          const liveClicks = Math.max(Number(parsed.clicksCount || 0), liveVal);
          const baseScore =
            parsed.attentionWorthScore !== undefined
              ? Number(parsed.attentionWorthScore)
              : DEFAULT_ATTENTION_WORTH_SCORE;
          const score = Math.round((baseScore + pendingAtwDelta) * 10000) / 10000;
          const tierDetails = computeAtwTierDetails(liveClicks, parsed.atwTier, isExempt, score);
          parsed.clicksCount = liveClicks;
          parsed.clicks = liveClicks;
          parsed.effectiveClicks = tierDetails.effectiveClicks;
          parsed.clicksRemaining = tierDetails.clicksRemaining;
          parsed.targetClicks = tierDetails.currentMilestoneTarget;
          parsed.requiredClicks = 500;
          parsed.clicksPercent = tierDetails.clicksPercent;
          parsed.progressPercent = tierDetails.clicksPercent;
          parsed.nextTierClicks = tierDetails.isMaxTier || tierDetails.isUnlimited ? null : tierDetails.currentMilestoneTarget;
          parsed.atwTier = tierDetails.tierCode;
          parsed.atwLevel = tierDetails.level;
          parsed.isUnlimited = tierDetails.isUnlimited;
          parsed.holdingCap = tierDetails.isUnlimited ? null : tierDetails.holdingCap;
          parsed.attentionWorthScore = score;
          parsed.ratingBonusClicks = tierDetails.ratingBonusClicks;
          if (parsed.hasCancelled) {
            parsed.isMonetized = false;
          } else if (tierDetails.effectiveClicks >= 500 || isExempt) {
            parsed.isMonetized = true;
          }
          parsed.monetized = Boolean(parsed.isMonetized);
          const etag = computeMonetizeWeakEtag(parsed);
          if (ifNoneMatch && ifNoneMatch === etag) {
            return new NextResponse(null, {
              status: 304,
              headers: { ...MONETIZE_NO_STORE_HEADERS, ETag: etag },
            });
          }
          return NextResponse.json(parsed, {
            headers: { ...MONETIZE_NO_STORE_HEADERS, ETag: etag },
          });
        }
      } catch (e: any) {
        if (e?.message !== "Connection is closed.") {
          console.warn("⚠️ Redis get notice in /api/monetize:", e.message || e);
        }
      }
    }

    if (isExemptFromBarriersAndInactivity(emailLower)) {
      await flushPendingAffiliateYield(emailLower).catch(() => {});
    }

    const [{ data: uData, error: uErr }, rawLiveClicks] = await Promise.all([
      supabaseReadOnly
        .from("users")
        .select(
          "id, balance, monetized, monetized_at, monetization_clicks, referral_code, atw_tier, attention_worth_score, last_active_at, created_at, is_affiliate, is_career, has_cancelled_monetization"
        )
        .eq("email", emailLower)
        .maybeSingle(),
      isRedisReady()
        ? redisConnection.get(`user:live_clicks:v2:${emailLower}`).catch(() => null)
        : Promise.resolve(null),
    ]);

    let payload: any;
    const liveClicksDelta = rawLiveClicks ? Number(rawLiveClicks) || 0 : 0;

    if (uErr || !uData) {
      const { data: fbUser } = await supabaseReadOnly
        .from("users")
        .select("id, balance, monetized, monetization_clicks, referral_code, atw_tier, created_at, has_cancelled_monetization")
        .eq("email", emailLower)
        .maybeSingle();

      const rClicks = Number(fbUser?.monetization_clicks ?? 0);
      const isExempt = isExemptFromBarriersAndInactivity(emailLower);
      const clicksCount = Math.max(rClicks, liveClicksDelta);
      const hasCancelled = Boolean(fbUser?.has_cancelled_monetization);
      const score = Math.round((DEFAULT_ATTENTION_WORTH_SCORE + pendingAtwDelta) * 10000) / 10000;

      const tierDetails = computeAtwTierDetails(
        clicksCount,
        fbUser?.atw_tier,
        isExempt,
        score
      );
      const isMonetized = !hasCancelled && Boolean(isExempt || tierDetails.effectiveClicks >= 500);
      payload = {
        success: true,
        isMonetized,
        monetized: isMonetized,
        hasCancelled,
        clicksCount,
        clicks: clicksCount,
        effectiveClicks: tierDetails.effectiveClicks,
        clicksRemaining: tierDetails.clicksRemaining,
        targetClicks: tierDetails.currentMilestoneTarget,
        requiredClicks: 500,
        clicksPercent: tierDetails.clicksPercent,
        progressPercent: tierDetails.clicksPercent,
        nextTierClicks: tierDetails.isMaxTier || tierDetails.isUnlimited ? null : tierDetails.currentMilestoneTarget,
        atwTier: tierDetails.tierCode,
        atwLevel: tierDetails.level,
        isUnlimited: tierDetails.isUnlimited,
        holdingCap: tierDetails.isUnlimited ? null : tierDetails.holdingCap,
        attentionWorthScore: score,
        ratingBonusClicks: tierDetails.ratingBonusClicks,
        balance: Number(fbUser?.balance ?? 0),
        daysInactive: 0,
        statusMessage: hasCancelled
          ? "You have voluntarily opted out of monetization. Your seen count continues to increment normally for community discovery. You can reapply for monetization at any time."
          : null,
      };
    } else {
      const isExempt = isExemptFromBarriersAndInactivity(emailLower, uData as any);
      const dbClicks = Number(uData.monetization_clicks || 0);
      const clicks = Math.max(dbClicks, liveClicksDelta);
      const hasCancelled = Boolean(uData.has_cancelled_monetization);
      const dbIsMonetized =
        uData.monetized === "true" ||
        uData.monetized === "yes" ||
        uData.monetized === "1" ||
        uData.monetized === "t" ||
        uData.monetized === true;

      let daysInactive = 0;
      if (!isExempt && uData.last_active_at) {
        const lastActive = new Date(uData.last_active_at).getTime();
        daysInactive = Math.max(0, Math.floor((Date.now() - lastActive) / (1000 * 60 * 60 * 24)));
      }

      let effectiveClicks = clicks;
      const baseDbScore = Number(uData.attention_worth_score ?? DEFAULT_ATTENTION_WORTH_SCORE);
      let effectiveScore = Math.round((baseDbScore + pendingAtwDelta) * 10000) / 10000;
      const preResetTier = computeAtwTierDetails(effectiveClicks, uData.atw_tier, isExempt, effectiveScore);
      const isMonetized = !hasCancelled && Boolean(isExempt || dbIsMonetized || preResetTier.effectiveClicks >= 500);
      let effectiveMonetized = isMonetized;

      if (!isExempt && daysInactive >= 30 && (isMonetized || clicks > 0)) {
        try {
          const res = await supabaseAdmin.rpc("check_and_update_monetization_status", {
            user_email_param: emailLower,
          });
          if (res.error) {
            await supabaseAdmin.rpc("check_and_update_monetization_status", { p_email: emailLower });
          }
        } catch {
          try {
            await supabaseAdmin.rpc("check_and_update_monetization_status", { p_email: emailLower });
          } catch {}
        }
        if (isRedisReady()) {
          await redisConnection.del(`user:live_clicks:v2:${emailLower}`).catch(() => {});
        }
        await clearMonetizationUnlockDedup?.(emailLower).catch(() => {});
        effectiveMonetized = false;
        effectiveClicks = 0;
        effectiveScore = DEFAULT_ATTENTION_WORTH_SCORE;
      }

      const tierDetails = computeAtwTierDetails(
        effectiveClicks,
        effectiveClicks === 0 && !isExempt ? "ATW1" : uData.atw_tier,
        isExempt,
        effectiveScore
      );
      const effectiveAtwTier = tierDetails.tierCode;

      const needsDbSync =
        effectiveClicks > dbClicks ||
        effectiveAtwTier !== uData.atw_tier ||
        effectiveMonetized !== dbIsMonetized;

      if (needsDbSync) {
        const syncPayload: Record<string, unknown> = {
          atw_tier: effectiveAtwTier,
          monetized: effectiveMonetized ? "true" : "false",
        };
        if (effectiveClicks > dbClicks) {
          syncPayload.monetization_clicks = effectiveClicks;
        }
        if (effectiveMonetized && !dbIsMonetized) {
          syncPayload.monetized_at = new Date().toISOString();
        }
        const updateQuery = uData.id
          ? supabaseAdmin.from("users").update(syncPayload).eq("id", uData.id)
          : supabaseAdmin.from("users").update(syncPayload).eq("email", emailLower);
        await Promise.resolve(updateQuery).catch(() => {});
      }

      if (!isExempt && !hasCancelled && effectiveMonetized && tierDetails.effectiveClicks >= 500) {
        const monetizedAtMs = uData.monetized_at ? new Date(uData.monetized_at).getTime() : 0;
        const unlockedRecently =
          monetizedAtMs > 0 && Date.now() - monetizedAtMs <= 7 * 86400_000;
        const prevLevel = parseNumericAtwLevel?.(uData.atw_tier) ?? 1;
        const shouldCheckMilestones =
          !dbIsMonetized ||
          dbClicks < 500 ||
          tierDetails.level > prevLevel ||
          unlockedRecently;

        if (shouldCheckMilestones && typeof checkAndNotifyClickAndAtwMilestones === "function") {
          await checkAndNotifyClickAndAtwMilestones({
            email: emailLower,
            prevClicks: dbClicks,
            prevMonetized: dbIsMonetized,
            prevAtwTier: uData.atw_tier,
            nextClicks: effectiveClicks,
            nextMonetized: effectiveMonetized,
            nextAtwTier: effectiveAtwTier,
            attentionWorthScore: effectiveScore,
            isExempt,
            hasCancelled,
            checkRecentUnlock: unlockedRecently,
          }).catch(() => {});
        }
      }

      if (isRedisReady() && effectiveClicks > liveClicksDelta) {
        redisConnection
          .set(`user:live_clicks:v2:${emailLower}`, String(effectiveClicks), "EX", 86400 * 30)
          .catch(() => {});
      }

      payload = {
        success: true,
        isMonetized: effectiveMonetized,
        monetized: effectiveMonetized,
        hasCancelled,
        clicksCount: effectiveClicks,
        clicks: effectiveClicks,
        effectiveClicks: tierDetails.effectiveClicks,
        clicksRemaining: tierDetails.clicksRemaining,
        targetClicks: tierDetails.currentMilestoneTarget,
        requiredClicks: 500,
        clicksPercent: tierDetails.clicksPercent,
        progressPercent: tierDetails.clicksPercent,
        nextTierClicks: tierDetails.isMaxTier || tierDetails.isUnlimited ? null : tierDetails.currentMilestoneTarget,
        atwTier: effectiveAtwTier,
        atwLevel: tierDetails.level,
        isUnlimited: tierDetails.isUnlimited,
        holdingCap: tierDetails.isUnlimited ? null : tierDetails.holdingCap,
        attentionWorthScore: effectiveScore,
        ratingBonusClicks: tierDetails.ratingBonusClicks,
        balance: Number(uData.balance || 0),
        referralCode: uData.referral_code || null,
        daysInactive,
        lastActiveAt: uData.last_active_at || null,
        statusMessage: hasCancelled
          ? "You have voluntarily opted out of monetization. Your seen count continues to increment normally for community discovery. You can reapply for monetization at any time."
          : daysInactive >= 30
          ? "Monetization reset due to 30 days of inactivity"
          : null,
      };
    }

    if (isRedisReady()) {
      // Cache DB base score (without pendingAtwDelta) so cache HIT re-overlays pendingAtwDelta cleanly without double-adding
      const cachePayload = {
        ...payload,
        attentionWorthScore: Math.max(
          DEFAULT_ATTENTION_WORTH_SCORE,
          Math.round((Number(payload.attentionWorthScore || DEFAULT_ATTENTION_WORTH_SCORE) - pendingAtwDelta) * 10000) / 10000
        ),
      };
      redisConnection.set(cacheKey, JSON.stringify(cachePayload), "EX", MONETIZE_STATUS_TTL_SECONDS).catch(() => {});
    }

    const etag = computeMonetizeWeakEtag(payload);
    if (ifNoneMatch && ifNoneMatch === etag) {
      return new NextResponse(null, {
        status: 304,
        headers: { ...MONETIZE_NO_STORE_HEADERS, ETag: etag },
      });
    }

    return NextResponse.json(payload, {
      headers: { ...MONETIZE_NO_STORE_HEADERS, ETag: etag },
    });
  } catch (err: any) {
    console.error("❌ Error in GET /api/monetize:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const rateLimit = await checkRateLimit(req, {
      limit: 10,
      windowSeconds: 60,
      identifierPrefix: "monetize_post",
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const body = await req.json().catch(() => ({}));

    // Read-only status query when no adId is supplied
    if (!body?.adId) {
      const [{ data: uRow }, rawLiveClicks, pendingAtwDelta] = await Promise.all([
        supabaseReadOnly
          .from("users")
          .select("monetized, monetization_clicks, has_cancelled_monetization, atw_tier, attention_worth_score, is_affiliate, is_career")
          .eq("email", emailLower)
          .maybeSingle(),
        isRedisReady()
          ? redisConnection.get(`user:live_clicks:v2:${emailLower}`).catch(() => null)
          : Promise.resolve(null),
        getPendingAtwScoreDelta(emailLower).catch(() => 0),
      ]);
      const liveClicksDelta = rawLiveClicks ? Number(rawLiveClicks) || 0 : 0;
      const currentClicks = Math.max(Number(uRow?.monetization_clicks || 0), liveClicksDelta);
      const hasCancelled = Boolean(uRow?.has_cancelled_monetization);
      const isExempt = isExemptFromBarriersAndInactivity(emailLower, uRow as any);
      const effectiveScore =
        Math.round((Number(uRow?.attention_worth_score ?? DEFAULT_ATTENTION_WORTH_SCORE) + pendingAtwDelta) * 10000) /
        10000;
      const tier = computeAtwTierDetails(
        currentClicks,
        uRow?.atw_tier,
        isExempt,
        effectiveScore
      );
      const isMonetized =
        !hasCancelled &&
        !!(
          uRow?.monetized === "true" ||
          uRow?.monetized === "yes" ||
          uRow?.monetized === true ||
          tier.effectiveClicks >= 500 ||
          isExempt
        );
      return NextResponse.json(
        {
          success: true,
          clicksCount: currentClicks,
          clicks: currentClicks,
          effectiveClicks: tier.effectiveClicks,
          ratingBonusClicks: tier.ratingBonusClicks,
          attentionWorthScore: effectiveScore,
          hasCancelled,
          clicksRemaining: tier.clicksRemaining,
          targetClicks: tier.currentMilestoneTarget,
          requiredClicks: 500,
          clicksPercent: tier.clicksPercent,
          progressPercent: tier.clicksPercent,
          atwTier: tier.tierCode,
          atwLevel: tier.level,
          isMonetized,
          monetized: isMonetized,
        },
        { headers: MONETIZE_NO_STORE_HEADERS }
      );
    }

    const { adId, token, servedAt } = body;

    // Require cryptographic verification token & servedAt to prevent direct click-farming
    if (!token || !servedAt) {
      return NextResponse.json(
        { error: "Verification token and timestamp required to advance progress." },
        { status: 403 }
      );
    }

    const secretKey = getEarnTokenSecret();
    const fallbackAuth0Key = env.AUTH0_SECRET || process.env.AUTH0_SECRET || "";
    if (!secretKey) {
      return NextResponse.json({ error: "Server configuration error" }, { status: 500 });
    }

    const candidateKeys = Array.from(new Set([secretKey, fallbackAuth0Key].filter(Boolean)));
    const rawEmail = email.trim();
    const payloads = [`${adId}:${emailLower}:${servedAt}`, `${adId}:${rawEmail}:${servedAt}`];
    const isValidToken = verifyHmacSignature(payloads, String(token), candidateKeys);
    if (!isValidToken) {
      return NextResponse.json({ error: "Invalid verification token." }, { status: 403 });
    }

    const parsedServedAt = parseInt(String(servedAt), 10);
    const viewDuration = Date.now() - parsedServedAt;
    if (isNaN(parsedServedAt) || viewDuration < 14000 || viewDuration > 1800000) {
      return NextResponse.json(
        { error: "Minimum attention dwell time (16s) not met or token expired." },
        { status: 400 }
      );
    }

    // Unified Anti-replay check in Redis shared across /earn, /monetize, /seen, /click (C-16)
    if (isRedisReady()) {
      const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 32);
      const tokenBurnKey = `used:feed_token:${tokenHash}`;
      const progressBurnKey = `used:feed_progress:${tokenHash}`;
      const [tokenFresh, progressFresh] = await Promise.all([
        redisConnection.set(tokenBurnKey, "1", "EX", 1800, "NX"),
        redisConnection.set(progressBurnKey, "1", "EX", 1800, "NX"),
      ]);
      if (!tokenFresh || !progressFresh) {
        return NextResponse.json(
          { error: "Verification token has already been used.", code: "ALREADY_RECORDED" },
          { status: 409 }
        );
      }
    }

    // Validate campaign exists, is not own ad, and frequency cap has not been exhausted
    const [{ data: adRow }, { data: impRow }, { data: uBefore }] = await Promise.all([
      supabaseReadOnly
        .from("addsactive")
        .select("id, user_email, user_frequency_cap, is_paused, completed_at, is_admin_post, impressions, impression_count")
        .eq("id", adId)
        .maybeSingle(),
      supabaseReadOnly
        .from("ad_impressions")
        .select("id, view_count")
        .eq("ad_id", adId)
        .eq("user_email", emailLower)
        .maybeSingle(),
      supabaseReadOnly
        .from("users")
        .select("id, monetized, monetization_clicks, has_cancelled_monetization, atw_tier, attention_worth_score, is_affiliate, is_career")
        .eq("email", emailLower)
        .maybeSingle(),
    ]);

    if (!adRow || adRow.is_paused || adRow.completed_at) {
      return NextResponse.json({ error: "Active campaign not found." }, { status: 404 });
    }
    if (adRow.user_email && String(adRow.user_email).toLowerCase().trim() === emailLower) {
      return NextResponse.json({ error: "Cannot increment progress from your own ad." }, { status: 400 });
    }

    const userCap = Math.max(1, Number(adRow.user_frequency_cap || 1));
    const currentViews = Number(impRow?.view_count || 0);
    if (!isAdminEmail(emailLower) && currentViews >= userCap) {
      return NextResponse.json(
        { error: "Frequency cap reached for this campaign.", code: "FREQUENCY_CAPPED", views: currentViews, cap: userCap },
        { status: 400 }
      );
    }

    // Record view in BOTH ad_impressions AND addsactive.impression_count BEFORE crediting progress
    await recordCoalescedAdSeen(String(adId), emailLower, {
      userCap,
      isPlatformPost: Boolean(adRow.is_admin_post),
      adOwnerEmail: adRow.user_email || null,
      dbImpressionsTarget: Number(adRow.impressions || 0),
      dbImpressionCount: Number(adRow.impression_count || 0),
    }).catch(() => {});

    const { data, error } = await supabaseAdmin.rpc("increment_user_click_progress", {
      p_email: emailLower,
    });

    if (error) {
      console.error("❌ RPC increment_user_click_progress error:", error);
      return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
    }

    const row = data?.[0] || { new_click_count: 0, is_now_monetized: false };
    const prevClicks = Number(uBefore?.monetization_clicks || 0);
    const prevMonetized =
      uBefore?.monetized === true ||
      uBefore?.monetized === "true" ||
      uBefore?.monetized === "yes" ||
      uBefore?.monetized === "1" ||
      uBefore?.monetized === "t";
    const nextClicks = Number(row.new_click_count || 0);
    const hasCancelled = Boolean(uBefore?.has_cancelled_monetization);
    const isExempt = isExemptFromBarriersAndInactivity(emailLower, uBefore as any);
    const nextMonetized =
      !hasCancelled && (Boolean(row.is_now_monetized) || nextClicks >= 500 || isExempt);
    const tierDetails = computeAtwTierDetails(
      nextClicks,
      uBefore?.atw_tier,
      isExempt,
      uBefore?.attention_worth_score
    );

    if (tierDetails.tierCode !== uBefore?.atw_tier || (nextMonetized && !prevMonetized)) {
      const syncPayload: Record<string, unknown> = {
        atw_tier: tierDetails.tierCode,
        ...(nextMonetized ? { monetized: "true" } : {}),
        ...(nextMonetized && !prevMonetized ? { monetized_at: new Date().toISOString() } : {}),
      };
      const upd = uBefore?.id
        ? supabaseAdmin.from("users").update(syncPayload).eq("id", uBefore.id)
        : supabaseAdmin.from("users").update(syncPayload).eq("email", emailLower);
      await Promise.resolve(upd).catch(() => {});
    }

    let milestoneNotified = false;
    let monetizationUnlocked = false;
    let atwUpgraded = false;
    if (typeof checkAndNotifyClickAndAtwMilestones === "function") {
      const milestoneRes = await checkAndNotifyClickAndAtwMilestones({
        email: emailLower,
        prevClicks,
        prevMonetized,
        prevAtwTier: uBefore?.atw_tier,
        nextClicks,
        nextMonetized,
        nextAtwTier: tierDetails.tierCode,
        attentionWorthScore: uBefore?.attention_worth_score,
        isExempt,
        hasCancelled,
      }).catch(() => null);
      if (milestoneRes) {
        monetizationUnlocked = Boolean(milestoneRes.monetizationNotified);
        atwUpgraded = Boolean(milestoneRes.atwNotified);
        milestoneNotified = monetizationUnlocked || atwUpgraded;
      }
    }

    invalidateCachedProfile(emailLower).catch(() => {});
    if (isRedisReady()) {
      await Promise.all([
        redisConnection.set(`user:live_clicks:v2:${emailLower}`, String(nextClicks), "EX", 86400 * 30).catch(() => {}),
        redisConnection.del(`monetize:status:v2:${emailLower}`).catch(() => {}),
        redisConnection.del(`monetize:status:${emailLower}`).catch(() => {}),
      ]);
    }

    return NextResponse.json(
      {
        success: true,
        clicksCount: nextClicks,
        clicks: nextClicks,
        effectiveClicks: tierDetails.effectiveClicks,
        ratingBonusClicks: tierDetails.ratingBonusClicks,
        clicksRemaining: tierDetails.clicksRemaining,
        targetClicks: tierDetails.currentMilestoneTarget,
        requiredClicks: 500,
        clicksPercent: tierDetails.clicksPercent,
        progressPercent: tierDetails.clicksPercent,
        atwTier: tierDetails.tierCode,
        atwLevel: tierDetails.level,
        hasCancelled,
        isMonetized: nextMonetized,
        monetized: nextMonetized,
        milestoneNotified,
        monetizationUnlocked,
        atwUpgraded,
      },
      { headers: MONETIZE_NO_STORE_HEADERS }
    );
  } catch (err: any) {
    console.error("❌ Error in POST /api/monetize:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}

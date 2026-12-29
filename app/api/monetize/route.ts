import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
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
import { extractViewerGeoFromHeaders } from "@/lib/ads/geoDistribution";
import {
  getBufferRoutedAndLegacyKeys,
  REDIS_KEY_ATW_BUFFER,
  REDIS_KEY_USER_CLICK_PROGRESS,
} from "@/lib/impressions/constants";
import { recordUserClickProgress } from "@/lib/monetization/recordUserClickProgress";
import { primeUserIdCache, resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import {
  isCancelledMonetizationFlag,
  isExplicitlyDisabledMonetized,
  isMonetizedFlag,
} from "@/lib/utils/monetizationStatus";

export const dynamic = "force-dynamic";

const MONETIZE_STATUS_TTL_SECONDS = 15;
const PROGRESS_EPOCH_TTL_SECONDS = 86400 * 90;
const AFFILIATE_YIELD_FLUSH_COOLDOWN_SECONDS = 30;
const MONETIZE_INACTIVITY_SYNC_COOLDOWN_SECONDS = 3600;
const MONETIZE_DB_SYNC_COOLDOWN_SECONDS = 300;
const ADMIN_DISABLED_MESSAGE =
  "Monetization has been disabled for this account by an administrator.";
const CANCELLED_MESSAGE =
  "You have voluntarily opted out of monetization. Your seen count continues to increment normally for community discovery. You can reapply for monetization at any time.";
const MONETIZE_NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

function normalizeProgressEpoch(raw: unknown): string {
  if (raw === null || raw === undefined) return "0";
  const s = String(raw).trim();
  return s !== "" ? s : "0";
}

function parseFiniteNonNegInt(raw: unknown): number {
  if (raw === null || raw === undefined || String(raw).trim() === "") return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

async function readProgressEpoch(emailLower: string): Promise<string> {
  if (!isRedisReady() || typeof (redisConnection as any)?.get !== "function") {
    return "0";
  }
  try {
    const raw = await redisConnection.get(`user:progress_epoch:${emailLower}`).catch(() => null);
    return normalizeProgressEpoch(raw);
  } catch {
    return "0";
  }
}

async function readPendingClickProgress(emailLower: string): Promise<number> {
  if (!isRedisReady() || typeof (redisConnection as any)?.hget !== "function") {
    return 0;
  }
  const progressKeys = getBufferRoutedAndLegacyKeys(REDIS_KEY_USER_CLICK_PROGRESS, emailLower);
  const raws = await Promise.all(
    progressKeys.map((k) => (redisConnection as any).hget(k, emailLower).catch(() => null))
  );
  let total = 0;
  for (const raw of raws) {
    total += parseFiniteNonNegInt(raw);
  }
  return total;
}

async function bumpProgressResetAndClearRedis(emailLower: string): Promise<void> {
  if (isRedisReady()) {
    const epochKey = `user:progress_epoch:${emailLower}`;
    const resetAtKey = `user:progress_reset_at:${emailLower}`;
    const tasks: Promise<unknown>[] = [
      redisConnection.del(`user:live_clicks:v2:${emailLower}`).catch(() => {}),
      redisConnection.del(`user:live_clicks:${emailLower}`).catch(() => {}),
      redisConnection.del(`user:live_atw_score:v2:${emailLower}`).catch(() => {}),
      redisConnection.del(`monetize:status:v2:${emailLower}`).catch(() => {}),
      redisConnection.del(`monetize:status:${emailLower}`).catch(() => {}),
      typeof (redisConnection as any).incr === "function"
        ? Promise.resolve((redisConnection as any).incr(epochKey))
            .then(() =>
              typeof (redisConnection as any).expire === "function"
                ? (redisConnection as any).expire(epochKey, PROGRESS_EPOCH_TTL_SECONDS).catch(() => {})
                : undefined
            )
            .catch(() => {})
        : Promise.resolve(),
      typeof (redisConnection as any).set === "function"
        ? Promise.resolve(
            redisConnection.set(resetAtKey, String(Date.now()), "EX", PROGRESS_EPOCH_TTL_SECONDS)
          ).catch(() => {})
        : Promise.resolve(),
    ];
    if (typeof (redisConnection as any).hdel === "function") {
      tasks.push(
        ...getBufferRoutedAndLegacyKeys(REDIS_KEY_ATW_BUFFER, emailLower).map((k) =>
          (redisConnection as any).hdel(k, emailLower).catch(() => {})
        ),
        ...getBufferRoutedAndLegacyKeys(REDIS_KEY_USER_CLICK_PROGRESS, emailLower).map((k) =>
          (redisConnection as any).hdel(k, emailLower).catch(() => {})
        )
      );
    }
    await Promise.allSettled(tasks);
  }
  await clearMonetizationUnlockDedup?.(emailLower).catch(() => {});
}

async function acquireRedisCooldown(key: string, ttlSeconds: number): Promise<boolean> {
  if (!isRedisReady() || typeof (redisConnection as any)?.set !== "function") {
    return false;
  }
  try {
    const res = await redisConnection.set(key, "1", "EX", ttlSeconds, "NX");
    return res === "OK" || res === 1 || res === true;
  } catch {
    return false;
  }
}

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

    const rateLimit = await checkRateLimit(req, {
      limit: 60,
      windowSeconds: 60,
      identifierPrefix: "monetize_get",
      identifier: emailLower,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const cacheKey = `monetize:status:v2:${emailLower}`;
    const ifNoneMatch = req.headers.get("if-none-match");
    const pendingAtwDelta = await getPendingAtwScoreDelta(emailLower).catch(() => 0);

    let liveClicksDelta = 0;
    let hasReadLiveClicksFromRedis = false;
    let startProgressEpoch = "0";
    let hasReadEpochFromRedis = false;

    if (isRedisReady()) {
      try {
        const [cached, liveClicksStr, rawEpoch] = await redisConnection.mget(
          cacheKey,
          `user:live_clicks:v2:${emailLower}`,
          `user:progress_epoch:${emailLower}`
        );
        hasReadLiveClicksFromRedis = true;
        liveClicksDelta = parseFiniteNonNegInt(liveClicksStr);
        startProgressEpoch = normalizeProgressEpoch(rawEpoch);
        hasReadEpochFromRedis = true;
        if (cached) {
          const parsed = JSON.parse(cached);
          const isExempt = isExemptFromBarriersAndInactivity(emailLower) || Boolean(parsed.isUnlimited);
          const cachedDaysInactive = Number(parsed.daysInactive || 0);
          const isInactivityReset = !isExempt && cachedDaysInactive >= 30;
          const hasCancelledCached = isCancelledMonetizationFlag(
            parsed.hasCancelled ?? parsed.hasCancelledMonetization
          );
          const isExplicitlyDisabledByAdmin = Boolean(
            parsed.monetizationDisabled ||
              parsed.monetization_disabled ||
              isExplicitlyDisabledMonetized(parsed.monetized)
          );
          const hasRawDbClicks =
            parsed.dbClicks !== undefined &&
            parsed.dbClicks !== null &&
            String(parsed.dbClicks).trim() !== "" &&
            Number.isFinite(Number(parsed.dbClicks));
          const cachedClicks = parseFiniteNonNegInt(parsed.clicksCount ?? parsed.clicks ?? 0);
          const baseClicks = hasRawDbClicks
            ? Math.max(0, Math.floor(Number(parsed.dbClicks)))
            : cachedClicks;
          const pendingProgressClicks =
            hasRawDbClicks && !isInactivityReset && !(hasCancelledCached && !isExempt)
              ? await readPendingClickProgress(emailLower).catch(() => 0)
              : 0;
          const liveClicks = isInactivityReset
            ? 0
            : hasCancelledCached && !isExempt
            ? baseClicks
            : hasRawDbClicks
            ? Math.max(cachedClicks, liveClicksDelta, baseClicks + pendingProgressClicks)
            : Math.max(baseClicks, liveClicksDelta);
          delete parsed.dbClicks;
          const baseScore = isInactivityReset
            ? DEFAULT_ATTENTION_WORTH_SCORE
            : parsed.attentionWorthScore !== undefined
            ? Number(parsed.attentionWorthScore)
            : DEFAULT_ATTENTION_WORTH_SCORE;
          const safeBaseScore =
            Number.isFinite(baseScore) && baseScore > 0 ? baseScore : DEFAULT_ATTENTION_WORTH_SCORE;
          const score = isInactivityReset
            ? DEFAULT_ATTENTION_WORTH_SCORE
            : Math.round((safeBaseScore + pendingAtwDelta) * 10000) / 10000;
          const tierDetails = computeAtwTierDetails(
            liveClicks,
            isInactivityReset ? "ATW1" : parsed.atwTier,
            isExempt,
            score
          );
          parsed.success = true;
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
          parsed.multiplier = tierDetails.level;
          parsed.isUnlimited = tierDetails.isUnlimited;
          parsed.holdingCap = tierDetails.isUnlimited ? null : tierDetails.holdingCap;
          parsed.maxHoldingCap = tierDetails.isUnlimited ? null : 420000;
          parsed.attentionWorthScore = score;
          parsed.ratingBonusClicks = tierDetails.ratingBonusClicks;
          parsed.hasCancelled = hasCancelledCached;
          parsed.hasCancelledMonetization = hasCancelledCached;
          parsed.monetizationDisabled = isExplicitlyDisabledByAdmin;
          parsed.monetization_disabled = isExplicitlyDisabledByAdmin;
          if (hasCancelledCached || isExplicitlyDisabledByAdmin || isInactivityReset) {
            parsed.isMonetized = false;
          } else if (tierDetails.effectiveClicks >= 500 || isExempt) {
            parsed.isMonetized = true;
          }
          parsed.monetized = Boolean(parsed.isMonetized);
          if (isExplicitlyDisabledByAdmin && !hasCancelledCached && !isInactivityReset && !parsed.statusMessage) {
            parsed.statusMessage = ADMIN_DISABLED_MESSAGE;
          }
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

    if (!hasReadEpochFromRedis && isRedisReady()) {
      startProgressEpoch = await readProgressEpoch(emailLower);
    }

    const { data: uData, error: uErr } = await supabaseReadOnly
      .from("users")
      .select(
        "id, balance, monetized, monetized_at, monetization_clicks, referral_code, atw_tier, attention_worth_score, last_active_at, created_at, is_affiliate, is_career, has_cancelled_monetization"
      )
      .eq("email", emailLower)
      .maybeSingle();

    if (uData?.id) {
      primeUserIdCache(emailLower, String(uData.id));
    }

    if (!hasReadLiveClicksFromRedis && isRedisReady()) {
      const rawLiveClicks = await redisConnection
        .get(`user:live_clicks:v2:${emailLower}`)
        .catch(() => null);
      liveClicksDelta = rawLiveClicks ? Number(rawLiveClicks) || 0 : 0;
    }

    if (isExemptFromBarriersAndInactivity(emailLower, uData as any)) {
      void acquireRedisCooldown(
        `affiliate:yield_flush_cd:${emailLower}`,
        AFFILIATE_YIELD_FLUSH_COOLDOWN_SECONDS
      ).then((acquired) => {
        if (acquired) {
          void flushPendingAffiliateYield(emailLower).catch(() => {});
        }
      });
    }

    let payload: any;
    let cacheDbClicks = 0;

    if (uErr || !uData) {
      const { data: fbUser } = await supabaseReadOnly
        .from("users")
        .select("id, balance, monetized, monetization_clicks, referral_code, atw_tier, created_at, has_cancelled_monetization, is_affiliate, is_career")
        .eq("email", emailLower)
        .maybeSingle();

      if (fbUser?.id) {
        primeUserIdCache(emailLower, String(fbUser.id));
      }

      const rClicks = Math.max(0, Number(fbUser?.monetization_clicks ?? 0) || 0);
      cacheDbClicks = rClicks;
      const isExempt = isExemptFromBarriersAndInactivity(emailLower, fbUser as any);
      const hasCancelled = isCancelledMonetizationFlag(fbUser?.has_cancelled_monetization);
      const isExplicitlyDisabledByAdmin = isExplicitlyDisabledMonetized(fbUser?.monetized);
      const fbDbIsMonetized = isMonetizedFlag(fbUser?.monetized);
      const clicksCount =
        hasCancelled && !isExempt ? rClicks : Math.max(rClicks, liveClicksDelta);
      const score = Math.round((DEFAULT_ATTENTION_WORTH_SCORE + pendingAtwDelta) * 10000) / 10000;

      const tierDetails = computeAtwTierDetails(
        clicksCount,
        fbUser?.atw_tier,
        isExempt,
        score
      );
      const isMonetized =
        !hasCancelled &&
        !isExplicitlyDisabledByAdmin &&
        Boolean(isExempt || fbDbIsMonetized || tierDetails.effectiveClicks >= 500);
      payload = {
        success: true,
        isMonetized,
        monetized: isMonetized,
        monetizationDisabled: isExplicitlyDisabledByAdmin,
        monetization_disabled: isExplicitlyDisabledByAdmin,
        hasCancelled,
        hasCancelledMonetization: hasCancelled,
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
        multiplier: tierDetails.level,
        isUnlimited: tierDetails.isUnlimited,
        holdingCap: tierDetails.isUnlimited ? null : tierDetails.holdingCap,
        maxHoldingCap: tierDetails.isUnlimited ? null : 420000,
        attentionWorthScore: score,
        ratingBonusClicks: tierDetails.ratingBonusClicks,
        balance: Number(fbUser?.balance ?? 0),
        referralCode: fbUser?.referral_code || null,
        daysInactive: 0,
        lastActiveAt: null,
        wasReset: false,
        dormantForfeited: false,
        dormancyForfeiturePending: false,
        monetizationPausedWarning: false,
        statusMessage: hasCancelled
          ? CANCELLED_MESSAGE
          : isExplicitlyDisabledByAdmin
          ? ADMIN_DISABLED_MESSAGE
          : null,
      };
    } else {
      const isExempt = isExemptFromBarriersAndInactivity(emailLower, uData as any);
      const dbClicks = Math.max(0, Number(uData.monetization_clicks || 0) || 0);
      const hasCancelled = isCancelledMonetizationFlag(uData.has_cancelled_monetization);
      const isExplicitlyDisabledByAdmin = isExplicitlyDisabledMonetized(uData.monetized);
      let daysInactive = 0;
      if (!isExempt && uData.last_active_at) {
        const lastActive = new Date(uData.last_active_at).getTime();
        daysInactive = Math.max(0, Math.floor((Date.now() - lastActive) / (1000 * 60 * 60 * 24)));
      }
      const pendingProgressClicks =
        isRedisReady() && !(hasCancelled && !isExempt) && !(!isExempt && daysInactive >= 30)
          ? await readPendingClickProgress(emailLower).catch(() => 0)
          : 0;
      const clicks =
        hasCancelled && !isExempt
          ? dbClicks
          : Math.max(dbClicks, liveClicksDelta, dbClicks + pendingProgressClicks);
      const dbIsMonetized = isMonetizedFlag(uData.monetized);

      let effectiveClicks = clicks;
      const baseDbScoreRaw = Number(uData.attention_worth_score ?? DEFAULT_ATTENTION_WORTH_SCORE);
      const baseDbScore =
        Number.isFinite(baseDbScoreRaw) && baseDbScoreRaw > 0
          ? baseDbScoreRaw
          : DEFAULT_ATTENTION_WORTH_SCORE;
      let effectiveScore =
        !isExempt && daysInactive >= 30
          ? DEFAULT_ATTENTION_WORTH_SCORE
          : Math.round((baseDbScore + pendingAtwDelta) * 10000) / 10000;
      const preResetTier = computeAtwTierDetails(effectiveClicks, uData.atw_tier, isExempt, effectiveScore);
      const isMonetized =
        !hasCancelled &&
        !isExplicitlyDisabledByAdmin &&
        Boolean(isExempt || dbIsMonetized || preResetTier.effectiveClicks >= 500);
      let effectiveMonetized = isMonetized;
      const isInactivityReset = !isExempt && daysInactive >= 30 && (isMonetized || clicks > 0);
      cacheDbClicks = isInactivityReset ? 0 : dbClicks;

      let inactivitySyncTask: Promise<{ acquired: boolean; rpcHandledReset: boolean }> | null = null;

      if (isInactivityReset) {
        // Read-only display reset on GET; serialize authoritative DB reset RPC ahead of any
        // fallback users.update behind Redis cooldowns so concurrent writes never race.
        effectiveMonetized = false;
        effectiveClicks = 0;
        effectiveScore = DEFAULT_ATTENTION_WORTH_SCORE;
        inactivitySyncTask = acquireRedisCooldown(
          `monetize:inactivity_sync_cd:${emailLower}`,
          MONETIZE_INACTIVITY_SYNC_COOLDOWN_SECONDS
        ).then(async (acquired) => {
          if (!acquired) return { acquired: false, rpcHandledReset: false };
          const epochBeforeRpc = await readProgressEpoch(emailLower);
          if (epochBeforeRpc !== startProgressEpoch) {
            return { acquired: true, rpcHandledReset: true };
          }
          let rpcHandledReset = false;
          let rpcDidReset = false;
          try {
            let res = await supabaseAdmin.rpc("check_and_update_monetization_status", {
              user_email_param: emailLower,
            });
            if (res?.error) {
              res = await supabaseAdmin.rpc("check_and_update_monetization_status", {
                p_email: emailLower,
              });
            }
            const rpcData = res?.data as Record<string, unknown> | null | undefined;
            if (!res?.error && rpcData && typeof rpcData === "object") {
              if ("was_reset" in rpcData || rpcData.code === "LOCK_TIMEOUT") {
                rpcHandledReset = true;
                rpcDidReset = rpcData.was_reset === true;
              }
            }
          } catch {
            try {
              const res = await supabaseAdmin.rpc("check_and_update_monetization_status", {
                p_email: emailLower,
              });
              const rpcData = res?.data as Record<string, unknown> | null | undefined;
              if (!res?.error && rpcData && typeof rpcData === "object") {
                if ("was_reset" in rpcData || rpcData.code === "LOCK_TIMEOUT") {
                  rpcHandledReset = true;
                  rpcDidReset = rpcData.was_reset === true;
                }
              }
            } catch {}
          }
          if (rpcDidReset) {
            await bumpProgressResetAndClearRedis(emailLower);
          }
          return { acquired: true, rpcHandledReset };
        });
      }

      const tierDetails = computeAtwTierDetails(
        effectiveClicks,
        effectiveClicks === 0 && !isExempt ? "ATW1" : uData.atw_tier,
        isExempt,
        effectiveScore
      );
      const effectiveAtwTier = tierDetails.tierCode;

      const needsDbSync = isInactivityReset
        ? dbClicks > 0 || dbIsMonetized || effectiveAtwTier !== uData.atw_tier
        : isExplicitlyDisabledByAdmin
        ? effectiveClicks > dbClicks || effectiveAtwTier !== uData.atw_tier
        : effectiveClicks > dbClicks ||
          effectiveAtwTier !== uData.atw_tier ||
          effectiveMonetized !== dbIsMonetized;

      if (needsDbSync) {
        const syncPayload: Record<string, unknown> = {
          atw_tier: effectiveAtwTier,
        };
        if (isInactivityReset) {
          syncPayload.monetization_clicks = 0;
          syncPayload.attention_worth_score = DEFAULT_ATTENTION_WORTH_SCORE;
          syncPayload.monetized_at = null;
          syncPayload.last_active_at = new Date().toISOString();
          if (!isExplicitlyDisabledByAdmin) {
            syncPayload.monetized = "false";
          }
        } else {
          if (!isExplicitlyDisabledByAdmin) {
            syncPayload.monetized = effectiveMonetized ? "true" : "false";
          }
          if (effectiveClicks > dbClicks) {
            syncPayload.monetization_clicks = effectiveClicks;
          }
          if (!isExplicitlyDisabledByAdmin && effectiveMonetized && !dbIsMonetized) {
            syncPayload.monetized_at = new Date().toISOString();
          }
        }

        const runGuardedDbSync = async () => {
          if (inactivitySyncTask) {
            const rpcOutcome = await inactivitySyncTask;
            // Never race a competing users.update if another request owns the inactivity RPC
            // cooldown or if the RPC already handled/skipped the reset.
            if (!rpcOutcome.acquired || rpcOutcome.rpcHandledReset) {
              return;
            }
          }
          const acquired = await acquireRedisCooldown(
            `monetize:db_sync_cd:${emailLower}`,
            MONETIZE_DB_SYNC_COOLDOWN_SECONDS
          );
          if (!acquired) return;
          const epochNow = await readProgressEpoch(emailLower);
          if (epochNow !== startProgressEpoch) return;

          const usersTable = supabaseAdmin.from("users") as any;
          if (typeof usersTable?.select === "function") {
            const { data: freshUser, error: freshErr } = await usersTable
              .select("monetized, has_cancelled_monetization, monetization_clicks, last_active_at")
              .eq(uData.id ? "id" : "email", uData.id || emailLower)
              .maybeSingle();
            if (freshErr || !freshUser) return;
            const freshDisabled = isExplicitlyDisabledMonetized(freshUser.monetized);
            const freshCancelled = isCancelledMonetizationFlag(freshUser.has_cancelled_monetization);
            if (isInactivityReset) {
              if (freshUser.last_active_at) {
                const freshDaysInactive = Math.floor(
                  (Date.now() - new Date(freshUser.last_active_at).getTime()) / (1000 * 60 * 60 * 24)
                );
                if (Number.isFinite(freshDaysInactive) && freshDaysInactive < 30) {
                  return;
                }
              }
              if (freshDisabled) {
                delete syncPayload.monetized;
                delete syncPayload.monetized_at;
              }
            } else {
              if (freshCancelled && !hasCancelled) return;
              if (freshDisabled && !isExplicitlyDisabledByAdmin) return;
              if (freshDisabled) {
                delete syncPayload.monetized;
                delete syncPayload.monetized_at;
              }
            }
          }

          const epochBeforeUpdate = await readProgressEpoch(emailLower);
          if (epochBeforeUpdate !== startProgressEpoch) return;

          let updateQuery: any = uData.id
            ? supabaseAdmin.from("users").update(syncPayload).eq("id", uData.id)
            : supabaseAdmin.from("users").update(syncPayload).eq("email", emailLower);
          const guardedByMonetizedNo =
            syncPayload.monetized !== undefined && typeof updateQuery?.or === "function";
          if (guardedByMonetizedNo) {
            updateQuery = updateQuery.or("monetized.is.null,monetized.neq.no");
            if (typeof updateQuery?.select === "function") {
              updateQuery = updateQuery.select("id");
            }
          }
          const updateRes = await Promise.resolve(updateQuery).catch(() => null);
          const skippedByConcurrentAdminDisable =
            guardedByMonetizedNo &&
            Array.isArray(updateRes?.data) &&
            updateRes.data.length === 0;
          if (isInactivityReset && !updateRes?.error && !skippedByConcurrentAdminDisable) {
            await bumpProgressResetAndClearRedis(emailLower);
          }
        };

        void runGuardedDbSync().catch(() => {});
      }

      if (
        !isExempt &&
        !hasCancelled &&
        !isExplicitlyDisabledByAdmin &&
        effectiveMonetized &&
        tierDetails.effectiveClicks >= 500
      ) {
        const monetizedAtMs = uData.monetized_at ? new Date(uData.monetized_at).getTime() : 0;
        const unlockedRecently =
          monetizedAtMs > 0 && Date.now() - monetizedAtMs <= 7 * 86400_000;
        const prevLevel = parseNumericAtwLevel?.(uData.atw_tier) ?? 1;
        const isTransitionCheck =
          !dbIsMonetized ||
          dbClicks < 500 ||
          tierDetails.level > prevLevel;
        const shouldCheckMilestones = isTransitionCheck || unlockedRecently;

        if (shouldCheckMilestones && typeof checkAndNotifyClickAndAtwMilestones === "function") {
          const allowMilestoneCheck = isTransitionCheck
            ? true
            : await acquireRedisCooldown(`monetize:milestone_cd:${emailLower}`, 60);
          if (allowMilestoneCheck) {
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
      }

      if (
        isRedisReady() &&
        !hasCancelled &&
        !isInactivityReset &&
        effectiveClicks > liveClicksDelta
      ) {
        const epochNow = await readProgressEpoch(emailLower);
        if (epochNow === startProgressEpoch) {
          redisConnection
            .set(`user:live_clicks:v2:${emailLower}`, String(effectiveClicks), "EX", 86400 * 30)
            .catch(() => {});
        }
      }

      payload = {
        success: true,
        isMonetized: effectiveMonetized,
        monetized: effectiveMonetized,
        monetizationDisabled: isExplicitlyDisabledByAdmin,
        monetization_disabled: isExplicitlyDisabledByAdmin,
        hasCancelled,
        hasCancelledMonetization: hasCancelled,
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
        multiplier: tierDetails.level,
        isUnlimited: tierDetails.isUnlimited,
        holdingCap: tierDetails.isUnlimited ? null : tierDetails.holdingCap,
        maxHoldingCap: tierDetails.isUnlimited ? null : 420000,
        attentionWorthScore: effectiveScore,
        ratingBonusClicks: tierDetails.ratingBonusClicks,
        balance: Number(uData.balance || 0),
        referralCode: uData.referral_code || null,
        daysInactive,
        lastActiveAt: uData.last_active_at || null,
        wasReset: isInactivityReset,
        dormantForfeited: false,
        dormancyForfeiturePending: !isExempt && daysInactive >= 60,
        monetizationPausedWarning: !isExempt && daysInactive >= 30,
        statusMessage: hasCancelled
          ? CANCELLED_MESSAGE
          : isExplicitlyDisabledByAdmin
          ? ADMIN_DISABLED_MESSAGE
          : daysInactive >= 30
          ? "Monetization reset due to 30 days of inactivity"
          : null,
      };
    }

    if (isRedisReady()) {
      const epochBeforeCacheSet = await readProgressEpoch(emailLower);
      if (epochBeforeCacheSet === startProgressEpoch) {
        // Cache DB base score & raw DB click count (without pending deltas) so Web and Edge
        // cache HITs overlay live_clicks / pending progress / pending ATW deltas cleanly without double-counting.
        const cachePayload = {
          ...payload,
          dbClicks: cacheDbClicks,
          attentionWorthScore: Math.max(
            DEFAULT_ATTENTION_WORTH_SCORE,
            Math.round((Number(payload.attentionWorthScore || DEFAULT_ATTENTION_WORTH_SCORE) - pendingAtwDelta) * 10000) / 10000
          ),
        };
        redisConnection.set(cacheKey, JSON.stringify(cachePayload), "EX", MONETIZE_STATUS_TTL_SECONDS).catch(() => {});
      }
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
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const rateLimit = await checkRateLimit(req, {
      limit: 15,
      windowSeconds: 60,
      identifierPrefix: "monetize_post",
      identifier: emailLower,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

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
      const liveClicksDelta = parseFiniteNonNegInt(rawLiveClicks);
      const dbClicks = Math.max(0, Number(uRow?.monetization_clicks || 0) || 0);
      const hasCancelled = isCancelledMonetizationFlag(uRow?.has_cancelled_monetization);
      const isExplicitlyDisabledByAdmin = isExplicitlyDisabledMonetized(uRow?.monetized);
      const dbIsMonetized = isMonetizedFlag(uRow?.monetized);
      const isExempt = isExemptFromBarriersAndInactivity(emailLower, uRow as any);
      const currentClicks =
        hasCancelled && !isExempt ? dbClicks : Math.max(dbClicks, liveClicksDelta);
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
        !isExplicitlyDisabledByAdmin &&
        Boolean(dbIsMonetized || tier.effectiveClicks >= 500 || isExempt);
      return NextResponse.json(
        {
          success: true,
          clicksCount: currentClicks,
          clicks: currentClicks,
          effectiveClicks: tier.effectiveClicks,
          ratingBonusClicks: tier.ratingBonusClicks,
          attentionWorthScore: effectiveScore,
          hasCancelled,
          hasCancelledMonetization: hasCancelled,
          monetizationDisabled: isExplicitlyDisabledByAdmin,
          monetization_disabled: isExplicitlyDisabledByAdmin,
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
    if (isNaN(parsedServedAt) || viewDuration < 18000 || viewDuration > 7_200_000) {
      return NextResponse.json(
        { error: "Minimum attention dwell time (20s) not met or token expired." },
        { status: 400 }
      );
    }

    // Validate campaign exists, is not own ad, and frequency cap has not been exhausted
    // BEFORE burning replay keys so rejected/invalid/capped requests never consume valid tokens.
    const viewerUserId = await resolveUserIdByEmail(emailLower);
    const impQuery = supabaseReadOnly
      .from("ad_impressions")
      .select("id, view_count")
      .eq("ad_id", adId);
    const [
      { data: adRow, error: adErr },
      { data: impRow, error: impErr },
      { data: viewerRow, error: viewerErr },
    ] = await Promise.all([
      supabaseReadOnly
        .from("addsactive")
        .select("id, user_email, user_frequency_cap, is_paused, completed_at, is_admin_post, impressions, impression_count")
        .eq("id", adId)
        .maybeSingle(),
      (viewerUserId ? impQuery.eq("user_id", viewerUserId) : impQuery.eq("user_email", emailLower))
        .maybeSingle(),
      supabaseReadOnly
        .from("users")
        .select("monetized, has_cancelled_monetization")
        .eq("email", emailLower)
        .maybeSingle(),
    ]);

    if (adErr || impErr || viewerErr) {
      return NextResponse.json(
        { error: "Campaign verification temporarily unavailable. Please try again shortly." },
        { status: 503, headers: MONETIZE_NO_STORE_HEADERS }
      );
    }
    if (!adRow || adRow.is_paused || adRow.completed_at) {
      return NextResponse.json({ error: "Active campaign not found." }, { status: 404 });
    }
    if (
      !adRow.is_admin_post &&
      Number(adRow.impressions || 0) > 0 &&
      Number(adRow.impression_count || 0) >= Number(adRow.impressions || 0)
    ) {
      return NextResponse.json(
        {
          success: false,
          code: "CAMPAIGN_COMPLETED",
          error: "This campaign has already reached its purchased impression limit.",
        },
        { status: 400, headers: MONETIZE_NO_STORE_HEADERS }
      );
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

    // Unified Anti-replay check in Redis shared across /earn, /monetize, /seen, /click (fail-closed in prod).
    // Acquire used:feed_progress:* FIRST, then used:feed_token:* using an owner token so:
    //  1) concurrent replays serialize cleanly with zero livelock,
    //  2) /api/seen or Mutual+ tokens already owning used:feed_progress:* fail immediately without
    //     transiently poisoning used:feed_token:* (which would block a legitimate subsequent /api/earn),
    //  3) pre-commit failures roll back ONLY keys owned by this request (never mutual/paid/seen keys).
    const RELEASE_OWNER_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;
    const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");
    const tokenBurnKey = `used:feed_token:${tokenHash}`;
    const progressBurnKey = `used:feed_progress:${tokenHash}`;
    const burnOwner = crypto.randomUUID();
    let acquiredProgressBurn = false;
    let acquiredTokenBurn = false;

    const releaseOwnedBurnKeys = async () => {
      if (!isRedisReady()) return;
      const releaseOne = async (key: string) => {
        if (typeof (redisConnection as any).eval === "function") {
          await (redisConnection as any).eval(RELEASE_OWNER_LOCK_LUA, 1, key, burnOwner).catch(() => {});
        } else if (typeof (redisConnection as any).del === "function") {
          await redisConnection.del(key).catch(() => {});
        }
      };
      const tasks: Promise<unknown>[] = [];
      if (acquiredTokenBurn) {
        acquiredTokenBurn = false;
        tasks.push(releaseOne(tokenBurnKey));
      }
      if (acquiredProgressBurn) {
        acquiredProgressBurn = false;
        tasks.push(releaseOne(progressBurnKey));
      }
      if (tasks.length > 0) {
        await Promise.allSettled(tasks);
      }
    };

    if (!isRedisReady()) {
      if (process.env.NODE_ENV === "production") {
        return NextResponse.json(
          { error: "Replay protection service temporarily unavailable. Please try again shortly." },
          { status: 503 }
        );
      }
    } else {
      try {
        const progressFresh = await redisConnection.set(progressBurnKey, burnOwner, "EX", 7500, "NX");
        if (!progressFresh) {
          return NextResponse.json(
            { error: "Verification token has already been used.", code: "ALREADY_RECORDED" },
            { status: 409 }
          );
        }
        acquiredProgressBurn = true;

        const tokenFresh = await redisConnection.set(tokenBurnKey, burnOwner, "EX", 7500, "NX");
        if (!tokenFresh) {
          await releaseOwnedBurnKeys();
          return NextResponse.json(
            { error: "Verification token has already been used.", code: "ALREADY_RECORDED" },
            { status: 409 }
          );
        }
        acquiredTokenBurn = true;
      } catch (burnErr) {
        await releaseOwnedBurnKeys();
        console.error("❌ Replay guard error in POST /api/monetize:", burnErr);
        return NextResponse.json(
          { error: "Replay protection service temporarily unavailable. Please try again shortly." },
          { status: 503, headers: MONETIZE_NO_STORE_HEADERS }
        );
      }
    }

    // Record view in BOTH ad_impressions AND addsactive.impression_count BEFORE crediting progress.
    // Do NOT silently swallow failures: roll back owned burn keys and return 503 without crediting clicks.
    try {
      await recordCoalescedAdSeen(String(adId), emailLower, {
        userCap,
        isPlatformPost: Boolean(adRow.is_admin_post),
        adOwnerEmail: adRow.user_email || null,
        dbImpressionsTarget: Number(adRow.impressions || 0),
        dbImpressionCount: Number(adRow.impression_count || 0),
        viewerGeo: extractViewerGeoFromHeaders(req),
      });
    } catch (seenErr) {
      console.error("❌ recordCoalescedAdSeen failed in POST /api/monetize; rolling back burn keys:", {
        adId,
        email: emailLower,
        error: seenErr,
      });
      await releaseOwnedBurnKeys();
      return NextResponse.json(
        {
          error: "Failed to record ad view. Please retry shortly.",
          code: "SEEN_RECORD_UNAVAILABLE",
        },
        { status: 503, headers: MONETIZE_NO_STORE_HEADERS }
      );
    }

    // Impression side effect is now committed: never release burn keys if a later step throws.
    const viewerDisabledByAdmin = isExplicitlyDisabledMonetized(viewerRow?.monetized);
    const progressResult = await recordUserClickProgress({
      email: emailLower,
      count: 1,
      isMonetizationDisabled: viewerDisabledByAdmin,
    });

    const nextClicks = progressResult.clicksCount;
    const hasCancelled = progressResult.hasCancelled;
    const isExempt = progressResult.isExempt;
    const isMonetizationDisabled = Boolean(
      viewerDisabledByAdmin || progressResult.monetizationDisabled
    );
    const nextMonetized =
      hasCancelled || isMonetizationDisabled ? false : progressResult.isMonetized;
    const tierDetails = computeAtwTierDetails(
      nextClicks,
      progressResult.atwTier,
      isExempt,
      progressResult.attentionWorthScore
    );
    const milestoneNotified = progressResult.milestoneNotified;
    const monetizationUnlocked = progressResult.monetizationUnlocked;
    const atwUpgraded = progressResult.atwUpgraded;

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
        hasCancelledMonetization: hasCancelled,
        monetizationDisabled: isMonetizationDisabled,
        monetization_disabled: isMonetizationDisabled,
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

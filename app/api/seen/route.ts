import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import redisConnection, * as redisModule from "@/lib/redis";
import { isRedisReady } from "@/lib/redis";
import {
  dbAcquireReplayGuard,
  dbCheckReplayGuardKeys,
  dbReleaseReplayGuard,
} from "@/lib/security/replayGuardDb";

function runStrictRedisSeen<T>(fn: () => Promise<T>): Promise<T> {
  let runner: (<R>(cb: () => Promise<R>) => Promise<R>) | undefined;
  try {
    runner = (redisModule as { runWithRedisErrorsThrown?: <R>(cb: () => Promise<R>) => Promise<R> })
      .runWithRedisErrorsThrown;
  } catch {
    runner = undefined;
  }
  return typeof runner === "function" ? runner(fn) : fn();
}
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { streamImpressionsToClickHouse } from "@/lib/clickhouse";
import { resolveClickHouseCountry, resolveClickHouseDeviceType } from "@/lib/utils/deviceType";
import { extractViewerGeoFromHeaders } from "@/lib/ads/geoDistribution";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { computeCampaignBroadeningPlan, getEarnTokenCandidateSecrets, verifyHmacSignature } from "@/lib/targetingEngine";
import { env } from "@/lib/env";
import * as impressionBuffer from "@/lib/impressionBuffer";
import { recordCoalescedAdSeen } from "@/lib/impressionBuffer";
import {
  getBufferRoutedAndLegacyKeys,
  REDIS_KEY_USER_AD_IMPRESSIONS,
} from "@/lib/impressions/constants";
import { evictExhaustedAdCaches } from "@/lib/earn/claimPostProcess";
import { recordFraudIntercepted } from "@/lib/security/fraudTelemetry";
import { dispatchImpressionWebhook } from "@/lib/webhookDispatcher";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { recordUserClickProgress } from "@/lib/monetization/recordUserClickProgress";
import { bufferAdImpressionTelemetry } from "@/lib/admin/marketTelemetryBuffer";
import { recordLiveTimeseriesTick } from "@/lib/admin/timeseriesBuffer";
import { getMutualTargetCount, isEmailInMutualTargets } from "@/lib/ads/mutualTargets";
import {
  MAX_SAVED_FREQUENCY_CAP,
  UUID_RE,
  evaluateSavedAudienceDelivery,
  extractRetargetAdvertiserId,
  normalizeSavedAudienceSpec,
} from "@/lib/ads/savedAudience";
import {
  loadSavedAudienceEnrolledCounts,
  matchViewerSavedAudiences,
} from "@/lib/ads/savedAudienceServer";
import {
  consumeEightHourWindowQuota,
  resolveDailyRetargetMultiplier,
} from "@/lib/ads/eightHourWindowCap";

export const dynamic = "force-dynamic";

// L1 In-Memory deduplication & pacing lock when Redis is in circuit-breaker cooldown
const l1SeenLocks = new Map<string, number>();
const l1PaceLocks = new Map<string, number>();

// 3-state atomic budget reservation matching lib/impressions/budgetReservation.ts:
// returns {1, nextRem} when reserved, {0, 0} when exhausted, {-1, 0} when uninitialized.
const RESERVE_BUDGET_IF_INIT_LUA = `
local cur = redis.call("GET", KEYS[1])
if not cur then
  return {-1, 0}
end
local rem = tonumber(cur)
if not rem or rem <= 0 then
  return {0, 0}
end
local nextRem = redis.call("DECR", KEYS[1])
return {1, nextRem}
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

    // 2. Cryptographic HMAC Token Verification (mandatory unconditionally across all envs + timing-safe + 30m expiry)
    if (!token || !servedAt) {
      return NextResponse.json(
        { error: "Verification token and timestamp required." },
        { status: 403 }
      );
    }
    const candidateKeys = getEarnTokenCandidateSecrets();
    if (candidateKeys.length === 0) {
      return NextResponse.json({ error: "Server configuration error" }, { status: 500 });
    }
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

    // L1 In-Memory Anti-Bot Pacing & Deduplication Lock
    // (Only written AFTER Redis confirms locks, so a Redis outage never poisons L1.)
    const l1SeenKey = `${emailKey}:${adId}`;
    const lockKey = `lock:click:${emailKey}:${adId}:seen`;
    const globalPaceKey = `lock:seen_pace:${emailKey}`;
    let redisSeenLockAcquired = false;
    let redisPaceLockAcquired = false;
    let l1LocksSet = false;
    let seenWriteCommitted = false;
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

    const seenLockOwner = crypto.randomUUID();
    let seenLocksInDb = false;

    const releaseSeenDedupLocks = async () => {
      if (l1LocksSet) {
        l1SeenLocks.delete(l1SeenKey);
        l1PaceLocks.delete(emailKey);
        l1LocksSet = false;
      }
      if (seenLocksInDb) {
        seenLocksInDb = false;
        await dbReleaseReplayGuard([lockKey, globalPaceKey], seenLockOwner);
        return;
      }
      if (isRedisReady() && typeof (redisConnection as any).del === "function") {
        const dels: Promise<unknown>[] = [];
        if (redisSeenLockAcquired) {
          redisSeenLockAcquired = false;
          dels.push(redisConnection.del(lockKey).catch(() => {}));
        }
        if (redisPaceLockAcquired) {
          redisPaceLockAcquired = false;
          dels.push(redisConnection.del(globalPaceKey).catch(() => {}));
        }
        if (dels.length > 0) {
          await Promise.allSettled(dels);
        }
      }
    };

    try {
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
    let hasValidCachedLifetime = false;
    let hadCorruptCachedLifetime = false;
    let skipProgressBecauseMutualAlreadyCredited = false;
    let paidAfterMutualClaimKey = "";

    const isStrictProdSeen = process.env.NODE_ENV === "production" && !process.env.VITEST;
    const earlySeenTokHash = token
      ? crypto.createHash("sha256").update(String(token)).digest("hex")
      : "";
    const tryDbSeenPrecheckFallback = async (): Promise<NextResponse | null> => {
      const checkKeys = [
        `user:cooldown:${emailKey}`,
        ...(earlySeenTokHash
          ? [
              `used:feed_token:${earlySeenTokHash}`,
              `used:feed_progress:${earlySeenTokHash}`,
              `used:feed_progress_mutual:${earlySeenTokHash}`,
              `used:feed_progress_paid:${earlySeenTokHash}`,
            ]
          : []),
      ];
      const dbCheck = await dbCheckReplayGuardKeys(checkKeys);
      if (!dbCheck.ok) {
        return NextResponse.json(
          {
            error: "Replay protection service temporarily unavailable. Please retry shortly.",
            code: "REPLAY_GUARD_UNAVAILABLE",
          },
          { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
        );
      }
      const dbCooldownRaw = dbCheck.present[`user:cooldown:${emailKey}`];
      if (dbCooldownRaw) {
        try {
          const parsedCooldown = JSON.parse(dbCooldownRaw);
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
      if (earlySeenTokHash && `used:feed_token:${earlySeenTokHash}` in dbCheck.present) {
        return NextResponse.json({ success: true, duplicate: true });
      }
      if (earlySeenTokHash && `used:feed_progress:${earlySeenTokHash}` in dbCheck.present) {
        const fromMutual = `used:feed_progress_mutual:${earlySeenTokHash}` in dbCheck.present;
        const paidClaimed = `used:feed_progress_paid:${earlySeenTokHash}` in dbCheck.present;
        if (fromMutual && !paidClaimed) {
          skipProgressBecauseMutualAlreadyCredited = true;
        } else {
          return NextResponse.json({ success: true, duplicate: true });
        }
      }
      const dbLock = await dbAcquireReplayGuard({
        setNx: [
          { key: lockKey, value: seenLockOwner, ttlSeconds: 3 },
          { key: globalPaceKey, value: seenLockOwner, ttlSeconds: 1 },
        ],
      });
      if (!dbLock.ok) {
        if (dbLock.unavailable) {
          return NextResponse.json(
            {
              error: "Replay protection service temporarily unavailable. Please retry shortly.",
              code: "REPLAY_GUARD_UNAVAILABLE",
            },
            { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
          );
        }
        return NextResponse.json({
          success: true,
          duplicate: true,
          ...(dbLock.conflictKey === globalPaceKey ? { paceLimited: true } : {}),
        });
      }
      seenLocksInDb = true;
      return null;
    };

    if (!isRedisReady() && token && isStrictProdSeen) {
      const fbRes = await tryDbSeenPrecheckFallback();
      if (fbRes) return fbRes;
    }

    if (isRedisReady()) {
      try {
        const tokenBurnKey = earlySeenTokHash ? `used:feed_progress:${earlySeenTokHash}` : "";
        // Read-only check on used:feed_token:* so already-earned/monetized tokens return duplicate:true.
        // NEVER write used:feed_token:* from /api/seen — Earn+ runs after auto-seen with the same
        // feed token and treats used:feed_token:* as 409 TOKEN_REPLAYED.
        const feedTokenKey = earlySeenTokHash ? `used:feed_token:${earlySeenTokHash}` : "";

        let lockAcquired: string | null = null;
        let paceAcquired: string | null = null;
        let cached: string | null = null;
        let existingLifetimeStr: string | null = null;
        let activeCooldownRaw: string | null = null;
        let progressAlreadyBurnedRaw: number = 0;
        let feedTokenAlreadyBurnedRaw: number = 0;

        // Single-pipeline hot-path batching (1 RTT instead of 7 concurrent Redis commands)
        // preserving exact fail-closed 503 behavior on lock/pace errors and per-lock flags.
        const pipe =
          typeof (redisConnection as any).pipeline === "function"
            ? (redisConnection as any).pipeline()
            : null;
        if (
          pipe &&
          typeof pipe.set === "function" &&
          typeof pipe.get === "function" &&
          typeof pipe.hget === "function" &&
          typeof pipe.exec === "function"
        ) {
          pipe.set(lockKey, "1", "EX", 3, "NX");
          pipe.set(globalPaceKey, "1", "PX", 250, "NX");
          pipe.get(`ad:detail:${adId}`);
          pipe.hget(`user:freq_lifetime:${emailKey}`, adId);
          pipe.get(`user:cooldown:${emailKey}`);
          const checkTokenExists = Boolean(tokenBurnKey && typeof pipe.exists === "function");
          const checkFeedTokenExists = Boolean(feedTokenKey && typeof pipe.exists === "function");
          if (checkTokenExists) pipe.exists(tokenBurnKey);
          if (checkFeedTokenExists) pipe.exists(feedTokenKey);

          const pipeRes = await runStrictRedisSeen(() => pipe.exec());
          if (!Array.isArray(pipeRes) || pipeRes.length < 5) {
            throw new Error("Incomplete Redis seen hot-path pipeline response");
          }
          const getEntry = (idx: number) => {
            const entry = pipeRes[idx];
            return {
              err: Array.isArray(entry) ? entry[0] : (entry as any)?.error,
              val: Array.isArray(entry) ? entry[1] : (entry as any)?.result,
            };
          };
          const lockEntry = getEntry(0);
          const paceEntry = getEntry(1);
          // Record acquired locks BEFORE throwing on sibling errors so finally releases cleanly.
          if (!lockEntry.err && lockEntry.val) {
            lockAcquired = String(lockEntry.val);
            redisSeenLockAcquired = true;
          }
          if (!paceEntry.err && paceEntry.val) {
            paceAcquired = String(paceEntry.val);
            redisPaceLockAcquired = true;
          }
          if (lockEntry.err) throw lockEntry.err;
          if (paceEntry.err) throw paceEntry.err;

          const detailEntry = getEntry(2);
          cached = !detailEntry.err && detailEntry.val != null ? String(detailEntry.val) : null;
          const lifetimeEntry = getEntry(3);
          existingLifetimeStr =
            !lifetimeEntry.err && lifetimeEntry.val != null ? String(lifetimeEntry.val) : null;
          const cooldownEntry = getEntry(4);
          activeCooldownRaw =
            !cooldownEntry.err && cooldownEntry.val != null ? String(cooldownEntry.val) : null;
          let nextIdx = 5;
          if (checkTokenExists) {
            const progEntry = getEntry(nextIdx++);
            progressAlreadyBurnedRaw = !progEntry.err ? Number(progEntry.val || 0) : 0;
          }
          if (checkFeedTokenExists) {
            const ftEntry = getEntry(nextIdx++);
            feedTokenAlreadyBurnedRaw = !ftEntry.err ? Number(ftEntry.val || 0) : 0;
          }
        } else {
          [
            lockAcquired,
            paceAcquired,
            cached,
            existingLifetimeStr,
            activeCooldownRaw,
            progressAlreadyBurnedRaw,
            feedTokenAlreadyBurnedRaw,
          ] = await Promise.all([
            redisConnection.set(lockKey, "1", "EX", 3, "NX").then((res) => {
              if (res) redisSeenLockAcquired = true;
              return res;
            }),
            redisConnection.set(globalPaceKey, "1", "PX", 250, "NX").then((res) => {
              if (res) redisPaceLockAcquired = true;
              return res;
            }),
            redisConnection.get(`ad:detail:${adId}`).catch(() => null),
            redisConnection.hget(`user:freq_lifetime:${emailKey}`, adId).catch(() => null),
            redisConnection.get(`user:cooldown:${emailKey}`).catch(() => null),
            tokenBurnKey && typeof (redisConnection as any).exists === "function"
              ? (redisConnection as any).exists(tokenBurnKey).catch(() => 0)
              : Promise.resolve(0),
            feedTokenKey && typeof (redisConnection as any).exists === "function"
              ? (redisConnection as any).exists(feedTokenKey).catch(() => 0)
              : Promise.resolve(0),
          ]);
        }
        existingLifetimeCached = existingLifetimeStr;
        if (existingLifetimeCached !== null && existingLifetimeCached !== undefined) {
          if (String(existingLifetimeCached).trim() !== "") {
            const parsedViews = Number(existingLifetimeCached);
            if (Number.isFinite(parsedViews) && parsedViews >= 0) {
              currentLifetimeViews = Math.floor(parsedViews);
              hasValidCachedLifetime = true;
            } else {
              hadCorruptCachedLifetime = true;
            }
          } else {
            hadCorruptCachedLifetime = true;
          }
        }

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
          return NextResponse.json({
            success: true,
            duplicate: true,
            ...(isRedisPaceOnly ? { paceLimited: true } : {}),
            clicksCount: fallbackClicks,
            isMonetized: fallbackClicks !== undefined ? fallbackClicks >= 500 : undefined,
          });
        }

        if (token && Number(feedTokenAlreadyBurnedRaw || 0) > 0) {
          return NextResponse.json({ success: true, duplicate: true });
        }

        if (token && Number(progressAlreadyBurnedRaw || 0) > 0) {
          const seenTokHashEarly = earlySeenTokHash;
          let fromMutualRaw: unknown = 0;
          let paidClaimedRaw: unknown = 0;
          const existsPipe =
            typeof (redisConnection as any).pipeline === "function"
              ? (redisConnection as any).pipeline()
              : null;
          if (existsPipe && typeof existsPipe.exists === "function" && typeof existsPipe.exec === "function") {
            existsPipe.exists(`used:feed_progress_mutual:${seenTokHashEarly}`);
            existsPipe.exists(`used:feed_progress_paid:${seenTokHashEarly}`);
            const existsRes = await existsPipe.exec().catch(() => null);
            if (Array.isArray(existsRes) && existsRes.length >= 2) {
              fromMutualRaw = Array.isArray(existsRes[0]) && !existsRes[0][0] ? existsRes[0][1] : 0;
              paidClaimedRaw = Array.isArray(existsRes[1]) && !existsRes[1][0] ? existsRes[1][1] : 0;
            }
          } else {
            [fromMutualRaw, paidClaimedRaw] = await Promise.all([
              typeof (redisConnection as any).exists === "function"
                ? (redisConnection as any).exists(`used:feed_progress_mutual:${seenTokHashEarly}`).catch(() => 0)
                : Promise.resolve(0),
              typeof (redisConnection as any).exists === "function"
                ? (redisConnection as any).exists(`used:feed_progress_paid:${seenTokHashEarly}`).catch(() => 0)
                : Promise.resolve(0),
            ]);
          }
          if (Number(fromMutualRaw || 0) > 0 && Number(paidClaimedRaw || 0) === 0) {
            // Mutual+ credited monetization_clicks (+1) earlier without reserving ad:budget_rem
            // or recording the paid impression; let /api/seen record the impression once and skip
            // recordUserClickProgress so monetization_clicks stays at +1.
            skipProgressBecauseMutualAlreadyCredited = true;
          } else {
            return NextResponse.json({ success: true, duplicate: true });
          }
        }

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
      } catch (redisLockErr) {
        console.error("[api/seen] Redis dedup/pace lock error; trying DB fallback:", redisLockErr);
        await releaseSeenDedupLocks();
        const fbRes = await tryDbSeenPrecheckFallback();
        if (fbRes) return fbRes;
      }
    }

    l1SeenLocks.set(l1SeenKey, now + 2500);
    l1PaceLocks.set(emailKey, now + 250);
    l1LocksSet = true;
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

    // Resolve ad metadata BEFORE evaluating frequency cap when cache misses
    if (!checkedFromCache) {
      try {
        const primaryAdRes = await supabaseAdmin
          .from("addsactive")
          .select(
            "user_id, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, mutual_impression_count, user_frequency_cap, user_email, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, retarget_spec, is_ad_credit_campaign, unmonetized_only"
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

    // Ad-credit campaigns are strictly unmonetized-only, zero cash payout, sharded +1 monetization_clicks
    const isAdCreditSeen =
      adMetaForCap?.is_ad_credit_campaign === true ||
      adMetaForCap?.unmonetized_only === true;
    if (isAdCreditSeen) {
      const seenCreditTokHash = token
        ? crypto.createHash("sha256").update(String(token)).digest("hex")
        : "";
      const seenCreditProgKey = seenCreditTokHash ? `used:feed_progress:${seenCreditTokHash}` : "";
      let burnedCreditProg = false;
      let burnedCreditProgInDb = false;
      let burnedCreditProgOwner = "1";
      if (seenCreditProgKey) {
        let burnStatus: "ok" | "duplicate" | "unavailable" = "unavailable";
        if (isRedisReady()) {
          const fresh = await redisConnection
            .set(seenCreditProgKey, "1", "EX", 7500, "NX")
            .catch(() => "ERROR");
          if (fresh === "ERROR") {
            burnStatus = "unavailable";
          } else if (!fresh) {
            burnStatus = "duplicate";
          } else {
            burnStatus = "ok";
            burnedCreditProg = true;
          }
        }
        if (burnStatus === "unavailable") {
          burnedCreditProgOwner = crypto.randomUUID();
          const { dbAcquireReplayGuard } = await import("@/lib/security/replayGuardDb");
          const dbRes = await dbAcquireReplayGuard({
            setNx: [{ key: seenCreditProgKey, value: burnedCreditProgOwner, ttlSeconds: 7500 }],
          });
          if (dbRes.ok) {
            burnStatus = "ok";
            burnedCreditProg = true;
            burnedCreditProgInDb = true;
          } else if (!dbRes.unavailable) {
            burnStatus = "duplicate";
          }
        }
        if (burnStatus === "duplicate") {
          return NextResponse.json({ success: true, duplicate: true });
        }
        if (burnStatus === "unavailable" && process.env.NODE_ENV === "production" && !process.env.VITEST) {
          return NextResponse.json(
            { error: "Replay protection service temporarily unavailable.", code: "REPLAY_GUARD_UNAVAILABLE" },
            { status: 503 }
          );
        }
      }

      const releaseCreditProgBurn = async () => {
        if (!burnedCreditProg || !seenCreditProgKey) return;
        burnedCreditProg = false;
        if (burnedCreditProgInDb) {
          const { dbReleaseReplayGuard } = await import("@/lib/security/replayGuardDb");
          await dbReleaseReplayGuard([seenCreditProgKey], burnedCreditProgOwner).catch(() => {});
        } else if (isRedisReady()) {
          await redisConnection.del(seenCreditProgKey).catch(() => {});
        }
      };

      let cRes: any = null;
      let cErr: any = null;
      try {
        const rpcRes = await (supabaseAdmin as any).rpc(
          "record_unmonetized_credit_ad_view_atomic",
          {
            p_ad_id: adId,
            p_viewer_email: emailKey,
            p_use_shards: true,
          }
        );
        cRes = rpcRes?.data;
        cErr = rpcRes?.error;
        if (
          cErr &&
          (String(cErr.code || "") === "PGRST202" ||
            String(cErr.code || "") === "42883" ||
            String(cErr.message || "").toLowerCase().includes("p_use_shards"))
        ) {
          const retry = await (supabaseAdmin as any).rpc(
            "record_unmonetized_credit_ad_view_atomic",
            {
              p_ad_id: adId,
              p_viewer_email: emailKey,
            }
          );
          cRes = retry?.data;
          cErr = retry?.error;
        }
      } catch (creditThrown) {
        await releaseCreditProgBurn();
        throw creditThrown;
      }
      if (cErr || !cRes || cRes.success === false) {
        await releaseCreditProgBurn();
        const code = String(cRes?.code || "CREDIT_VIEW_ERROR");
        if (code === "FREQUENCY_CAP_REACHED") {
          return NextResponse.json({ success: true, duplicate: true, frequencyCapped: true });
        }
        const status =
          code === "CREDIT_VIEW_RETRY"
            ? 503
            : code === "AD_CREDIT_UNMONETIZED_ONLY" || code === "ACCOUNT_DEACTIVATED"
            ? 403
            : code === "AD_NOT_FOUND"
            ? 404
            : code === "CAMPAIGN_EXPIRED" || code === "CAMPAIGN_COMPLETED"
            ? 400
            : 500;
        return NextResponse.json(
          { success: false, code, error: String(cRes?.error || "Unable to record ad-credit view.") },
          { status, headers: { "Cache-Control": "no-store, max-age=0" } }
        );
      }
      seenWriteCommitted = true;
      if (cRes.campaignCompleted) {
        await evictExhaustedAdCaches(adId).catch(() => {});
      }
      return NextResponse.json(
        {
          success: true,
          queued: false,
          isAdCreditCampaign: true,
          clicksCount: Number(cRes.liveClicks || 0),
          isMonetized: Boolean(cRes.monetizationUnlocked),
          impressionCount: Number(cRes.impressionCount || 0),
          seen: Number(cRes.impressionCount || 0),
          monetizationUnlocked: Boolean(cRes.monetizationUnlocked),
        },
        { headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }

    // Enforce per-user frequency cap BEFORE incrementing monetization_clicks or ad impressions.
    // On any per-ad cache miss (including LRU eviction while user:freq_seeded may still exist),
    // perform an exact O(1) (ad_id, user_email) lookup — NEVER trust user:freq_seeded=1 and
    // NEVER truncate older history with an unordered LIMIT 1000 scan.
    if (!hasValidCachedLifetime) {
      try {
        const userId = await resolveUserIdByEmail(emailKey);
        let impQuery = supabaseAdmin
          .from("ad_impressions")
          .select("view_count")
          .eq("ad_id", adId);
        impQuery = userId
          ? impQuery.eq("user_id", userId)
          : impQuery.eq("user_email", emailKey);
        const { data: impRow, error: impErr } = await impQuery.maybeSingle();

        if (!impErr) {
          const dbLifetimeViews = impRow
            ? Math.max(0, Math.floor(Number(impRow.view_count || 0)))
            : 0;
          let pendingBufferedViews = 0;
          if (isRedisReady() && typeof (redisConnection as any).hget === "function") {
            const field = `${adId}|${emailKey}`;
            const targetKeys = getBufferRoutedAndLegacyKeys(REDIS_KEY_USER_AD_IMPRESSIONS, field);
            const pendingRaws = await Promise.all(
              targetKeys.map((k) => redisConnection.hget(k, field).catch(() => null))
            );
            for (const pendingRaw of pendingRaws) {
              const parsedPending = Number(pendingRaw);
              if (Number.isFinite(parsedPending) && parsedPending > 0) {
                pendingBufferedViews += Math.floor(parsedPending);
              }
            }
          }
          currentLifetimeViews = dbLifetimeViews + pendingBufferedViews;
          if (isRedisReady()) {
            const freqKey = `user:freq_lifetime:${emailKey}`;
            const valStr = String(currentLifetimeViews);
            // Use HSET when overwriting a corrupt/invalid cached string (HSETNX cannot self-heal it),
            // and HSETNX on genuine cache miss so concurrent HINCRBY increments are never clobbered.
            const useOverwriteHset = hadCorruptCachedLifetime;
            if (typeof (redisConnection as any).pipeline === "function") {
              const pipe = (redisConnection as any).pipeline();
              if (!useOverwriteHset && typeof pipe?.hsetnx === "function") {
                pipe.hsetnx(freqKey, adId, valStr);
              } else if (typeof pipe?.hset === "function") {
                pipe.hset(freqKey, adId, valStr);
              }
              if (typeof pipe?.expire === "function") {
                pipe.expire(freqKey, 86400 * 60);
              }
              if (typeof pipe?.exec === "function") {
                void Promise.resolve(pipe.exec()).catch(() => {});
              }
            } else {
              const writeOp =
                !useOverwriteHset && typeof (redisConnection as any).hsetnx === "function"
                  ? (redisConnection as any).hsetnx(freqKey, adId, valStr)
                  : typeof (redisConnection as any).hset === "function"
                  ? (redisConnection as any).hset(freqKey, adId, valStr)
                  : Promise.resolve();
              const expireOp =
                typeof (redisConnection as any).expire === "function"
                  ? (redisConnection as any).expire(freqKey, 86400 * 60)
                  : Promise.resolve();
              Promise.allSettled([
                Promise.resolve(writeOp).catch(() => {}),
                Promise.resolve(expireOp).catch(() => {}),
              ]).catch(() => {});
            }
          }
        }
      } catch {}
    }

    // Each mutual target is counted at most once in the separate mutual impression counter
    // so mutual_impression_count accurately reflects unique active mutual reach (0..50).
    let effectiveUserCap = isMutualView ? 1 : userCap;
    let effectiveMaxCap = isMutualView ? 1 : maxPossibleCap;
    let savedSeenCapBoosted = false;
    if (!isMutualView && adMetaForCap?.retarget_spec) {
      const normalizedSpec = normalizeSavedAudienceSpec(adMetaForCap.retarget_spec, {
        preserveStoredAdvertiserId: true,
      });
      const retargetAdvId = extractRetargetAdvertiserId(adMetaForCap);
      const cleanAdOwnerEmail = adOwnerEmail ? adOwnerEmail.toLowerCase().trim() : "";
      const adOwnerUserId =
        typeof adMetaForCap.user_id === "string" && UUID_RE.test(adMetaForCap.user_id.trim())
          ? adMetaForCap.user_id.trim().toLowerCase()
          : cleanAdOwnerEmail
          ? await resolveUserIdByEmail(cleanAdOwnerEmail).catch(() => null)
          : null;
      const ownerMatchesRetarget = Boolean(retargetAdvId && adOwnerUserId && adOwnerUserId === retargetAdvId);
      const viewerIdForSaved = ownerMatchesRetarget
        ? await resolveUserIdByEmail(emailKey).catch(() => null)
        : null;
      const validViewerId =
        viewerIdForSaved && retargetAdvId && viewerIdForSaved !== retargetAdvId
          ? viewerIdForSaved
          : null;
      const [savedMatches, savedEnrolledMap] = await Promise.all([
        retargetAdvId && validViewerId
          ? matchViewerSavedAudiences(validViewerId, [retargetAdvId], supabaseAdmin)
          : Promise.resolve(new Map()),
        ownerMatchesRetarget && normalizedSpec?.mode === "custom" && currentLifetimeViews === 0
          ? loadSavedAudienceEnrolledCounts([adId], supabaseAdmin)
          : Promise.resolve({} as Record<string, number>),
      ]);
      const savedDecision = evaluateSavedAudienceDelivery({
        rawSpec: adMetaForCap.retarget_spec,
        viewerMatch: retargetAdvId ? savedMatches.get(retargetAdvId) ?? null : null,
        alreadyEnrolledViews: currentLifetimeViews,
        savedEnrolledCount: Math.max(0, Number(savedEnrolledMap[adId] || 0)),
        broadeningStage: computeCampaignBroadeningPlan(adMetaForCap as any, now).broadeningStage,
        nowMs: now,
        adCreatedAt: adMetaForCap.created_at ?? null,
      });
      if (!isAdminEmail(emailKey) && !savedDecision.eligible) {
        return NextResponse.json(
          {
            success: false,
            code: "RETARGET_ONLY",
            error: "This campaign is restricted to saved audience matches.",
          },
          { status: 403 }
        );
      }
      if (savedDecision.effectiveCapOverride !== null) {
        const nextCap = Math.min(
          MAX_SAVED_FREQUENCY_CAP,
          Math.max(effectiveUserCap, savedDecision.effectiveCapOverride)
        );
        if (nextCap > effectiveUserCap) {
          savedSeenCapBoosted = true;
        }
        effectiveUserCap = nextCap;
        effectiveMaxCap = Math.max(effectiveMaxCap, nextCap);
      }
    }

    if (!isAdminEmail(emailKey) && currentLifetimeViews >= effectiveUserCap) {
      if (isRedisReady()) {
        const capPipe =
          typeof (redisConnection as any).pipeline === "function"
            ? (redisConnection as any).pipeline()
            : null;
        if (
          capPipe &&
          typeof capPipe.hset === "function" &&
          typeof capPipe.exec === "function"
        ) {
          capPipe.hset(`user:freq_lifetime:${emailKey}`, adId, String(currentLifetimeViews));
          if (isMutualView || (!isPlatformPost && currentLifetimeViews >= effectiveMaxCap)) {
            if (typeof capPipe.sadd === "function") capPipe.sadd(`seen:ads:${emailKey}`, adId);
            if (typeof capPipe.expire === "function") capPipe.expire(`seen:ads:${emailKey}`, 86400 * 60);
          }
          await capPipe.exec().catch(() => {});
        } else {
          const ops: Promise<any>[] = [
            redisConnection.hset(`user:freq_lifetime:${emailKey}`, adId, String(currentLifetimeViews)).catch(() => {}),
          ];
          if (isMutualView || (!isPlatformPost && currentLifetimeViews >= effectiveMaxCap)) {
            ops.push(
              redisConnection.sadd(`seen:ads:${emailKey}`, adId).catch(() => {}),
              redisConnection.expire(`seen:ads:${emailKey}`, 86400 * 60).catch(() => {})
            );
          }
          await Promise.all(ops);
        }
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
      const safeDaysSeen = Math.max(
        1,
        Math.min(365, Math.floor(Number(adMetaForCap?.campaign_days || 1) || 1))
      );
      const baseSeenMultiplier = resolveDailyRetargetMultiplier(adMetaForCap);
      const seenRetargetMultiplier = savedSeenCapBoosted
        ? Math.max(baseSeenMultiplier, Math.ceil(effectiveUserCap / safeDaysSeen))
        : baseSeenMultiplier;
      const seenQuota = await consumeEightHourWindowQuota({
        adId,
        userEmail: emailKey,
        channel: "seen",
        dailyRetargetMultiplier: seenRetargetMultiplier,
        supabaseAdmin,
      });
      if (seenQuota.unavailable) {
        return NextResponse.json(
          {
            error: "Seen quota verification temporarily unavailable. Please try again shortly.",
            code: "QUOTA_GUARD_UNAVAILABLE",
          },
          { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
        );
      }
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

    // Extract client device type and geo headers for ClickHouse & advertiser geo distribution
    const deviceType = resolveClickHouseDeviceType(request);
    const geoCountry = resolveClickHouseCountry(request);
    const viewerGeo = extractViewerGeoFromHeaders(request);

    const newLifetimeViews = currentLifetimeViews + 1;
    const markSeenAds =
      isMutualView || (!isPlatformPost && newLifetimeViews >= effectiveMaxCap);

    // Check campaign budget exhaustion BEFORE burning used:feed_progress, recording impressions,
    // or incrementing monetization_clicks. Mutual target views and platform posts MUST NEVER
    // touch or be blocked by paid ad:budget_rem!
    let budgetReservedInRedis = false;
    let reserveSlotFn: typeof impressionBuffer.reserveAdBudgetSlot | undefined;
    let releaseSlotFn: typeof impressionBuffer.releaseAdBudgetSlot | undefined;
    try {
      reserveSlotFn =
        typeof impressionBuffer.reserveAdBudgetSlot === "function"
          ? impressionBuffer.reserveAdBudgetSlot
          : undefined;
      releaseSlotFn =
        typeof impressionBuffer.releaseAdBudgetSlot === "function"
          ? impressionBuffer.releaseAdBudgetSlot
          : undefined;
    } catch {}

    if (!isPlatformPost && !isMutualView) {
      let isExhausted = false;
      let shouldCheckDbCap = true;

      if (reserveSlotFn && isRedisReady()) {
        const budgetCheck = await reserveSlotFn(adId);
        isExhausted = Boolean(budgetCheck?.exhausted);
        budgetReservedInRedis = Boolean(budgetCheck?.reserved);
        shouldCheckDbCap = Boolean(budgetCheck?.fallbackToDbCounter);
      } else if (isRedisReady() && typeof (redisConnection as any).eval === "function") {
        const evalRes = (await (redisConnection as any)
          .eval(RESERVE_BUDGET_IF_INIT_LUA, 1, `ad:budget_rem:${adId}`)
          .catch(() => null)) as [number, number] | null;
        if (Array.isArray(evalRes)) {
          const status = Number(evalRes[0]);
          if (status === 0) {
            isExhausted = true;
            shouldCheckDbCap = false;
          } else if (status === 1) {
            budgetReservedInRedis = true;
            shouldCheckDbCap = false;
          }
        }
      }

      if (shouldCheckDbCap && dbImpressionsTarget > 0 && dbImpressionCount >= dbImpressionsTarget) {
        isExhausted = true;
      }

      if (isExhausted) {
        await evictExhaustedAdCaches(adId).catch(() => {});
        return NextResponse.json(
          {
            success: false,
            code: "CAMPAIGN_COMPLETED",
            exhausted: true,
            error: "This campaign has already reached its purchased impression limit.",
          },
          { status: 400, headers: { "Cache-Control": "no-store, max-age=0" } }
        );
      }
    }

    // Burn used:feed_progress ONLY after all eligibility & budget checks pass so rejected /
    // exhausted / owner / frequency-capped / 8h-capped requests never falsely tell /api/earn
    // that progress was already counted!
    const seenTokenHash = token
      ? crypto.createHash("sha256").update(String(token)).digest("hex")
      : "";
    const progressBurnKey =
      seenTokenHash && (isRedisReady() || isStrictProdSeen)
        ? `used:feed_progress:${seenTokenHash}`
        : "";
    let burnedProgressKeyThisReq = false;
    let burnedProgressInDb = false;
    let burnedPaidAfterMutualThisReq = false;
    let burnedPaidInDb = false;
    const burnedProgressOwner = crypto.randomUUID();
    const tryDbBurnSeenKey = async (key: string): Promise<"ok" | "duplicate" | "unavailable"> => {
      const dbRes = await dbAcquireReplayGuard({
        setNx: [{ key, value: burnedProgressOwner, ttlSeconds: 7500 }],
      });
      if (dbRes.ok) return "ok";
      return dbRes.unavailable ? "unavailable" : "duplicate";
    };
    if (progressBurnKey && skipProgressBecauseMutualAlreadyCredited) {
      paidAfterMutualClaimKey = `used:feed_progress_paid:${seenTokenHash}`;
      let paidStatus: "ok" | "duplicate" | "unavailable" = "unavailable";
      if (isRedisReady()) {
        const paidFresh = await runStrictRedisSeen(() =>
          redisConnection.set(paidAfterMutualClaimKey, "1", "EX", 7500, "NX")
        ).catch(() => "ERROR");
        if (paidFresh === "ERROR") {
          paidStatus = "unavailable";
        } else if (!paidFresh) {
          paidStatus = isRedisReady() ? "duplicate" : "unavailable";
        } else {
          paidStatus = "ok";
        }
      }
      if (paidStatus === "unavailable" && isStrictProdSeen) {
        paidStatus = await tryDbBurnSeenKey(paidAfterMutualClaimKey);
        if (paidStatus === "ok") burnedPaidInDb = true;
      }
      if (paidStatus === "unavailable") {
        if (budgetReservedInRedis && typeof releaseSlotFn === "function") {
          await releaseSlotFn(adId).catch(() => {});
        }
        if (isStrictProdSeen) {
          return NextResponse.json(
            {
              error: "Replay protection service temporarily unavailable. Please retry shortly.",
              code: "REPLAY_GUARD_UNAVAILABLE",
            },
            { status: 503 }
          );
        }
      } else if (paidStatus === "duplicate") {
        if (budgetReservedInRedis && typeof releaseSlotFn === "function") {
          await releaseSlotFn(adId).catch(() => {});
        }
        return NextResponse.json({ success: true, duplicate: true });
      } else {
        burnedPaidAfterMutualThisReq = true;
      }
    } else if (progressBurnKey) {
      // EX 7500 matches POST /api/monetize & POST /api/earn 2h token lifetime + 5m clock skew
      let progStatus: "ok" | "duplicate" | "unavailable" = "unavailable";
      if (isRedisReady()) {
        const tokenFresh = await runStrictRedisSeen(() =>
          redisConnection.set(progressBurnKey, "1", "EX", 7500, "NX")
        ).catch(() => "ERROR");
        if (tokenFresh === "ERROR") {
          progStatus = "unavailable";
        } else if (!tokenFresh) {
          progStatus = isRedisReady() ? "duplicate" : "unavailable";
        } else {
          progStatus = "ok";
        }
      }
      if (progStatus === "unavailable" && isStrictProdSeen) {
        progStatus = await tryDbBurnSeenKey(progressBurnKey);
        if (progStatus === "ok") burnedProgressInDb = true;
      }
      if (progStatus === "unavailable") {
        if (budgetReservedInRedis && typeof releaseSlotFn === "function") {
          await releaseSlotFn(adId).catch(() => {});
        }
        if (isStrictProdSeen) {
          return NextResponse.json(
            {
              error: "Replay protection service temporarily unavailable. Please retry shortly.",
              code: "REPLAY_GUARD_UNAVAILABLE",
            },
            { status: 503 }
          );
        }
      } else if (progStatus === "duplicate") {
        if (budgetReservedInRedis && typeof releaseSlotFn === "function") {
          await releaseSlotFn(adId).catch(() => {});
        }
        return NextResponse.json({ success: true, duplicate: true });
      } else {
        burnedProgressKeyThisReq = true;
      }
    }

    // Record impression FIRST and gate `recordUserClickProgress`, ClickHouse streaming, telemetry,
    // webhooks, and HTTP 200 strictly behind `recordCoalescedAdSeen` succeeding.
    let impressionCount: number | undefined;
    let mutualImpressionCount: number | undefined;

    try {
      const updatedCount = await recordCoalescedAdSeen(adId, emailKey, {
        userCap: effectiveUserCap,
        isPlatformPost,
        isMutualView,
        adOwnerEmail,
        dbImpressionsTarget,
        dbImpressionCount,
        dbMutualImpressionCount,
        dbMutualTargetCount,
        markSeenAds,
        viewerGeo,
      });
      seenWriteCommitted = true;
      if (typeof updatedCount === "number") {
        if (isMutualView) {
          mutualImpressionCount = updatedCount;
          impressionCount = dbImpressionCount;
        } else {
          impressionCount = updatedCount;
        }
      }
    } catch (seenErr) {
      console.error("[api/seen] recordCoalescedAdSeen failed; rolling back budget, burn key & locks:", {
        adId,
        email: emailKey,
        error: seenErr,
      });
      if (budgetReservedInRedis && typeof releaseSlotFn === "function") {
        await releaseSlotFn(adId).catch(() => {});
      }
      if (burnedPaidAfterMutualThisReq && paidAfterMutualClaimKey) {
        if (burnedPaidInDb) {
          await dbReleaseReplayGuard([paidAfterMutualClaimKey], burnedProgressOwner);
        } else if (isRedisReady()) {
          await redisConnection.del(paidAfterMutualClaimKey).catch(() => {});
        }
      } else if (burnedProgressKeyThisReq && progressBurnKey) {
        if (burnedProgressInDb) {
          await dbReleaseReplayGuard([progressBurnKey], burnedProgressOwner);
        } else if (isRedisReady()) {
          await redisConnection.del(progressBurnKey).catch(() => {});
        }
      }
      return NextResponse.json(
        {
          error: "Failed to record ad view. Please retry shortly.",
          code: "SEEN_RECORD_UNAVAILABLE",
        },
        { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }

    const viewEventId = seenTokenHash
      ? `${isMutualView ? "mutual_view" : "view"}_${adId}_${seenTokenHash.slice(0, 32)}`
      : undefined;
    streamImpressionsToClickHouse([
      {
        ...(viewEventId ? { event_id: viewEventId } : {}),
        ad_id: adId,
        user_email: emailKey,
        cost_per_impression: isMutualView ? 0 : adCpi,
        interaction_type: isMutualView ? "mutual_view" : "view",
        device_type: deviceType,
        country: geoCountry,
      },
    ]).catch(() => {});

    const progressResult = skipProgressBecauseMutualAlreadyCredited
      ? await (async () => {
          let cachedClicksRaw: string | null = null;
          let cachedMonetizedRaw: string | null = null;
          if (isRedisReady()) {
            const getPipe =
              typeof (redisConnection as any).pipeline === "function"
                ? (redisConnection as any).pipeline()
                : null;
            if (getPipe && typeof getPipe.get === "function" && typeof getPipe.exec === "function") {
              getPipe.get(`user:live_clicks:v2:${emailKey}`);
              getPipe.get(`monetize:status:v2:${emailKey}`);
              const getRes = await getPipe.exec().catch(() => null);
              if (Array.isArray(getRes) && getRes.length >= 2) {
                cachedClicksRaw = Array.isArray(getRes[0]) && !getRes[0][0] && getRes[0][1] != null ? String(getRes[0][1]) : null;
                cachedMonetizedRaw = Array.isArray(getRes[1]) && !getRes[1][0] && getRes[1][1] != null ? String(getRes[1][1]) : null;
              }
            } else {
              [cachedClicksRaw, cachedMonetizedRaw] = await Promise.all([
                redisConnection.get(`user:live_clicks:v2:${emailKey}`).catch(() => null),
                redisConnection.get(`monetize:status:v2:${emailKey}`).catch(() => null),
              ]);
            }
          }
          const clicksCount = Number(cachedClicksRaw) || 0;
          let isMonetized = clicksCount >= 500;
          if (!isMonetized && cachedMonetizedRaw) {
            try {
              const parsed = JSON.parse(cachedMonetizedRaw);
              isMonetized = Boolean(parsed?.isMonetized ?? parsed?.monetized);
            } catch {
              isMonetized = cachedMonetizedRaw === "true";
            }
          }
          if (!isMonetized && clicksCount === 0) {
            const { data: uRow } = await supabaseAdmin
              .from("users")
              .select("monetized, monetization_clicks, has_cancelled_monetization")
              .eq("email", emailKey)
              .maybeSingle();
            if (uRow) {
              const cancelled = Boolean((uRow as any).has_cancelled_monetization);
              const rawM = String((uRow as any).monetized ?? "").trim().toLowerCase();
              const dbClicks = Number((uRow as any).monetization_clicks || 0);
              isMonetized = !cancelled && (rawM === "true" || rawM === "1" || rawM === "yes" || rawM === "t" || dbClicks >= 500);
            }
          }
          return {
            clicksCount,
            isMonetized,
            atwTier: undefined,
            attentionWorthScore: undefined,
            isExempt: isAdminEmail(emailKey),
            milestoneNotified: false,
            monetizationUnlocked: false,
            atwUpgraded: false,
          };
        })()
      : await recordUserClickProgress({
          email: emailKey,
          count: 1,
          nowIso,
          mode: "buffered",
        });

    const isViewerMonetized = Boolean(progressResult.isMonetized || progressResult.isExempt);
    if (!isPlatformPost && (!adOwnerEmail || adOwnerEmail.toLowerCase().trim() !== emailKey)) {
      const platformRetainedDelta = !isMutualView && !isViewerMonetized && adCpi > 0 ? adCpi : 0;
      bufferAdImpressionTelemetry(adId, emailKey, 20, 0, 1, platformRetainedDelta).catch(() => {});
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
    } finally {
      // Release only locks acquired by this request and only when no impression write committed.
      // Never clear replay/burn keys or anti-bot pace locks after a committed write.
      if (!seenWriteCommitted) {
        await releaseSeenDedupLocks();
      }
    }
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/seen:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}

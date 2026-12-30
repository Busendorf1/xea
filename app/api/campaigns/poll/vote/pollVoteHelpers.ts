import crypto from "crypto";
import { NextRequest } from "next/server";
import redisConnection, * as redisModule from "@/lib/redis";
import { isRedisReady } from "@/lib/redis";
import {
  dbAcquireReplayGuard,
  dbCheckReplayGuardKeys,
  dbReleaseReplayGuard,
} from "@/lib/security/replayGuardDb";

function runStrictRedisPoll<T>(fn: () => Promise<T>): Promise<T> {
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
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import { streamImpressionsToClickHouse } from "@/lib/clickhouse";
import { resolveClickHouseCountry, resolveClickHouseDeviceType } from "@/lib/utils/deviceType";
import { extractViewerGeoFromHeaders } from "@/lib/ads/geoDistribution";
import { scheduleAdGeoDelta } from "@/lib/ads/adGeoBuffer";
import { invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import * as impressionBuffer from "@/lib/impressionBuffer";
import { dispatchImpressionWebhook } from "@/lib/webhookDispatcher";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import {
  computeCampaignBroadeningPlan,
  getEarnTokenCandidateSecrets,
  parseImpressionTokenScope,
  verifyScopedImpressionToken,
} from "@/lib/targetingEngine";
import { env } from "@/lib/env";
import { l1AdDetailsCache, l1SharedCampaignsPool } from "@/lib/feed/feedCaches";
import {
  computePollPercentages,
  getUserPollVoteOption,
  normalizePollVoteCountsArray,
} from "@/lib/feed/pollVoteCache";
import { recordUserClickProgress } from "@/lib/monetization/recordUserClickProgress";
import { bufferAdCtaClick } from "@/lib/admin/marketTelemetryBuffer";
import { getMutualTargetCount, isEmailInMutualTargets } from "@/lib/ads/mutualTargets";

const l1PollProgressBurn = new Map<string, number>();

export function syncPollCountsIntoFeedCaches(
  adId: string,
  counts: number[],
  totalVotes: number,
  clicksPoll: number
): void {
  const detail = l1AdDetailsCache.get(adId);
  if (detail && detail.ad) {
    l1AdDetailsCache.set(adId, {
      expiresAt: detail.expiresAt,
      ad: {
        ...detail.ad,
        poll_vote_counts: counts,
        poll_total_votes: totalVotes,
        clicks_poll: clicksPoll,
      } as any,
    });
  }
  for (const [poolKey, entry] of l1SharedCampaignsPool.entries()) {
    let touched = false;
    const nextAds = entry.ads.map((a: any) => {
      if (String(a?.id) === adId) {
        touched = true;
        return {
          ...a,
          poll_vote_counts: counts,
          poll_total_votes: totalVotes,
          clicks_poll: clicksPoll,
        };
      }
      return a;
    });
    if (touched) {
      l1SharedCampaignsPool.set(poolKey, { ads: nextAds, expiresAt: entry.expiresAt });
    }
  }
  if (isRedisReady()) {
    // Patch ad:detail:<adId> in-place instead of DEL so poolLoader country ZSET cache stays 100% warm
    const detailKey = `ad:detail:${adId}`;
    void (async () => {
      try {
        const raw = await redisConnection.get(detailKey);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object") return;
        const patched = {
          ...parsed,
          poll_vote_counts: counts,
          poll_total_votes: totalVotes,
          clicks_poll: clicksPoll,
        };
        const ttl =
          typeof (redisConnection as any).ttl === "function"
            ? await (redisConnection as any).ttl(detailKey).catch(() => 300)
            : 300;
        const safeTtl = Number.isFinite(ttl) && ttl > 10 ? ttl : 300;
        await redisConnection.set(detailKey, JSON.stringify(patched), "EX", safeTtl);
      } catch {}
    })();
  }
}

export type PollSignedTokenCheckResult =
  | { ok: true; scope: "feed" | "bookmark" | "shared" }
  | { ok: false; status: number; error: string; code?: string; intercepted?: boolean };

export function verifyPollSignedTokenDetailed(params: {
  token: unknown;
  servedAt: unknown;
  adId: string;
  email: string;
  emailLower: string;
  now: number;
}): PollSignedTokenCheckResult {
  const { token, servedAt, adId, email, emailLower, now } = params;
  if (!token || servedAt === undefined || servedAt === null || String(servedAt).trim() === "") {
    return {
      ok: false,
      status: 403,
      error: "Verification token and timestamp are required.",
      code: "FRAUD_INTERCEPTED",
      intercepted: true,
    };
  }
  const candidateKeys = getEarnTokenCandidateSecrets();
  if (candidateKeys.length === 0) {
    return {
      ok: false,
      status: 500,
      error: "Server configuration error",
    };
  }
  const rawEmail = email.trim();
  const parsedServedAt = Number.parseInt(String(servedAt), 10);
  if (
    !Number.isFinite(parsedServedAt) ||
    parsedServedAt > now + 60_000 ||
    now - parsedServedAt > 1_800_000
  ) {
    return {
      ok: false,
      status: 403,
      error: "Feed token expired. Please refresh feed.",
    };
  }
  const verified = verifyScopedImpressionToken({
    adId,
    emails: [emailLower, rawEmail],
    servedAt: String(servedAt),
    token: String(token),
    candidateKeys,
  });
  if (!verified.valid) {
    return {
      ok: false,
      status: 403,
      error: "Cryptographic token verification failed.",
      code: "FRAUD_INTERCEPTED",
      intercepted: true,
    };
  }
  return { ok: true, scope: verified.scope };
}

export function verifyPollSignedToken(params: {
  token: unknown;
  servedAt: unknown;
  adId: string;
  email: string;
  emailLower: string;
  now: number;
}): boolean {
  return verifyPollSignedTokenDetailed(params).ok;
}

async function persistPollCountFallbackToDb(params: {
  adId: string;
  optionIndex: number;
  counts: number[];
  totalVotes: number;
  nextClicksPoll: number;
  isRecentlyCompleted: boolean;
}): Promise<void> {
  const { adId, optionIndex, counts, totalVotes, nextClicksPoll, isRecentlyCompleted } = params;
  try {
    const rpcOut = await supabaseAdmin.rpc("increment_ad_poll_votes_batch", {
      p_ad_ids: [adId],
      p_option_indices: [optionIndex],
      p_deltas: [1],
    });
    if (!rpcOut?.error) {
      return;
    }
  } catch {
    // Fall through to direct table updates when batch RPC is unavailable
  }

  const tables = isRecentlyCompleted ? ["completed_ads", "adds"] : ["addsactive", "adds"];
  await Promise.allSettled(
    tables.map((t) =>
      supabaseAdmin
        .from(t)
        .update({
          poll_vote_counts: counts,
          poll_total_votes: totalVotes,
          clicks_poll: nextClicksPoll,
        })
        .eq("id", adId)
    )
  );
}

export interface PollVotePersistenceResult {
  alreadyVoted: boolean;
  resolvedOptionIndex: number;
  counts: number[];
  totalVotes: number;
  percentages: number[];
  nextClicksPoll: number;
}

export async function executePollVotePersistence(params: {
  adId: string;
  emailLower: string;
  optionIndex: number;
  pollOptionsLength: number;
  initialCounts: number[];
  initialTotalVotes: number;
  initialClicksPoll: number;
  isRecentlyCompleted: boolean;
}): Promise<PollVotePersistenceResult> {
  const {
    adId,
    emailLower,
    optionIndex,
    pollOptionsLength,
    initialCounts,
    initialTotalVotes,
    initialClicksPoll,
    isRecentlyCompleted,
  } = params;

  let alreadyVoted = false;
  let resolvedOptionIndex = optionIndex;
  let counts = initialCounts;
  let totalVotes = initialTotalVotes;
  let percentages = computePollPercentages(counts, totalVotes);
  let nextClicksPoll = initialClicksPoll;

  const canBufferPollInRedis =
    isRedisReady() && typeof (impressionBuffer as any).bufferAdPollVote === "function";
  let bufferedWithSkipFlag = false;

  let rpcOut = canBufferPollInRedis
    ? await supabaseAdmin.rpc("vote_ad_poll_atomic", {
        p_ad_id: adId,
        p_user_email: emailLower,
        p_option_index: optionIndex,
        p_skip_ad_counter: true,
      })
    : await supabaseAdmin.rpc("vote_ad_poll_atomic", {
        p_ad_id: adId,
        p_user_email: emailLower,
        p_option_index: optionIndex,
      });

  if (canBufferPollInRedis && !rpcOut.error && rpcOut.data?.success) {
    bufferedWithSkipFlag = true;
  } else if (
    canBufferPollInRedis &&
    rpcOut.error &&
    /function|parameter|p_skip_ad_counter|42883|PGRST202/i.test(String(rpcOut.error.message || rpcOut.error.code || ""))
  ) {
    rpcOut = await supabaseAdmin.rpc("vote_ad_poll_atomic", {
      p_ad_id: adId,
      p_user_email: emailLower,
      p_option_index: optionIndex,
    });
  }

  const { data: rpcRes, error: rpcErr } = rpcOut;

  if (!rpcErr && rpcRes && rpcRes.success) {
    alreadyVoted = Boolean(rpcRes.already_voted);
    resolvedOptionIndex =
      typeof rpcRes.option_index === "number" ? Number(rpcRes.option_index) : optionIndex;
    const hasRpcCounts = Array.isArray(rpcRes.counts) && rpcRes.counts.length > 0;
    const hasRpcTotal =
      rpcRes.total_votes !== undefined &&
      rpcRes.total_votes !== null &&
      Number.isFinite(Number(rpcRes.total_votes));
    counts = normalizePollVoteCountsArray(rpcRes.counts, pollOptionsLength);
    totalVotes = Math.max(
      counts.reduce((s, n) => s + n, 0),
      Number(rpcRes.total_votes ?? 0)
    );
    // Only synthesize +1 locally when the RPC response omitted counts/total_votes entirely
    // (never double-increment over SQL's authoritative JSONB when L1 initialCounts was stale).
    if (!alreadyVoted && bufferedWithSkipFlag && !hasRpcCounts && !hasRpcTotal) {
      counts = [...counts];
      counts[resolvedOptionIndex] = (counts[resolvedOptionIndex] || 0) + 1;
      totalVotes = counts.reduce((s, n) => s + n, 0);
    }
    percentages =
      !alreadyVoted && bufferedWithSkipFlag && !hasRpcCounts && !hasRpcTotal
        ? computePollPercentages(counts, totalVotes)
        : Array.isArray(rpcRes.percentages)
        ? rpcRes.percentages.map((p: unknown) => Math.max(0, Math.round(Number(p) || 0)))
        : computePollPercentages(counts, totalVotes);
    nextClicksPoll = alreadyVoted ? nextClicksPoll : nextClicksPoll + 1;

    if (!alreadyVoted && bufferedWithSkipFlag) {
      let bufferedOk = false;
      try {
        bufferedOk = Boolean(
          await (impressionBuffer as any).bufferAdPollVote(adId, resolvedOptionIndex, 1)
        );
      } catch {
        bufferedOk = false;
      }
      if (!bufferedOk) {
        await persistPollCountFallbackToDb({
          adId,
          optionIndex: resolvedOptionIndex,
          counts,
          totalVotes,
          nextClicksPoll,
          isRecentlyCompleted,
        });
      }
    }
  } else {
    // JS Fallback when migration is not yet applied
    const existingVote = await getUserPollVoteOption(supabaseAdmin, adId, emailLower);
    if (existingVote !== null) {
      alreadyVoted = true;
      resolvedOptionIndex = existingVote;
    } else {
      let insertedInDb = false;
      try {
        const { error: insErr } = await supabaseAdmin.from("ad_poll_votes").insert({
          ad_id: adId,
          user_email: emailLower,
          option_index: optionIndex,
        });
        if (!insErr) {
          insertedInDb = true;
        } else if (String((insErr as any).code || "") === "23505") {
          alreadyVoted = true;
          const reread = await getUserPollVoteOption(supabaseAdmin, adId, emailLower);
          if (reread !== null) resolvedOptionIndex = reread;
        }
      } catch {}

      if (!alreadyVoted && !insertedInDb && isRedisReady()) {
        const nx = await redisConnection
          .set(`poll:voted:${adId}:${emailLower}`, String(optionIndex), "EX", 86400 * 30, "NX")
          .catch(() => null);
        if (!nx) {
          alreadyVoted = true;
          const reread = await getUserPollVoteOption(supabaseAdmin, adId, emailLower);
          if (reread !== null) resolvedOptionIndex = reread;
        }
      }

      if (!alreadyVoted) {
        counts = [...counts];
        counts[optionIndex] = (counts[optionIndex] || 0) + 1;
        totalVotes = counts.reduce((s, n) => s + n, 0);
        percentages = computePollPercentages(counts, totalVotes);
        nextClicksPoll = nextClicksPoll + 1;

        let bufferedInRedis = false;
        if (canBufferPollInRedis) {
          try {
            bufferedInRedis = Boolean(
              await (impressionBuffer as any).bufferAdPollVote(adId, optionIndex, 1)
            );
          } catch {
            bufferedInRedis = false;
          }
        }

        if (!bufferedInRedis) {
          await persistPollCountFallbackToDb({
            adId,
            optionIndex,
            counts,
            totalVotes,
            nextClicksPoll,
            isRecentlyCompleted,
          });
        }
      }
    }
    percentages = computePollPercentages(counts, totalVotes);
  }

  return {
    alreadyVoted,
    resolvedOptionIndex,
    counts,
    totalVotes,
    percentages,
    nextClicksPoll,
  };
}

export interface PollProgressOutcome {
  clicksCount: number | undefined;
  isMonetized: boolean | undefined;
  atwTier: string | undefined;
  impressionCount: number | undefined;
  milestoneNotified: boolean;
  monetizationUnlocked: boolean;
  atwUpgraded: boolean;
  progressUnavailable?: boolean;
}

export async function processNewPollVoteSideEffects(params: {
  request: NextRequest;
  body: Record<string, any>;
  adId: string;
  emailLower: string;
  adOwnerEmail: string | null;
  targetAd: Record<string, any>;
  token: unknown;
  validSignedToken: boolean;
  isRecentlyCompleted: boolean;
  now: number;
}): Promise<PollProgressOutcome> {
  const {
    request,
    body,
    adId,
    emailLower,
    adOwnerEmail,
    targetAd,
    token,
    validSignedToken,
    isRecentlyCompleted,
    now,
  } = params;

  let clicksCount: number | undefined;
  let isMonetized: boolean | undefined;
  let impressionCount: number | undefined;
  let resolvedAtwTier: string | null | undefined;
  let resolvedAtwScore: number | null | undefined;
  let resolvedIsExempt = false;
  let milestoneNotified = false;
  let monetizationUnlocked = false;
  let atwUpgraded = false;
  let progressUnavailable = false;

  if (adOwnerEmail) {
    invalidateCachedUserCampaigns(adOwnerEmail).catch(() => {});
  }

  // Credit monetization click & seen progression at most ONCE per ad view when signed feed token is provided
  // (Skipped in Bookmarks view; normal feed poll votes run without the 8h rule).
  // Rec #15: Reserve paid ad:budget_rem slot BEFORE burning used:feed_progress so subsequent Earn+
  // (seeing progressAlreadyCounted=true) never leaves ad:budget_rem undecremented, and exhausted ads
  // still save the poll vote without burning used:feed_progress or counting an extra impression.
  const isBookmarkSource =
    parseImpressionTokenScope(token) === "bookmark" ||
    String(body?.source || "").toLowerCase().trim() === "bookmark" ||
    Boolean(body?.isBookmarkView);
  const isPollPlatformPost = Boolean(
    targetAd.is_admin_post ||
      (targetAd.cost_per_impression !== undefined &&
        targetAd.cost_per_impression !== null &&
        Number(targetAd.cost_per_impression) <= 0) ||
      !targetAd.impressions ||
      Number(targetAd.impressions) <= 0
  );
  const isPollMutualView = isEmailInMutualTargets(targetAd.mutual_targets, emailLower);
  const isPollCreditAd =
    targetAd.is_ad_credit_campaign === true || targetAd.unmonetized_only === true;
  const pollPlan = computeCampaignBroadeningPlan(targetAd as any, now);
  const pollEffectiveUserCap = isPollMutualView
    ? 1
    : Math.max(1, Number(pollPlan.effectiveUserCap || targetAd.user_frequency_cap || 1));
  const pollMaxPossibleCap = isPollMutualView
    ? 1
    : Math.max(pollEffectiveUserCap, Number(pollPlan.maxPossibleUserCap || pollEffectiveUserCap));
  const pollDbImpressionsTarget = Number(targetAd.impressions || 0);
  const pollDbImpressionCount = Number(targetAd.impression_count || 0);
  let pollCurrentViews = 0;
  let canCreditProgress = false;
  let budgetReservedForPoll = false;
  let progressBurnKey = "";
  let progressNonViewKey = "";
  let pollProgressOwner = "";
  let pollProgressInDb = false;
  let pollTokenHash = "";
  let reservePollSlotFn: typeof impressionBuffer.reserveAdBudgetSlot | undefined;
  let releasePollSlotFn: typeof impressionBuffer.releaseAdBudgetSlot | undefined;
  try {
    reservePollSlotFn =
      typeof impressionBuffer.reserveAdBudgetSlot === "function"
        ? impressionBuffer.reserveAdBudgetSlot
        : undefined;
    releasePollSlotFn =
      typeof impressionBuffer.releaseAdBudgetSlot === "function"
        ? impressionBuffer.releaseAdBudgetSlot
        : undefined;
  } catch {}

  if (!isBookmarkSource && validSignedToken && token && !isRecentlyCompleted) {
    const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");
    pollTokenHash = tokenHash;
    progressBurnKey = `used:feed_progress:${tokenHash}`;
    progressNonViewKey = `used:feed_progress_nonview:${tokenHash}`;
    const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;
    const l1BurnExp = l1PollProgressBurn.get(progressBurnKey);
    if (!l1BurnExp || l1BurnExp <= now) {
      let alreadyBurnedInRedis = false;
      let cachedViewsMissing = true;
      let hadCorruptCachedViews = false;
      if (isRedisReady()) {
        if (typeof (redisConnection as any).exists === "function") {
          try {
            alreadyBurnedInRedis =
              Number(await runStrictRedisPoll(() => (redisConnection as any).exists(progressBurnKey))) > 0;
          } catch {
            alreadyBurnedInRedis = false;
          }
        }
        if (typeof (redisConnection as any).hget === "function") {
          const cachedViewsRaw = await (redisConnection as any)
            .hget(`user:freq_lifetime:${emailLower}`, adId)
            .catch(() => null);
          if (cachedViewsRaw !== null && cachedViewsRaw !== undefined) {
            if (String(cachedViewsRaw).trim() !== "") {
              const parsedViews = Number(cachedViewsRaw);
              if (Number.isFinite(parsedViews) && parsedViews >= 0) {
                cachedViewsMissing = false;
                pollCurrentViews = Math.floor(parsedViews);
              } else {
                hadCorruptCachedViews = true;
              }
            } else {
              hadCorruptCachedViews = true;
            }
          }
        } else {
          cachedViewsMissing = false;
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
            console.warn("[pollVoteHelpers] ad_impressions lifetime freq lookup failed (skipping paid credit):", {
              adId,
              email: emailLower,
              error: impErr,
            });
          } else {
            pollCurrentViews = impRow
              ? Math.max(0, Math.floor(Number(impRow.view_count || 0)))
              : 0;
            if (isRedisReady()) {
              const freqKey = `user:freq_lifetime:${emailLower}`;
              const valStr = String(pollCurrentViews);
              if (typeof (redisConnection as any).pipeline === "function") {
                const pipe = (redisConnection as any).pipeline();
                if (!hadCorruptCachedViews && typeof pipe?.hsetnx === "function") {
                  pipe.hsetnx(freqKey, adId, valStr);
                } else if (typeof pipe?.hset === "function") {
                  pipe.hset(freqKey, adId, valStr);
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
                    ? (redisConnection as any).hsetnx(freqKey, adId, valStr)
                    : typeof (redisConnection as any).hset === "function"
                    ? (redisConnection as any).hset(freqKey, adId, valStr)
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
          console.warn("[pollVoteHelpers] ad_impressions lifetime freq exception (skipping paid credit):", {
            adId,
            email: emailLower,
            error: freqErr,
          });
        }
      }

      const pollWithinCap = !lifetimeFreqCheckFailed && pollCurrentViews < pollEffectiveUserCap;
      let pollBudgetExhausted = false;
      if (
        !alreadyBurnedInRedis &&
        pollWithinCap &&
        !isPollCreditAd &&
        !isPollPlatformPost &&
        !isPollMutualView &&
        isRedisReady() &&
        reservePollSlotFn
      ) {
        const bRes = await reservePollSlotFn(adId);
        const dbExhausted = Boolean(
          bRes?.fallbackToDbCounter &&
            pollDbImpressionsTarget > 0 &&
            pollDbImpressionCount >= pollDbImpressionsTarget
        );
        if (bRes?.exhausted || dbExhausted) {
          pollBudgetExhausted = true;
        } else if (bRes?.reserved) {
          budgetReservedForPoll = true;
        }
      }
      if (!alreadyBurnedInRedis && !isRedisReady() && isStrictProd) {
        const dbCheck = await dbCheckReplayGuardKeys([progressBurnKey]);
        if (!dbCheck.ok) {
          progressUnavailable = true;
        } else if (progressBurnKey in dbCheck.present) {
          alreadyBurnedInRedis = true;
        }
      }
      if (!alreadyBurnedInRedis && !progressUnavailable && pollWithinCap && !pollBudgetExhausted) {
        const tryDbPollBurn = async () => {
          pollProgressOwner = crypto.randomUUID();
          const dbBurn = await dbAcquireReplayGuard({
            setNx: [
              { key: progressBurnKey, value: pollProgressOwner, ttlSeconds: 7500 },
              ...(!isPollCreditAd && !isPollPlatformPost && !isPollMutualView
                ? [
                    {
                      key: progressNonViewKey,
                      value: pollProgressOwner,
                      ttlSeconds: 7500,
                      optional: true,
                      ifNewKey: progressBurnKey,
                    },
                  ]
                : []),
            ],
          });
          if (dbBurn.ok) {
            pollProgressInDb = true;
            canCreditProgress = true;
            l1PollProgressBurn.set(progressBurnKey, now + 7_500_000);
            if (l1PollProgressBurn.size > 5000) {
              for (const [k, exp] of l1PollProgressBurn) {
                if (exp <= now) l1PollProgressBurn.delete(k);
              }
            }
          } else if (dbBurn.unavailable) {
            if (budgetReservedForPoll && releasePollSlotFn) {
              await releasePollSlotFn(adId).catch(() => {});
              budgetReservedForPoll = false;
            }
            canCreditProgress = false;
            progressUnavailable = true;
          } else {
            if (budgetReservedForPoll && releasePollSlotFn) {
              await releasePollSlotFn(adId).catch(() => {});
              budgetReservedForPoll = false;
            }
            canCreditProgress = false;
          }
        };

        if (isRedisReady()) {
          let burned: string | null = null;
          let burnFailed = false;
          try {
            burned = (await runStrictRedisPoll(() =>
              redisConnection.set(progressBurnKey, "1", "EX", 7500, "NX")
            )) as string | null;
          } catch (burnErr) {
            burnFailed = true;
            console.error("[pollVoteHelpers] Redis progressBurnKey SET NX error; trying DB fallback:", burnErr);
          }
          if (burnFailed || (!burned && !isRedisReady())) {
            await tryDbPollBurn();
          } else if (!burned) {
            if (budgetReservedForPoll && releasePollSlotFn) {
              await releasePollSlotFn(adId).catch(() => {});
              budgetReservedForPoll = false;
            }
            canCreditProgress = false;
          } else {
            canCreditProgress = true;
            l1PollProgressBurn.set(progressBurnKey, now + 7_500_000);
            if (l1PollProgressBurn.size > 5000) {
              for (const [k, exp] of l1PollProgressBurn) {
                if (exp <= now) l1PollProgressBurn.delete(k);
              }
            }
            const isPollCreditAdForNonView =
              targetAd.is_ad_credit_campaign === true || targetAd.unmonetized_only === true;
            if (!isPollCreditAdForNonView && !isPollPlatformPost && !isPollMutualView) {
              await redisConnection.set(progressNonViewKey, "1", "EX", 7500, "NX").catch(() => {});
            }
          }
        } else if (isStrictProd) {
          await tryDbPollBurn();
        } else {
          l1PollProgressBurn.set(progressBurnKey, now + 7_500_000);
          if (l1PollProgressBurn.size > 5000) {
            for (const [k, exp] of l1PollProgressBurn) {
              if (exp <= now) l1PollProgressBurn.delete(k);
            }
          }
          canCreditProgress = true;
        }
      }
    }
  }

  const viewerGeo = extractViewerGeoFromHeaders(request);

  if (canCreditProgress) {
    if (isPollCreditAd) {
      const rollbackPollCreditBurn = async () => {
        if (progressBurnKey) l1PollProgressBurn.delete(progressBurnKey);
        if (pollProgressInDb && progressBurnKey && pollProgressOwner) {
          await dbReleaseReplayGuard(
            [
              progressBurnKey,
              ...(progressNonViewKey && !isPollCreditAd && !isPollPlatformPost && !isPollMutualView
                ? [progressNonViewKey]
                : []),
            ],
            pollProgressOwner
          );
          return;
        }
        if (progressBurnKey && isRedisReady() && typeof (redisConnection as any).del === "function") {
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
          if (cRes.campaignCompleted) {
            const { evictExhaustedAdCaches } = await import("@/lib/earn/claimPostProcess");
            await evictExhaustedAdCaches(adId).catch(() => {});
          }
        } else {
          await rollbackPollCreditBurn();
        }
      } catch {
        await rollbackPollCreditBurn();
      }
    } else {
    const nowIso = new Date(now).toISOString();
    const pollMarkSeenAds = Boolean(
      isPollMutualView || (!isPollPlatformPost && pollCurrentViews + 1 >= pollMaxPossibleCap)
    );
    let seenRecordedOk = false;
    try {
      const updatedImp = await impressionBuffer.recordCoalescedAdSeen(adId, emailLower, {
        userCap: pollEffectiveUserCap,
        isPlatformPost: isPollPlatformPost,
        isMutualView: isPollMutualView,
        adOwnerEmail,
        dbImpressionsTarget: pollDbImpressionsTarget,
        dbImpressionCount: pollDbImpressionCount,
        dbMutualImpressionCount: Number(targetAd.mutual_impression_count || 0),
        dbMutualTargetCount: getMutualTargetCount(targetAd),
        markSeenAds: pollMarkSeenAds,
        viewerGeo,
      });
      if (typeof updatedImp === "number") {
        impressionCount = isPollMutualView ? pollDbImpressionCount : updatedImp;
      }
      seenRecordedOk = true;
    } catch {
      if (progressBurnKey) {
        l1PollProgressBurn.delete(progressBurnKey);
      }
      if (budgetReservedForPoll && releasePollSlotFn) {
        await releasePollSlotFn(adId).catch(() => {});
      }
      if (pollProgressInDb && progressBurnKey && pollProgressOwner) {
        await dbReleaseReplayGuard(
          [
            progressBurnKey,
            ...(progressNonViewKey && !isPollCreditAd && !isPollPlatformPost && !isPollMutualView
              ? [progressNonViewKey]
              : []),
          ],
          pollProgressOwner
        );
      } else if (progressBurnKey && isRedisReady() && typeof (redisConnection as any).del === "function") {
        await Promise.allSettled([
          redisConnection.del(progressBurnKey).catch(() => {}),
          ...(progressNonViewKey && !isPollCreditAd && !isPollPlatformPost && !isPollMutualView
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
    }
  }

  const deviceType = resolveClickHouseDeviceType(request);
  const geoCountry = resolveClickHouseCountry(request);

  let geoClickCommitted = false;
  const ctaClickTask = Promise.resolve(
    bufferAdCtaClick(adId, emailLower, "poll", {
      viewerGeo,
      onGeoCommitted: () => {
        geoClickCommitted = true;
      },
    })
  ).catch(() => {});
  if (isRedisReady()) {
    await ctaClickTask;
  }
  if (!geoClickCommitted) {
    scheduleAdGeoDelta(adId, viewerGeo, "click");
  }

  const pollEventId = pollTokenHash
    ? `poll_${adId}_${pollTokenHash.slice(0, 32)}`
    : `poll_${adId}_${crypto.createHash("sha256").update(emailLower).digest("hex")}`;
  streamImpressionsToClickHouse([
    {
      event_id: pollEventId,
      ad_id: adId,
      user_email: emailLower,
      cost_per_impression: 0,
      interaction_type: "poll",
      device_type: deviceType,
      country: geoCountry,
    },
  ]).catch(() => {});

  const tierDetails = computeAtwTierDetails(
    clicksCount || 0,
    resolvedAtwTier,
    resolvedIsExempt,
    resolvedAtwScore
  );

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

  return {
    clicksCount,
    isMonetized: clicksCount !== undefined ? Boolean(isMonetized || resolvedIsExempt) : undefined,
    atwTier: clicksCount !== undefined ? tierDetails.tierCode : undefined,
    impressionCount,
    milestoneNotified,
    monetizationUnlocked,
    atwUpgraded,
    ...(progressUnavailable ? { progressUnavailable: true } : {}),
  };
}

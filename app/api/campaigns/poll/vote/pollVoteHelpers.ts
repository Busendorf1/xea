import crypto from "crypto";
import { NextRequest } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { streamImpressionsToClickHouse } from "@/lib/clickhouse";
import { invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import * as impressionBuffer from "@/lib/impressionBuffer";
import { dispatchImpressionWebhook } from "@/lib/webhookDispatcher";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import {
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

export function verifyPollSignedToken(params: {
  token: unknown;
  servedAt: unknown;
  adId: string;
  email: string;
  emailLower: string;
  now: number;
}): boolean {
  const { token, servedAt, adId, email, emailLower, now } = params;
  if (!token || servedAt === undefined || servedAt === null) return false;
  const candidateKeys = getEarnTokenCandidateSecrets();
  const rawEmail = email.trim();
  const parsedServedAt = Number.parseInt(String(servedAt), 10);
  if (
    candidateKeys.length > 0 &&
    Number.isFinite(parsedServedAt) &&
    parsedServedAt <= now + 60_000 &&
    now - parsedServedAt <= 1_800_000 &&
    verifyScopedImpressionToken({
      adId,
      emails: [emailLower, rawEmail],
      servedAt: String(servedAt),
      token: String(token),
      candidateKeys,
    }).valid
  ) {
    return true;
  }
  return false;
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
    /function|parameter|p_skip_ad_counter|42883/i.test(String(rpcOut.error.message || rpcOut.error.code || ""))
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
    const prevTotal = totalVotes;
    counts = normalizePollVoteCountsArray(rpcRes.counts, pollOptionsLength);
    totalVotes = Math.max(
      counts.reduce((s, n) => s + n, 0),
      Number(rpcRes.total_votes ?? 0)
    );
    if (!alreadyVoted && bufferedWithSkipFlag && totalVotes <= prevTotal) {
      counts = [...counts];
      counts[resolvedOptionIndex] = (counts[resolvedOptionIndex] || 0) + 1;
      totalVotes = counts.reduce((s, n) => s + n, 0);
    }
    percentages =
      !alreadyVoted && bufferedWithSkipFlag && totalVotes > Number(rpcRes.total_votes ?? 0)
        ? computePollPercentages(counts, totalVotes)
        : Array.isArray(rpcRes.percentages)
        ? rpcRes.percentages.map((p: unknown) => Math.max(0, Math.round(Number(p) || 0)))
        : computePollPercentages(counts, totalVotes);
    nextClicksPoll = alreadyVoted ? nextClicksPoll : nextClicksPoll + 1;

    if (!alreadyVoted && bufferedWithSkipFlag) {
      await (impressionBuffer as any)
        .bufferAdPollVote(adId, resolvedOptionIndex, 1)
        .catch(() => false);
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
          bufferedInRedis = await (impressionBuffer as any)
            .bufferAdPollVote(adId, optionIndex, 1)
            .catch(() => false);
        }

        if (!bufferedInRedis) {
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

  if (adOwnerEmail) {
    invalidateCachedUserCampaigns(adOwnerEmail).catch(() => {});
  }

  // Credit monetization click & seen progression at most ONCE per ad view when signed feed token is provided
  // (Skipped in Bookmarks view; normal feed poll votes run without the 8h rule)
  const isBookmarkSource =
    parseImpressionTokenScope(token) === "bookmark" ||
    String(body?.source || "").toLowerCase().trim() === "bookmark" ||
    Boolean(body?.isBookmarkView);
  let canCreditProgress = false;
  if (!isBookmarkSource && validSignedToken && token && !isRecentlyCompleted) {
    const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex");
    const progressBurnKey = `used:feed_progress:${tokenHash}`;
    const l1BurnExp = l1PollProgressBurn.get(progressBurnKey);
    if (!l1BurnExp || l1BurnExp <= now) {
      l1PollProgressBurn.set(progressBurnKey, now + 1_800_000);
      if (l1PollProgressBurn.size > 5000) {
        for (const [k, exp] of l1PollProgressBurn) {
          if (exp <= now) l1PollProgressBurn.delete(k);
        }
      }
      if (isRedisReady()) {
        const burned = await redisConnection
          .set(progressBurnKey, "1", "EX", 1800, "NX")
          .catch(() => null);
        canCreditProgress = Boolean(burned);
      } else {
        const { data: impRow } = await supabaseAdmin
          .from("ad_impressions")
          .select("view_count")
          .eq("ad_id", adId)
          .eq("user_email", emailLower)
          .maybeSingle();
        canCreditProgress =
          Number(impRow?.view_count || 0) < Math.max(1, Number(targetAd.user_frequency_cap || 1));
      }
    }
  }

  if (canCreditProgress) {
    const nowIso = new Date(now).toISOString();
    await Promise.all([
      (async () => {
        try {
          const updatedImp = await impressionBuffer.recordCoalescedAdSeen(adId, emailLower, {
            userCap: Math.max(1, Number(targetAd.user_frequency_cap || 1)),
            isPlatformPost: Boolean(targetAd.is_admin_post),
            adOwnerEmail,
            dbImpressionsTarget: Number(targetAd.impressions || 0),
            dbImpressionCount: Number(targetAd.impression_count || 0),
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
    ]);
  }

  const ua = request.headers.get("user-agent") || "";
  const deviceType = /Mobile|Android|iP(hone|od|ad)/i.test(ua) ? "mobile" : "desktop";
  const geoCountry =
    request.headers.get("x-vercel-ip-country") ||
    request.headers.get("cf-ipcountry") ||
    "Global";

  bufferAdCtaClick(adId, emailLower, "poll").catch(() => {});

  streamImpressionsToClickHouse([
    {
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
  };
}

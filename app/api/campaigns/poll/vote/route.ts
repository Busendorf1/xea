import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { streamImpressionsToClickHouse } from "@/lib/clickhouse";
import { invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import * as impressionBuffer from "@/lib/impressionBuffer";
import { dispatchImpressionWebhook } from "@/lib/webhookDispatcher";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { getEarnTokenSecret, verifyHmacSignature } from "@/lib/targetingEngine";
import { env } from "@/lib/env";
import { recordFraudIntercepted } from "@/lib/security/fraudTelemetry";
import { evaluateKinematics } from "@/lib/security/kinematicsEvaluator";
import { l1AdDetailsCache, l1SharedCampaignsPool } from "@/lib/feed/feedCaches";
import {
  computePollPercentages,
  getUserPollVoteL1,
  getUserPollVoteOption,
  normalizePollOptionsArray,
  normalizePollVoteCountsArray,
  persistUserPollVoteCache,
} from "@/lib/feed/pollVoteCache";
import { recordUserClickProgress } from "@/lib/monetization/recordUserClickProgress";

export const dynamic = "force-dynamic";

const l1PollProgressBurn = new Map<string, number>();
const AD_DETAIL_TTL_MS = 120_000;
const AD_DETAIL_TTL_S = 300;

function syncPollCountsIntoFeedCaches(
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
    redisConnection.del(`ad:detail:${adId}`).catch(() => {});
  }
}

export async function POST(request: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();

    const rateLimit = await checkRateLimit(request, {
      limit: 40,
      windowSeconds: 60,
      identifierPrefix: "campaign_poll_vote",
      identifier: emailLower,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const body = await request.json().catch(() => ({}));
    const adId = String(body?.adId || body?.ad_id || "").trim();
    const rawOptionIndex = body?.optionIndex ?? body?.option_index;
    const optionIndex =
      typeof rawOptionIndex === "number"
        ? rawOptionIndex
        : typeof rawOptionIndex === "string" && rawOptionIndex.trim() !== ""
        ? Number(rawOptionIndex)
        : NaN;

    if (!adId || !Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= 5) {
      return NextResponse.json(
        { success: false, error: "Valid adId and optionIndex (0–4) are required." },
        { status: 400 }
      );
    }

    if (
      body?.isTrusted === false ||
      (Array.isArray(body?.telemetry) && body.telemetry.length > 0 && !evaluateKinematics(body.telemetry).isHuman)
    ) {
      await recordFraudIntercepted(adId).catch(() => {});
      return NextResponse.json(
        {
          success: false,
          error: "Automated or fraudulent interaction blocked.",
          code: "FRAUD_INTERCEPTED",
          intercepted: true,
        },
        { status: 403 }
      );
    }

    const now = Date.now();

    // Verify optional cryptographic signed feed token when present
    const token = body?.token ?? body?._token ?? body?.verification_token ?? body?.earnToken;
    const servedAt = body?.servedAt ?? body?._served_at ?? body?.served_at;
    let validSignedToken = false;

    if (token && servedAt !== undefined && servedAt !== null) {
      const secretKey = getEarnTokenSecret();
      const fallbackAuth0Key = env.AUTH0_SECRET || process.env.AUTH0_SECRET || "";
      const candidateKeys = Array.from(new Set([secretKey, fallbackAuth0Key].filter(Boolean)));
      const rawEmail = email.trim();
      const payloads = [`${adId}:${emailLower}:${servedAt}`, `${adId}:${rawEmail}:${servedAt}`];
      const parsedServedAt = Number.parseInt(String(servedAt), 10);
      if (
        candidateKeys.length > 0 &&
        Number.isFinite(parsedServedAt) &&
        parsedServedAt <= now + 60_000 &&
        now - parsedServedAt <= 1_800_000 &&
        verifyHmacSignature(payloads, String(token), candidateKeys)
      ) {
        validSignedToken = true;
      }
    }

    // 1. Check L1/Redis poll vote dedup & ad detail cache BEFORE hitting Postgres
    let cachedExistingVote: number | null = getUserPollVoteL1(adId, emailLower);
    let targetAd: any = null;
    let isRecentlyCompleted = false;

    const l1Entry = l1AdDetailsCache.get(adId);
    if (
      l1Entry &&
      l1Entry.expiresAt > now &&
      l1Entry.ad &&
      (Array.isArray(l1Entry.ad.poll_options) || typeof l1Entry.ad.poll_options === "string")
    ) {
      targetAd = l1Entry.ad;
    }

    if (isRedisReady()) {
      const [redisVoteRaw, redisAdRaw] = await Promise.all([
        cachedExistingVote === null
          ? redisConnection.get(`poll:voted:${adId}:${emailLower}`).catch(() => null)
          : Promise.resolve(null),
        !targetAd
          ? redisConnection.get(`ad:detail:${adId}`).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (cachedExistingVote === null && redisVoteRaw !== null && redisVoteRaw !== undefined) {
        const parsedVote = parseInt(String(redisVoteRaw), 10);
        if (Number.isInteger(parsedVote) && parsedVote >= 0 && parsedVote < 5) {
          cachedExistingVote = parsedVote;
        }
      }

      if (!targetAd && redisAdRaw) {
        try {
          const parsedAd = JSON.parse(redisAdRaw);
          if (
            parsedAd &&
            parsedAd.id &&
            (Array.isArray(parsedAd.poll_options) || typeof parsedAd.poll_options === "string")
          ) {
            targetAd = parsedAd;
            l1AdDetailsCache.set(adId, {
              ad: parsedAd,
              expiresAt: now + AD_DETAIL_TTL_MS,
            });
          }
        } catch {}
      }
    }

    // 2. Postgres fallback on ad cache miss
    if (!targetAd) {
      const { data: activeAdRow } = await supabaseAdmin
        .from("addsactive")
        .select(
          "id, ad_type, user_email, is_paused, completed_at, is_admin_post, impressions, impression_count, user_frequency_cap, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll"
        )
        .eq("id", adId)
        .maybeSingle();

      if (activeAdRow) {
        targetAd = activeAdRow;
        if (!activeAdRow.is_paused && !activeAdRow.completed_at) {
          l1AdDetailsCache.set(adId, {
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
          .select(
            "id, ad_type, user_email, completed_at, impressions, impression_count, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll"
          )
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
      return NextResponse.json({ success: false, error: "Active campaign not found." }, { status: 404 });
    }

    const pollOptions = normalizePollOptionsArray(targetAd.poll_options);
    if (pollOptions.length < 2) {
      return NextResponse.json(
        { success: false, error: "This campaign does not have an active poll." },
        { status: 400 }
      );
    }
    if (optionIndex >= pollOptions.length) {
      return NextResponse.json(
        { success: false, error: "Selected poll option does not exist." },
        { status: 400 }
      );
    }

    const adOwnerEmail = targetAd.user_email ? String(targetAd.user_email).toLowerCase().trim() : null;
    if (adOwnerEmail && adOwnerEmail === emailLower) {
      const baseCounts = normalizePollVoteCountsArray(targetAd.poll_vote_counts, pollOptions.length);
      const baseTotal = Math.max(
        baseCounts.reduce((s, n) => s + n, 0),
        Number(targetAd.poll_total_votes || 0)
      );
      return NextResponse.json(
        {
          success: false,
          isOwner: true,
          error: "Campaign owners cannot vote on their own poll.",
          counts: baseCounts,
          totalVotes: baseTotal,
          percentages: computePollPercentages(baseCounts, baseTotal),
        },
        { status: 400 }
      );
    }

    let alreadyVoted = false;
    let resolvedOptionIndex = optionIndex;
    let counts = normalizePollVoteCountsArray(targetAd.poll_vote_counts, pollOptions.length);
    let totalVotes = Math.max(
      counts.reduce((s, n) => s + n, 0),
      Number(targetAd.poll_total_votes || 0)
    );
    let percentages = computePollPercentages(counts, totalVotes);
    let nextClicksPoll = Math.max(0, Number(targetAd.clicks_poll || 0));

    // Short-circuit immediately on L1/Redis dedup hit without touching Postgres!
    if (cachedExistingVote !== null) {
      alreadyVoted = true;
      resolvedOptionIndex = cachedExistingVote;
      return NextResponse.json(
        {
          success: true,
          alreadyVoted: true,
          optionIndex: resolvedOptionIndex,
          counts,
          totalVotes,
          percentages,
          poll_vote_counts: counts,
          poll_total_votes: totalVotes,
          user_poll_vote: resolvedOptionIndex,
          clicks_poll: nextClicksPoll,
        },
        { headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }

    // 3. Execute lock-free PostgreSQL RPC vote_ad_poll_atomic (buffering ad counter into Redis when ready)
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
      counts = normalizePollVoteCountsArray(rpcRes.counts, pollOptions.length);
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

    await persistUserPollVoteCache(adId, emailLower, resolvedOptionIndex);
    syncPollCountsIntoFeedCaches(adId, counts, totalVotes, nextClicksPoll);

    let clicksCount: number | undefined;
    let isMonetized: boolean | undefined;
    let impressionCount: number | undefined;
    let resolvedAtwTier: string | null | undefined;
    let resolvedAtwScore: number | null | undefined;
    let resolvedIsExempt = false;
    let milestoneNotified = false;
    let monetizationUnlocked = false;
    let atwUpgraded = false;

    if (!alreadyVoted) {
      if (adOwnerEmail) {
        invalidateCachedUserCampaigns(adOwnerEmail).catch(() => {});
      }

      // Credit monetization click & seen progression at most ONCE per ad view when signed feed token is provided
      let canCreditProgress = false;
      if (validSignedToken && token && !isRecentlyCompleted) {
        const tokenHash = crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 32);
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
    }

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

    return NextResponse.json(
      {
        success: true,
        alreadyVoted,
        optionIndex: resolvedOptionIndex,
        counts,
        totalVotes,
        percentages,
        poll_vote_counts: counts,
        poll_total_votes: totalVotes,
        user_poll_vote: resolvedOptionIndex,
        clicks_poll: nextClicksPoll,
        clicksCount,
        isMonetized: clicksCount !== undefined ? Boolean(isMonetized || resolvedIsExempt) : undefined,
        atwTier: clicksCount !== undefined ? tierDetails.tierCode : undefined,
        impressionCount,
        milestoneNotified,
        monetizationUnlocked,
        atwUpgraded,
      },
      {
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/campaigns/poll/vote:", err);
    return NextResponse.json({ success: false, error: "Internal server error" }, { status: 500 });
  }
}

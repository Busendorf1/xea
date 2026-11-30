import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { streamImpressionsToClickHouse } from "@/lib/clickhouse";
import {
  incrementCachedMonetizationClicks,
  invalidateCachedProfile,
  invalidateCachedUserCampaigns,
} from "@/lib/utils/cache";
import { recordCoalescedAdSeen } from "@/lib/impressionBuffer";
import { dispatchImpressionWebhook } from "@/lib/webhookDispatcher";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { checkAndNotifyClickAndAtwMilestones } from "@/lib/notifications/milestoneNotifications";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { getEarnTokenSecret, verifyHmacSignature } from "@/lib/targetingEngine";
import { env } from "@/lib/env";
import { recordFraudIntercepted } from "@/lib/security/fraudTelemetry";
import { evaluateKinematics } from "@/lib/security/kinematicsEvaluator";
import { l1AdDetailsCache, l1SharedCampaignsPool } from "@/lib/feed/feedCaches";
import {
  computePollPercentages,
  getUserPollVoteOption,
  normalizePollOptionsArray,
  normalizePollVoteCountsArray,
  persistUserPollVoteCache,
} from "@/lib/feed/pollVoteCache";

export const dynamic = "force-dynamic";

const l1PollProgressBurn = new Map<string, number>();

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

    // Lookup campaign in addsactive (or recently completed / pending adds)
    let targetAd: any = null;
    let isRecentlyCompleted = false;

    const { data: activeAdRow } = await supabaseAdmin
      .from("addsactive")
      .select(
        "id, ad_type, user_email, is_paused, completed_at, is_admin_post, impressions, impression_count, user_frequency_cap, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll"
      )
      .eq("id", adId)
      .maybeSingle();

    if (activeAdRow) {
      targetAd = activeAdRow;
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

    // Execute atomic PostgreSQL RPC vote_ad_poll_atomic (with JS fallback if migration not yet applied)
    let alreadyVoted = false;
    let resolvedOptionIndex = optionIndex;
    let counts = normalizePollVoteCountsArray(targetAd.poll_vote_counts, pollOptions.length);
    let totalVotes = Math.max(
      counts.reduce((s, n) => s + n, 0),
      Number(targetAd.poll_total_votes || 0)
    );
    let percentages = computePollPercentages(counts, totalVotes);
    let nextClicksPoll = Math.max(0, Number(targetAd.clicks_poll || 0));

    const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc("vote_ad_poll_atomic", {
      p_ad_id: adId,
      p_user_email: emailLower,
      p_option_index: optionIndex,
    });

    if (!rpcErr && rpcRes && rpcRes.success) {
      alreadyVoted = Boolean(rpcRes.already_voted);
      resolvedOptionIndex =
        typeof rpcRes.option_index === "number" ? Number(rpcRes.option_index) : optionIndex;
      counts = normalizePollVoteCountsArray(rpcRes.counts, pollOptions.length);
      totalVotes = Math.max(
        counts.reduce((s, n) => s + n, 0),
        Number(rpcRes.total_votes ?? 0)
      );
      percentages = Array.isArray(rpcRes.percentages)
        ? rpcRes.percentages.map((p: unknown) => Math.max(0, Math.round(Number(p) || 0)))
        : computePollPercentages(counts, totalVotes);
      nextClicksPoll = alreadyVoted ? nextClicksPoll : nextClicksPoll + 1;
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
      percentages = computePollPercentages(counts, totalVotes);
    }

    await persistUserPollVoteCache(adId, emailLower, resolvedOptionIndex);
    syncPollCountsIntoFeedCaches(adId, counts, totalVotes, nextClicksPoll);

    let clicksCount: number | undefined;
    let isMonetized: boolean | undefined;
    let impressionCount: number | undefined;
    let resolvedAtwTier: string | null | undefined;
    let resolvedAtwScore: number | null | undefined;
    let resolvedIsExempt = isExemptFromBarriersAndInactivity(emailLower);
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
              const updatedImp = await recordCoalescedAdSeen(adId, emailLower, {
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
            const { data: prevUserRow } = await supabaseAdmin
              .from("users")
              .select(
                "id, monetization_clicks, monetized, has_cancelled_monetization, atw_tier, attention_worth_score, is_affiliate, is_career"
              )
              .eq("email", emailLower)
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
            const isExempt = isExemptFromBarriersAndInactivity(emailLower, prevUserRow as any);
            resolvedIsExempt = isExempt;

            const [rpcClickRes, liveVal] = await Promise.all([
              supabaseAdmin.rpc("increment_user_click_progress", {
                p_email: emailLower,
                p_count: 1,
              }),
              incrementCachedMonetizationClicks(emailLower, 1).catch(() => 0),
            ]);

            const rpcCount =
              !rpcClickRes.error &&
              rpcClickRes.data &&
              rpcClickRes.data.length > 0 &&
              typeof rpcClickRes.data[0].new_click_count === "number"
                ? Number(rpcClickRes.data[0].new_click_count)
                : null;

            if (rpcCount !== null && rpcCount > 0) {
              clicksCount = Math.max(rpcCount, liveVal || 0);
              isMonetized = hasCancelled
                ? false
                : Boolean(isExempt || rpcClickRes.data[0].is_now_monetized || prevMonetized || clicksCount >= 500);
            } else {
              const nextDbClicks = Math.max(prevClicks + 1, liveVal || 0);
              const nextMon = hasCancelled ? false : Boolean(isExempt || prevMonetized || nextDbClicks >= 500);
              if (prevUserRow?.id) {
                await supabaseAdmin
                  .from("users")
                  .update({
                    monetization_clicks: nextDbClicks,
                    ...(nextMon ? { monetized: "true" } : {}),
                    ...(nextMon && !prevMonetized ? { monetized_at: nowIso } : {}),
                  })
                  .eq("id", prevUserRow.id);
              }
              clicksCount = nextDbClicks;
              isMonetized = nextMon;
            }

            const tierDetails = computeAtwTierDetails(
              clicksCount || 0,
              existingAtwTier,
              isExempt,
              existingAtwScore
            );

            const needsUserSync =
              tierDetails.tierCode !== existingAtwTier ||
              (!hasCancelled && Boolean(isMonetized || isExempt) && !prevMonetized) ||
              (rpcCount !== null && clicksCount !== undefined && clicksCount > rpcCount);

            if (needsUserSync) {
              const syncPayload: Record<string, unknown> = {
                atw_tier: tierDetails.tierCode,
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
                : supabaseAdmin.from("users").update(syncPayload).eq("email", emailLower);
              await Promise.resolve(updateQuery).catch(() => {});
            }

            const milestoneRes = await checkAndNotifyClickAndAtwMilestones({
              email: emailLower,
              prevClicks,
              prevMonetized,
              prevAtwTier: existingAtwTier,
              nextClicks: clicksCount || 0,
              nextMonetized: Boolean(isMonetized),
              nextAtwTier: tierDetails.tierCode,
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
              redisConnection
                .set(`user:live_clicks:v2:${emailLower}`, String(clicksCount), "EX", 86400 * 30)
                .catch(() => {});
              redisConnection.del(`monetize:status:v2:${emailLower}`).catch(() => {});
              redisConnection.del(`monetize:status:${emailLower}`).catch(() => {});
            }
            invalidateCachedProfile(emailLower).catch(() => {});
            resolvedAtwTier = tierDetails.tierCode;
            resolvedAtwScore = existingAtwScore;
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

import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { recordFraudIntercepted } from "@/lib/security/fraudTelemetry";
import {
  consumeAccessibleTriggerGuard,
  parseAccessibleTrigger,
} from "@/lib/security/accessibleTrigger";
import {
  AD_SELECT_FIELDS,
  AD_SELECT_FIELDS_FALLBACK,
  l1AdDetailsCache,
} from "@/lib/feed/feedCaches";
import {
  computePollPercentages,
  getUserPollVoteL1,
  normalizePollOptionsArray,
  normalizePollVoteCountsArray,
  persistUserPollVoteCache,
} from "@/lib/feed/pollVoteCache";
import {
  executePollVotePersistence,
  processNewPollVoteSideEffects,
  syncPollCountsIntoFeedCaches,
  verifyPollSignedTokenDetailed,
} from "./pollVoteHelpers";

export const dynamic = "force-dynamic";

const AD_DETAIL_TTL_MS = 120_000;
const AD_DETAIL_TTL_S = 300;
const RELEASE_IDEM_OWNER_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export async function POST(request: NextRequest) {
  let releaseOuterLocks: () => Promise<void> = async () => {};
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

    const accessibleTrigger = parseAccessibleTrigger(body);
    if (!accessibleTrigger) {
      const { evaluateKinematics } = await import("@/lib/security/kinematicsEvaluator");
      if (
        body?.isTrusted === false ||
        !Array.isArray(body?.telemetry) ||
        body.telemetry.length === 0 ||
        !evaluateKinematics(body.telemetry).isHuman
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
    }

    const now = Date.now();

    // Mandatory cryptographic signed feed token verification + 30m expiry (stops off-feed Earn Poll Gate spoofing)
    const token = body?.token ?? body?._token ?? body?.verification_token ?? body?.earnToken;
    const servedAt = body?.servedAt ?? body?._served_at ?? body?.served_at;
    const tokenCheck = verifyPollSignedTokenDetailed({
      token,
      servedAt,
      adId,
      email,
      emailLower,
      now,
    });
    if (!tokenCheck.ok) {
      if (tokenCheck.intercepted) {
        await recordFraudIntercepted(adId).catch(() => {});
      }
      return NextResponse.json(
        {
          success: false,
          error: tokenCheck.error,
          ...(tokenCheck.code ? { code: tokenCheck.code } : {}),
          ...(tokenCheck.intercepted ? { intercepted: true } : {}),
        },
        { status: tokenCheck.status }
      );
    }
    const validSignedToken = true;

    let releaseAccessibleLock: () => Promise<void> = async () => {};
    if (accessibleTrigger) {
      const accGuard = await consumeAccessibleTriggerGuard({
        emailLower,
        token: String(token),
        channel: "poll",
      });
      if (!accGuard.ok) {
        if (accGuard.intercepted) {
          await recordFraudIntercepted(adId).catch(() => {});
        }
        return NextResponse.json(
          {
            success: false,
            error: accGuard.error || "Interaction blocked.",
            ...(accGuard.code ? { code: accGuard.code } : {}),
            ...(accGuard.intercepted ? { intercepted: true } : {}),
          },
          { status: accGuard.status || 403 }
        );
      }
      releaseAccessibleLock = accGuard.release;
    }

    const rawIdemKey = String(request.headers.get("x-idempotency-key") || body?.idempotencyKey || "").trim();
    const idemRedisKey =
      rawIdemKey.length >= 8 ? `idempotency:poll_vote:${emailLower}:${rawIdemKey}` : "";
    const pollIdemOwner = crypto.randomUUID();
    let acquiredPollIdemLock = false;
    let votePersistenceStarted = false;
    const releasePollIdemLock = async () => {
      if (!acquiredPollIdemLock || !isRedisReady()) return;
      acquiredPollIdemLock = false;
      if (typeof (redisConnection as any).eval === "function") {
        await (redisConnection as any)
          .eval(RELEASE_IDEM_OWNER_LUA, 1, idemRedisKey, pollIdemOwner)
          .catch(() => {});
      } else if (typeof (redisConnection as any).del === "function") {
        await redisConnection.del(idemRedisKey).catch(() => {});
      }
    };
    const releasePollPreCommitLocks = async () => {
      await releaseAccessibleLock().catch(() => {});
      await releasePollIdemLock();
    };
    releaseOuterLocks = () => (votePersistenceStarted ? Promise.resolve() : releasePollPreCommitLocks());
    if (idemRedisKey) {
      const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;
      if (!isRedisReady()) {
        if (isStrictProd) {
          await releaseAccessibleLock().catch(() => {});
          return NextResponse.json(
            {
              success: false,
              code: "IDEMPOTENCY_UNAVAILABLE",
              error: "Vote idempotency guard is temporarily unavailable. Please retry shortly.",
            },
            { status: 503, headers: { "Retry-After": "15" } }
          );
        }
      } else {
        const acquired = await redisConnection
          .set(idemRedisKey, pollIdemOwner, "EX", 300, "NX")
          .catch(() => "OUTAGE");
        if (acquired === "OUTAGE") {
          await releaseAccessibleLock().catch(() => {});
          return NextResponse.json(
            {
              success: false,
              code: "IDEMPOTENCY_UNAVAILABLE",
              error: "Vote idempotency guard is temporarily unavailable. Please retry shortly.",
            },
            { status: 503, headers: { "Retry-After": "15" } }
          );
        }
        if (!acquired) {
          await releaseAccessibleLock().catch(() => {});
          return NextResponse.json(
            { error: "Duplicate vote submission detected." },
            { status: 409 }
          );
        }
        acquiredPollIdemLock = true;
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

    // 2. Postgres fallback on ad cache miss (select FULL AD_SELECT_FIELDS so ad:detail cache is never poisoned without poll/creative fields)
    if (!targetAd) {
      let activeAdRow: Record<string, any> | null = null;
      const { data: fullActiveAd, error: fullActiveErr } = await supabaseAdmin
        .from("addsactive")
        .select(AD_SELECT_FIELDS)
        .eq("id", adId)
        .maybeSingle();

      if (!fullActiveErr && fullActiveAd) {
        activeAdRow = fullActiveAd;
      } else if (fullActiveErr) {
        const { data: fallbackActiveAd } = await supabaseAdmin
          .from("addsactive")
          .select(AD_SELECT_FIELDS_FALLBACK)
          .eq("id", adId)
          .maybeSingle();
        activeAdRow = fallbackActiveAd || null;
      }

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
      await releasePollPreCommitLocks();
      return NextResponse.json({ success: false, error: "Active campaign not found." }, { status: 404 });
    }

    const pollOptions = normalizePollOptionsArray(targetAd.poll_options);
    if (pollOptions.length < 2) {
      await releasePollPreCommitLocks();
      return NextResponse.json(
        { success: false, error: "This campaign does not have an active poll." },
        { status: 400 }
      );
    }
    if (optionIndex >= pollOptions.length) {
      await releasePollPreCommitLocks();
      return NextResponse.json(
        { success: false, error: "Selected poll option does not exist." },
        { status: 400 }
      );
    }

    const adOwnerEmail = targetAd.user_email ? String(targetAd.user_email).toLowerCase().trim() : null;
    if (adOwnerEmail && adOwnerEmail === emailLower) {
      await releasePollPreCommitLocks();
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

    if (targetAd.is_ad_credit_campaign === true || targetAd.unmonetized_only === true) {
      const { data: viewerMonRow } = await supabaseAdmin
        .from("users")
        .select("monetized, monetization_clicks")
        .eq("email", emailLower)
        .maybeSingle();
      const { isViewerMonetizedAccount } = await import("@/lib/ads/adCredits");
      if (viewerMonRow && isViewerMonetizedAccount(viewerMonRow)) {
        await releasePollPreCommitLocks();
        return NextResponse.json(
          {
            success: false,
            code: "AD_CREDIT_UNMONETIZED_ONLY",
            error: "Ad-credit campaigns are shown only to unmonetized users.",
          },
          { status: 403, headers: { "Cache-Control": "no-store, max-age=0" } }
        );
      }
    }

    const initialCounts = normalizePollVoteCountsArray(targetAd.poll_vote_counts, pollOptions.length);
    const initialTotalVotes = Math.max(
      initialCounts.reduce((s, n) => s + n, 0),
      Number(targetAd.poll_total_votes || 0)
    );
    const initialPercentages = computePollPercentages(initialCounts, initialTotalVotes);
    const initialClicksPoll = Math.max(0, Number(targetAd.clicks_poll || 0));

    // Short-circuit immediately on L1/Redis dedup hit without touching Postgres!
    if (cachedExistingVote !== null) {
      await releasePollPreCommitLocks();
      return NextResponse.json(
        {
          success: true,
          alreadyVoted: true,
          optionIndex: cachedExistingVote,
          counts: initialCounts,
          totalVotes: initialTotalVotes,
          percentages: initialPercentages,
          poll_vote_counts: initialCounts,
          poll_total_votes: initialTotalVotes,
          user_poll_vote: cachedExistingVote,
          clicks_poll: initialClicksPoll,
        },
        { headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }

    // 3. Execute lock-free PostgreSQL RPC vote_ad_poll_atomic (with Redis buffering or JS fallback)
    votePersistenceStarted = true;
    const {
      alreadyVoted,
      resolvedOptionIndex,
      counts,
      totalVotes,
      percentages,
      nextClicksPoll,
    } = await executePollVotePersistence({
      adId,
      emailLower,
      optionIndex,
      pollOptionsLength: pollOptions.length,
      initialCounts,
      initialTotalVotes,
      initialClicksPoll,
      isRecentlyCompleted,
    });

    await persistUserPollVoteCache(adId, emailLower, resolvedOptionIndex);
    syncPollCountsIntoFeedCaches(adId, counts, totalVotes, nextClicksPoll);

    const progress = !alreadyVoted
      ? await processNewPollVoteSideEffects({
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
        })
      : {
          clicksCount: undefined,
          isMonetized: undefined,
          atwTier: undefined,
          impressionCount: undefined,
          milestoneNotified: false,
          monetizationUnlocked: false,
          atwUpgraded: false,
        };

    if (progress.progressUnavailable) {
      await releasePollIdemLock();
      return NextResponse.json(
        {
          success: false,
          error: "Replay verification temporarily unavailable. Please try again in a moment.",
          code: "REPLAY_GUARD_UNAVAILABLE",
          voteRecorded: true,
          alreadyVoted,
          optionIndex: resolvedOptionIndex,
          counts,
          totalVotes,
          percentages,
          poll_vote_counts: counts,
          poll_total_votes: totalVotes,
          user_poll_vote: resolvedOptionIndex,
          clicks_poll: nextClicksPoll,
        },
        {
          status: 503,
          headers: { "Cache-Control": "no-store, max-age=0" },
        }
      );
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
        clicksCount: progress.clicksCount,
        isMonetized: progress.isMonetized,
        atwTier: progress.atwTier,
        impressionCount: progress.impressionCount,
        milestoneNotified: progress.milestoneNotified,
        monetizationUnlocked: progress.monetizationUnlocked,
        atwUpgraded: progress.atwUpgraded,
      },
      {
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  } catch (err: any) {
    await releaseOuterLocks().catch(() => {});
    console.error("❌ Unexpected error in POST /api/campaigns/poll/vote:", err);
    return NextResponse.json({ success: false, error: "Internal server error" }, { status: 500 });
  }
}

import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { resolveBufferShardKeyEdge } from "../_shared/bufferShards.ts";
import {
  extractViewerGeoFromHeadersEdge,
  scheduleGeoDeltaEdge,
} from "../_shared/geoDistribution.ts";
import { AFFILIATE_EMAILS, errorResponse, jsonResponse } from "../_shared/cors.ts";
import { evaluateKinematics } from "../_shared/kinematics.ts";
import { checkAndInsertEdgeMilestoneNotifications } from "../_shared/milestoneNotifications.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import {
  dbAcquireReplayGuard,
  dbIncrReplayGuard,
  dbReleaseReplayGuard,
} from "../_shared/replayGuardDb.ts";
import { primeUserIdCacheEdge } from "../_shared/userIdResolver.ts";
import {
  applySeenFallbackWrites,
  evictExhaustedAdCachesEdge,
  getFeedSigningCandidateSecrets,
  releaseCampaignBudgetSlotEdge,
  reserveCampaignBudgetSlotEdge,
  tryBurnSeenFeedProgressWithStatus,
} from "./engagementHelpers.ts";

async function tryBurnEdgeFeedProgress(
  token: string,
  // deno-lint-ignore no-explicit-any
  supabase?: any,
): Promise<"ok" | "duplicate" | "unavailable"> {
  return tryBurnSeenFeedProgressWithStatus(token, supabase);
}

async function verifyEdgeFeedHmac(token: string, payload: string, secret: string): Promise<boolean> {
  try {
    const encoder = new TextEncoder();
    const clean = String(token || "").trim();
    const hashAlgo =
      /^[0-9a-fA-F]{96}$/.test(clean)
        ? "SHA-384"
        : /^[0-9a-fA-F]{64}$/.test(clean)
        ? "SHA-256"
        : null;
    if (!hashAlgo) return false;
    const hexMatch = clean.match(/.{2}/g);
    if (!hexMatch) return false;
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: hashAlgo },
      false,
      ["verify"],
    );
    const sigBytes = new Uint8Array(hexMatch.map((byte) => parseInt(byte, 16)));
    return await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(payload));
  } catch {
    return false;
  }
}

export function normalizePollOptionsEdge(raw: unknown): string[] {
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) arr = parsed;
    } catch {}
  }
  return arr
    .slice(0, 5)
    .map((item) => String(item ?? "").trim())
    .filter((s) => s.length > 0);
}

export function normalizePollCountsEdge(raw: unknown, optionCount: number): number[] {
  if (optionCount < 2) return [];
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) arr = parsed;
    } catch {}
  }
  const counts: number[] = [];
  for (let i = 0; i < optionCount; i++) {
    counts.push(Math.max(0, Math.floor(Number(arr[i]) || 0)));
  }
  return counts;
}

function computePercentagesEdge(counts: number[], totalVotes: number): number[] {
  if (totalVotes <= 0) return counts.map(() => 0);
  return counts.map((c) => Math.round((Math.max(0, c) * 100) / totalVotes));
}

async function persistPollCountFallbackToDbEdge(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  adId: string;
  optionIndex: number;
  counts: number[];
  totalVotes: number;
  nextClicksPoll: number;
  isRecentlyCompleted: boolean;
}): Promise<void> {
  const { supabase, adId, optionIndex, counts, totalVotes, nextClicksPoll, isRecentlyCompleted } =
    params;
  try {
    const rpcOut = await supabase.rpc("increment_ad_poll_votes_batch", {
      p_ad_ids: [adId],
      p_option_indices: [optionIndex],
      p_deltas: [1],
    });
    if (!rpcOut?.error) {
      return;
    }
  } catch {
    // Fall through to direct table update when batch RPC is unavailable
  }
  const tables = isRecentlyCompleted ? ["completed_ads", "adds"] : ["addsactive", "adds"];
  await Promise.allSettled(
    tables.map((t) =>
      supabase
        .from(t)
        .update({
          poll_vote_counts: counts,
          poll_total_votes: totalVotes,
          clicks_poll: nextClicksPoll,
        })
        .eq("id", adId)
    ),
  );
}

async function bufferPollVoteCountRedisEdge(adId: string, optionIndex: number): Promise<boolean> {
  const field = `${adId}:${optionIndex}`;
  const res = await upstashPipeline([
    ["HINCRBY", resolveBufferShardKeyEdge("buffer:{ad_poll_votes}", field), field, "1"],
  ]).catch(() => null);
  return Boolean(
    Array.isArray(res) &&
      res.length > 0 &&
      !res[0]?.error &&
      res[0]?.result !== null &&
      res[0]?.result !== undefined,
  );
}

async function persistPollVoteRedisEdge(
  adId: string,
  cleanEmail: string,
  optionIndex: number,
  counts?: number[],
  totalVotes?: number,
  clicksPoll?: number,
): Promise<void> {
  const key = `poll:voted:${adId}:${cleanEmail}`;
  const detailKey = `ad:detail:${adId}`;
  const cmds: Array<Array<string | number>> = [
    ["SET", key, String(optionIndex), "EX", 86400 * 30],
    ...(Array.isArray(counts) ? [["GET", detailKey], ["TTL", detailKey]] : [["DEL", detailKey]]),
  ];
  const res = await upstashPipeline(cmds).catch(() => null);
  // Patch ad:detail:<adId> in-place when warm (preserving Rec #13 cache & remaining TTL, matching Web pollVoteHelpers.ts)
  if (Array.isArray(counts)) {
    const rawDetail = res && !res[1]?.error ? res[1]?.result : null;
    const rawTtl = res && !res[2]?.error ? Number(res[2]?.result) : NaN;
    const safeTtl = Number.isFinite(rawTtl) && rawTtl > 10 ? Math.floor(rawTtl) : 300;
    if (typeof rawDetail === "string" && rawDetail) {
      try {
        const parsed = JSON.parse(rawDetail) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
          const patched = {
            ...parsed,
            poll_vote_counts: counts,
            poll_total_votes: totalVotes ?? counts.reduce((s, n) => s + n, 0),
            ...(typeof clicksPoll === "number" ? { clicks_poll: clicksPoll } : {}),
          };
          await upstashPipeline([
            ["SET", detailKey, JSON.stringify(patched), "EX", safeTtl],
          ]).catch(() => null);
          return;
        }
      } catch {
        // Fall through to DEL on corrupt cache entry
      }
      await upstashPipeline([["DEL", detailKey]]).catch(() => null);
    }
  }
}

const ALLOWED_ACCESSIBLE_TRIGGERS_POLL_EDGE = new Set([
  "assistive_tech",
  "keyboard",
  "no_pointer_coords",
]);
const ACCESSIBLE_POLL_RATE_LUA = `
local c = redis.call('INCR', KEYS[1])
if c == 1 or redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
if c > tonumber(ARGV[2]) then
  redis.call('DECR', KEYS[1])
  return {0, c - 1}
end
return {1, c}
`;
const RELEASE_ACCESSIBLE_POLL_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

function parseAccessibleTriggerPollEdge(body: Record<string, unknown>): string | null {
  if (body?.isTrusted === false) return null;
  if (
    body?.telemetry !== undefined &&
    (!Array.isArray(body?.telemetry) || body.telemetry.length > 0)
  ) {
    return null;
  }
  if (typeof body?.accessibleTrigger !== "string") return null;
  const clean = body.accessibleTrigger.trim().toLowerCase();
  return ALLOWED_ACCESSIBLE_TRIGGERS_POLL_EDGE.has(clean) ? clean : null;
}

export async function handleVotePoll(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
  req?: Request,
): Promise<Response> {
  const adId = String(body?.adId || body?.ad_id || "").trim();
  const rawOpt = body?.optionIndex ?? body?.option_index;
  const optionIndex =
    typeof rawOpt === "number"
      ? rawOpt
      : typeof rawOpt === "string" && rawOpt.trim() !== ""
      ? Number(rawOpt)
      : NaN;

  if (!adId || !Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= 5) {
    return errorResponse("Valid adId and optionIndex (0–4) are required.", 400);
  }

  const rateLimit = await checkEdgeRateLimit(`poll_vote:${cleanEmail}`, 40, 60);
  if (!rateLimit.allowed) {
    return errorResponse("Too many poll votes. Please wait a moment.", 429);
  }

  const accessibleTrigger = parseAccessibleTriggerPollEdge(body);
  if (
    !accessibleTrigger &&
    (body?.isTrusted === false ||
      !Array.isArray(body?.telemetry) ||
      body.telemetry.length === 0 ||
      !evaluateKinematics(body.telemetry).isHuman)
  ) {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return errorResponse("Automated or fraudulent interaction blocked.", 403, {
      code: "FRAUD_INTERCEPTED",
      intercepted: true,
    });
  }

  const nowMs = Date.now();
  const token = String(
    body?.token || body?.verification_token || body?._token || body?.earnToken || "",
  ).trim();
  const servedAtRaw = body?.servedAt ?? body?.served_at ?? body?._served_at;
  let tokenScope: "feed" | "bookmark" | "shared" = "feed";

  // Mandatory cryptographic signed feed token verification + 30m expiry (stops off-feed Earn Poll Gate spoofing)
  if (!token || servedAtRaw === undefined || servedAtRaw === null || String(servedAtRaw).trim() === "") {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return errorResponse("Verification token and timestamp are required.", 403, {
      code: "FRAUD_INTERCEPTED",
      intercepted: true,
    });
  }

  const candidateSecrets = getFeedSigningCandidateSecrets();
  if (candidateSecrets.length === 0) {
    return errorResponse("Something went wrong, please try again.", 500);
  }

  const parsedServedAt = Number.parseInt(String(servedAtRaw), 10);
  if (
    !Number.isFinite(parsedServedAt) ||
    parsedServedAt > nowMs + 60_000 ||
    nowMs - parsedServedAt > 1_800_000
  ) {
    return errorResponse("Feed verification token expired. Please refresh feed.", 403);
  }

  const sigClean = token.startsWith("bm:")
    ? ((tokenScope = "bookmark"), token.slice(3))
    : token.startsWith("sh:")
      ? ((tokenScope = "shared"), token.slice(3))
      : token;
  const scopePrefix =
    tokenScope === "bookmark" ? "bm:" : tokenScope === "shared" ? "sh:" : "";

  let validSignedToken = false;
  for (const secret of candidateSecrets) {
    if (
      await verifyEdgeFeedHmac(
        sigClean,
        `${scopePrefix}${adId}:${cleanEmail}:${servedAtRaw}`,
        secret,
      )
    ) {
      validSignedToken = true;
      break;
    }
  }
  if (!validSignedToken) {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return errorResponse("Cryptographic feed token verification failed.", 403, {
      code: "FRAUD_INTERCEPTED",
      intercepted: true,
    });
  }

  let releaseAccessiblePollLock: () => Promise<void> = async () => {};
  if (accessibleTrigger) {
    const isPollRedisConfigured = Boolean(
      (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
        (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
    );
    const pollEnvName = (
      Deno.env.get("DENO_ENV") ||
      Deno.env.get("ENVIRONMENT") ||
      Deno.env.get("NODE_ENV") ||
      ""
    ).toLowerCase().trim();
    const isPollProdEdge =
      pollEnvName !== "development" &&
      pollEnvName !== "dev" &&
      pollEnvName !== "test" &&
      pollEnvName !== "local" &&
      (pollEnvName === "production" ||
        pollEnvName === "prod" ||
        Boolean(Deno.env.get("DENO_DEPLOYMENT_ID")) ||
        (Deno.env.get("SUPABASE_URL") || "").toLowerCase().includes(".supabase.co"));

    const tokBuf = await crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(token))
      .catch(() => null);
    if (!tokBuf) {
      return errorResponse(
        "Replay verification temporarily unavailable. Please try again in a moment.",
        503,
        { code: "REPLAY_GUARD_UNAVAILABLE" },
      );
    }
    const tokHash = Array.from(new Uint8Array(tokBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const accKey = `used:accessible:${cleanEmail}:${tokHash}:poll`;
    const accOwner = crypto.randomUUID();

    const tryDbAccessiblePoll = async (): Promise<Response | null> => {
      const dbAcc = await dbAcquireReplayGuard(supabase, {
        setNx: [{ key: accKey, value: accOwner, ttlSeconds: 7500 }],
      });
      if (!dbAcc.ok) {
        if (dbAcc.unavailable) {
          return errorResponse(
            "Replay verification temporarily unavailable. Please try again in a moment.",
            503,
            { code: "REPLAY_GUARD_UNAVAILABLE" },
          );
        }
        await Promise.resolve(
          supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
        ).catch(() => {});
        return errorResponse("Automated or fraudulent interaction blocked.", 403, {
          code: "FRAUD_INTERCEPTED",
          intercepted: true,
        });
      }
      let releasedDb = false;
      releaseAccessiblePollLock = async () => {
        if (releasedDb) return;
        releasedDb = true;
        await dbReleaseReplayGuard(supabase, [accKey], accOwner);
      };
      const [minRes, hrRes] = await Promise.all([
        dbIncrReplayGuard(supabase, `rl:accessible:m:${cleanEmail}`, 60, 6),
        dbIncrReplayGuard(supabase, `rl:accessible:h:${cleanEmail}`, 3600, 20),
      ]);
      if (!minRes.ok || !hrRes.ok) {
        await releaseAccessiblePollLock();
        return errorResponse(
          "Replay verification temporarily unavailable. Please try again in a moment.",
          503,
          { code: "REPLAY_GUARD_UNAVAILABLE" },
        );
      }
      if (!minRes.allowed || !hrRes.allowed) {
        await releaseAccessiblePollLock();
        return errorResponse("Too many rapid requests. Please wait a moment and try again.", 429, {
          code: "ACCESSIBLE_RATE_LIMITED",
        });
      }
      return null;
    };

    if (!isPollRedisConfigured) {
      if (isPollProdEdge) {
        const fbAcc = await tryDbAccessiblePoll();
        if (fbAcc) return fbAcc;
      }
    } else {
      const accRes = await upstashPipeline([
        ["SET", accKey, accOwner, "EX", 7500, "NX"],
        ["EVAL", ACCESSIBLE_POLL_RATE_LUA, 1, `rl:accessible:m:${cleanEmail}`, 60, 6],
        ["EVAL", ACCESSIBLE_POLL_RATE_LUA, 1, `rl:accessible:h:${cleanEmail}`, 3600, 20],
      ]).catch(() => null);
      if (
        !Array.isArray(accRes) ||
        accRes.length < 3 ||
        accRes.some((r) => !r || typeof r !== "object" || Array.isArray(r) || r.error || !("result" in r))
      ) {
        if (accRes?.[0]?.result === "OK") {
          await upstashPipeline([["EVAL", RELEASE_ACCESSIBLE_POLL_LUA, 1, accKey, accOwner]]).catch(() => null);
        }
        const fbAcc = await tryDbAccessiblePoll();
        if (fbAcc) return fbAcc;
      } else if (accRes[0]?.result !== "OK") {
        await Promise.resolve(
          supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
        ).catch(() => {});
        return errorResponse("Automated or fraudulent interaction blocked.", 403, {
          code: "FRAUD_INTERCEPTED",
          intercepted: true,
        });
      } else {
        let released = false;
        releaseAccessiblePollLock = async () => {
          if (released) return;
          released = true;
          await upstashPipeline([["EVAL", RELEASE_ACCESSIBLE_POLL_LUA, 1, accKey, accOwner]]).catch(() => null);
        };
        const minOk = Array.isArray(accRes[1]?.result) ? Number(accRes[1].result[0]) === 1 : Boolean(accRes[1]?.result);
        const hrOk = Array.isArray(accRes[2]?.result) ? Number(accRes[2].result[0]) === 1 : Boolean(accRes[2]?.result);
        if (!minOk || !hrOk) {
          await releaseAccessiblePollLock();
          return errorResponse("Too many rapid requests. Please wait a moment and try again.", 429, {
            code: "ACCESSIBLE_RATE_LIMITED",
          });
        }
      }
    }
  }

  // deno-lint-ignore no-explicit-any
  let activeAd: any = null;
  let isRecentlyCompleted = false;
  let hasMutualImpressionColumn = true;

  try {
    const pollAdQueryRes = await supabase
      .from("addsactive")
      .select(
        "id, ad_type, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, mutual_impression_count, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll",
      )
      .eq("id", adId)
      .maybeSingle();

    let activeAdRow = pollAdQueryRes?.data;
    if (pollAdQueryRes?.error && !activeAdRow) {
      hasMutualImpressionColumn = false;
      const fb = await supabase
        .from("addsactive")
        .select(
          "id, ad_type, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll",
        )
        .eq("id", adId)
        .maybeSingle();
      activeAdRow = fb?.data;
    }

    if (activeAdRow) {
      activeAd = activeAdRow;
    } else {
      const { data: completedAdRow } = await supabase
        .from("completed_ads")
        .select(
          "id, ad_type, user_email, completed_at, impressions, impression_count, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll",
        )
        .eq("id", adId)
        .maybeSingle();
      if (completedAdRow?.completed_at) {
        const ageMs = nowMs - new Date(String(completedAdRow.completed_at)).getTime();
        if (Number.isFinite(ageMs) && ageMs >= -60_000 && ageMs <= 24 * 60 * 60 * 1000) {
          activeAd = { ...completedAdRow, is_paused: false, is_admin_post: false, user_frequency_cap: 1 };
          isRecentlyCompleted = true;
        }
      }
    }
  } catch (lookupErr) {
    await releaseAccessiblePollLock();
    throw lookupErr;
  }

  if (!activeAd || activeAd.is_paused || (!isRecentlyCompleted && activeAd.completed_at)) {
    await releaseAccessiblePollLock();
    return errorResponse("Active campaign not found.", 404);
  }

  const pollOptions = normalizePollOptionsEdge(activeAd.poll_options);
  if (pollOptions.length < 2) {
    await releaseAccessiblePollLock();
    return errorResponse("This campaign does not have an active poll.", 400);
  }
  if (optionIndex >= pollOptions.length) {
    await releaseAccessiblePollLock();
    return errorResponse("Selected poll option does not exist.", 400);
  }

  if (activeAd.user_email && String(activeAd.user_email).toLowerCase().trim() === cleanEmail) {
    await releaseAccessiblePollLock();
    return errorResponse("Campaign owners cannot vote on their own poll.", 400, { isOwner: true });
  }

  let alreadyVoted = false;
  let voteRecordedOk = false;
  let resolvedOptionIndex = optionIndex;
  let counts = normalizePollCountsEdge(activeAd.poll_vote_counts, pollOptions.length);
  let totalVotes = Math.max(
    counts.reduce((s, n) => s + n, 0),
    Number(activeAd.poll_total_votes || 0),
  );
  let percentages = computePercentagesEdge(counts, totalVotes);
  let nextClicksPoll = Math.max(0, Number(activeAd.clicks_poll || 0));

  let bufferedWithSkipFlag = false;
  let rpcOut = await supabase.rpc("vote_ad_poll_atomic", {
    p_ad_id: adId,
    p_user_email: cleanEmail,
    p_option_index: optionIndex,
    p_skip_ad_counter: true,
  });
  if (!rpcOut?.error && rpcOut?.data?.success) {
    bufferedWithSkipFlag = true;
  } else if (
    rpcOut?.error &&
    /function|parameter|p_skip_ad_counter|42883|PGRST202/i.test(
      String(rpcOut.error.message || rpcOut.error.code || ""),
    )
  ) {
    rpcOut = await supabase.rpc("vote_ad_poll_atomic", {
      p_ad_id: adId,
      p_user_email: cleanEmail,
      p_option_index: optionIndex,
    });
  }
  const { data: rpcRes, error: rpcErr } = rpcOut;

  if (!rpcErr && rpcRes && rpcRes.success) {
    alreadyVoted = Boolean(rpcRes.already_voted);
    voteRecordedOk = !alreadyVoted;
    resolvedOptionIndex =
      typeof rpcRes.option_index === "number" ? Number(rpcRes.option_index) : optionIndex;
    const hasRpcCounts = Array.isArray(rpcRes.counts) && rpcRes.counts.length > 0;
    const hasRpcTotal =
      rpcRes.total_votes !== undefined &&
      rpcRes.total_votes !== null &&
      Number.isFinite(Number(rpcRes.total_votes));
    counts = normalizePollCountsEdge(rpcRes.counts, pollOptions.length);
    totalVotes = Math.max(
      counts.reduce((s, n) => s + n, 0),
      Number(rpcRes.total_votes ?? 0),
    );
    // Only synthesize +1 locally when the RPC response omitted counts/total_votes entirely
    // (never double-increment over SQL's authoritative JSONB when initialCounts was stale).
    if (!alreadyVoted && bufferedWithSkipFlag && !hasRpcCounts && !hasRpcTotal) {
      counts = [...counts];
      counts[resolvedOptionIndex] = (counts[resolvedOptionIndex] || 0) + 1;
      totalVotes = counts.reduce((s, n) => s + n, 0);
    }
    percentages =
      !alreadyVoted && bufferedWithSkipFlag && !hasRpcCounts && !hasRpcTotal
        ? computePercentagesEdge(counts, totalVotes)
        : Array.isArray(rpcRes.percentages)
        ? rpcRes.percentages.map((p: unknown) => Math.max(0, Math.round(Number(p) || 0)))
        : computePercentagesEdge(counts, totalVotes);
    nextClicksPoll = alreadyVoted ? nextClicksPoll : nextClicksPoll + 1;

    if (!alreadyVoted && bufferedWithSkipFlag) {
      const bufferedOk = await bufferPollVoteCountRedisEdge(adId, resolvedOptionIndex);
      if (!bufferedOk) {
        await persistPollCountFallbackToDbEdge({
          supabase,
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
    const { data: existingVote } = await supabase
      .from("ad_poll_votes")
      .select("option_index")
      .eq("ad_id", adId)
      .eq("user_email", cleanEmail)
      .maybeSingle();

    if (existingVote && typeof existingVote.option_index === "number") {
      alreadyVoted = true;
      resolvedOptionIndex = Number(existingVote.option_index);
    } else {
      const { error: insErr } = await supabase.from("ad_poll_votes").insert({
        ad_id: adId,
        user_email: cleanEmail,
        option_index: optionIndex,
      });
      if (insErr && String((insErr as { code?: string }).code || "") === "23505") {
        alreadyVoted = true;
        const { data: reread } = await supabase
          .from("ad_poll_votes")
          .select("option_index")
          .eq("ad_id", adId)
          .eq("user_email", cleanEmail)
          .maybeSingle();
        if (reread && typeof reread.option_index === "number") {
          resolvedOptionIndex = Number(reread.option_index);
        }
      } else if (!insErr) {
        voteRecordedOk = true;
        counts = [...counts];
        counts[optionIndex] = (counts[optionIndex] || 0) + 1;
        totalVotes = counts.reduce((s, n) => s + n, 0);
        percentages = computePercentagesEdge(counts, totalVotes);
        nextClicksPoll = nextClicksPoll + 1;

        const bufferedOk = await bufferPollVoteCountRedisEdge(adId, optionIndex);
        if (!bufferedOk) {
          await persistPollCountFallbackToDbEdge({
            supabase,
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
    percentages = computePercentagesEdge(counts, totalVotes);
  }

  await persistPollVoteRedisEdge(
    adId,
    cleanEmail,
    resolvedOptionIndex,
    counts,
    totalVotes,
    nextClicksPoll,
  );

  let clicksCount: number | undefined;
  let isMonetized: boolean | undefined;
  let atwTier: string | undefined;
  let impressionCount: number | undefined;
  let mutualImpressionCount: number | undefined;
  let isPollMutualView = false;
  let milestoneNotified = false;
  let monetizationUnlocked = false;
  let atwUpgraded = false;

  const isBookmarkSource =
    tokenScope === "bookmark" ||
    String(body?.source || "").toLowerCase().trim() === "bookmark" ||
    Boolean(body?.isBookmarkView);

  const viewerGeo = extractViewerGeoFromHeadersEdge(req);

  if (alreadyVoted) {
    await releaseAccessiblePollLock();
  } else if (voteRecordedOk) {
    scheduleGeoDeltaEdge(supabase, adId, viewerGeo, "click", true);
  }

  if (!alreadyVoted && !isBookmarkSource && validSignedToken && token && !isRecentlyCompleted) {
    const isPollPlatformPost = Boolean(
      activeAd.is_admin_post ||
        (activeAd.cost_per_impression !== undefined &&
          activeAd.cost_per_impression !== null &&
          Number(activeAd.cost_per_impression) <= 0) ||
        !activeAd.impressions ||
        Number(activeAd.impressions) <= 0,
    );
    const pollRawMutuals = Array.isArray(activeAd.mutual_targets)
      ? activeAd.mutual_targets
      : typeof activeAd.mutual_targets === "string"
        ? activeAd.mutual_targets
            .trim()
            .replace(/^\{|\}$/g, "")
            .split(",")
            .map((s: string) => s.trim().replace(/^["']+|["']+$/g, ""))
        : [];
    isPollMutualView = pollRawMutuals.some(
      (entry: unknown) => String(entry ?? "").toLowerCase().trim() === cleanEmail,
    );

    // Rec #15/#16: Check ad:budget_rem BEFORE burning used:feed_progress or counting a paid seen impression.
    // The poll vote itself is already saved; exhausted ads simply skip the paid seen credit.
    let budgetReservedForPoll = false;
    let pollBudgetExhausted = false;
    if (!isPollPlatformPost && !isPollMutualView && typeof reserveCampaignBudgetSlotEdge === "function") {
      const bRes = await reserveCampaignBudgetSlotEdge(activeAd, adId);
      const dbExhausted = Boolean(
        bRes?.fallbackToDbCounter &&
          Number(activeAd.impressions || 0) > 0 &&
          Number(activeAd.impression_count || 0) >= Number(activeAd.impressions || 0),
      );
      if (bRes?.exhausted || dbExhausted) {
        pollBudgetExhausted = true;
        if (typeof evictExhaustedAdCachesEdge === "function") {
          await evictExhaustedAdCachesEdge(adId, activeAd);
        }
      } else if (bRes?.reserved) {
        budgetReservedForPoll = true;
      }
    }

    const progressStatus = pollBudgetExhausted
      ? "duplicate"
      : await tryBurnEdgeFeedProgress(token, supabase);
    if (progressStatus === "unavailable") {
      if (budgetReservedForPoll && typeof releaseCampaignBudgetSlotEdge === "function") {
        await releaseCampaignBudgetSlotEdge(adId);
      }
      return errorResponse(
        "Replay verification temporarily unavailable. Please try again in a moment.",
        503,
        {
          code: "REPLAY_GUARD_UNAVAILABLE",
          voteRecorded: true,
          alreadyVoted: false,
          optionIndex: resolvedOptionIndex,
          counts,
          totalVotes,
          percentages,
          poll_vote_counts: counts,
          poll_total_votes: totalVotes,
          user_poll_vote: resolvedOptionIndex,
          clicks_poll: nextClicksPoll,
        },
      );
    }
    if (progressStatus === "duplicate" && budgetReservedForPoll && typeof releaseCampaignBudgetSlotEdge === "function") {
      await releaseCampaignBudgetSlotEdge(adId);
    }
    if (progressStatus === "ok") {
      const skipLegacyRpcForPreMigrationMutual = isPollMutualView && !hasMutualImpressionColumn;
      const seenRpcOut = skipLegacyRpcForPreMigrationMutual
        ? { data: null, error: { message: "pre_migration_mutual_fallback" } }
        : await Promise.resolve(
            supabase.rpc("record_ad_seen", { p_ad_id: adId, p_user_email: cleanEmail }),
          ).catch((err) => ({ data: null, error: err }));

      const seenRpcRes = (seenRpcOut as { data?: unknown } | null)?.data;
      const seenRpcErr = (seenRpcOut as { error?: unknown } | null)?.error;
      const seenFailed = Boolean(
        seenRpcErr ||
          seenRpcRes === false ||
          (typeof seenRpcRes === "object" &&
            seenRpcRes !== null &&
            (seenRpcRes as { success?: boolean }).success === false),
      );

      let seenPersistedOk = !seenFailed;
      if (!seenFailed && typeof seenRpcRes === "object" && seenRpcRes !== null) {
        if (typeof (seenRpcRes as { impression_count?: number }).impression_count === "number") {
          impressionCount = isPollMutualView
            ? Number(activeAd.impression_count || 0)
            : Number((seenRpcRes as { impression_count: number }).impression_count);
        } else if (isPollMutualView) {
          impressionCount = Number(activeAd.impression_count || 0);
        }
        if (typeof (seenRpcRes as { mutual_impression_count?: number }).mutual_impression_count === "number") {
          mutualImpressionCount = Number(
            (seenRpcRes as { mutual_impression_count: number }).mutual_impression_count,
          );
        }
        if (
          !isPollPlatformPost &&
          !isPollMutualView &&
          (seenRpcRes as { is_exhausted?: boolean }).is_exhausted === true &&
          typeof evictExhaustedAdCachesEdge === "function"
        ) {
          await evictExhaustedAdCachesEdge(adId, activeAd);
        }
      } else if (seenFailed && typeof applySeenFallbackWrites === "function") {
        impressionCount = await applySeenFallbackWrites({
          supabase,
          adId,
          cleanEmail,
          capBefore: isPollMutualView ? 1 : Math.max(1, Number(activeAd.user_frequency_cap || 1)),
          isMutualView: isPollMutualView,
          hasMutualImpressionColumn,
        });
        seenPersistedOk = impressionCount !== undefined;
        if (budgetReservedForPoll && !seenPersistedOk && typeof releaseCampaignBudgetSlotEdge === "function") {
          await releaseCampaignBudgetSlotEdge(adId);
          budgetReservedForPoll = false;
        }
      } else if (isPollMutualView && !seenFailed) {
        impressionCount = Number(activeAd.impression_count || 0);
      }

      if (!seenPersistedOk) {
        // Do NOT run increment_user_click_progress when record_ad_seen & fallback both failed!
        if (budgetReservedForPoll && typeof releaseCampaignBudgetSlotEdge === "function") {
          await releaseCampaignBudgetSlotEdge(adId);
          budgetReservedForPoll = false;
        }
        console.warn("[handleVotePoll] record_ad_seen failed; skipping click progress credit:", {
          adId,
          email: cleanEmail,
          error: seenRpcErr,
        });
      } else {
        scheduleGeoDeltaEdge(supabase, adId, viewerGeo, "view", true);
      }

      const [{ data: user }, { data: clickProgressRaw, error: clickProgressErr }] = seenPersistedOk
        ? await Promise.all([
            supabase
              .from("users")
              .select("id, monetization_clicks, monetized, has_cancelled_monetization, attention_worth_score, atw_tier, is_affiliate, is_career")
              .eq("email", cleanEmail)
              .maybeSingle(),
            supabase.rpc("increment_user_click_progress", { p_email: cleanEmail, p_count: 1 }),
          ])
        : [{ data: null }, { data: null, error: null }];
      if (clickProgressErr) {
        console.warn("[handleVotePoll] increment_user_click_progress failed, using DB fallback:", {
          email: cleanEmail,
          error: clickProgressErr,
        });
      }
      const clickProgress = clickProgressErr ? null : clickProgressRaw;

      if (user) {
        if (user.id) {
          primeUserIdCacheEdge(cleanEmail, String(user.id));
        }
        const prevClicks = Number(user.monetization_clicks || 0);
        const progRow = Array.isArray(clickProgress) ? clickProgress[0] : clickProgress;
        const isProgObj = Boolean(progRow && typeof progRow === "object" && progRow.success !== false);
        const hasCancelled = Boolean(
          (isProgObj ? (progRow.has_cancelled ?? progRow.has_cancelled_monetization) : undefined) ??
            user.has_cancelled_monetization,
        );
        const isExempt = Boolean(
          (isProgObj && progRow.is_exempt) ||
            user.is_affiliate ||
            user.is_career ||
            AFFILIATE_EMAILS.has(cleanEmail),
        );
        const prevMon =
          !hasCancelled &&
          (isExempt || ["true", "yes", "1", "t"].includes(String(user.monetized || "").toLowerCase()));
        const scalarClickCount =
          typeof clickProgress === "number" && Number.isFinite(clickProgress) && clickProgress > 0
            ? Math.floor(clickProgress)
            : null;
        const rawObjCount = isProgObj ? (progRow.new_click_count ?? progRow.clicks) : undefined;
        const parsedObjCount =
          rawObjCount !== undefined && rawObjCount !== null && rawObjCount !== ""
            ? Number(rawObjCount)
            : NaN;
        let newCount =
          scalarClickCount !== null
            ? scalarClickCount
            : Number.isFinite(parsedObjCount) && parsedObjCount > 0
              ? Math.floor(parsedObjCount)
              : 0;
        const usedRpc = newCount > 0;
        const freezeCancelledClicks = !usedRpc && hasCancelled && !isExempt;
        if (!usedRpc) {
          newCount = freezeCancelledClicks ? prevClicks : prevClicks + 1;
        }
        const isMon =
          !hasCancelled &&
          (isExempt ||
            Boolean(isProgObj && (progRow.is_now_monetized || progRow.monetized)) ||
            prevMon ||
            newCount >= 500);
        const atw = computeAtwTierDetails({
          email: cleanEmail,
          clicks: newCount,
          attentionWorthScore: user.attention_worth_score,
          currentTier: user.atw_tier,
          isAffiliate: user.is_affiliate,
          isCareer: user.is_career,
        });
        if (!usedRpc || atw.tier !== user.atw_tier || (isMon && !prevMon)) {
          const { error: userUpdErr } = await supabase
            .from("users")
            .update({
              atw_tier: atw.tier,
              monetized: hasCancelled ? "false" : isMon ? "true" : "false",
              last_active_at: new Date().toISOString(),
              ...(!usedRpc && !freezeCancelledClicks ? { monetization_clicks: newCount } : {}),
              ...(!hasCancelled && isMon && !prevMon ? { monetized_at: new Date().toISOString() } : {}),
            })
            .eq("id", user.id);
          if (userUpdErr) {
            console.error("[handleVotePoll] Failed to persist fallback user click progress:", {
              email: cleanEmail,
              usedRpc,
              newCount,
              error: userUpdErr,
            });
          }
        }
        const mRes = await checkAndInsertEdgeMilestoneNotifications(supabase, {
          email: cleanEmail,
          prevClicks,
          prevMonetized: prevMon,
          prevAtwTier: user.atw_tier,
          nextClicks: newCount,
          nextMonetized: isMon,
          nextAtwTier: atw.tier,
          attentionWorthScore: user.attention_worth_score,
          isExempt,
          hasCancelled,
        }).catch(() => null);
        if (mRes) {
          monetizationUnlocked = Boolean(mRes.monetizationNotified);
          atwUpgraded = Boolean(mRes.atwNotified);
          milestoneNotified = monetizationUnlocked || atwUpgraded;
        }
        const pollNowIso = new Date().toISOString();
        const pollToday = pollNowIso.slice(0, 10);
        const pollSyncCmds: Array<Array<string | number>> = [
          ["SET", `user:live_clicks:v2:${cleanEmail}`, String(newCount), "EX", 86400 * 30],
          ["DEL", `monetize:status:v2:${cleanEmail}`],
          ["DEL", `monetize:status:${cleanEmail}`],
          ["HINCRBY", `user:freq_lifetime:${cleanEmail}`, adId, 1],
          ["EXPIRE", `user:freq_lifetime:${cleanEmail}`, 86400 * 60],
          ["HINCRBY", `user:freq:${cleanEmail}:${pollToday}`, adId, 1],
          ["EXPIRE", `user:freq:${cleanEmail}:${pollToday}`, 86400 * 2],
          ["HINCRBY", `user:pacing:${cleanEmail}:${pollToday}`, adId, 1],
          ["EXPIRE", `user:pacing:${cleanEmail}:${pollToday}`, 86400],
          ["HSET", `user:last_viewed:${cleanEmail}`, adId, pollNowIso],
          ["EXPIRE", `user:last_viewed:${cleanEmail}`, 86400 * 60],
        ];
        if (isPollMutualView) {
          pollSyncCmds.push(
            ["SADD", `seen:ads:${cleanEmail}`, adId],
            ["EXPIRE", `seen:ads:${cleanEmail}`, 86400 * 60],
          );
        }
        if (prevMon !== isMon || (user.atw_tier && atw.tier !== user.atw_tier)) {
          pollSyncCmds.push(["DEL", `user:profile:${cleanEmail}`]);
        }
        await upstashPipeline(pollSyncCmds).catch(() => null);
        clicksCount = newCount;
        isMonetized = hasCancelled ? false : isMon;
        atwTier = atw.tier;
      }
    }

    // Record per-user verified poll engagement click telemetry (Redis 500M+ write-behind with atomic RPC fallback)
    const pollCtaField = `${adId}|${cleanEmail}|poll`;
    const bufferedPollClick = await upstashPipeline([
      ["HINCRBY", resolveBufferShardKeyEdge("buffer:{admin_ad_cta_clicks}", pollCtaField), pollCtaField, "1"],
      ["HINCRBY", resolveBufferShardKeyEdge("buffer:user_cta_clicks_pending", cleanEmail), cleanEmail, "1"],
    ]).catch(() => null);
    const pollClickBufferedOk = Boolean(
      Array.isArray(bufferedPollClick) &&
        bufferedPollClick.length >= 2 &&
        bufferedPollClick.every((r) => !r?.error),
    );
    if (!pollClickBufferedOk) {
      await Promise.resolve(
        supabase.rpc("record_ad_cta_click_atomic", {
          p_ad_id: adId,
          p_user_email: cleanEmail,
          p_click_type: "poll",
        }),
      ).catch(() => {});
    }
  }

  return jsonResponse({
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
    isMonetized,
    atwTier,
    impressionCount,
    seen: impressionCount,
    isMutualView: isPollMutualView,
    ...(typeof mutualImpressionCount === "number" ? { mutualImpressionCount } : {}),
    milestoneNotified,
    monetizationUnlocked,
    atwUpgraded,
  });
}

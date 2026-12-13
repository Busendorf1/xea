import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { AFFILIATE_EMAILS, errorResponse, jsonResponse } from "../_shared/cors.ts";
import { evaluateKinematics } from "../_shared/kinematics.ts";
import { checkAndInsertEdgeMilestoneNotifications } from "../_shared/milestoneNotifications.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";

async function tryBurnEdgeFeedProgress(token: string): Promise<boolean> {
  let tokenHash = "";
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    tokenHash = Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const res = await upstashPipeline([
      ["SET", `used:feed_progress:${tokenHash}`, "1", "EX", 1800, "NX"],
    ]);
    if (res) return res[0]?.result === "OK";
  } catch {}
  const rl = await checkEdgeRateLimit(`feed_progress_tok:${tokenHash || token}`, 1, 1800);
  return rl.allowed;
}

function getFeedSigningSecret(): string {
  return (
    Deno.env.get("EARN_TOKEN_SECRET") ||
    Deno.env.get("NEXTAUTH_SECRET") ||
    Deno.env.get("AUTH0_SECRET") ||
    ""
  );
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

async function persistPollVoteRedisEdge(adId: string, cleanEmail: string, optionIndex: number): Promise<void> {
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token) return;
  const key = `poll:voted:${adId}:${cleanEmail}`;
  await fetch(`${url.replace(/\/+$/, "")}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([
      ["SET", key, String(optionIndex), "EX", 86400 * 30],
      ["DEL", `ad:detail:${adId}`],
    ]),
  }).catch(() => {});
}

export async function handleVotePoll(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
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

  if (
    body?.isTrusted === false ||
    (Array.isArray(body?.telemetry) && body.telemetry.length > 0 && !evaluateKinematics(body.telemetry).isHuman)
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
  let validSignedToken = false;
  let tokenScope: "feed" | "bookmark" | "shared" = "feed";

  if (token && servedAtRaw !== undefined && servedAtRaw !== null) {
    const secret = getFeedSigningSecret();
    const parsedServedAt = Number.parseInt(String(servedAtRaw), 10);
    const sigClean = token.startsWith("bm:")
      ? ((tokenScope = "bookmark"), token.slice(3))
      : token.startsWith("sh:")
        ? ((tokenScope = "shared"), token.slice(3))
        : token;
    const scopePrefix =
      tokenScope === "bookmark" ? "bm:" : tokenScope === "shared" ? "sh:" : "";
    if (
      secret &&
      Number.isFinite(parsedServedAt) &&
      parsedServedAt <= nowMs + 60_000 &&
      nowMs - parsedServedAt <= 1_800_000
    ) {
      validSignedToken = await verifyEdgeFeedHmac(
        sigClean,
        `${scopePrefix}${adId}:${cleanEmail}:${servedAtRaw}`,
        secret,
      );
    }
  }

  // deno-lint-ignore no-explicit-any
  let activeAd: any = null;
  let isRecentlyCompleted = false;

  const { data: activeAdRow } = await supabase
    .from("addsactive")
    .select(
      "id, ad_type, user_email, is_paused, completed_at, is_admin_post, impressions, impression_count, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll",
    )
    .eq("id", adId)
    .maybeSingle();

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

  if (!activeAd || activeAd.is_paused || (!isRecentlyCompleted && activeAd.completed_at)) {
    return errorResponse("Active campaign not found.", 404);
  }

  const pollOptions = normalizePollOptionsEdge(activeAd.poll_options);
  if (pollOptions.length < 2) {
    return errorResponse("This campaign does not have an active poll.", 400);
  }
  if (optionIndex >= pollOptions.length) {
    return errorResponse("Selected poll option does not exist.", 400);
  }

  if (activeAd.user_email && String(activeAd.user_email).toLowerCase().trim() === cleanEmail) {
    return errorResponse("Campaign owners cannot vote on their own poll.", 400, { isOwner: true });
  }

  let alreadyVoted = false;
  let resolvedOptionIndex = optionIndex;
  let counts = normalizePollCountsEdge(activeAd.poll_vote_counts, pollOptions.length);
  let totalVotes = Math.max(
    counts.reduce((s, n) => s + n, 0),
    Number(activeAd.poll_total_votes || 0),
  );
  let percentages = computePercentagesEdge(counts, totalVotes);
  let nextClicksPoll = Math.max(0, Number(activeAd.clicks_poll || 0));

  const { data: rpcRes, error: rpcErr } = await supabase.rpc("vote_ad_poll_atomic", {
    p_ad_id: adId,
    p_user_email: cleanEmail,
    p_option_index: optionIndex,
  });

  if (!rpcErr && rpcRes && rpcRes.success) {
    alreadyVoted = Boolean(rpcRes.already_voted);
    resolvedOptionIndex =
      typeof rpcRes.option_index === "number" ? Number(rpcRes.option_index) : optionIndex;
    counts = normalizePollCountsEdge(rpcRes.counts, pollOptions.length);
    totalVotes = Math.max(
      counts.reduce((s, n) => s + n, 0),
      Number(rpcRes.total_votes ?? 0),
    );
    percentages = Array.isArray(rpcRes.percentages)
      ? rpcRes.percentages.map((p: unknown) => Math.max(0, Math.round(Number(p) || 0)))
      : computePercentagesEdge(counts, totalVotes);
    nextClicksPoll = alreadyVoted ? nextClicksPoll : nextClicksPoll + 1;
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
        counts = [...counts];
        counts[optionIndex] = (counts[optionIndex] || 0) + 1;
        totalVotes = counts.reduce((s, n) => s + n, 0);
        percentages = computePercentagesEdge(counts, totalVotes);
        nextClicksPoll = nextClicksPoll + 1;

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
    }
    percentages = computePercentagesEdge(counts, totalVotes);
  }

  await persistPollVoteRedisEdge(adId, cleanEmail, resolvedOptionIndex);

  let clicksCount: number | undefined;
  let isMonetized: boolean | undefined;
  let atwTier: string | undefined;

  const isBookmarkSource =
    tokenScope === "bookmark" ||
    String(body?.source || "").toLowerCase().trim() === "bookmark" ||
    Boolean(body?.isBookmarkView);

  if (!alreadyVoted && !isBookmarkSource && validSignedToken && token && !isRecentlyCompleted) {
    const progressAllowed = await tryBurnEdgeFeedProgress(token);
    if (progressAllowed) {
      const [{ data: user }, { data: clickProgress }] = await Promise.all([
        supabase
          .from("users")
          .select("id, monetization_clicks, monetized, has_cancelled_monetization, attention_worth_score, atw_tier, is_affiliate, is_career")
          .eq("email", cleanEmail)
          .maybeSingle(),
        supabase.rpc("increment_user_click_progress", { p_email: cleanEmail, p_count: 1 }),
      ]);

      await Promise.resolve(supabase.rpc("record_ad_seen", { p_ad_id: adId, p_user_email: cleanEmail })).catch(() => {});

      if (user) {
        const prevClicks = Number(user.monetization_clicks || 0);
        const hasCancelled = Boolean(user.has_cancelled_monetization);
        const isExempt = Boolean(user.is_affiliate || user.is_career || AFFILIATE_EMAILS.has(cleanEmail));
        const prevMon =
          !hasCancelled &&
          (isExempt || ["true", "yes", "1", "t"].includes(String(user.monetized || "").toLowerCase()));
        const progRow = Array.isArray(clickProgress) ? clickProgress[0] : clickProgress;
        let newCount =
          progRow && typeof progRow.new_click_count === "number"
            ? Number(progRow.new_click_count)
            : 0;
        const usedRpc = newCount > 0;
        if (!usedRpc) newCount = prevClicks + 1;
        const isMon = !hasCancelled && (isExempt || Boolean(progRow?.is_now_monetized) || prevMon || newCount >= 500);
        const atw = computeAtwTierDetails({
          email: cleanEmail,
          clicks: newCount,
          attentionWorthScore: user.attention_worth_score,
          currentTier: user.atw_tier,
          isAffiliate: user.is_affiliate,
          isCareer: user.is_career,
        });
        if (!usedRpc || atw.tier !== user.atw_tier || (isMon && !prevMon)) {
          await supabase
            .from("users")
            .update({
              atw_tier: atw.tier,
              monetized: hasCancelled ? "false" : isMon ? "true" : "false",
              ...(!usedRpc ? { monetization_clicks: newCount } : {}),
              ...(!hasCancelled && isMon && !prevMon ? { monetized_at: new Date().toISOString() } : {}),
            })
            .eq("id", user.id);
        }
        await checkAndInsertEdgeMilestoneNotifications(supabase, {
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
        }).catch(() => {});
        clicksCount = newCount;
        isMonetized = hasCancelled ? false : isMon;
        atwTier = atw.tier;
      }
    }

    // Record per-user verified poll engagement click telemetry (Redis 500M+ write-behind with atomic RPC fallback)
    const bufferedPollClick = await upstashPipeline([
      ["HINCRBY", "buffer:admin_ad_cta_clicks", `${adId}|${cleanEmail}|poll`, "1"],
      ["HINCRBY", "buffer:user_cta_clicks_pending", cleanEmail, "1"],
    ]).catch(() => null);
    if (!bufferedPollClick) {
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
  });
}

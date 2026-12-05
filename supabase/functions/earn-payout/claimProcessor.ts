import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { AFFILIATE_EMAILS, errorResponse, jsonResponse } from "../_shared/cors.ts";
import { decryptSensitiveFieldEdge } from "../_shared/crypto.ts";
import { evaluateKinematics } from "../_shared/kinematics.ts";
import { checkAndInsertEdgeMilestoneNotifications } from "../_shared/milestoneNotifications.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import {
  archiveExhaustedAd,
  burnEdgeEarnTokensAndPace,
  checkEdgeEarnTokenReplay,
  extractFeedTokenParams,
  verifyEarnDwellAndTokens,
} from "./tokenAndArchive.ts";

const MAX_POH_RETRIES = 2;
const MAX_LOCAL_POH_L1 = 5000;
const POH_CHALLENGE_TYPES = ["swipe", "hold", "tap"] as const;
const localPohRetries = new Map<string, { count: number; expiresAt: number }>();

const RESERVE_BUDGET_LUA = `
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

async function reserveEdgeAdBudgetSlot(
  adId: string,
  // deno-lint-ignore no-explicit-any
  adRow: Record<string, any>,
): Promise<{ reserved: boolean; exhausted: boolean; skipAdCounter: boolean }> {
  const target = Number(adRow.impressions || 0);
  if (!adId || adRow.is_admin_post || target <= 0) {
    return { reserved: false, exhausted: false, skipAdCounter: false };
  }
  const budgetKey = `ad:budget_rem:${adId}`;
  const firstRes = await upstashPipeline([
    ["EVAL", RESERVE_BUDGET_LUA, 1, budgetKey],
  ]);
  if (!firstRes) {
    return { reserved: false, exhausted: false, skipAdCounter: false };
  }
  let evalVal = firstRes[0]?.result as unknown;
  let code = Array.isArray(evalVal) ? Number(evalVal[0]) : -2;

  if (code === -1) {
    const remaining = Math.max(0, target - Number(adRow.impression_count || 0));
    const initRes = await upstashPipeline([
      ["SET", budgetKey, String(remaining), "EX", 1800, "NX"],
      ["EVAL", RESERVE_BUDGET_LUA, 1, budgetKey],
    ]);
    evalVal = initRes?.[1]?.result;
    code = Array.isArray(evalVal) ? Number(evalVal[0]) : -2;
  }

  if (code === 1) return { reserved: true, exhausted: false, skipAdCounter: true };
  if (code === 0) return { reserved: false, exhausted: true, skipAdCounter: false };
  return { reserved: false, exhausted: false, skipAdCounter: false };
}

async function releaseEdgeAdBudgetSlot(adId: string): Promise<void> {
  if (!adId) return;
  await upstashPipeline([["INCR", `ad:budget_rem:${adId}`]]).catch(() => {});
}

async function incrementEdgePerAdPohRetry(cleanEmail: string, adId: string): Promise<number> {
  const retryKey = `user:poh_retries:${cleanEmail}:${adId}`;
  const res = await upstashPipeline([
    ["INCR", retryKey],
    ["EXPIRE", retryKey, 300],
  ]);
  if (res) {
    const count = Number(res[0]?.result ?? 0);
    if (count > 0) return count;
  }

  const now = Date.now();
  const existing = localPohRetries.get(retryKey);
  const nextCount = existing && existing.expiresAt > now ? existing.count + 1 : 1;
  if (!localPohRetries.has(retryKey) && localPohRetries.size >= MAX_LOCAL_POH_L1) {
    const oldest = localPohRetries.keys().next().value;
    if (oldest) localPohRetries.delete(oldest);
  }
  localPohRetries.set(retryKey, { count: nextCount, expiresAt: now + 300_000 });
  return nextCount;
}

async function clearEdgePerAdPohRetry(
  cleanEmail: string,
  adId: string,
  body?: Record<string, unknown>,
): Promise<void> {
  const retryKey = `user:poh_retries:${cleanEmail}:${adId}`;
  const hadLocalRetry = localPohRetries.delete(retryKey);
  const maybeHadRemoteRetry =
    hadLocalRetry ||
    Boolean(body?.isPohRetry || body?.retryAttempt || Number(body?.pohRetryAttempt || 0) > 0);
  if (!maybeHadRemoteRetry) return;
  await upstashPipeline([["DEL", retryKey]]).catch(() => {});
}

export async function handleEarnClaim(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adId: string,
  cleanEmail: string,
  requestedEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const tokenCheck = await verifyEarnDwellAndTokens({
    adId,
    cleanEmail,
    requestedEmail,
    body,
  });
  if (!tokenCheck.ok) {
    if (tokenCheck.response.status === 403) {
      await Promise.resolve(
        supabase.rpc("increment_ad_fraud_intercepted_atomic", {
          p_ad_id: adId,
          p_delta: 1,
        }),
      ).catch(() => {});
    }
    return tokenCheck.response;
  }
  const viewDuration = tokenCheck.viewDuration;

  const rawVectors =
    body?.telemetry ?? body?.kinematicVectors ?? body?.vectors ?? body?.kinematics;
  const poh = evaluateKinematics(rawVectors);
  if (!poh.isHuman) {
    const retryAttempt = await incrementEdgePerAdPohRetry(cleanEmail, adId);
    if (retryAttempt > MAX_POH_RETRIES) {
      await Promise.resolve(
        supabase.rpc("increment_ad_fraud_intercepted_atomic", {
          p_ad_id: adId,
          p_delta: 1,
        }),
      ).catch(() => {});
      return jsonResponse(
        {
          success: false,
          code: "FRAUD_INTERCEPTED",
          retryable: false,
          intercepted: true,
          retryAttempt,
          maxRetries: MAX_POH_RETRIES,
          botScore: poh.botScore,
          reasons: poh.reasons,
          error: "Automated or fraudulent interaction blocked for this ad.",
        },
        403,
      );
    }

    const challengeType = POH_CHALLENGE_TYPES[retryAttempt % POH_CHALLENGE_TYPES.length];
    return jsonResponse(
      {
        success: false,
        code: "POH_RETRY",
        retryable: true,
        retryAttempt,
        maxRetries: MAX_POH_RETRIES,
        challengeType,
        botScore: poh.botScore,
        reasons: poh.reasons,
        error: "Verification incomplete. Please try the quick human check again.",
      },
      400,
    );
  }
  await clearEdgePerAdPohRetry(cleanEmail, adId, body);

  const { token: earnToken } = extractFeedTokenParams(body);
  const replayPrecheck = await checkEdgeEarnTokenReplay(cleanEmail, earnToken);
  if (!replayPrecheck.ok) {
    return jsonResponse(
      { success: false, code: replayPrecheck.code, error: replayPrecheck.error },
      replayPrecheck.status,
    );
  }

  const [{ data: adRow, error: adErr }, { data: preUserRow }] = await Promise.all([
    supabase
      .from("addsactive")
      .select("*")
      .eq("id", adId)
      .maybeSingle(),
    supabase
      .from("users")
      .select(
        "id, email, balance, monetization_clicks, monetized, has_cancelled_monetization, suspended_until, ad_account_status, attention_worth_score, atw_tier, is_affiliate, is_career",
      )
      .eq("email", cleanEmail)
      .maybeSingle(),
  ]);

  if (adErr || !adRow) {
    return jsonResponse({
      success: false,
      code: "CAMPAIGN_COMPLETED",
      error: "This campaign has ended.",
    });
  }

  if (
    adRow.is_admin_post ||
    !adRow.cost_per_impression ||
    Number(adRow.cost_per_impression) <= 0 ||
    !adRow.impressions ||
    Number(adRow.impressions) <= 0
  ) {
    return jsonResponse({
      success: false,
      code: "NO_BUDGET",
      error: "This is a platform post without an earning budget.",
    });
  }

  if (String(adRow.user_email || "").toLowerCase().trim() === cleanEmail) {
    return jsonResponse({
      success: false,
      code: "SELF_VIEW_REJECTED",
      error: "You cannot earn from your own campaign.",
    });
  }

  // Server-Side Poll Gate: Reject with HTTP 400 POLL_REQUIRED ("Vote to earn") without counting as fraud
  {
    let pollOpts: string[] = [];
    if (Array.isArray(adRow.poll_options)) {
      pollOpts = adRow.poll_options.map((o: unknown) => String(o ?? "").trim()).filter(Boolean);
    } else if (typeof adRow.poll_options === "string" && adRow.poll_options.trim().startsWith("[")) {
      try {
        const parsed = JSON.parse(adRow.poll_options);
        if (Array.isArray(parsed)) {
          pollOpts = parsed.map((o: unknown) => String(o ?? "").trim()).filter(Boolean);
        }
      } catch {}
    }

    if (pollOpts.length >= 2) {
      let hasVoted = false;
      const redisUrl = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
      const redisTok = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
      const pollKey = `poll:voted:${adId}:${cleanEmail}`;

      if (redisUrl && redisTok) {
        try {
          const rRes = await fetch(`${redisUrl.replace(/\/+$/, "")}/get/${encodeURIComponent(pollKey)}`, {
            headers: { Authorization: `Bearer ${redisTok}` },
          });
          if (rRes.ok) {
            const rJson = await rRes.json().catch(() => null);
            if (rJson && rJson.result !== null && rJson.result !== undefined && rJson.result !== "") {
              hasVoted = true;
            }
          }
        } catch {}
      }

      if (!hasVoted) {
        try {
          const { data: voteRow, error: voteErr } = await supabase
            .from("ad_poll_votes")
            .select("option_index")
            .eq("ad_id", adId)
            .eq("user_email", cleanEmail)
            .maybeSingle();
          if (!voteErr && voteRow && typeof voteRow.option_index === "number") {
            hasVoted = true;
          }
        } catch {}
      }

      if (!hasVoted) {
        return jsonResponse(
          {
            success: false,
            code: "POLL_REQUIRED",
            error: "Vote to earn",
          },
          400,
        );
      }
    }
  }

  const targetImpressions = Number(adRow.impressions || 0);
  const currentImpCount = Number(adRow.impression_count || 0);
  if (adRow.completed_at || (targetImpressions > 0 && currentImpCount >= targetImpressions)) {
    await archiveExhaustedAd(supabase, adRow, Math.max(currentImpCount, targetImpressions));
    return jsonResponse({
      success: false,
      code: "CAMPAIGN_COMPLETED",
      error: "This ad campaign has completed its impression budget.",
    });
  }

  // Enforce monetization BEFORE reserving an ad budget slot, burning earn tokens, or touching addsactive.impression_count
  if (preUserRow) {
    const preExempt = Boolean(
      preUserRow.is_affiliate || preUserRow.is_career || AFFILIATE_EMAILS.has(cleanEmail),
    );
    const preHasCancelled = Boolean(preUserRow.has_cancelled_monetization);
    const preIsMonetized =
      !preHasCancelled &&
      (preExempt ||
        ["true", "yes", "1", "t"].includes(String(preUserRow.monetized || "").toLowerCase().trim()) ||
        Number(preUserRow.monetization_clicks || 0) >= 500);
    if (!preIsMonetized) {
      return jsonResponse(
        {
          success: false,
          code: "MONETIZATION_REQUIRED",
          error: "Account is not yet monetized.",
        },
        403,
      );
    }
  }

  // Reserve ad budget in Redis + atomically burn earn token & pace lock right before DB claim
  const [budgetSlot, burnRes] = await Promise.all([
    reserveEdgeAdBudgetSlot(adId, adRow),
    burnEdgeEarnTokensAndPace(cleanEmail, replayPrecheck.tokenHash),
  ]);

  if (!burnRes.ok) {
    if (budgetSlot.reserved) await releaseEdgeAdBudgetSlot(adId);
    return jsonResponse(
      { success: false, code: burnRes.code, error: burnRes.error },
      burnRes.status,
    );
  }

  if (budgetSlot.exhausted) {
    await archiveExhaustedAd(supabase, adRow, Math.max(currentImpCount, targetImpressions));
    return jsonResponse({
      success: false,
      code: "CAMPAIGN_COMPLETED",
      error: "This ad campaign has completed its impression budget.",
    });
  }

  const rawCpi = Number(adRow.cost_per_impression);
  const clientBonusSeconds =
    typeof body?.bonusSeconds === "number" && Number.isFinite(body.bonusSeconds)
      ? body.bonusSeconds
      : 0;
  const serverMaxBonusSeconds = Math.max(0, Math.floor(viewDuration / 1000) - 16);
  const bonusSeconds = Math.max(0, Math.min(16, clientBonusSeconds, serverMaxBonusSeconds));
  const attentionSharePercent = 0.51 + (bonusSeconds / 16.0) * 0.34;
  const earnedRate = Math.round(rawCpi * attentionSharePercent * 100) / 100;
  const deviceId = String(body?.deviceId || "").trim() || null;

  let rpcResult: Record<string, unknown> | null = null;
  let rpcError: unknown = null;

  try {
    const res = await supabase.rpc("claim_ad_earning_atomic", {
      p_ad_id: adId,
      p_user_email: cleanEmail,
      p_expected_rate: earnedRate,
      p_device_id: deviceId,
      p_skip_ad_counter: budgetSlot.skipAdCounter,
    });
    rpcResult = res.data;
    rpcError = res.error;
  } catch (e) {
    rpcError = e;
  }

  if (!rpcError && rpcResult) {
    if (rpcResult.success === false) {
      if (budgetSlot.reserved) await releaseEdgeAdBudgetSlot(adId);
      const code = String(rpcResult.code || "EARN_REJECTED");
      const status =
        code === "ALREADY_EARNED" || code === "FREQUENCY_CAP_REACHED"
          ? 409
          : code === "ACCOUNT_DEACTIVATED" ||
            code === "USER_SUSPENDED" ||
            code === "MONETIZATION_REQUIRED"
          ? 403
          : 200;
      return jsonResponse(
        {
          success: false,
          code,
          error: String(rpcResult.error || "Unable to claim ad reward."),
          balance: rpcResult.new_balance ?? rpcResult.balance,
          clicks: rpcResult.new_clicks ?? rpcResult.clicks,
        },
        status,
      );
    }

    const nextImpCount = currentImpCount + 1;
    if (targetImpressions > 0 && nextImpCount >= targetImpressions) {
      await archiveExhaustedAd(supabase, adRow, nextImpCount);
    }

    let netCredited = Number(rpcResult.net_credited ?? rpcResult.credited ?? rpcResult.amount ?? 0);
    let finalBalance = Number(rpcResult.new_balance ?? rpcResult.balance ?? 0);

    if (!rpcResult.affiliate_credited && netCredited > 0) {
      await Promise.resolve(
        supabase.rpc("credit_affiliate_platform_share_atomic", {
          p_raw_cpi: rawCpi,
          p_ad_id: adId,
          p_earner_email: cleanEmail,
        }),
      ).catch(() => {});
    }

    let agentCommissionDeducted = 0;
    if (netCredited > 0) {
      try {
        const { data: commRes } = await supabase.rpc("apply_agent_commission_atomic", {
          p_earner_email: cleanEmail,
          p_gross_amount: netCredited,
          p_ad_id: adId,
        });
        if (commRes?.applied) {
          agentCommissionDeducted = Number(commRes.deducted ?? 0);
          netCredited = Number(commRes.net_earner_amount ?? netCredited);
          if (commRes.earner_new_balance !== undefined && commRes.earner_new_balance !== null) {
            finalBalance = Number(commRes.earner_new_balance);
          }
        }
      } catch {
        // Non-blocking commission fallback
      }
    }

    const rpcTxRef =
      typeof rpcResult.transaction_reference === "string" && rpcResult.transaction_reference.trim()
        ? rpcResult.transaction_reference.trim()
        : null;
    const baseMeta =
      rpcResult.earning_metadata && typeof rpcResult.earning_metadata === "object"
        ? { ...(rpcResult.earning_metadata as Record<string, unknown>) }
        : null;
    if (rpcTxRef && (agentCommissionDeducted > 0 || baseMeta?.brand_name === "Advertiser")) {
      try {
        const nextMeta = baseMeta ? { ...baseMeta } : {};
        let resolvedBrand = typeof nextMeta.brand_name === "string" ? nextMeta.brand_name : "Advertiser";
        if (resolvedBrand === "Advertiser" && typeof nextMeta.advertiser_email === "string" && nextMeta.advertiser_email) {
          try {
            const { data: advRow } = await supabase
              .from("users")
              .select('business_name, "firstName", username')
              .eq("email", String(nextMeta.advertiser_email).toLowerCase().trim())
              .maybeSingle();
            if (advRow) {
              const decFirst = await decryptSensitiveFieldEdge(advRow.firstName);
              const candidate =
                (advRow.business_name && !/^enc:v[12]:/.test(String(advRow.business_name))
                  ? String(advRow.business_name).trim()
                  : "") ||
                (decFirst && !/^enc:v[12]:/.test(decFirst) ? decFirst.trim() : "") ||
                (advRow.username ? String(advRow.username).replace(/^@+/, "").trim() : "");
              if (candidate) resolvedBrand = candidate;
            }
          } catch {}
        }
        nextMeta.brand_name = resolvedBrand;
        if (agentCommissionDeducted > 0) {
          nextMeta.agent_commission_deducted = agentCommissionDeducted;
          nextMeta.net_amount = netCredited;
        }
        const sourceLabel = typeof nextMeta.earning_source_label === "string" ? nextMeta.earning_source_label : "Ad View";
        const categoryLabel = typeof nextMeta.ad_category_label === "string" ? nextMeta.ad_category_label : "Business";
        await supabase
          .from("payments")
          .update({
            ...(agentCommissionDeducted > 0 ? { amount: netCredited } : {}),
            description: `Earned from ${resolvedBrand} (${categoryLabel} • ${sourceLabel})`,
            metadata: nextMeta,
          })
          .eq("reference", rpcTxRef)
          .eq("user_email", cleanEmail);
      } catch {}
    }

    // Pipeline post-earn Redis budget buffering, velocity history & cache sync
    const resultClicks = Number(rpcResult.new_clicks ?? rpcResult.clicks ?? 0);
    const postEarnCmds: Array<Array<string | number>> = [
      ["DEL", `user:profile:${cleanEmail}`],
      ["DEL", `monetize:status:v2:${cleanEmail}`],
      ["DEL", `monetize:status:${cleanEmail}`],
      ["SET", `user:live_clicks:v2:${cleanEmail}`, String(resultClicks), "EX", 86400],
      ["LPUSH", `user:earn_history:${cleanEmail}`, String(Date.now())],
      ["LTRIM", `user:earn_history:${cleanEmail}`, 0, 49],
      ["EXPIRE", `user:earn_history:${cleanEmail}`, 86400],
    ];
    if (budgetSlot.skipAdCounter) {
      postEarnCmds.push(["HINCRBY", "buffer:ad_impressions", adId, 1]);
    }
    if (netCredited > 0) {
      postEarnCmds.push(["INCR", `statement:ver:${cleanEmail}`]);
    }
    upstashPipeline(postEarnCmds).catch(() => {});

    const resultHasCancelled = Boolean(rpcResult.has_cancelled_monetization);
    const resultMonetized =
      !resultHasCancelled &&
      Boolean(rpcResult.monetized ?? rpcResult.is_monetized ?? resultClicks >= 500);
    const isExemptRpc = AFFILIATE_EMAILS.has(cleanEmail);
    const prevClicksRpc = Math.max(0, resultClicks - 1);
    const prevMonetizedRpc =
      typeof rpcResult.prev_monetized === "boolean"
        ? rpcResult.prev_monetized
        : prevClicksRpc >= 500;

    const rpcMilestoneRes = await checkAndInsertEdgeMilestoneNotifications(supabase, {
      email: cleanEmail,
      prevClicks: prevClicksRpc,
      prevMonetized: prevMonetizedRpc,
      prevAtwTier: typeof rpcResult.prev_atw_tier === "string" ? rpcResult.prev_atw_tier : undefined,
      nextClicks: resultClicks,
      nextMonetized: resultMonetized,
      nextAtwTier: typeof rpcResult.atw_tier === "string" ? rpcResult.atw_tier : undefined,
      attentionWorthScore:
        typeof rpcResult.attention_worth_score === "number"
          ? rpcResult.attention_worth_score
          : undefined,
      isExempt: isExemptRpc,
      hasCancelled: resultHasCancelled,
    });

    return jsonResponse({
      success: true,
      code: String(rpcResult.code || "EARN_SUCCESS"),
      amount: netCredited,
      net_credited: netCredited,
      raw_earn_rate: Number(rpcResult.raw_earn_rate ?? earnedRate),
      capped: Boolean(rpcResult.capped ?? rpcResult.is_capped),
      balance: finalBalance,
      clicks: resultClicks,
      atw_tier: rpcResult.atw_tier,
      atw_level: rpcResult.atw_level,
      holding_cap: rpcResult.holding_cap,
      attention_worth_score: rpcResult.attention_worth_score,
      monetized: resultMonetized,
      milestoneNotified:
        Boolean(rpcResult.monetization_notified || rpcResult.atw_notified) ||
        rpcMilestoneRes.monetizationNotified ||
        rpcMilestoneRes.atwNotified,
    });
  }

  // Direct DB Fallback when RPC itself failed/unavailable
  const { data: user, error: userErr } = await supabase
    .from("users")
    .select(
      "id, email, balance, monetization_clicks, monetized, has_cancelled_monetization, suspended_until, ad_account_status, attention_worth_score, atw_tier, is_affiliate, is_career",
    )
    .eq("email", cleanEmail)
    .maybeSingle();

  if (userErr || !user) return errorResponse("User profile not found.", 404);

  if (
    user.ad_account_status === "deactivated" ||
    user.ad_account_status === "banned" ||
    user.ad_account_status === "perm_banned" ||
    (user.suspended_until && new Date(user.suspended_until).getTime() > Date.now())
  ) {
    return jsonResponse(
      { success: false, code: "USER_SUSPENDED", error: "Account is currently restricted." },
      403,
    );
  }

  const isExempt = Boolean(user.is_affiliate || user.is_career || AFFILIATE_EMAILS.has(cleanEmail));
  const hasCancelled = Boolean(user.has_cancelled_monetization);
  const currentlyMonetized =
    !hasCancelled &&
    (isExempt ||
      ["true", "yes", "1", "t"].includes(String(user.monetized || "").toLowerCase().trim()) ||
      Number(user.monetization_clicks || 0) >= 500);

  if (!currentlyMonetized) {
    return jsonResponse(
      {
        success: false,
        code: "MONETIZATION_REQUIRED",
        error: "Account is not yet monetized.",
      },
      403,
    );
  }

  const freqCap = Math.max(1, Number(adRow.user_frequency_cap ?? adRow.frequency_cap ?? 1));
  const { data: existingImp } = await supabase
    .from("ad_impressions")
    .select("id, view_count, today_view_count, last_viewed_at")
    .eq("ad_id", adId)
    .eq("user_email", cleanEmail)
    .maybeSingle();

  const existingViews = Number(existingImp?.view_count || 0);
  if (existingViews >= freqCap) {
    return jsonResponse(
      { success: false, code: "ALREADY_EARNED", error: "You have already earned from this campaign." },
      409,
    );
  }

  const nextImpCount = currentImpCount + 1;
  const isNowExhausted = targetImpressions > 0 && nextImpCount >= targetImpressions;
  let adUpdQuery = supabase
    .from("addsactive")
    .update({
      impression_count: nextImpCount,
      completed_at: isNowExhausted ? new Date().toISOString() : adRow.completed_at,
    })
    .eq("id", adId);
  adUpdQuery = adRow.impression_count == null
    ? adUpdQuery.is("impression_count", null)
    : adUpdQuery.eq("impression_count", currentImpCount);
  const { data: updatedAd, error: adUpdErr } = await adUpdQuery.select("id").maybeSingle();

  if (adUpdErr || !updatedAd) {
    return jsonResponse(
      { success: false, code: "ALREADY_EARNED", error: "Impression slot claimed concurrently. Please refresh." },
      409,
    );
  }

  const nowIso = new Date().toISOString();
  const todayIso = nowIso.slice(0, 10);
  const lastDay = existingImp?.last_viewed_at ? String(existingImp.last_viewed_at).slice(0, 10) : "";
  if (existingImp?.id) {
    await supabase
      .from("ad_impressions")
      .update({
        view_count: existingViews + 1,
        today_view_count: lastDay === todayIso ? Number(existingImp.today_view_count || 0) + 1 : 1,
        last_viewed_at: nowIso,
      })
      .eq("id", existingImp.id);
  } else {
    await supabase.from("ad_impressions").insert([
      { ad_id: adId, user_email: cleanEmail, view_count: 1, today_view_count: 1, last_viewed_at: nowIso },
    ]);
  }

  const nextClicks = Number(user.monetization_clicks || 0) + 1;
  const atwAfter = computeAtwTierDetails({
    email: cleanEmail,
    clicks: nextClicks,
    attentionWorthScore: user.attention_worth_score,
    currentTier: user.atw_tier,
    isAffiliate: user.is_affiliate,
    isCareer: user.is_career,
  });

  const currentBal = Number(user.balance || 0);
  let netCredited = 0;
  let isCapped = false;
  if (currentlyMonetized) {
    if (atwAfter.isUnlimited) {
      netCredited = earnedRate;
    } else {
      const room = Math.max(0, atwAfter.holdingCap - currentBal);
      netCredited = Math.round(Math.min(earnedRate, room) * 100) / 100;
      isCapped = netCredited < earnedRate;
    }
  }

  const nextBalance = Math.round((currentBal + netCredited) * 100) / 100;
  const nextMonetized = hasCancelled ? "false" : currentlyMonetized || nextClicks >= 500 ? "true" : "false";

  await supabase
    .from("users")
    .update({
      balance: nextBalance,
      monetization_clicks: nextClicks,
      atw_tier: atwAfter.tier,
      monetized: nextMonetized,
      ...(nextMonetized === "true" && !currentlyMonetized ? { monetized_at: nowIso } : {}),
      last_active_at: nowIso,
    })
    .eq("id", user.id);

  const fbMilestoneRes = await checkAndInsertEdgeMilestoneNotifications(supabase, {
    email: cleanEmail,
    prevClicks: Number(user.monetization_clicks || 0),
    prevMonetized: currentlyMonetized,
    prevAtwTier: user.atw_tier,
    nextClicks,
    nextMonetized: nextMonetized === "true",
    nextAtwTier: atwAfter.tier,
    attentionWorthScore: user.attention_worth_score,
    isExempt,
    hasCancelled,
  });

  if (currentlyMonetized && netCredited > 0) {
    await Promise.resolve(
      supabase.rpc("credit_affiliate_platform_share_atomic", {
        p_raw_cpi: rawCpi,
        p_ad_id: adId,
        p_earner_email: cleanEmail,
      }),
    ).catch(() => {});
  }

  if (isNowExhausted) {
    await archiveExhaustedAd(supabase, adRow, nextImpCount);
  }

  if (netCredited > 0) {
    try {
      const fbTxRef = `earn_${adId.replace(/-/g, "").slice(0, 12)}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const adOwnerEmail = String(adRow.user_email || "").toLowerCase().trim();
      let brandName =
        (typeof adRow.custom_brand_name === "string" && !/^enc:v[12]:/.test(adRow.custom_brand_name)
          ? adRow.custom_brand_name.trim()
          : "") ||
        (typeof adRow.custom_sponsor_name === "string" && !/^enc:v[12]:/.test(adRow.custom_sponsor_name)
          ? adRow.custom_sponsor_name.trim()
          : "");
      if (!brandName && adOwnerEmail) {
        const { data: advRow } = await supabase
          .from("users")
          .select('business_name, "firstName", username')
          .eq("email", adOwnerEmail)
          .maybeSingle();
        if (advRow) {
          brandName =
            (advRow.business_name && !/^enc:v[12]:/.test(String(advRow.business_name)) ? String(advRow.business_name).trim() : "") ||
            (advRow.firstName && !/^enc:v[12]:/.test(String(advRow.firstName)) ? String(advRow.firstName).trim() : "") ||
            (advRow.username ? String(advRow.username).replace(/^@+/, "").trim() : "");
        }
      }
      if (!brandName) {
        brandName =
          (typeof adRow.product_name === "string" ? adRow.product_name.trim() : "") ||
          (adRow.is_admin_post ? "Paayh" : "Advertiser");
      }

      let isBidded = Boolean(adRow.is_bidded);
      if (!isBidded) {
        const { data: bidRow } = await supabase
          .from("bidded_ads")
          .select("id")
          .eq("ad_id", adId)
          .eq("is_active", true)
          .maybeSingle();
        if (bidRow?.id) isBidded = true;
      }

      let isPoll = Array.isArray(adRow.poll_options) && adRow.poll_options.filter(Boolean).length >= 2;
      if (!isPoll) {
        const { data: voteRow } = await supabase
          .from("ad_poll_votes")
          .select("option_index")
          .eq("ad_id", adId)
          .eq("user_email", cleanEmail)
          .maybeSingle();
        if (voteRow && typeof voteRow.option_index === "number") isPoll = true;
      }

      const categoryKey = String(adRow.ad_type || "business").toLowerCase().trim() || "business";
      const categoryLabels: Record<string, string> = {
        individual: "Individual",
        creators_and_artist: "Creators and Artist",
        business: "Business",
        product_sales: "Product Sales",
        government: "Government",
        politics: "Politics",
        religion: "Religion (Legacy)",
      };
      const categoryLabel =
        categoryLabels[categoryKey] ||
        categoryKey.split("_").filter(Boolean).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(" ");
      const sourceKind = isBidded && isPoll ? "bidded_poll" : isBidded ? "bidded_ad" : isPoll ? "poll" : "ad";
      const sourceLabel =
        isBidded && isPoll
          ? "Bidded Ad • From Poll"
          : isBidded
          ? "Bidded Ad"
          : isPoll
          ? "From Poll"
          : "Ad View";

      await supabase.from("payments").insert({
        user_email: cleanEmail,
        reference: fbTxRef,
        amount: netCredited,
        currency: "NGN",
        status: "success",
        type: "earning",
        description: `Earned from ${brandName} (${categoryLabel} • ${sourceLabel})`,
        metadata: {
          ad_id: adId,
          transaction_id: fbTxRef,
          brand_name: brandName,
          advertiser_email: adOwnerEmail,
          ad_category: categoryKey,
          ad_category_label: categoryLabel,
          is_bidded: isBidded,
          is_poll: isPoll,
          earning_source: sourceKind,
          earning_source_label: sourceLabel,
          raw_cpi: rawCpi,
          gross_amount: netCredited,
        },
      });
    } catch {}
  }

  return jsonResponse({
    success: true,
    code: "EARN_SUCCESS",
    amount: netCredited,
    net_credited: netCredited,
    raw_earn_rate: earnedRate,
    capped: isCapped,
    balance: nextBalance,
    clicks: nextClicks,
    atw_tier: atwAfter.tier,
    atw_level: atwAfter.tierLevel,
    holding_cap: atwAfter.isUnlimited ? null : atwAfter.holdingCap,
    attention_worth_score: atwAfter.score,
    monetized: nextMonetized === "true",
    milestoneNotified: fbMilestoneRes.monetizationNotified || fbMilestoneRes.atwNotified,
  });
}

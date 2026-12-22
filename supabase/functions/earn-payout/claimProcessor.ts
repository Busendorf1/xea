import { AFFILIATE_EMAILS, jsonResponse } from "../_shared/cors.ts";
import { evaluateKinematics } from "../_shared/kinematics.ts";
import { checkAndInsertEdgeMilestoneNotifications } from "../_shared/milestoneNotifications.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { computeCampaignBroadeningPlanEdge } from "../_shared/targetingRank.ts";
import {
  acquireEdgeEarnClaimLockAndPace,
  archiveExhaustedAd,
  checkEdgeEarnTokenReplay,
  commitEdgeEarnTokens,
  extractFeedTokenParams,
  releaseEdgeEarnClaimLockAndPace,
  verifyEarnDwellAndTokens,
} from "./tokenAndArchive.ts";
import {
  checkPollVoteSatisfiedEdge,
  clearEdgePerAdPohRetry,
  enrichRpcEarningPaymentMetadata,
  incrementEdgePerAdPohRetry,
  MAX_POH_RETRIES,
  POH_CHALLENGE_TYPES,
  releaseEdgeAdBudgetSlot,
  reserveEdgeAdBudgetSlot,
} from "./claimGuards.ts";
import {
  executeDirectDbEarnFallback,
  type FallbackEarningPaymentContext,
} from "./claimFallback.ts";

async function insertFallbackEarningPayment(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  ctx: FallbackEarningPaymentContext,
): Promise<void> {
  const { adId, cleanEmail, adOwnerEmail, brandName, categoryKey, isBidded, isPoll, rawCpi, netCredited } = ctx;
  const fbTxRef = `earn_${adId.replace(/-/g, "").slice(0, 12)}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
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
        "id, email, balance, monetization_clicks, monetized, has_cancelled_monetization, suspended_until, ad_account_status, attention_worth_score, atw_tier, is_affiliate, is_career, mutuals",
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

  const adOwnerLower = String(adRow.user_email || "").toLowerCase().trim();
  const rawMutualTargets = Array.isArray(adRow.mutual_targets)
    ? adRow.mutual_targets
    : typeof adRow.mutual_targets === "string"
      ? adRow.mutual_targets
          .trim()
          .replace(/^\{|\}$/g, "")
          .split(",")
          .map((s: string) => s.trim().replace(/^["']+|["']+$/g, ""))
      : [];
  const rawViewerMutuals = Array.isArray(preUserRow?.mutuals)
    ? preUserRow.mutuals
    : typeof preUserRow?.mutuals === "string"
      ? preUserRow.mutuals
          .trim()
          .replace(/^\{|\}$/g, "")
          .split(",")
          .map((s: string) => s.trim().replace(/^["']+|["']+$/g, ""))
      : [];
  const isMutualTargetViewer =
    rawMutualTargets.some(
      (entry: unknown) => String(entry ?? "").toLowerCase().trim() === cleanEmail,
    ) ||
    Boolean(
      adOwnerLower &&
        rawViewerMutuals.some(
          (entry: unknown) => String(entry ?? "").toLowerCase().trim() === adOwnerLower,
        ),
    );
  if (isMutualTargetViewer) {
    return jsonResponse(
      {
        success: false,
        code: "MUTUAL_AD_NOT_EARNABLE",
        error: "Mutual ads do not pay earning rewards.",
      },
      400,
    );
  }

  // Server-Side Poll Gate: Reject with HTTP 400 POLL_REQUIRED ("Vote to earn") without counting as fraud
  const pollSatisfied = await checkPollVoteSatisfiedEdge(supabase, adId, cleanEmail, adRow);
  if (!pollSatisfied) {
    return jsonResponse(
      {
        success: false,
        code: "POLL_REQUIRED",
        error: "Vote to earn",
      },
      400,
    );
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

  // Enforce unified strict retargeting cadence (`24h / dailyUserCap`) matching Feed & SQL
  const edgePlan = computeCampaignBroadeningPlanEdge(adRow);
  const edgeDailyRetargetCap = Math.max(1, edgePlan.dailyUserCap);
  const edgeSpacingMs = edgePlan.minSpacingMs;
  const edgeEarnCdKey = `ad:earn_cd:${cleanEmail}:${adId}`;
  if (edgePlan.effectiveUserCap > 1) {
    const cdRes = await upstashPipeline([["GET", edgeEarnCdKey]]).catch(() => null);
    const cdVal = cdRes?.[0]?.result;
    if (cdVal) {
      const nextAt = Number(cdVal);
      if (Number.isFinite(nextAt) && nextAt > Date.now()) {
        const retryAfterSeconds = Math.max(1, Math.ceil((nextAt - Date.now()) / 1000));
        return jsonResponse(
          {
            success: false,
            code: "RETARGET_COOLDOWN",
            error: "Retarget earn reward is spaced across 24 hours. Please try again later.",
            retryAfterSeconds,
          },
          429,
        );
      }
    } else {
      try {
        const { data: cdImp } = await supabase
          .from("ad_impressions")
          .select("view_count, last_viewed_at")
          .eq("ad_id", adId)
          .eq("user_email", cleanEmail)
          .maybeSingle();
        if (Number(cdImp?.view_count || 0) > 0 && cdImp?.last_viewed_at) {
          const lastMs = new Date(String(cdImp.last_viewed_at)).getTime();
          const elapsedMs = Date.now() - lastMs;
          if (Number.isFinite(lastMs) && elapsedMs + 120_000 < edgeSpacingMs) {
            const retryAfterSeconds = Math.max(1, Math.ceil((lastMs + edgeSpacingMs - Date.now()) / 1000));
            return jsonResponse(
              {
                success: false,
                code: "RETARGET_COOLDOWN",
                error: "Retarget earn reward is spaced across 24 hours. Please try again later.",
                retryAfterSeconds,
              },
              429,
            );
          }
        }
      } catch {
        // Non-fatal: continue if ad_impressions lookup unavailable
      }
    }
  }

  // Reserve ad budget in Redis + acquire owner-token claim & pace lock (do NOT burn earn/feed/progress tokens until claim succeeds!)
  const [budgetSlot, lockRes] = await Promise.all([
    reserveEdgeAdBudgetSlot(adId, adRow),
    acquireEdgeEarnClaimLockAndPace(cleanEmail, replayPrecheck.tokenHash),
  ]);

  if (!lockRes.ok) {
    if (budgetSlot.reserved) await releaseEdgeAdBudgetSlot(adId);
    return jsonResponse(
      { success: false, code: lockRes.code, error: lockRes.error },
      lockRes.status,
    );
  }

  if (budgetSlot.exhausted) {
    if (lockRes.lockedInRedis) {
      await releaseEdgeEarnClaimLockAndPace(cleanEmail, replayPrecheck.tokenHash, lockRes.lockOwner);
    }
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
  const serverMaxBonusSeconds = Math.max(0, Math.floor(viewDuration / 1000) - 20);
  const bonusSeconds = Math.max(0, Math.min(20, clientBonusSeconds, serverMaxBonusSeconds));
  const attentionSharePercent = 0.492 + (bonusSeconds / 20.0) * 0.328;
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
      if (code === "ALREADY_EARNED") {
        await commitEdgeEarnTokens(cleanEmail, replayPrecheck.tokenHash, lockRes.lockOwner);
      } else if (lockRes.lockedInRedis) {
        await releaseEdgeEarnClaimLockAndPace(cleanEmail, replayPrecheck.tokenHash, lockRes.lockOwner);
      }
      const status =
        code === "ALREADY_EARNED" ||
        code === "FREQUENCY_CAP_REACHED" ||
        code === "SLOTS_RESERVED"
          ? 409
          : code === "RETARGET_COOLDOWN"
          ? 429
          : code === "MUTUAL_AD_NOT_EARNABLE"
          ? 400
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

    // Commit permanent earn/feed/progress token burns ONLY after claim_ad_earning_atomic succeeds
    await commitEdgeEarnTokens(cleanEmail, replayPrecheck.tokenHash, lockRes.lockOwner);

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
      await enrichRpcEarningPaymentMetadata({
        supabase,
        cleanEmail,
        rpcTxRef,
        baseMeta,
        agentCommissionDeducted,
        netCredited,
      });
    }

    // Pipeline post-earn Redis budget buffering, velocity history & cache sync
    const resultClicks = Number(rpcResult.new_clicks ?? rpcResult.clicks ?? 0);
    const postEarnCmds: Array<Array<string | number>> = [
      ["DEL", `user:profile:${cleanEmail}`],
      ["DEL", `monetize:status:v2:${cleanEmail}`],
      ["DEL", `monetize:status:${cleanEmail}`],
      ["SET", `user:live_clicks:v2:${cleanEmail}`, String(resultClicks), "EX", 86400],
      ["SET", `user:last_earn_at:${cleanEmail}`, String(Date.now()), "EX", 1800],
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
    if (edgePlan.effectiveUserCap > 1) {
      const resolvedSpacingMs = Math.max(
        300_000,
        Number(rpcResult.min_spacing_ms ?? edgeSpacingMs) || edgeSpacingMs,
      );
      const spacingTtlSec = Math.max(60, Math.floor(resolvedSpacingMs / 1000) - 120);
      const nextAtMs = Date.now() + resolvedSpacingMs - 120_000;
      postEarnCmds.push(["SET", edgeEarnCdKey, String(nextAtMs), "EX", spacingTtlSec]);
    }
    await upstashPipeline(postEarnCmds).catch(() => {});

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
      views: typeof rpcResult.views_used === "number" ? rpcResult.views_used : rpcResult.views,
      cap: typeof rpcResult.max_views === "number" ? rpcResult.max_views : rpcResult.cap,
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

  // Only fall back to direct DB updates when the RPC itself is not deployed yet (42883/PGRST202).
  // On transient DB errors or timeouts, fail closed (503) so non-atomic balance updates can never clobber concurrent wallet writes.
  const rpcErrRec = (rpcError && typeof rpcError === "object" ? (rpcError as Record<string, unknown>) : null);
  const rpcErrCode = String(rpcErrRec?.code || "");
  const rpcErrMsg = String(rpcErrRec?.message || rpcError || "").toLowerCase();
  const isMissingRpcFn =
    rpcErrCode === "42883" ||
    rpcErrCode === "PGRST202" ||
    rpcErrMsg.includes("could not find the function") ||
    (rpcErrMsg.includes("claim_ad_earning_atomic") && rpcErrMsg.includes("does not exist"));

  if (!isMissingRpcFn) {
    if (budgetSlot.reserved) await releaseEdgeAdBudgetSlot(adId);
    if (lockRes.lockedInRedis) {
      await releaseEdgeEarnClaimLockAndPace(cleanEmail, replayPrecheck.tokenHash, lockRes.lockOwner);
    }
    console.error("claim_ad_earning_atomic transient failure (failing closed):", rpcErrMsg || "no result");
    return jsonResponse(
      {
        success: false,
        code: "SERVICE_UNAVAILABLE",
        error: "Reward processing is temporarily busy. Please try again in a moment.",
      },
      503,
    );
  }

  // Direct DB Fallback ONLY when RPC function has not yet been migrated
  const fallbackRes = await executeDirectDbEarnFallback({
    supabase,
    adId,
    cleanEmail,
    adRow,
    currentImpCount,
    targetImpressions,
    rawCpi,
    earnedRate,
    onRecordPayment: (ctx) => insertFallbackEarningPayment(supabase, ctx),
  });
  if (fallbackRes.ok) {
    await commitEdgeEarnTokens(cleanEmail, replayPrecheck.tokenHash, lockRes.lockOwner);
    await upstashPipeline([
      ["SET", `user:last_earn_at:${cleanEmail}`, String(Date.now()), "EX", 1800],
    ]).catch(() => {});
  } else {
    if (budgetSlot.reserved) await releaseEdgeAdBudgetSlot(adId);
    if (lockRes.lockedInRedis) {
      await releaseEdgeEarnClaimLockAndPace(cleanEmail, replayPrecheck.tokenHash, lockRes.lockOwner);
    }
  }
  return fallbackRes;
}

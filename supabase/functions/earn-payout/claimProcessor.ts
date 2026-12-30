import { evaluateEarningVelocity } from "../_shared/botDetection.ts";
import { resolveBufferShardKeyEdge } from "../_shared/bufferShards.ts";
import {
  buildGeoPipelineCommandsEdge,
  extractViewerGeoFromHeadersEdge,
  reconcileGeoTailEdge,
  scheduleGeoDeltaEdge,
} from "../_shared/geoDistribution.ts";
import { AFFILIATE_EMAILS, isAdminEmail, jsonResponse } from "../_shared/cors.ts";
import { evaluateKinematics } from "../_shared/kinematics.ts";
import { recordLedgerSealEdge } from "../_shared/ledgerSeal.ts";
import { checkAndInsertEdgeMilestoneNotifications } from "../_shared/milestoneNotifications.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";
import { computeCampaignBroadeningPlanEdge } from "../_shared/targetingRank.ts";
import {
  acquireEdgeEarnClaimLockAndPace,
  archiveExhaustedAd,
  buildEdgeTelemetryReplayKeys,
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
  type FallbackRecordedPayment,
} from "./claimFallback.ts";

async function insertFallbackEarningPayment(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  ctx: FallbackEarningPaymentContext,
  deferSeal = false,
): Promise<FallbackRecordedPayment> {
  const {
    adId,
    cleanEmail,
    adOwnerEmail,
    senderUserId,
    recipientUserId,
    recipientBalanceKobo,
    brandName,
    categoryKey,
    isBidded,
    isPoll,
    rawCpi,
    netCredited,
  } = ctx;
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

  const metadata = {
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
  };

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const safeRecipientUserId =
    typeof recipientUserId === "string" && UUID_RE.test(recipientUserId.trim())
      ? recipientUserId.trim().toLowerCase()
      : null;

  // MANDATORY statement row insert — throw on error so caller rolls back balance
  const payInsertRes = await supabase.from("payments").insert({
    user_email: cleanEmail,
    ...(safeRecipientUserId ? { user_id: safeRecipientUserId } : {}),
    reference: fbTxRef,
    amount: netCredited,
    currency: "NGN",
    status: "success",
    type: "earning",
    description: `Earned from ${brandName} (${categoryLabel} • ${sourceLabel})`,
    metadata,
  });
  if (payInsertRes?.error) {
    throw new Error(`payments.insert failed: ${payInsertRes.error.message || JSON.stringify(payInsertRes.error)}`);
  }

  // Balanced double-entry ledger write (`_debit` + `_credit`)
  // Isolated in its own try/catch so a failure AFTER `payments.insert` succeeded
  // logs loudly instead of triggering a balance rollback that leaves an orphan
  // `status: 'success'` statement row (matching Web `lib/earn/claimFallback.ts`).
  const payerEmail = adOwnerEmail ? adOwnerEmail.toLowerCase().trim() : "platform@paayh.com";
  const amountKobo = Math.round(netCredited * 100);
  if (amountKobo > 0) {
    let doubleEntryFailure: unknown = null;
    try {
      const rpcRes = await supabase.rpc("write_double_entry_ledger_pair", {
        p_base_reference: fbTxRef,
        p_sender_email: payerEmail,
        p_recipient_email: cleanEmail,
        p_amount_kobo: amountKobo,
        p_sender_user_id: senderUserId ?? null,
        p_recipient_user_id: recipientUserId ?? null,
        p_sender_balance_kobo: null,
        p_recipient_balance_kobo: recipientBalanceKobo ?? null,
        p_metadata: { ...metadata, source_type: "ad_earning" },
      });
      const rpcErr = rpcRes?.error as { code?: string; message?: string } | null | undefined;
      if (rpcErr) {
        const code = String(rpcErr.code || "");
        const msg = String(rpcErr.message || "").toLowerCase();
        const isMissingHelper =
          code === "42883" ||
          code === "PGRST202" ||
          msg.includes("could not find the function") ||
          msg.includes("does not exist");
        if (!isMissingHelper) {
          doubleEntryFailure = rpcErr;
        } else {
          const directRes = await supabase.from("ledger_entries").insert([
            {
              reference: `${fbTxRef}_debit`,
              sender_email: payerEmail,
              recipient_email: cleanEmail,
              amount_kobo: amountKobo,
              entry_type: "DEBIT",
              status: "POSTED",
              metadata: { ...metadata, source_type: "ad_earning", leg: "debit", base_reference: fbTxRef },
            },
            {
              reference: `${fbTxRef}_credit`,
              sender_email: payerEmail,
              recipient_email: cleanEmail,
              amount_kobo: amountKobo,
              entry_type: "CREDIT",
              status: "POSTED",
              metadata: { ...metadata, source_type: "ad_earning", leg: "credit", base_reference: fbTxRef },
            },
          ]);
          if (directRes?.error) {
            doubleEntryFailure = directRes.error;
          }
        }
      }
    } catch (leErr) {
      doubleEntryFailure = leErr;
    }

    if (doubleEntryFailure) {
      console.error(
        "Edge fallback double-entry ledger_entries write failed (statement row preserved):",
        doubleEntryFailure,
      );
    }
  }

  // Tamper-evident chained HMAC-SHA-256 seal (`op_type = 'earning'`)
  // Deferred when caller runs apply_agent_commission_atomic right after so seal matches final net & fee.
  if (!deferSeal) {
    try {
      const seal = await recordLedgerSealEdge(supabase, {
        reference: fbTxRef,
        userEmail: cleanEmail,
        opType: "earning",
        grossAmountNgn: netCredited,
        netAmountNgn: netCredited,
        totalFeeNgn: 0,
        bankCode: "",
        accountLast4: "",
      });
      if (seal && !seal.persisted) {
        console.error("CRITICAL: Edge fallback earning HMAC seal not persisted:", {
          fbTxRef,
          cleanEmail,
          error: seal.error,
        });
      }
    } catch (sealErr) {
      console.error("CRITICAL: Edge fallback earning HMAC seal exception:", {
        fbTxRef,
        cleanEmail,
        error: sealErr instanceof Error ? sealErr.message : String(sealErr),
      });
    }
  }

  return {
    reference: fbTxRef,
    metadata,
    brandName,
    categoryLabel,
    sourceLabel,
  };
}

async function finalizeFallbackEarningPayment(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  params: {
    recorded: FallbackRecordedPayment | null;
    grossAmountNgn: number;
    netAmountNgn: number;
    agentCommissionDeducted: number;
  },
): Promise<void> {
  const { recorded, grossAmountNgn, netAmountNgn, agentCommissionDeducted } = params;
  if (!recorded) return;

  if (agentCommissionDeducted > 0) {
    try {
      const nextMeta: Record<string, unknown> = {
        ...recorded.metadata,
        agent_commission_deducted: agentCommissionDeducted,
        net_amount: netAmountNgn,
      };
      const { error: patchErr } = await supabase
        .from("payments")
        .update({
          amount: netAmountNgn,
          description: `Earned from ${recorded.brandName} (${recorded.categoryLabel} • ${recorded.sourceLabel})`,
          metadata: nextMeta,
        })
        .eq("reference", recorded.reference)
        .eq("user_email", cleanEmail);
      if (patchErr) {
        console.error("Failed to patch Edge fallback earning statement after commission:", {
          reference: recorded.reference,
          cleanEmail,
          error: patchErr.message || patchErr,
        });
      }
    } catch (patchEx) {
      console.error("Exception patching Edge fallback earning statement after commission:", {
        reference: recorded.reference,
        cleanEmail,
        error: patchEx instanceof Error ? patchEx.message : String(patchEx),
      });
    }
  }

  try {
    const seal = await recordLedgerSealEdge(supabase, {
      reference: recorded.reference,
      userEmail: cleanEmail,
      opType: "earning",
      grossAmountNgn: Math.max(grossAmountNgn, netAmountNgn),
      netAmountNgn: Math.max(0, netAmountNgn),
      totalFeeNgn: Math.max(0, agentCommissionDeducted),
      bankCode: "",
      accountLast4: "",
    });
    if (seal && !seal.persisted) {
      console.error("CRITICAL: Edge fallback earning HMAC seal not persisted:", {
        fbTxRef: recorded.reference,
        cleanEmail,
        error: seal.error,
      });
    }
  } catch (sealErr) {
    console.error("CRITICAL: Edge fallback earning HMAC seal exception:", {
      fbTxRef: recorded.reference,
      cleanEmail,
      error: sealErr instanceof Error ? sealErr.message : String(sealErr),
    });
  }
}

export async function handleEarnClaim(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adId: string,
  cleanEmail: string,
  requestedEmail: string,
  body: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
  supabaseReadOnlyArg?: any,
  req?: Request,
): Promise<Response> {
  const readOnlyClient = supabaseReadOnlyArg || supabase;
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

  const respondPohRetryOrFraud = async (
    reasons: string[],
    botScore: number,
  ): Promise<Response> => {
    const retryAttempt = await incrementEdgePerAdPohRetry(cleanEmail, adId, supabase);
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
          botScore,
          reasons,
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
        botScore,
        reasons,
        error: "Verification incomplete. Please try the quick human check again.",
      },
      400,
    );
  };

  const rawVectors =
    body?.telemetry ?? body?.kinematicVectors ?? body?.vectors ?? body?.kinematics;
  const poh = evaluateKinematics(rawVectors, { minTapSamples: 3 });
  if (!poh.isHuman) {
    return await respondPohRetryOrFraud(poh.reasons, poh.botScore);
  }

  const { token: earnToken } = extractFeedTokenParams(body);
  const {
    primary: telemetryReplayKey,
    coarse: telemetryReplayCoarseKey,
    extraKeys: telemetryExtraKeys = [],
  } = await buildEdgeTelemetryReplayKeys(cleanEmail, adId, rawVectors);
  if (!telemetryReplayKey) {
    return jsonResponse(
      {
        success: false,
        code: "REPLAY_GUARD_UNAVAILABLE",
        error: "Replay verification temporarily unavailable. Please try again in a moment.",
      },
      503,
    );
  }
  const replayPrecheck = await checkEdgeEarnTokenReplay(
    cleanEmail,
    earnToken,
    telemetryReplayKey,
    telemetryReplayCoarseKey,
    telemetryExtraKeys,
    supabase,
  );
  if (!replayPrecheck.ok) {
    if (replayPrecheck.code === "TELEMETRY_REPLAY") {
      return await respondPohRetryOrFraud(["Synthetic or replayed interaction detected."], 90);
    }
    return jsonResponse(
      { success: false, code: replayPrecheck.code, error: replayPrecheck.error },
      replayPrecheck.status,
    );
  }

  // Reuse L2 Redis `ad:detail:${adId}` for non-authoritative campaign metadata pre-check
  // (SQL `claim_ad_earning_atomic` remains the authoritative ACID gatekeeper for live status/rate/budget).
  // `preUserRow` stays on primary `supabase` so balance/suspension/monetization checks are never stale.
  // deno-lint-ignore no-explicit-any
  let cachedAdRow: any = null;
  try {
    const adCacheRes = await upstashPipeline([["GET", `ad:detail:${adId}`]], 600);
    const rawAd = adCacheRes?.[0]?.result;
    if (typeof rawAd === "string" && rawAd) {
      const parsedAd = JSON.parse(rawAd);
      if (
        parsedAd &&
        typeof parsedAd === "object" &&
        !Array.isArray(parsedAd) &&
        String(parsedAd.id || "") === adId &&
        !parsedAd.completed_at &&
        parsedAd.is_paused !== true &&
        Number(parsedAd.cost_per_impression) > 0 &&
        Number(parsedAd.impressions) > 0 &&
        typeof parsedAd.user_email === "string" &&
        "poll_options" in parsedAd &&
        "mutual_targets" in parsedAd
      ) {
        const stmt = String(parsedAd.admin_statement || "").toUpperCase();
        if (!stmt.startsWith("REJECTED:") && !stmt.startsWith("BLOCKED:")) {
          cachedAdRow = parsedAd;
        }
      }
    }
  } catch {
    // Non-fatal: fall back to DB lookup
  }

  const adRowFromCache = Boolean(cachedAdRow);
  const [adQueryRes, { data: preUserRow }] = await Promise.all([
    cachedAdRow
      ? Promise.resolve({ data: cachedAdRow, error: null })
      : readOnlyClient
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
  // deno-lint-ignore no-explicit-any
  const adRow: any = adQueryRes?.data ?? null;
  const adErr = adQueryRes?.error ?? null;

  if (adErr || !adRow) {
    return jsonResponse(
      {
        success: false,
        code: "CAMPAIGN_COMPLETED",
        error: "This campaign has ended.",
      },
      400,
    );
  }

  if (adRow.is_ad_credit_campaign === true || adRow.unmonetized_only === true) {
    if (replayPrecheck.progressAlreadyCounted) {
      await commitEdgeEarnTokens(
        cleanEmail,
        replayPrecheck.tokenHash,
        "",
        telemetryReplayKey,
        telemetryReplayCoarseKey,
        telemetryExtraKeys,
        supabase,
        Boolean(replayPrecheck.usedDb),
      ).catch(() => {});
      return jsonResponse({
        success: true,
        result: 0,
        amount: 0,
        earnedAmount: 0,
        clicks: Math.max(0, Number(preUserRow?.monetization_clicks || 0)),
        clicksCount: Math.max(0, Number(preUserRow?.monetization_clicks || 0)),
        views: 1,
        cap: Math.max(1, Number(adRow.user_frequency_cap || 1)),
        isAdCreditCampaign: true,
        duplicate: true,
        monetizationUnlocked: false,
      });
    }
    let { data: cRes, error: cErr } = await supabase.rpc(
      "record_unmonetized_credit_ad_view_atomic",
      { p_ad_id: adId, p_viewer_email: cleanEmail, p_use_shards: true },
    );
    if (
      cErr &&
      (String(cErr.code || "") === "PGRST202" ||
        String(cErr.code || "") === "42883" ||
        String(cErr.message || "").toLowerCase().includes("p_use_shards"))
    ) {
      const retry = await supabase.rpc("record_unmonetized_credit_ad_view_atomic", {
        p_ad_id: adId,
        p_viewer_email: cleanEmail,
      });
      cRes = retry.data;
      cErr = retry.error;
    }
    if (cErr || !cRes || cRes.success === false) {
      const code = String(cRes?.code || "AD_CREDIT_UNMONETIZED_ONLY");
      const status =
        code === "AD_CREDIT_UNMONETIZED_ONLY" || code === "ACCOUNT_DEACTIVATED"
          ? 403
          : code === "AD_NOT_FOUND"
          ? 404
          : code === "CAMPAIGN_EXPIRED" || code === "CAMPAIGN_COMPLETED"
          ? 400
          : 500;
      return jsonResponse(
        {
          success: false,
          code,
          error: String(cRes?.error || "Unable to record ad-credit view."),
        },
        status,
      );
    }
    await commitEdgeEarnTokens(
      cleanEmail,
      replayPrecheck.tokenHash,
      "",
      telemetryReplayKey,
      telemetryReplayCoarseKey,
      telemetryExtraKeys,
      supabase,
      Boolean(replayPrecheck.usedDb),
    ).catch(() => {});
    if (cRes.campaignCompleted) {
      // Do NOT call archiveExhaustedAd before shards drain; rollover/expiry batch drains shards,
      // writes ad_credit_summary, notifies advertiser once, and archives cleanly.
      await upstashPipeline([
        ["DEL", `ad:detail:${adId}`],
        ["DEL", `ad:public:status:${adId}`],
        ["INCR", "feed:pool:version"],
      ]).catch(() => {});
    }
    return jsonResponse({
      success: true,
      result: 0,
      amount: 0,
      earnedAmount: 0,
      clicks: Number(cRes.liveClicks || 0),
      clicksCount: Number(cRes.liveClicks || 0),
      views: Number(cRes.atomicViews || 1),
      cap: Number(cRes.atomicCap || 1),
      isAdCreditCampaign: true,
      monetizationUnlocked: Boolean(cRes.monetizationUnlocked),
    });
  }

  if (
    adRow.is_admin_post ||
    !adRow.cost_per_impression ||
    Number(adRow.cost_per_impression) <= 0 ||
    !adRow.impressions ||
    Number(adRow.impressions) <= 0
  ) {
    return jsonResponse(
      {
        success: false,
        code: "NO_BUDGET",
        error: "This is a platform post without an earning budget.",
      },
      400,
    );
  }

  if (String(adRow.user_email || "").toLowerCase().trim() === cleanEmail) {
    return jsonResponse(
      {
        success: false,
        code: "SELF_VIEW_REJECTED",
        error: "You cannot earn from your own campaign.",
      },
      400,
    );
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
  const completedAtMs = adRow.completed_at ? new Date(String(adRow.completed_at)).getTime() : NaN;
  const isFinalSeenCompletion = Boolean(
    replayPrecheck.progressAlreadyCounted &&
      !replayPrecheck.mutualOnlyProgress &&
      !adRow.is_paused &&
      !adRow.is_admin_post &&
      targetImpressions > 0 &&
      currentImpCount === targetImpressions &&
      Number.isFinite(completedAtMs) &&
      Date.now() - completedAtMs <= 10 * 60_000,
  );
  if (
    !adRowFromCache &&
    ((adRow.completed_at && !isFinalSeenCompletion) ||
      ((!replayPrecheck.progressAlreadyCounted || replayPrecheck.mutualOnlyProgress) &&
        targetImpressions > 0 &&
        currentImpCount >= targetImpressions))
  ) {
    await archiveExhaustedAd(supabase, adRow, Math.max(currentImpCount, targetImpressions));
    return jsonResponse(
      {
        success: false,
        code: "CAMPAIGN_COMPLETED",
        error: "This ad campaign has completed its impression budget.",
      },
      400,
    );
  }

  // Enforce monetization BEFORE reserving an ad budget slot, burning earn tokens, or touching addsactive.impression_count
  let isDbTableExempt = false;
  if (preUserRow) {
    let preExempt = Boolean(
      preUserRow.is_affiliate ||
        preUserRow.is_career ||
        isAdminEmail(cleanEmail) ||
        AFFILIATE_EMAILS.has(cleanEmail),
    );
    const preHasCancelled = Boolean(preUserRow.has_cancelled_monetization);
    let preIsMonetized =
      !preHasCancelled &&
      (preExempt ||
        ["true", "yes", "1", "t"].includes(String(preUserRow.monetized || "").toLowerCase().trim()) ||
        Number(preUserRow.monetization_clicks || 0) >= 500);
    // DB-driven RBAC/affiliate table parity (only queried in the rare case a user looks unmonetized)
    if (!preIsMonetized && !preHasCancelled) {
      try {
        const [{ data: roleRow }, { data: affRow }] = await Promise.all([
          supabase
            .from("admin_roles")
            .select("email")
            .eq("email", cleanEmail)
            .eq("is_active", true)
            .maybeSingle(),
          supabase
            .from("platform_affiliates")
            .select("email")
            .eq("email", cleanEmail)
            .eq("is_active", true)
            .maybeSingle(),
        ]);
        if (roleRow?.email || affRow?.email) {
          isDbTableExempt = true;
          preExempt = true;
          preIsMonetized = true;
        }
      } catch {
        // Non-fatal: SQL claim_ad_earning_atomic remains authoritative
      }
    }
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
  let edgeEffectiveUserCap = Math.max(1, Number(edgePlan.effectiveUserCap || 1));
  let edgeDailyRetargetCap = Math.max(1, edgePlan.dailyUserCap);
  let edgeSpacingMs = edgePlan.minSpacingMs;
  if (adRow?.retarget_spec && typeof adRow.retarget_spec === "object" && !Array.isArray(adRow.retarget_spec)) {
    const uuidReEdge = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const rSpec = adRow.retarget_spec as Record<string, unknown>;
    const rAdvId = typeof rSpec.advertiserId === "string" ? rSpec.advertiserId.trim().toLowerCase() : "";
    const rMode = String(rSpec.mode || "").trim().toLowerCase();
    const rFreq = Math.max(1, Math.min(5_000_000, Math.floor(Number(rSpec.savedFrequencyCap ?? rSpec.saved_frequency_cap ?? 1) || 1)));
    const rTargetCount =
      rMode === "custom"
        ? Math.max(1, Math.min(5_000_000, Math.floor(Number(rSpec.targetCount ?? rSpec.target_count ?? 1) || 1)))
        : null;
    const adOwnerUserId =
      typeof adRow.user_id === "string" && uuidReEdge.test(adRow.user_id.trim())
        ? adRow.user_id.trim().toLowerCase()
        : adOwnerLower && uuidReEdge.test(rAdvId) && rFreq > edgeEffectiveUserCap
          ? await resolveUserIdByEmailEdge(supabase, adOwnerLower).catch(() => null)
          : null;
    const preViewerId =
      typeof preUserRow?.id === "string" && uuidReEdge.test(preUserRow.id.trim())
        ? preUserRow.id.trim().toLowerCase()
        : await resolveUserIdByEmailEdge(supabase, cleanEmail).catch(() => null);
    if (
      (rMode === "all" || rMode === "all_plus_new" || rMode === "custom") &&
      uuidReEdge.test(rAdvId) &&
      adOwnerUserId &&
      adOwnerUserId === rAdvId &&
      preViewerId &&
      preViewerId !== rAdvId &&
      rFreq > edgeEffectiveUserCap &&
      typeof supabase?.rpc === "function"
    ) {
      try {
        const [{ data: matchRows, error: matchErr }, enrolledRes] = await Promise.all([
          supabase.rpc("match_viewer_saved_audiences", {
            p_viewer_id: preViewerId,
            p_advertiser_ids: [rAdvId],
          }),
          rMode === "custom"
            ? Promise.resolve(supabase.rpc("get_saved_audience_enrolled_counts", { p_ad_ids: [adId] })).catch(() => ({ data: null, error: null }))
            : Promise.resolve({ data: null, error: null }),
        ]);
        const enrolledRows = Array.isArray((enrolledRes as { data?: unknown })?.data)
          ? ((enrolledRes as { data: Array<Record<string, unknown>> }).data)
          : [];
        const enrolledCount = enrolledRows.length > 0
          ? Math.max(0, Math.floor(Number(enrolledRows[0]?.enrolled_count || 0) || 0))
          : 0;
        if (!matchErr && Array.isArray(matchRows) && matchRows.length > 0) {
          const m = matchRows[0] as Record<string, unknown>;
          const mFlags = Number(m.flags || 0) || 0;
          const mCta = Number(m.cta_mask || 0) || 0;
          const mCat = Number(m.category_mask || 0) || 0;
          const mViews = Number(m.view_count || 0) || 0;
          const inc = Math.max(0, Math.floor(Number(rSpec.includeMask ?? rSpec.include_mask ?? 0) || 0)) & 2047;
          const anyM = Math.max(0, Math.floor(Number(rSpec.anyMask ?? rSpec.any_mask ?? 0) || 0)) & 2047;
          const exc = (Math.max(0, Math.floor(Number(rSpec.excludeMask ?? rSpec.exclude_mask ?? 0) || 0)) & 2047) & ~inc;
          const ctaM = Math.max(0, Math.floor(Number(rSpec.ctaMask ?? rSpec.cta_mask ?? 0) || 0)) & 2047;
          const catM = Math.max(0, Math.floor(Number(rSpec.categoryMask ?? rSpec.category_mask ?? 0) || 0)) & 63;
          const minV = Math.max(1, Math.floor(Number(rSpec.minViews ?? rSpec.min_views ?? 1) || 1));
          const recD = Number(rSpec.recencyDays ?? rSpec.recency_days ?? 0);
          const useEng = ((inc & 2046) !== 0) || (anyM > 0 && (anyM & 1) === 0) || ctaM !== 0;
          const tsRaw = useEng ? (m.last_engaged_at ?? m.last_seen_at) : m.last_seen_at;
          const recOk = !(Number.isFinite(recD) && recD > 0) || (tsRaw && Date.parse(String(tsRaw)) >= Date.now() - Math.min(365, Math.floor(recD)) * 86_400_000);
          const hasFirstSeen = Object.prototype.hasOwnProperty.call(m, "first_seen_at");
          const adCreatedRaw = (adRow as Record<string, unknown>).created_at;
          const adCutoffMs = adCreatedRaw ? Date.parse(String(adCreatedRaw)) : NaN;
          const firstSeenOk =
            !hasFirstSeen || !Number.isFinite(adCutoffMs)
              ? true
              : m.first_seen_at
                ? Date.parse(String(m.first_seen_at)) < adCutoffMs
                : false;
          let customSlotOk = rTargetCount === null || enrolledCount < rTargetCount;
          if (!customSlotOk && rTargetCount !== null) {
            try {
              let vq = supabase
                .from("ad_impressions")
                .select("view_count")
                .eq("ad_id", adId);
              vq = preViewerId ? vq.eq("user_id", preViewerId) : vq.eq("user_email", cleanEmail);
              const { data: vImp } = await vq.maybeSingle();
              if (Number(vImp?.view_count || 0) > 0) {
                customSlotOk = true;
              }
            } catch {}
          }
          const matched =
            customSlotOk &&
            firstSeenOk &&
            (mFlags & inc) === inc &&
            (anyM === 0 || (mFlags & anyM) !== 0) &&
            (exc === 0 || (mFlags & exc) === 0) &&
            (ctaM === 0 || (mCta & ctaM) !== 0) &&
            (catM === 0 || (mCat & catM) !== 0) &&
            (minV <= 1 || mViews >= minV) &&
            Boolean(recOk);
          if (matched) {
            const safeDaysPre = Math.max(1, Math.min(365, Math.floor(Number(adRow.campaign_days ?? 1) || 1)));
            edgeEffectiveUserCap = Math.min(5_000_000, Math.max(edgeEffectiveUserCap, rFreq));
            edgeDailyRetargetCap = Math.max(edgeDailyRetargetCap, Math.ceil(edgeEffectiveUserCap / safeDaysPre));
            const rawSpace = Math.floor(86_400_000 / Math.max(1, edgeDailyRetargetCap));
            edgeSpacingMs =
              edgeDailyRetargetCap > 12
                ? Math.max(5 * 60_000, rawSpace)
                : Math.max(2 * 3600_000, Math.min(86_400_000, rawSpace));
          }
        }
      } catch {}
    }
  }
  const edgeEarnCdKey = `ad:earn_cd:${cleanEmail}:${adId}`;
  if (edgeEffectiveUserCap > 1) {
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
        const cdUserId = await resolveUserIdByEmailEdge(supabase, cleanEmail);
        let cdQ = supabase
          .from("ad_impressions")
          .select("view_count, earned_count, last_earned_at, total_earned, last_viewed_at")
          .eq("ad_id", adId);
        cdQ = cdUserId ? cdQ.eq("user_id", cdUserId) : cdQ.eq("user_email", cleanEmail);
        let cdRes = await cdQ.maybeSingle();
        if (cdRes?.error) {
          let fbQ = supabase
            .from("ad_impressions")
            .select("view_count, total_earned, last_viewed_at")
            .eq("ad_id", adId);
          fbQ = cdUserId ? fbQ.eq("user_id", cdUserId) : fbQ.eq("user_email", cleanEmail);
          cdRes = await fbQ.maybeSingle();
        }
        const cdImp = cdRes?.data as Record<string, unknown> | null | undefined;
        const lastEarnedRaw =
          cdImp?.last_earned_at ||
          (Number(cdImp?.total_earned || 0) > 0 ? cdImp?.last_viewed_at : null);
        if (lastEarnedRaw) {
          const lastMs = new Date(String(lastEarnedRaw)).getTime();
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

  // Enforce account suspension + earning velocity & cooldown parity with Web `lib/earn/redisSync.ts`
  // BEFORE reserving budget slots, locking/burning tokens, pushing history, or calling claim_ad_earning_atomic.
  const nowMs = Date.now();
  const isExemptAccount = Boolean(
    isAdminEmail(cleanEmail) ||
      preUserRow?.is_affiliate ||
      preUserRow?.is_career ||
      isDbTableExempt ||
      AFFILIATE_EMAILS.has(cleanEmail),
  );
  if (!isExemptAccount) {
    if (preUserRow?.suspended_until) {
      const suspendedMs = new Date(String(preUserRow.suspended_until)).getTime();
      if (Number.isFinite(suspendedMs) && suspendedMs > nowMs) {
        return jsonResponse(
          {
            success: false,
            code: "COOLDOWN_ACTIVE",
            cooldownUntil: String(preUserRow.suspended_until),
            cooldownType: "review_hours",
            error: "Account is currently under review or suspended.",
          },
          403,
        );
      }
    }

    const cooldownKey = `user:cooldown:${cleanEmail}`;
    const historyKey = `user:earn_history:${cleanEmail}`;
    const violationsKey = `user:violations:${cleanEmail}`;
    const velPipe = await upstashPipeline([
      ["GET", cooldownKey],
      ["LRANGE", historyKey, 0, 19],
      ["GET", violationsKey],
    ]).catch(() => null);

    if (
      Array.isArray(velPipe) &&
      velPipe.length >= 3 &&
      !velPipe[0]?.error &&
      !velPipe[1]?.error &&
      !velPipe[2]?.error
    ) {
      const cachedCooldownRaw = velPipe[0]?.result;
      if (typeof cachedCooldownRaw === "string" && cachedCooldownRaw.trim()) {
        try {
          const parsedCd = JSON.parse(cachedCooldownRaw) as {
            cooldownUntil?: unknown;
            cooldownType?: unknown;
          };
          const cdUntil = typeof parsedCd?.cooldownUntil === "string" ? parsedCd.cooldownUntil : "";
          const cdMs = cdUntil ? new Date(cdUntil).getTime() : NaN;
          if (Number.isFinite(cdMs) && cdMs > nowMs) {
            return jsonResponse({
              success: false,
              code: "COOLDOWN_ACTIVE",
              cooldownUntil: cdUntil,
              cooldownType:
                parsedCd?.cooldownType === "review_hours" ? "review_hours" : "pacing_15m",
              error: "Earning is currently in cooldown.",
              message: "Earning is currently in cooldown.",
            });
          }
        } catch {
          // Malformed cooldown payload ignored
        }
      }

      const rawHistory = Array.isArray(velPipe[1]?.result) ? velPipe[1].result : [];
      const lastEarnTimestamps = rawHistory
        .map((t) => Number.parseInt(String(t), 10))
        .filter((n) => !Number.isNaN(n))
        .reverse();
      const consecutivePacingViolations =
        Number.parseInt(String(velPipe[2]?.result ?? "0"), 10) || 0;

      const velocityResult = evaluateEarningVelocity(nowMs, {
        lastEarnTimestamps,
        consecutivePacingViolations,
      });

      if (velocityResult.isBotSuspect && velocityResult.cooldownDurationMinutes) {
        const cooldownMinutes = velocityResult.cooldownDurationMinutes;
        const cooldownUntil = new Date(nowMs + cooldownMinutes * 60 * 1000).toISOString();
        const cooldownType = velocityResult.cooldownType || "pacing_15m";

        await upstashPipeline([
          [
            "SET",
            cooldownKey,
            JSON.stringify({ cooldownUntil, cooldownType }),
            "EX",
            cooldownMinutes * 60,
          ],
          ["INCR", violationsKey],
          ["EXPIRE", violationsKey, 7 * 24 * 3600],
          ["DEL", `user:profile:${cleanEmail}`],
        ]).catch(() => {});

        if (cooldownType === "review_hours") {
          try {
            const suspRes = await supabase
              .from("users")
              .update({ suspended_until: cooldownUntil })
              .eq("email", cleanEmail);
            if (suspRes?.error) {
              console.error("Failed to persist suspended_until on review_hours escalation:", {
                cleanEmail,
                error: suspRes.error.message || suspRes.error,
              });
            }
          } catch (suspErr) {
            console.error("Exception persisting suspended_until on review_hours escalation:", {
              cleanEmail,
              error: suspErr instanceof Error ? suspErr.message : String(suspErr),
            });
          }
        }

        return jsonResponse({
          success: false,
          code: "COOLDOWN_ACTIVE",
          cooldownUntil,
          cooldownType,
          error: velocityResult.reason || "Pacing limit reached.",
          message: "Pacing limit reached.",
        });
      }
    }
  }

  // Reserve ad budget in Redis + acquire owner-token claim, pace & telemetry lock (do NOT permanently burn until claim succeeds!)
  // Rec #15: When used:feed_progress was already burned for this exact feed token (via seen, click, or poll vote),
  // that action already decremented ad:budget_rem and counted the impression + monetization_clicks.
  const progressAlreadyCounted = Boolean(replayPrecheck.progressAlreadyCounted);
  const mutualOnlyProgress = Boolean(replayPrecheck.mutualOnlyProgress);
  const paidImpressionAlreadyCounted = progressAlreadyCounted && !mutualOnlyProgress;
  const [budgetSlot, lockRes] = await Promise.all([
    paidImpressionAlreadyCounted
      ? Promise.resolve({ reserved: false, exhausted: false, skipAdCounter: true })
      : reserveEdgeAdBudgetSlot(adId, adRow),
    acquireEdgeEarnClaimLockAndPace(
      cleanEmail,
      replayPrecheck.tokenHash,
      telemetryReplayKey,
      telemetryReplayCoarseKey,
      telemetryExtraKeys,
      supabase,
    ),
  ]);

  if (!lockRes.ok) {
    if (budgetSlot.reserved) await releaseEdgeAdBudgetSlot(adId);
    if (lockRes.code === "TELEMETRY_REPLAY") {
      return await respondPohRetryOrFraud(["Synthetic or replayed interaction detected."], 90);
    }
    return jsonResponse(
      { success: false, code: lockRes.code, error: lockRes.error },
      lockRes.status,
    );
  }

  if (budgetSlot.exhausted) {
    if (lockRes.lockedInRedis || lockRes.lockedInDb) {
      await releaseEdgeEarnClaimLockAndPace(
        cleanEmail,
        replayPrecheck.tokenHash,
        lockRes.lockOwner,
        telemetryReplayKey,
        telemetryReplayCoarseKey,
        telemetryExtraKeys,
        supabase,
        Boolean(lockRes.lockedInDb),
      );
    }
    await archiveExhaustedAd(supabase, adRow, Math.max(currentImpCount, targetImpressions));
    return jsonResponse(
      {
        success: false,
        code: "CAMPAIGN_COMPLETED",
        error: "This ad campaign has completed its impression budget.",
      },
      400,
    );
  }

  const rawCpi = Number(adRow.cost_per_impression);
  const clientBonusSeconds =
    typeof body?.bonusSeconds === "number" && Number.isFinite(body.bonusSeconds)
      ? body.bonusSeconds
      : 0;
  const serverMaxBonusSeconds = Math.max(0, Math.floor(viewDuration / 1000) - 20);
  const bonusSeconds = Math.max(0, Math.min(20, Math.floor(clientBonusSeconds), serverMaxBonusSeconds));
  const attentionSharePercent = 0.492 + (bonusSeconds / 20.0) * 0.328;
  const earnedRate = Math.round(rawCpi * attentionSharePercent * 100) / 100;
  const deviceId = String(body?.deviceId || "").trim() || null;

  let rpcResult: Record<string, unknown> | null = null;
  let rpcError: unknown = null;

  try {
    // SQL computes payout strictly from addsactive.cost_per_impression + bounded p_bonus_seconds
    // and ignores p_expected_rate (passed as null on 7/6-arg calls; sent strictly on legacy 5-arg retry).
    const isSigMismatch = (err: unknown): boolean => {
      const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
      const code = String(rec?.code || "");
      const msg = String(rec?.message || err || "").toLowerCase();
      return (
        code === "42883" ||
        code === "PGRST202" ||
        msg.includes("could not find the function")
      );
    };

    let res = progressAlreadyCounted
      ? await supabase.rpc("claim_ad_earning_atomic", {
          p_ad_id: adId,
          p_user_email: cleanEmail,
          p_expected_rate: null,
          p_device_id: deviceId,
          p_skip_ad_counter: true,
          p_bonus_seconds: bonusSeconds,
          p_skip_progress_counter: true,
        })
      : await supabase.rpc("claim_ad_earning_atomic", {
          p_ad_id: adId,
          p_user_email: cleanEmail,
          p_expected_rate: null,
          p_device_id: deviceId,
          p_skip_ad_counter: budgetSlot.skipAdCounter,
          p_bonus_seconds: bonusSeconds,
        });

    // Pre-Rec #15 6-arg fallback if p_skip_progress_counter is not yet deployed
    if (res.error && progressAlreadyCounted && isSigMismatch(res.error)) {
      res = await supabase.rpc("claim_ad_earning_atomic", {
        p_ad_id: adId,
        p_user_email: cleanEmail,
        p_expected_rate: null,
        p_device_id: deviceId,
        p_skip_ad_counter: true,
        p_bonus_seconds: bonusSeconds,
      });
    }

    // Legacy pre-Rec #11 5-arg fallback
    if (res.error && isSigMismatch(res.error)) {
      res = await supabase.rpc("claim_ad_earning_atomic", {
        p_ad_id: adId,
        p_user_email: cleanEmail,
        p_expected_rate: earnedRate,
        p_device_id: deviceId,
        p_skip_ad_counter: budgetSlot.skipAdCounter,
      });
    }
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
        await clearEdgePerAdPohRetry(cleanEmail, adId, body);
        await commitEdgeEarnTokens(
          cleanEmail,
          replayPrecheck.tokenHash,
          lockRes.lockOwner,
          telemetryReplayKey,
          telemetryReplayCoarseKey,
          telemetryExtraKeys,
          supabase,
          Boolean(lockRes.lockedInDb),
        );
      } else if (lockRes.lockedInRedis || lockRes.lockedInDb) {
        await releaseEdgeEarnClaimLockAndPace(
          cleanEmail,
          replayPrecheck.tokenHash,
          lockRes.lockOwner,
          telemetryReplayKey,
          telemetryReplayCoarseKey,
          telemetryExtraKeys,
          supabase,
          Boolean(lockRes.lockedInDb),
        );
      }
      const status =
        code === "CONCURRENT_CLAIM" || code === "RETARGET_COOLDOWN"
          ? 429
          : code === "SLOTS_RESERVED"
          ? 409
          : code === "ACCOUNT_DEACTIVATED" ||
            code === "USER_SUSPENDED" ||
            code === "MONETIZATION_REQUIRED"
          ? 403
          : code === "CAMPAIGN_NOT_FOUND" ||
            code === "AD_NOT_FOUND" ||
            code === "USER_NOT_FOUND"
          ? 404
          : 400;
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

    // Commit permanent earn/feed/progress/telemetry token burns ONLY after claim_ad_earning_atomic succeeds
    await clearEdgePerAdPohRetry(cleanEmail, adId, body);
    await commitEdgeEarnTokens(
      cleanEmail,
      replayPrecheck.tokenHash,
      lockRes.lockOwner,
      telemetryReplayKey,
      telemetryReplayCoarseKey,
      telemetryExtraKeys,
      supabase,
      Boolean(lockRes.lockedInDb),
    );

    const rawRpcImpVal = rpcResult.impression_count ?? rpcResult.new_impression_count;
    const rawRpcImpNum =
      typeof rawRpcImpVal === "number"
        ? rawRpcImpVal
        : typeof rawRpcImpVal === "string" && rawRpcImpVal.trim() !== ""
          ? Number(rawRpcImpVal)
          : NaN;
    const nextImpCount =
      Number.isFinite(rawRpcImpNum) && rawRpcImpNum >= 0 ? rawRpcImpNum : currentImpCount + 1;
    if (targetImpressions > 0 && nextImpCount >= targetImpressions) {
      await archiveExhaustedAd(supabase, adRow, nextImpCount);
    }

    const parseFiniteNumber = (v: unknown): number | null => {
      if (typeof v === "number") return Number.isFinite(v) ? v : null;
      if (typeof v === "string" && v.trim() !== "") {
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      }
      return null;
    };
    const parseMonetizedFlag = (v: unknown): boolean =>
      v === true ||
      ["true", "yes", "1", "t"].includes(String(v ?? "").toLowerCase().trim());

    let netCredited = Number(rpcResult.net_credited ?? rpcResult.credited ?? rpcResult.amount ?? 0);
    const parsedBalance = parseFiniteNumber(rpcResult.new_balance ?? rpcResult.balance);
    const hasValidBalance = parsedBalance !== null;
    let finalBalance = parsedBalance ?? 0;
    const resultClicks = Number(rpcResult.new_clicks ?? rpcResult.clicks ?? 0);
    const resultHasCancelled = parseMonetizedFlag(rpcResult.has_cancelled_monetization);
    const rawResultMonetized = rpcResult.is_monetized ?? rpcResult.monetized;
    const resultMonetized =
      !resultHasCancelled &&
      (rawResultMonetized === undefined || rawResultMonetized === null
        ? resultClicks >= 500
        : parseMonetizedFlag(rawResultMonetized));

    if (!rpcResult.affiliate_credited && resultMonetized && netCredited > 0) {
      await Promise.resolve(
        supabase.rpc("credit_affiliate_platform_share_atomic", {
          p_raw_cpi: rawCpi,
          p_ad_id: adId,
          p_earner_email: cleanEmail,
        }),
      ).catch(() => {});
    }

    const commissionAppliedAtomically = Boolean(rpcResult.agent_commission_applied);
    const parsedAtomicCommAmount = commissionAppliedAtomically
      ? parseFiniteNumber(rpcResult.agent_commission_amount)
      : null;
    const atomicCommAmount =
      parsedAtomicCommAmount !== null && parsedAtomicCommAmount > 0 ? parsedAtomicCommAmount : 0;
    const parsedAtomicGross = commissionAppliedAtomically
      ? parseFiniteNumber(rpcResult.gross_credited)
      : null;
    const grossEarnedBeforeAgent =
      commissionAppliedAtomically && parsedAtomicGross !== null && parsedAtomicGross >= netCredited
        ? parsedAtomicGross
        : commissionAppliedAtomically
        ? Math.round((netCredited + atomicCommAmount) * 100) / 100
        : netCredited;
    let agentCommissionDeducted = atomicCommAmount;
    let uplineAgentEmail: string | null =
      commissionAppliedAtomically &&
      atomicCommAmount > 0 &&
      typeof rpcResult.agent_email === "string" &&
      rpcResult.agent_email.trim()
        ? rpcResult.agent_email.toLowerCase().trim()
        : null;
    if (
      !commissionAppliedAtomically &&
      resultMonetized &&
      netCredited > 0 &&
      hasValidBalance
    ) {
      try {
        const { data: commRes, error: commErr } = await supabase.rpc(
          "apply_agent_commission_atomic",
          {
            p_earner_email: cleanEmail,
            p_gross_amount: netCredited,
            p_ad_id: adId,
          },
        );
        if (commErr) {
          console.warn("apply_agent_commission_atomic RPC error:", commErr);
        } else if (commRes?.applied) {
          const parsedDeducted = parseFiniteNumber(commRes.deducted);
          agentCommissionDeducted = parsedDeducted !== null && parsedDeducted > 0 ? parsedDeducted : 0;
          const parsedNet = parseFiniteNumber(commRes.net_earner_amount);
          if (parsedNet !== null && parsedNet >= 0) {
            netCredited = parsedNet;
          }
          const parsedEarnerBal = parseFiniteNumber(commRes.earner_new_balance);
          if (parsedEarnerBal !== null && parsedEarnerBal >= 0) {
            finalBalance = parsedEarnerBal;
          }
          if (typeof commRes.agent1_email === "string" && commRes.agent1_email.trim()) {
            uplineAgentEmail = commRes.agent1_email.toLowerCase().trim();
          }
        }
      } catch {
        // Non-blocking commission fallback
      }
    }

    // Throttle upline agent cache invalidation (5s gate per upline) matching Web lib/agent/agentCommission.ts
    if (uplineAgentEmail) {
      try {
        const gateRes = await upstashPipeline([
          ["SET", `agent:inv_gate:${uplineAgentEmail}`, "1", "EX", 5, "NX"],
        ]).catch(() => null);
        const shouldNotifyUpline = !gateRes || gateRes[0]?.result === "OK";
        const agentInvCmds: Array<Array<string | number>> = [
          ["DEL", `agent:upline_fast:${cleanEmail}`],
          ["DEL", `agent:net_cache:${cleanEmail}`],
        ];
        if (shouldNotifyUpline) {
          agentInvCmds.push(
            ["DEL", `user:profile:${uplineAgentEmail}`],
            ["DEL", `agent:upline_fast:${uplineAgentEmail}`],
            ["DEL", `agent:net_cache:${uplineAgentEmail}`],
          );
        }
        await upstashPipeline(agentInvCmds).catch(() => {});
      } catch {
        // Non-blocking cache invalidation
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
    const needsAmountUpdate = !commissionAppliedAtomically && agentCommissionDeducted > 0;
    const needsBrandUpdate = baseMeta?.brand_name === "Advertiser";
    if (rpcTxRef && (needsAmountUpdate || needsBrandUpdate)) {
      await enrichRpcEarningPaymentMetadata({
        supabase,
        cleanEmail,
        rpcTxRef,
        baseMeta,
        agentCommissionDeducted,
        netCredited,
        skipAmountUpdate: commissionAppliedAtomically,
      });
    }

    // Tamper-evident chained HMAC-SHA-256 seal (`op_type = 'earning'`)
    if (rpcTxRef && grossEarnedBeforeAgent > 0 && resultMonetized) {
      try {
        const seal = await recordLedgerSealEdge(supabase, {
          reference: rpcTxRef,
          userEmail: cleanEmail,
          opType: "earning",
          grossAmountNgn: Math.max(grossEarnedBeforeAgent, netCredited),
          netAmountNgn: Math.max(0, netCredited),
          totalFeeNgn: Math.max(0, agentCommissionDeducted),
          bankCode: "",
          accountLast4: "",
        });
        if (seal && !seal.persisted) {
          console.error("CRITICAL: Edge earning HMAC seal not persisted:", {
            rpcTxRef,
            cleanEmail,
            error: seal.error,
          });
        }
      } catch (sealErr) {
        console.error("CRITICAL: Edge earning HMAC seal exception:", {
          rpcTxRef,
          cleanEmail,
          error: sealErr instanceof Error ? sealErr.message : String(sealErr),
        });
      }
    }

    // Pipeline post-earn Redis budget buffering, velocity history & full Web-parity cache sync
    const nowIsoPost = new Date().toISOString();
    const todayDatePost = nowIsoPost.slice(0, 10);
    const atomicViewsPost =
      typeof rpcResult.views_used === "number"
        ? rpcResult.views_used
        : Number(rpcResult.views ?? rpcResult.ad_views ?? 1);
    const atomicCapPost = Math.max(
      1,
      Number(rpcResult.max_views ?? rpcResult.cap ?? edgePlan.effectiveUserCap ?? 1),
    );
    const rpcStagePost = Number(rpcResult.broadening_stage ?? 0);
    const remainingHeadroomPost = rpcStagePost >= 2 ? 0 : rpcStagePost === 1 ? 1 : 2;
    const permanentCapPost = Math.min(5_000_000, atomicCapPost + remainingHeadroomPost);
    const reachedCapPost = atomicViewsPost >= permanentCapPost;

    const postEarnCmds: Array<Array<string | number>> = [
      ["DEL", `user:profile:${cleanEmail}`],
      ["DEL", `monetize:status:v2:${cleanEmail}`],
      ["DEL", `monetize:status:${cleanEmail}`],
      ["DEL", `statement:payments:${cleanEmail}`],
      ["DEL", `statement:withdrawals:${cleanEmail}`],
      ["DEL", `statement:all:${cleanEmail}`],
      ["INCR", `statement:ver:${cleanEmail}`],
      ["SET", `user:live_clicks:v2:${cleanEmail}`, String(resultClicks), "EX", 86400 * 30],
      ["SET", `user:last_earn_at:${cleanEmail}`, String(Date.now()), "EX", 1800],
      ...(!paidImpressionAlreadyCounted
        ? ([
            ["HINCRBY", `user:freq:${cleanEmail}:${todayDatePost}`, adId, 1],
            ["EXPIRE", `user:freq:${cleanEmail}:${todayDatePost}`, 86400 * 2],
            ["HINCRBY", `user:freq_lifetime:${cleanEmail}`, adId, 1],
            ["EXPIRE", `user:freq_lifetime:${cleanEmail}`, 86400 * 60],
            ["HINCRBY", `user:pacing:${cleanEmail}:${todayDatePost}`, adId, 1],
            ["EXPIRE", `user:pacing:${cleanEmail}:${todayDatePost}`, 86400],
            ["HSET", `user:last_viewed:${cleanEmail}`, adId, nowIsoPost],
            ["EXPIRE", `user:last_viewed:${cleanEmail}`, 86400 * 60],
          ] as Array<Array<string | number>>)
        : []),
    ];
    if (mutualOnlyProgress && replayPrecheck.tokenHash) {
      postEarnCmds.push(["SET", `used:feed_progress_paid:${replayPrecheck.tokenHash}`, "1", "EX", 7500, "NX"]);
    }
    if (reachedCapPost) {
      postEarnCmds.push(
        ["SADD", `earned:ads:${cleanEmail}`, adId],
        ["EXPIRE", `earned:ads:${cleanEmail}`, 86400 * 30],
        ["SADD", `seen:ads:${cleanEmail}`, adId],
        ["EXPIRE", `seen:ads:${cleanEmail}`, 86400 * 60],
      );
    }
    if (!isExemptAccount) {
      postEarnCmds.push(
        ["LPUSH", `user:earn_history:${cleanEmail}`, String(nowMs)],
        ["LTRIM", `user:earn_history:${cleanEmail}`, 0, 19],
        ["EXPIRE", `user:earn_history:${cleanEmail}`, 86400],
      );
    }
    if (budgetSlot.skipAdCounter && !paidImpressionAlreadyCounted) {
      postEarnCmds.push(["HINCRBY", resolveBufferShardKeyEdge("buffer:{ad_impressions}", adId), adId, 1]);
    }
    const earnViewerGeo = extractViewerGeoFromHeadersEdge(req);
    const earnGeoCmds = !paidImpressionAlreadyCounted
      ? buildGeoPipelineCommandsEdge(adId, earnViewerGeo, "view", 1)
      : [];
    const earnGeoStartIdx = postEarnCmds.length;
    if (earnGeoCmds.length > 0) {
      postEarnCmds.push(...earnGeoCmds);
    }
    if (Math.max(edgeEffectiveUserCap, atomicCapPost) > 1) {
      const resolvedSpacingMs = Math.max(
        300_000,
        Number(rpcResult.min_spacing_ms ?? edgeSpacingMs) || edgeSpacingMs,
      );
      const spacingTtlSec = Math.max(60, Math.floor(resolvedSpacingMs / 1000) - 120);
      const nextAtMs = Date.now() + resolvedSpacingMs - 120_000;
      postEarnCmds.push(["SET", edgeEarnCdKey, String(nextAtMs), "EX", spacingTtlSec]);
    }
    const postEarnRes = await upstashPipeline(postEarnCmds).catch(() => null);
    if (earnGeoCmds.length > 0) {
      const geoEntries = Array.isArray(postEarnRes)
        ? postEarnRes.slice(earnGeoStartIdx, earnGeoStartIdx + earnGeoCmds.length)
        : [];
      reconcileGeoTailEdge(supabase, adId, earnViewerGeo, "view", earnGeoCmds, geoEntries);
    }

    const isExemptRpc = Boolean(
      typeof rpcResult.is_exempt === "boolean"
        ? rpcResult.is_exempt
        : preUserRow?.is_affiliate ||
            preUserRow?.is_career ||
            isAdminEmail(cleanEmail) ||
            AFFILIATE_EMAILS.has(cleanEmail),
    );
    const prevClicksRpc = rpcResult.progress_skipped
      ? resultClicks
      : Math.max(0, resultClicks - 1);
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
    if (lockRes.lockedInRedis || lockRes.lockedInDb) {
      await releaseEdgeEarnClaimLockAndPace(
        cleanEmail,
        replayPrecheck.tokenHash,
        lockRes.lockOwner,
        telemetryReplayKey,
        telemetryReplayCoarseKey,
        telemetryExtraKeys,
        supabase,
        Boolean(lockRes.lockedInDb),
      );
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

  // Direct DB Fallback ONLY when RPC function has not yet been migrated.
  // If adRow came from Redis cache, re-read fresh from primary before non-RPC fallback payout!
  // deno-lint-ignore no-explicit-any
  let liveFallbackAdRow: any = adRow;
  if (adRowFromCache) {
    const { data: freshAd, error: freshErr } = await supabase
      .from("addsactive")
      .select("*")
      .eq("id", adId)
      .maybeSingle();
    if (freshErr || !freshAd || freshAd.completed_at || freshAd.is_paused === true) {
      if (budgetSlot.reserved) await releaseEdgeAdBudgetSlot(adId);
      if (lockRes.lockedInRedis || lockRes.lockedInDb) {
        await releaseEdgeEarnClaimLockAndPace(
          cleanEmail,
          replayPrecheck.tokenHash,
          lockRes.lockOwner,
          telemetryReplayKey,
          telemetryReplayCoarseKey,
          telemetryExtraKeys,
          supabase,
          Boolean(lockRes.lockedInDb),
        );
      }
      return jsonResponse(
        {
          success: false,
          code: "CAMPAIGN_COMPLETED",
          error: "This campaign has ended.",
        },
        400,
      );
    }
    liveFallbackAdRow = freshAd;
  }
  const fbTargetImps = Number(liveFallbackAdRow.impressions || 0);
  const fbCurImps = Number(liveFallbackAdRow.impression_count || 0);
  const fbRawCpi = Number(liveFallbackAdRow.cost_per_impression || rawCpi);
  const fbEarnedRate = Math.round(fbRawCpi * attentionSharePercent * 100) / 100;
  const fallbackRes = await executeDirectDbEarnFallback({
    supabase,
    adId,
    cleanEmail,
    adRow: liveFallbackAdRow,
    currentImpCount: fbCurImps,
    targetImpressions: fbTargetImps,
    rawCpi: fbRawCpi,
    earnedRate: fbEarnedRate,
    progressAlreadyCounted,
    onRecordPayment: (ctx) => insertFallbackEarningPayment(supabase, ctx, true),
    onFinalizePayment: (fin) => finalizeFallbackEarningPayment(supabase, cleanEmail, fin),
  });
  if (fallbackRes.ok) {
    if (!paidImpressionAlreadyCounted) {
      scheduleGeoDeltaEdge(supabase, adId, extractViewerGeoFromHeadersEdge(req), "view", true);
    }
    await clearEdgePerAdPohRetry(cleanEmail, adId, body);
    await commitEdgeEarnTokens(
      cleanEmail,
      replayPrecheck.tokenHash,
      lockRes.lockOwner,
      telemetryReplayKey,
      telemetryReplayCoarseKey,
      telemetryExtraKeys,
      supabase,
      Boolean(lockRes.lockedInDb),
    );
    const fbJson = await fallbackRes.clone().json().catch(() => ({} as Record<string, unknown>));
    const fbClicks = Number(fbJson?.clicks ?? 0);
    const fbViews = Number(fbJson?.views ?? 1);
    const fbCap = Math.max(1, Number(fbJson?.cap ?? edgePlan.effectiveUserCap ?? 1));
    const fbMaxCap = Math.max(fbCap, Number(fbJson?.maxCap ?? fbCap));
    const fbReachedCap = fbViews >= fbMaxCap;
    const fbNowIso = new Date().toISOString();
    const fbToday = fbNowIso.slice(0, 10);
    const fbCmds: Array<Array<string | number>> = [
      ["DEL", `user:profile:${cleanEmail}`],
      ["DEL", `monetize:status:v2:${cleanEmail}`],
      ["DEL", `monetize:status:${cleanEmail}`],
      ["DEL", `statement:payments:${cleanEmail}`],
      ["DEL", `statement:withdrawals:${cleanEmail}`],
      ["DEL", `statement:all:${cleanEmail}`],
      ["INCR", `statement:ver:${cleanEmail}`],
      ["SET", `user:live_clicks:v2:${cleanEmail}`, String(fbClicks), "EX", 86400 * 30],
      ["SET", `user:last_earn_at:${cleanEmail}`, String(Date.now()), "EX", 1800],
      ...(!progressAlreadyCounted
        ? ([
            ["HINCRBY", `user:freq:${cleanEmail}:${fbToday}`, adId, 1],
            ["EXPIRE", `user:freq:${cleanEmail}:${fbToday}`, 86400 * 2],
            ["HINCRBY", `user:freq_lifetime:${cleanEmail}`, adId, 1],
            ["EXPIRE", `user:freq_lifetime:${cleanEmail}`, 86400 * 60],
            ["HINCRBY", `user:pacing:${cleanEmail}:${fbToday}`, adId, 1],
            ["EXPIRE", `user:pacing:${cleanEmail}:${fbToday}`, 86400],
            ["HSET", `user:last_viewed:${cleanEmail}`, adId, fbNowIso],
            ["EXPIRE", `user:last_viewed:${cleanEmail}`, 86400 * 60],
          ] as Array<Array<string | number>>)
        : []),
    ];
    if (fbReachedCap) {
      fbCmds.push(
        ["SADD", `earned:ads:${cleanEmail}`, adId],
        ["EXPIRE", `earned:ads:${cleanEmail}`, 86400 * 30],
        ["SADD", `seen:ads:${cleanEmail}`, adId],
        ["EXPIRE", `seen:ads:${cleanEmail}`, 86400 * 60],
      );
    }
    if (!isExemptAccount) {
      fbCmds.push(
        ["LPUSH", `user:earn_history:${cleanEmail}`, String(nowMs)],
        ["LTRIM", `user:earn_history:${cleanEmail}`, 0, 19],
        ["EXPIRE", `user:earn_history:${cleanEmail}`, 86400],
      );
    }
    if (Math.max(edgeEffectiveUserCap, fbCap) > 1) {
      const fbDailyCap = Math.max(edgeDailyRetargetCap, Math.ceil(fbCap / Math.max(1, Math.min(365, Math.floor(Number(adRow.campaign_days ?? 1) || 1)))));
      const fbRawSpace = Math.floor(86_400_000 / Math.max(1, fbDailyCap));
      const fbSpacingMs =
        fbCap > edgeEffectiveUserCap
          ? (fbDailyCap > 12 ? Math.max(5 * 60_000, fbRawSpace) : Math.max(2 * 3600_000, Math.min(86_400_000, fbRawSpace)))
          : edgeSpacingMs;
      const spacingTtlSec = Math.max(60, Math.floor(fbSpacingMs / 1000) - 120);
      const nextAtMs = Date.now() + fbSpacingMs - 120_000;
      fbCmds.push(["SET", edgeEarnCdKey, String(nextAtMs), "EX", spacingTtlSec]);
    }
    if (typeof fbJson?.upline_agent_email === "string" && fbJson.upline_agent_email.trim()) {
      const fbUpline = fbJson.upline_agent_email.toLowerCase().trim();
      const gateRes = await upstashPipeline([
        ["SET", `agent:inv_gate:${fbUpline}`, "1", "EX", 5, "NX"],
      ]).catch(() => null);
      const shouldNotifyUpline = !gateRes || gateRes[0]?.result === "OK";
      fbCmds.push(
        ["DEL", `agent:upline_fast:${cleanEmail}`],
        ["DEL", `agent:net_cache:${cleanEmail}`],
      );
      if (shouldNotifyUpline) {
        fbCmds.push(
          ["DEL", `user:profile:${fbUpline}`],
          ["DEL", `agent:upline_fast:${fbUpline}`],
          ["DEL", `agent:net_cache:${fbUpline}`],
        );
      }
    }
    await upstashPipeline(fbCmds).catch(() => {});
  } else {
    if (budgetSlot.reserved) await releaseEdgeAdBudgetSlot(adId);
    if (lockRes.lockedInRedis || lockRes.lockedInDb) {
      await releaseEdgeEarnClaimLockAndPace(
        cleanEmail,
        replayPrecheck.tokenHash,
        lockRes.lockOwner,
        telemetryReplayKey,
        telemetryReplayCoarseKey,
        telemetryExtraKeys,
        supabase,
        Boolean(lockRes.lockedInDb),
      );
    }
  }
  return fallbackRes;
}

import { errorResponse, isAdminEmail, jsonResponse } from "../_shared/cors.ts";
import { signBookmarkSendTokenEdge } from "../_shared/bookmarkSendToken.ts";
import { getBookmarkRestrictionStatusEdge } from "../_shared/bookmarkRestrictionGuard.ts";
import { deductWalletAtomic, refundWalletAtomic } from "../_shared/paymentActivation.ts";
import { initializePayment } from "../_shared/payoutProvider.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { checkEdgeFinancialSecurityGuards } from "../_shared/securityControls.ts";
import { validateSafeUrl } from "../_shared/urlValidation.ts";
import { verifyTransactionPinEdge } from "../_shared/walletPin.ts";
import { buildEdgeCampaignAnalyticsPayload, computeAdSpendMetricsEdge } from "./analytics.ts";
import { normalizePollCountsEdge, normalizePollOptionsEdge } from "./engagementPollVote.ts";
import { buildBoostPlan } from "./manageBoostPlan.ts";

const ALLOWED_BOOST_CALLBACK_HOSTS = new Set([
  "paayh.com",
  "www.paayh.com",
  "app.paayh.com",
  "xea.vercel.app",
]);

function sanitizeEdgeBoostCallbackUrl(rawInput: unknown): string {
  const raw = String(rawInput || "").trim();
  if (!raw || raw.includes("\\")) return "xea-auth://payment-callback";
  if (/^(?:xea-auth|xea|paayh):\/\/[a-zA-Z0-9._\-/:?=&%#]+$/.test(raw)) {
    return raw;
  }
  const supaUrl = (Deno.env.get("SUPABASE_URL") || "").toLowerCase();
  const isProd =
    (Deno.env.get("NODE_ENV") || Deno.env.get("DENO_ENV") || "").toLowerCase() === "production" ||
    Boolean(supaUrl && !supaUrl.includes("localhost") && !supaUrl.includes("127.0.0.1"));
  if (!isProd && /^exp:\/\/[a-zA-Z0-9._\-/:?=&%#]+$/.test(raw)) {
    return raw;
  }
  const checked = validateSafeUrl(raw, { allowRelativePath: false });
  if (checked.valid && checked.sanitized) {
    try {
      const parsed = new URL(checked.sanitized);
      const host = parsed.hostname.toLowerCase();
      if (
        (parsed.protocol === "https:" && ALLOWED_BOOST_CALLBACK_HOSTS.has(host)) ||
        (!isProd && (host === "localhost" || host === "127.0.0.1"))
      ) {
        return parsed.toString();
      }
    } catch {
      // Reject invalid / open-redirect URLs
    }
  }
  return "xea-auth://payment-callback";
}

export async function handleBoostCampaignOrHighlight(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  action: "boost_ad" | "boost_highlight",
  body: Record<string, unknown>,
): Promise<Response> {
  const targetId = String(body?.adId || body?.ad_id || body?.highlightId || body?.highlight_id || "").trim();
  if (!targetId) {
    return errorResponse("Campaign or highlight ID is required.", 400);
  }

  const tableCandidates = action === "boost_ad" ? ["addsactive", "adds", "completed_ads"] : ["newsactive", "news"];
  // deno-lint-ignore no-explicit-any
  let item: any = null;
  let table = tableCandidates[0];
  for (const candidate of tableCandidates) {
    const { data: found, error: findErr } = await supabase.from(candidate).select("*").eq("id", targetId).maybeSingle();
    if (!findErr && found) {
      item = found;
      table = candidate;
      break;
    }
  }

  if (!item) return errorResponse("Campaign not found.", 404);
  if (String(item.user_email || "").toLowerCase().trim() !== cleanEmail) {
    return errorResponse("You do not own this campaign.", 403);
  }

  const stmtRaw = String(item.admin_statement || "").trim();
  const stmt = stmtRaw.toUpperCase();
  const isPausedByAdmin = Boolean(
    stmtRaw &&
      !stmtRaw.startsWith("APPROVED:") &&
      !stmtRaw.toLowerCase().startsWith("status:") &&
      !stmtRaw.startsWith("REJECTED:")
  );
  if (stmt.startsWith("REJECTED:") || stmt.startsWith("BLOCKED:") || isPausedByAdmin || item.is_paused === true) {
    return errorResponse("Moderated, paused, or blocked campaigns cannot be boosted.", 403);
  }
  if (table === "adds" || table === "news") {
    const statusLower = String(item.status || "").toLowerCase().trim();
    const payLower = String(item.payment_status || "").toLowerCase().trim();
    if (
      stmt.startsWith("STATUS:") ||
      statusLower === "pending_review" ||
      statusLower === "rejected" ||
      statusLower === "approved_pending_publish" ||
      payLower === "unpaid" ||
      payLower === "pending" ||
      !item.approved_at
    ) {
      return errorResponse(
        "Boosting Unavailable: Only approved, paid, live (or completed) campaigns can be boosted.",
        400,
      );
    }
  }
  const modReportsQuery = supabase
    .from("ad_reports")
    .select("id, status, reporter_email")
    .eq("ad_id", targetId)
    .in("status", ["pending", "action_taken", "suspended", "rejected", "removed", "banned"]);
  const { data: moderationReports } =
    typeof modReportsQuery?.limit === "function"
      ? await modReportsQuery.limit(20)
      : await modReportsQuery;
  const reportRows = Array.isArray(moderationReports) ? moderationReports : [];
  const hasEscalatedReport = reportRows.some((r: { status?: string }) =>
    ["action_taken", "suspended", "rejected", "removed", "banned"].includes(String(r?.status || "").toLowerCase())
  );
  const distinctPendingReporters = new Set(
    reportRows
      .filter((r: { status?: string }) => String(r?.status || "").toLowerCase() === "pending")
      .map((r: { reporter_email?: string; id?: string }) =>
        String(r?.reporter_email || r?.id || "").trim().toLowerCase()
      )
      .filter(Boolean)
  );
  if (hasEscalatedReport || distinctPendingReporters.size >= 1) {
    return errorResponse("This campaign has active moderation holds and cannot be boosted.", 403);
  }

  const isAdmin = isAdminEmail(cleanEmail);
  const secGuard = await checkEdgeFinancialSecurityGuards(supabase, cleanEmail, "wallet_pay");
  if (!secGuard.allowed) {
    return errorResponse(secGuard.error || "Payments are temporarily restricted.", secGuard.statusCode);
  }
  const { data: tombRow } = await supabase
    .from("deactivated_users")
    .select("email")
    .eq("email", cleanEmail)
    .maybeSingle();
  if (tombRow) {
    return errorResponse("Deactivated accounts cannot boost campaigns.", 403);
  }
  if (!isAdmin) {
    const { data: holdRow } = await supabase
      .from("users")
      .select("security_hold_until")
      .eq("email", cleanEmail)
      .maybeSingle();
    if (
      holdRow?.security_hold_until &&
      new Date(holdRow.security_hold_until).getTime() > Date.now()
    ) {
      const diffMs = Math.max(60_000, new Date(holdRow.security_hold_until).getTime() - Date.now());
      const mins = Math.ceil(diffMs / 60_000);
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      const remLabel =
        h > 0 && m > 0
          ? ` (about ${h}h ${m}m remaining)`
          : h > 0
            ? ` (about ${h}h remaining)`
            : ` (about ${m}m remaining)`;
      return errorResponse(
        `Your account is on a temporary 24-hour security hold following a Wallet PIN reset, PIN change, or phone number change. Withdrawals, outgoing and incoming transfers, and wallet payments are restricted until the hold expires${remLabel}.`,
        403,
        { code: "SECURITY_HOLD_ACTIVE", securityHoldUntil: holdRow.security_hold_until },
      );
    }
  }
  const plan = await buildBoostPlan(supabase, cleanEmail, isAdmin, action, item, body);
  if (!plan.ok) return plan.response;

  const {
    totalCost,
    effectiveCostPerUnit,
    customPriorityNgn,
    addImpNum,
    addDays,
    normalizedBoostFreqCap,
    updateFields,
  } = plan;

  if (!isAdmin && (!Number.isFinite(totalCost) || totalCost <= 0)) {
    return errorResponse("Boost cost must be greater than zero.", 400);
  }

  const paymentMethod = String(body?.paymentMethod || "wallet").toLowerCase();
  if (!isAdmin && paymentMethod !== "wallet") {
    const boostRef = `BOOST-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const baseCallback = sanitizeEdgeBoostCallbackUrl(body?.callbackUrl);
    const sep = baseCallback.includes("?") ? "&" : "?";
    const fullCallback = `${baseCallback}${sep}boost_ref=${encodeURIComponent(boostRef)}&payment_ref=${encodeURIComponent(boostRef)}${
      action === "boost_highlight" ? "&type=boost_highlight&tab=highlights" : "&type=boost_campaign"
    }`;
    const boostMeta: Record<string, unknown> = {
      user_email: cleanEmail,
      ad_id: targetId,
      ...(action === "boost_highlight" ? { highlight_id: targetId } : {}),
      type: action === "boost_ad" ? "boost_campaign" : "boost_highlight",
      is_highlight: action === "boost_highlight",
      additional_impressions: addImpNum,
      additional_days: addDays,
      cost_per_impression: effectiveCostPerUnit,
      ...(action === "boost_highlight"
        ? {
            newBidPrice: effectiveCostPerUnit,
            daily_retarget_cap: updateFields.daily_retarget_cap,
            dailyRetargetCap: updateFields.daily_retarget_cap,
            ...(customPriorityNgn && customPriorityNgn > 0
              ? {
                  custom_priority_bid_ngn: customPriorityNgn,
                  customPriorityBid: Number(body?.customPriorityBid ?? body?.custom_priority_bid),
                }
              : {}),
            ...(body?.country !== undefined ? { country: body.country } : {}),
            ...(body?.state !== undefined ? { state: body.state } : {}),
            ...(body?.province !== undefined ? { province: body.province } : {}),
            ...(body?.interest !== undefined ? { interest: body.interest } : {}),
          }
        : {}),
      ...(action === "boost_ad" && normalizedBoostFreqCap !== undefined
        ? { user_frequency_cap: normalizedBoostFreqCap }
        : {}),
      ...(action === "boost_ad" && body?.gender ? { gender: body.gender } : {}),
      ...(action === "boost_ad" && body?.country !== undefined ? { country: body.country } : {}),
      ...(action === "boost_ad" && body?.state !== undefined ? { state: body.state } : {}),
      ...(action === "boost_ad" && body?.province !== undefined ? { province: body.province } : {}),
      ...(action === "boost_ad" && body?.industry ? { industry: body.industry } : {}),
      ...(action === "boost_ad" && body?.interest ? { interest: body.interest } : {}),
      boost_reference: boostRef,
      payment_method: "card",
    };

    const initRes = await initializePayment({
      email: cleanEmail,
      amount: totalCost,
      reference: boostRef,
      callbackUrl: fullCallback,
      metadata: boostMeta,
      customerName: cleanEmail.split("@")[0] || "Paayh Advertiser",
    });

    if (!initRes.success || !initRes.authorization_url) {
      return errorResponse(initRes.error || "Failed to initialize payment gateway.", 502);
    }

    const { error: cardPayErr } = await supabase.from("payments").insert([
      {
        user_email: cleanEmail,
        reference: boostRef,
        amount: totalCost,
        status: "pending",
        type: action === "boost_ad" ? "boost_campaign" : "boost_highlight",
        description: `Card payment boost top-up (${action})`,
        metadata: {
          ...boostMeta,
          currency: "NGN",
          provider: initRes.provider,
          kora_reference: initRes.reference !== boostRef ? initRes.reference : undefined,
          gateway_reference: initRes.reference !== boostRef ? initRes.reference : undefined,
        },
      },
    ]);
    if (cardPayErr) {
      console.error("boost card payments.insert failed:", cardPayErr.message || cardPayErr);
      return errorResponse("Failed to record boost payment session. Please try again.", 500);
    }

    return jsonResponse({
      success: true,
      requiresCheckout: true,
      paymentMethod: "card",
      paymentUrl: initRes.authorization_url,
      authorization_url: initRes.authorization_url,
      reference: initRes.reference || boostRef,
      boostReference: boostRef,
      totalCost,
      type: action === "boost_ad" ? "boost_campaign" : "boost_highlight",
    });
  }

  const effectiveCost = isAdmin && totalCost === 0 ? 0 : totalCost;
  if (!(isAdmin && effectiveCost <= 0)) {
    const pin = body?.pin ?? body?.walletPin ?? body?.transactionPin;
    const pinCheck = await verifyTransactionPinEdge(supabase, cleanEmail, pin);
    if (!pinCheck.valid) {
      return errorResponse(pinCheck.error || "Invalid Wallet PIN.", pinCheck.statusCode, {
        attemptsLeft: pinCheck.attemptsLeft,
        retryAfter: pinCheck.retryAfter,
      });
    }
  }

  const hasRedisConfig = Boolean(
    (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
      (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
  );
  const boostLockKey = `lock:boost:${targetId}`;
  const boostLockOwner = crypto.randomUUID();
  const lockPipe = await upstashPipeline([["SET", boostLockKey, boostLockOwner, "NX", "EX", 60]]).catch(() => null);
  if (!lockPipe) {
    if (hasRedisConfig) {
      return errorResponse(
        "Boost service is temporarily unavailable. Please try again in a moment.",
        503,
      );
    }
  } else if (lockPipe[0]?.error) {
    return errorResponse(
      "Boost service is temporarily unavailable. Please try again in a moment.",
      503,
    );
  } else if (lockPipe[0]?.result !== "OK") {
    return errorResponse(
      "A boost for this campaign is already being processed. Please wait a few seconds.",
      409,
    );
  }

  try {
    const boostRef = `boost_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    let newBalance: number | undefined = undefined;
    if (effectiveCost > 0) {
      const deduction = await deductWalletAtomic(supabase, cleanEmail, effectiveCost, action, boostRef);
      if (!deduction.success) {
        return errorResponse(deduction.error || "Insufficient wallet balance.", 400);
      }
      newBalance = deduction.newBalance;
    }

    const applyError = await (async () => {
      if (table === "completed_ads") {
        const nowIso = new Date().toISOString();
        const reactivated = {
          ...item,
          ...updateFields,
          approved_at: nowIso,
          created_at: nowIso,
          is_rollover: false,
          broadening_stage: 0,
          rollover_started_at: null,
          rollover_notified_at: null,
        };
        const { error: upErr } = await supabase.from("addsactive").upsert([reactivated]);
        if (upErr) return upErr;
        await Promise.all([
          supabase.from("adds").update(updateFields).eq("id", targetId),
          supabase.from("completed_ads").delete().eq("id", targetId),
        ]);
        return null;
      }
      const { error: updErr } = await supabase.from(table).update(updateFields).eq("id", targetId);
      if (!updErr && action === "boost_ad") {
        const peer = table === "addsactive" ? "adds" : "addsactive";
        await supabase.from(peer).update(updateFields).eq("id", targetId);
      } else if (!updErr && action === "boost_highlight") {
        const peer = table === "newsactive" ? "news" : "newsactive";
        await supabase.from(peer).update(updateFields).eq("id", targetId);
      }
      return updErr;
    })();

    if (applyError) {
      if (effectiveCost > 0) {
        await refundWalletAtomic(supabase, cleanEmail, effectiveCost, `${action}_rollback`, `refund_${boostRef}`);
      }
      return errorResponse(
        effectiveCost > 0
          ? "Failed to update campaign during boost; wallet refunded."
          : "Failed to update campaign during boost.",
        500,
      );
    }

    const { error: walletPayErr } = await supabase.from("payments").insert([
      {
        user_email: cleanEmail,
        reference: boostRef,
        amount: effectiveCost,
        status: "success",
        type: action === "boost_ad" ? "boost_campaign" : "boost_highlight",
        description: effectiveCost === 0 && isAdmin ? `Admin free boost (${action})` : `Wallet boost (${action})`,
        metadata: {
          ad_id: action === "boost_ad" ? targetId : undefined,
          highlight_id: action === "boost_highlight" ? targetId : undefined,
          amount: effectiveCost,
          is_admin_post: isAdmin || undefined,
        },
      },
    ]);
    if (walletPayErr) {
      console.error("boost wallet payments.insert failed:", walletPayErr.message || walletPayErr, {
        boostRef,
        action,
        targetId,
      });
    }

    return jsonResponse({
      success: true,
      paymentMethod: "wallet",
      reference: boostRef,
      totalCost: effectiveCost,
      boostedAmount: effectiveCost,
      boostedAt: new Date().toISOString(),
      newBalance,
      ...(walletPayErr ? { ledgerSyncPending: true } : {}),
      message: "Boost applied successfully!",
    });
  } finally {
    if (lockPipe) {
      await upstashPipeline([
        [
          "EVAL",
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
          1,
          boostLockKey,
          boostLockOwner,
        ],
      ]).catch(() => null);
    }
  }
}

export async function handleListCampaigns(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<Response> {
  const seventyTwoHoursAgo = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
  const todayUtc = new Date().toISOString().slice(0, 10);

  const [
    adsQueueRes,
    adsActiveRes,
    adsCompletedRes,
    addsCompletedRes,
    highlightsQueueRes,
    highlightsActiveRes,
    ratingsRes,
    advBlockRes,
    boostPaymentsRes,
  ] = await Promise.all([
    supabase.from("adds").select("*").eq("user_email", cleanEmail).is("completed_at", null).order("created_at", { ascending: false }).limit(100),
    supabase.from("addsactive").select("*").eq("user_email", cleanEmail).order("created_at", { ascending: false }).limit(100),
    supabase
      .from("completed_ads")
      .select("*")
      .eq("user_email", cleanEmail)
      .gte("completed_at", seventyTwoHoursAgo)
      .order("completed_at", { ascending: false })
      .limit(100),
    supabase
      .from("addscompleted")
      .select("*")
      .eq("user_email", cleanEmail)
      .gte("completed_at", seventyTwoHoursAgo)
      .order("completed_at", { ascending: false })
      .limit(100),
    supabase.from("news").select("*").eq("user_email", cleanEmail).order("created_at", { ascending: false }).limit(100),
    supabase.from("newsactive").select("*").eq("user_email", cleanEmail).order("created_at", { ascending: false }).limit(100),
    supabase.from("completed_ads_ratings").select("ad_id").eq("advertiser_email", cleanEmail).limit(200),
    supabase
      .from("blocked_advertisers")
      .select("id", { count: "exact", head: true })
      .eq("advertiser_email", cleanEmail),
    supabase
      .from("payments")
      .select("amount, created_at, type, metadata")
      .eq("user_email", cleanEmail)
      .eq("status", "success")
      .in("type", ["boost_campaign", "boost_highlight", "boost"])
      .order("created_at", { ascending: false })
      .limit(200),
  ]);

  const boostTotals = new Map<string, { boosted_amount: number; boosted_at: string }>();
  for (const p of boostPaymentsRes.data || []) {
    const meta = (typeof p.metadata === "object" && p.metadata ? p.metadata : {}) as Record<string, unknown>;
    const targetId = String(meta.ad_id || meta.adId || meta.highlight_id || meta.highlightId || "");
    if (!targetId) continue;
    const prev = boostTotals.get(targetId);
    boostTotals.set(targetId, {
      boosted_amount: Math.round(((prev?.boosted_amount || 0) + Number(p.amount || 0)) * 100) / 100,
      boosted_at: prev?.boosted_at || String(p.created_at),
    });
  }

  const seenAdIds = new Set<string>();
  const combinedAds: Record<string, unknown>[] = [];
  for (const ad of [
    ...(adsActiveRes.data || []),
    ...(adsCompletedRes.data || []),
    ...(addsCompletedRes.data || []),
  ]) {
    const id = String(ad?.id || ad?.ad_id || "");
    if (!id || seenAdIds.has(id)) continue;
    seenAdIds.add(id);
    combinedAds.push(ad);
  }

  const adIds: string[] = Array.from(
    new Set([
      ...(adsQueueRes.data || []).map((a: Record<string, unknown>) => String(a?.id || "")),
      ...combinedAds.map((a) => String(a?.id || "")),
    ].filter(Boolean)),
  );

  const reportsMap: Record<string, number> = {};
  const dismissalsMap: Record<string, number> = {};
  const advertiserBlockCount = Number(advBlockRes?.count || 0);

  if (adIds.length > 0) {
    let usedModerationRpc = false;
    if (typeof supabase?.rpc === "function") {
      try {
        const { data: modData, error: modErr } = await supabase.rpc(
          "get_campaign_moderation_counts",
          { p_ad_ids: adIds.slice(0, 500) },
        );
        if (!modErr && modData && typeof modData === "object") {
          const rawReports = (modData as Record<string, Record<string, unknown>>).reportsMap || {};
          const rawDismissals = (modData as Record<string, Record<string, unknown>>).dismissalsMap || {};
          for (const [k, v] of Object.entries(rawReports)) {
            const cnt = Math.max(0, Number(v || 0));
            if (k && cnt > 0) reportsMap[k] = cnt;
          }
          for (const [k, v] of Object.entries(rawDismissals)) {
            const cnt = Math.max(0, Number(v || 0));
            if (k && cnt > 0) dismissalsMap[k] = cnt;
          }
          usedModerationRpc = true;
        }
      } catch {}
    }

    if (!usedModerationRpc) {
      const [reportsRes, blockedAdsRes] = await Promise.all([
        supabase.from("ad_reports").select("ad_id").in("ad_id", adIds).limit(5000),
        supabase.from("blocked_ads").select("ad_id").in("ad_id", adIds).limit(5000),
      ]);
      for (const r of reportsRes?.data || []) {
        if (r?.ad_id) reportsMap[String(r.ad_id)] = (reportsMap[String(r.ad_id)] || 0) + 1;
      }
      for (const b of blockedAdsRes?.data || []) {
        if (b?.ad_id) dismissalsMap[String(b.ad_id)] = (dismissalsMap[String(b.ad_id)] || 0) + 1;
      }
    }
  }

  const attachStats = async (
    list: Record<string, unknown>[],
    isHighlight = false,
    includeBookmarkSendToken = false,
  ) =>
    Promise.all(
      list.map(async (item) => {
        const id = String(item.id || "");
        const boost = boostTotals.get(id);
        const targetImps = Math.max(0, Number(item.impressions || 0));
        const deliveredImps = Math.max(0, Number(item.impression_count ?? item.views ?? 0));
        const mutualTargetCount = !isHighlight
          ? Array.isArray(item.mutual_targets)
            ? Math.min(
                50,
                new Set(
                  item.mutual_targets
                    .map((e: unknown) => String(e ?? "").toLowerCase().trim())
                    .filter(Boolean),
                ).size,
              )
            : Math.max(0, Math.min(50, Number(item.mutual_target_count || 0)))
          : 0;
        const rawMutualDelivered = !isHighlight ? Math.max(0, Number(item.mutual_impression_count || 0)) : 0;
        const mutualDeliveredImps =
          mutualTargetCount > 0 ? Math.min(mutualTargetCount, rawMutualDelivered) : rawMutualDelivered;
        const totalDeliveredImps = deliveredImps + mutualDeliveredImps;
        const totalTargetImps = targetImps + mutualTargetCount;
        const progressPct = targetImps > 0 ? Math.min(100, Math.round((deliveredImps / targetImps) * 100)) : 0;
        const staleReset =
          item.last_reset_date &&
          String(item.last_reset_date).slice(0, 10) < todayUtc &&
          Number(item.daily_impression_count || 0) > 0;
        const pollOpts = isHighlight ? [] : normalizePollOptionsEdge(item.poll_options);
        const hasPoll = pollOpts.length >= 2;
        const pollCounts = hasPoll ? normalizePollCountsEdge(item.poll_vote_counts, pollOpts.length) : [];
        const pollSum = pollCounts.reduce((s, n) => s + n, 0);
        const pollTotal = hasPoll
          ? Math.max(pollSum, Math.max(0, Math.floor(Number(item.poll_total_votes) || 0)))
          : 0;
        const rawStyle = String(item.post_style || "").trim().toLowerCase();
        const postStyle = rawStyle === "plain" || rawStyle === "branded" ? rawStyle : "standard";
        const bookmarkCount = Math.max(0, Number(item.bookmark_count || 0));
        const isActiveForBookmarkSend =
          !isHighlight &&
          includeBookmarkSendToken &&
          !item.completed_at &&
          !item.is_paused &&
          (targetImps <= 0 || deliveredImps < targetImps) &&
          bookmarkCount > 0;
        const bookmarkSendToken = isActiveForBookmarkSend
          ? await signBookmarkSendTokenEdge(id, cleanEmail, bookmarkCount)
          : null;

        const normalized = {
          ...item,
          ...(staleReset ? { daily_impression_count: 0 } : {}),
          impression_count: deliveredImps,
          ...(isHighlight ? { views: deliveredImps } : { seen: deliveredImps }),
          ...(!isHighlight
            ? {
                mutual_impression_count: mutualDeliveredImps,
                mutual_target_count: mutualTargetCount,
                total_impression_count: totalDeliveredImps,
                total_target_impressions: totalTargetImps,
                clicks_poll: Math.max(0, Number(item.clicks_poll || 0)),
                poll_question: hasPoll && typeof item.poll_question === "string" ? item.poll_question.trim() : null,
                poll_options: hasPoll ? pollOpts : [],
                poll_vote_counts: hasPoll ? pollCounts : [],
                poll_total_votes: pollTotal,
              }
            : {}),
          post_style: postStyle,
          remaining_impressions: Math.max(0, targetImps - deliveredImps),
          progress_percent: progressPct,
          fraud_intercepted_count: Math.max(0, Number(item.fraud_intercepted_count || 0)),
          bookmark_count: bookmarkCount,
          ...(bookmarkSendToken ? { bookmark_send_token: bookmarkSendToken } : {}),
          ...(boost ? { is_boosted: true, ...boost } : {}),
        };
        const { total_spend, effective_cpc, total_clicks, ctr } = computeAdSpendMetricsEdge(normalized);
        return {
          ...normalized,
          total_spend,
          effective_cpc,
          total_clicks,
          ctr,
        };
      }),
    );

  const [sanitizedAdsQueue, sanitizedAdsActive, highlightsQueue, highlightsActive, bookmarkRestriction] = await Promise.all([
    attachStats(adsQueueRes.data || [], false, false),
    attachStats(combinedAds, false, true),
    attachStats(highlightsQueueRes.data || [], true, false),
    attachStats(highlightsActiveRes.data || [], true, false),
    getBookmarkRestrictionStatusEdge(supabase, cleanEmail).catch(() => null),
  ]);
  const { analyticsSeries, analyticsSummary, adAnalyticsMap } = await buildEdgeCampaignAnalyticsPayload({
    supabase,
    adIds,
    adsQueue: sanitizedAdsQueue,
    adsActive: sanitizedAdsActive,
  });

  return jsonResponse({
    adsQueue: sanitizedAdsQueue,
    adsActive: sanitizedAdsActive,
    highlightsQueue,
    highlightsActive,
    ratedAdIds: (ratingsRes.data || []).map((r: { ad_id: string }) => r.ad_id),
    reportsMap,
    dismissalsMap,
    advertiserBlockCount,
    bookmarkRestriction,
    analyticsSeries,
    analyticsSummary,
    adAnalyticsMap,
  });
}

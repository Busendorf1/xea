import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { computeAtwTierDetails, getScoreIncrementForStars } from "../_shared/atwEngine.ts";
import { AFFILIATE_EMAILS, errorResponse, jsonResponse } from "../_shared/cors.ts";
import {
  checkAndInsertEdgeMilestoneNotifications,
  parseNumericAtwLevel,
} from "../_shared/milestoneNotifications.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import { archiveRowsToRecoveryTrashEdge } from "../_shared/recovery.ts";

// deno-lint-ignore no-explicit-any
let cachedEdgeReadOnly: any = null;
// deno-lint-ignore no-explicit-any
function getEdgeReadOnlyClient(fallbackSupabase: any): any {
  if (typeof Deno === "undefined") return fallbackSupabase;
  const roUrl = (Deno.env.get("SUPABASE_READONLY_URL") || "").trim();
  const roKey = (Deno.env.get("SUPABASE_READONLY_SERVICE_ROLE_KEY") || "").trim();
  if (!roUrl || !roKey) return fallbackSupabase;
  if (!cachedEdgeReadOnly) {
    cachedEdgeReadOnly = createClient(roUrl, roKey);
  }
  return cachedEdgeReadOnly;
}

function isMissingEdgeReportRpcError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  const code = String(rec.code || "");
  const msg = String(rec.message || "").toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    code === "22P02" ||
    msg.includes("could not find the function") ||
    msg.includes("does not exist") ||
    msg.includes("submit_ad_report_atomic")
  );
}

async function clearAdBookmarksEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adId: string,
): Promise<void> {
  const { data, error } = await supabase.rpc("clear_ad_bookmarks_atomic", {
    p_ad_id: adId,
    p_batch_limit: 5000,
  });
  if (!error && data && typeof data === "object" && (data as Record<string, unknown>).hasMore === true) {
    await upstashPipeline([
      ["SADD", "cleanup:deleted_bookmark_ads", adId],
      ["DEL", "ad:detail:" + adId],
    ]).catch(() => null);
  } else {
    await upstashPipeline([["DEL", "ad:detail:" + adId]]).catch(() => null);
  }
}

function isAdminPauseStatementEdge(rawStmt: unknown): boolean {
  const stmt = String(rawStmt || "").trim();
  if (!stmt) return false;
  const upper = stmt.toUpperCase();
  if (upper.startsWith("APPROVED:") || upper.startsWith("STATUS:")) return false;
  return true;
}

async function isNewsStoragePathSafeToDeleteEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  storagePath: string,
  ownerEmailLower: string,
): Promise<boolean> {
  if (
    !storagePath ||
    storagePath.startsWith("/") ||
    storagePath.includes("\\") ||
    storagePath.includes("\0") ||
    storagePath.split("/").some((seg) => seg === ".." || seg === ".")
  ) {
    return false;
  }
  const cleanPrefix = ownerEmailLower.replace(/[^a-z0-9]/g, "_").slice(0, 24);
  const lowerPath = storagePath.toLowerCase();
  const basename = lowerPath.split("/").pop() || lowerPath;
  if (
    cleanPrefix.length >= 3 &&
    (lowerPath.startsWith(`${cleanPrefix}/`) ||
      lowerPath.startsWith(`${cleanPrefix}_`) ||
      basename.startsWith(`${cleanPrefix}_`) ||
      new RegExp(`^\\d+_${cleanPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}_`).test(basename))
  ) {
    return true;
  }
  const escaped = storagePath.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const pattern = `%/${escaped}%`;
  try {
    const [draftRef, activeRef] = await Promise.all([
      supabase.from("news").select("id, user_email").like("image_url", pattern).neq("user_email", ownerEmailLower).limit(1),
      supabase.from("newsactive").select("id, user_email").like("image_url", pattern).neq("user_email", ownerEmailLower).limit(1),
    ]);
    if (draftRef.error || activeRef.error) return false;
    return (!draftRef.data || draftRef.data.length === 0) && (!activeRef.data || activeRef.data.length === 0);
  } catch {
    return false;
  }
}

export async function handlePauseOrCancel(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  action: "pause_ad" | "pause_highlight" | "cancel_ad" | "delete_highlight",
  body: Record<string, unknown>,
): Promise<Response> {
  if (action === "pause_ad") {
    const adId = String(body?.adId || "").trim();
    if (!adId) return errorResponse("Campaign ID is required.", 400);
    const isPaused = Boolean(body?.isPaused);

    const rl = await checkEdgeRateLimit(`pause_ad:${cleanEmail}:${adId}`, 5, 43_200);
    if (!rl.allowed) {
      return errorResponse(
        "Pause/resume limit reached (max 5 actions per 12 hours per campaign).",
        429,
        { retryAfter: rl.retryAfter },
      );
    }

    const [{ data: activeRow }, { data: draftRow }] = await Promise.all([
      supabase.from("addsactive").select("id, is_paused, admin_statement").eq("id", adId).eq("user_email", cleanEmail).maybeSingle(),
      supabase.from("adds").select("id, is_paused, admin_statement").eq("id", adId).eq("user_email", cleanEmail).maybeSingle(),
    ]);
    if (!activeRow && !draftRow) {
      return errorResponse("Campaign not found or unauthorized.", 404);
    }
    const targetRow = activeRow || draftRow;
    if (!isPaused && isAdminPauseStatementEdge(targetRow?.admin_statement)) {
      return errorResponse(
        "This campaign was paused or moderated by an administrator and cannot be resumed.",
        403,
      );
    }

    const [activeRes, addsRes] = await Promise.all([
      activeRow
        ? supabase.from("addsactive").update({ is_paused: isPaused }).eq("id", adId).eq("user_email", cleanEmail)
        : Promise.resolve({ error: null }),
      draftRow
        ? supabase.from("adds").update({ is_paused: isPaused }).eq("id", adId).eq("user_email", cleanEmail)
        : Promise.resolve({ error: null }),
    ]);
    if (activeRes.error && addsRes.error) {
      return errorResponse("Could not update campaign status.", 400);
    }
    return jsonResponse({ success: true, isPaused });
  }

  if (action === "pause_highlight") {
    const highlightId = String(body?.highlightId || "").trim();
    if (!highlightId) return errorResponse("Highlight ID is required.", 400);
    const isPaused = Boolean(body?.isPaused);

    const rl = await checkEdgeRateLimit(`pause_hl:${cleanEmail}:${highlightId}`, 5, 43_200);
    if (!rl.allowed) {
      return errorResponse(
        "Pause/resume limit reached (max 5 actions per 12 hours per highlight).",
        429,
        { retryAfter: rl.retryAfter },
      );
    }

    const [{ data: activeRow }, { data: draftRow }] = await Promise.all([
      supabase.from("newsactive").select("id, is_paused, admin_statement").eq("id", highlightId).eq("user_email", cleanEmail).maybeSingle(),
      supabase.from("news").select("id, is_paused, admin_statement").eq("id", highlightId).eq("user_email", cleanEmail).maybeSingle(),
    ]);
    if (!activeRow && !draftRow) {
      return errorResponse("Highlight not found or unauthorized.", 404);
    }
    const targetRow = activeRow || draftRow;
    if (!isPaused && isAdminPauseStatementEdge(targetRow?.admin_statement)) {
      return errorResponse(
        "This highlight was paused or moderated by an administrator and cannot be resumed.",
        403,
      );
    }

    const [activeRes, newsRes] = await Promise.all([
      activeRow
        ? supabase.from("newsactive").update({ is_paused: isPaused }).eq("id", highlightId).eq("user_email", cleanEmail)
        : Promise.resolve({ error: null }),
      draftRow
        ? supabase.from("news").update({ is_paused: isPaused }).eq("id", highlightId).eq("user_email", cleanEmail)
        : Promise.resolve({ error: null }),
    ]);
    if (activeRes.error && newsRes.error) {
      return errorResponse("Could not update highlight status.", 400);
    }
    return jsonResponse({ success: true, isPaused });
  }

  if (action === "cancel_ad") {
    const adId = String(body?.adId || "").trim();
    const { data: activeAd } = await supabase
      .from("addsactive")
      .select("*")
      .eq("id", adId)
      .eq("user_email", cleanEmail)
      .maybeSingle();

    if (activeAd) {
      const isAlreadyCompleted =
        Boolean(activeAd.completed_at) ||
        (Number(activeAd.impressions || 0) > 0 &&
          Number(activeAd.impression_count || 0) >= Number(activeAd.impressions || 0)) ||
        body?.permanent === true;

      if (isAlreadyCompleted) {
        const [{ data: bids }, { data: bookmarks }] = await Promise.all([
          supabase.from("bidded_ads").select("*").eq("ad_id", adId),
          supabase.from("ad_bookmarks").select("*").eq("ad_id", adId),
        ]);
        await archiveRowsToRecoveryTrashEdge(supabase, {
          actionType: "mobile_user_cancel_ad",
          sourceTable: "addsactive",
          rows: [activeAd],
          deletedBy: `user:${cleanEmail}`,
          reason: "Advertiser removed completed campaign (mobile)",
          relatedRowsBySourceId: {
            [adId]: [
              ...(Array.isArray(bids) && bids.length > 0 ? [{ table: "bidded_ads", rows: bids }] : []),
              ...(Array.isArray(bookmarks) && bookmarks.length > 0
                ? [{ table: "ad_bookmarks", rows: bookmarks }]
                : []),
            ],
          },
        });
        await Promise.allSettled([
          supabase.from("addsactive").delete().eq("id", adId).eq("user_email", cleanEmail),
          supabase.from("adds").delete().eq("id", adId).eq("user_email", cleanEmail),
          supabase.from("completed_ads").delete().eq("id", adId).eq("user_email", cleanEmail),
          supabase.from("addscompleted").delete().eq("id", adId).eq("user_email", cleanEmail),
          supabase.from("bidded_ads").delete().eq("ad_id", adId),
          clearAdBookmarksEdge(supabase, adId),
        ]);
        return jsonResponse({ success: true, refunded: 0, message: "Campaign removed." });
      }

      const { error: archErr } = await supabase.rpc("archive_completed_ad", {
        p_ad_id: adId,
      });
      if (archErr) {
        const nowIso = new Date().toISOString();
        const completedAdRow = {
          id: activeAd.id,
          ad_type: activeAd.ad_type,
          industry: activeAd.industry,
          interest: activeAd.interest,
          lifestyle: activeAd.lifestyle,
          behavior: activeAd.behavior,
          personality: activeAd.personality,
          age_range: activeAd.age_range,
          targeting_all: activeAd.targeting_all,
          impressions: activeAd.impressions,
          country: activeAd.country,
          state: activeAd.state,
          province: activeAd.province,
          gender: activeAd.gender,
          employment_status: activeAd.employment_status,
          ad_media_type: activeAd.ad_media_type,
          ad_content: activeAd.ad_content,
          ad_media_url: activeAd.ad_media ?? activeAd.ad_media_url ?? null,
          ad_action_buttons: activeAd.ad_action_buttons,
          action_phone: activeAd.action_phone,
          action_whatsapp: activeAd.action_whatsapp,
          action_website: activeAd.action_website,
          action_email: activeAd.action_email,
          cost_per_impression: activeAd.cost_per_impression,
          total_cost: activeAd.total_cost,
          created_at: activeAd.created_at,
          completed_at: nowIso,
          user_id: activeAd.user_id,
          user_email: activeAd.user_email,
          impression_count: activeAd.impression_count ?? 0,
          fraud_intercepted_count: Number(activeAd.fraud_intercepted_count ?? 0),
          clicks_phone: Number(activeAd.clicks_phone ?? 0),
          clicks_whatsapp: Number(activeAd.clicks_whatsapp ?? 0),
          clicks_website: Number(activeAd.clicks_website ?? 0),
          clicks_email: Number(activeAd.clicks_email ?? 0),
          clicks_product_cta: Number(activeAd.clicks_product_cta ?? 0),
          clicks_ios: Number(activeAd.clicks_ios ?? 0),
          clicks_android: Number(activeAd.clicks_android ?? 0),
          clicks_watch_now: Number(activeAd.clicks_watch_now ?? 0),
          clicks_read_more: Number(activeAd.clicks_read_more ?? 0),
          clicks_poll: Number(activeAd.clicks_poll ?? 0),
          user_frequency_cap: Number(activeAd.user_frequency_cap ?? 1),
          allow_bookmark: activeAd.allow_bookmark !== false,
          bookmark_count: Number(activeAd.bookmark_count ?? 0),
          poll_question: activeAd.poll_question ?? null,
          poll_options: activeAd.poll_options ?? [],
          poll_vote_counts: activeAd.poll_vote_counts ?? [],
          poll_total_votes: Number(activeAd.poll_total_votes ?? 0),
        };
        const addsCompletedRow = {
          ...activeAd,
          is_paused: true,
          completed_at: nowIso,
        };
        await Promise.allSettled([
          supabase.from("completed_ads").upsert([completedAdRow], { onConflict: "id" }),
          supabase.from("addscompleted").upsert([addsCompletedRow], { onConflict: "id" }),
          supabase.from("bidded_ads").delete().eq("ad_id", adId),
          supabase.from("addsactive").delete().eq("id", adId).eq("user_email", cleanEmail),
        ]);
      }
      await supabase.from("adds").delete().eq("id", adId).eq("user_email", cleanEmail);
      return jsonResponse({
        success: true,
        refunded: 0,
        message: "Campaign stopped and moved to completed campaigns.",
      });
    }

    const [{ data: draftRow }, { data: completedRow }] = await Promise.all([
      supabase.from("adds").select("*").eq("id", adId).eq("user_email", cleanEmail).maybeSingle(),
      supabase.from("completed_ads").select("*").eq("id", adId).eq("user_email", cleanEmail).maybeSingle(),
    ]);
    if (!draftRow && !completedRow) {
      return errorResponse("Campaign not found or unauthorized.", 404);
    }
    if (draftRow) {
      await archiveRowsToRecoveryTrashEdge(supabase, {
        actionType: "mobile_user_cancel_ad",
        sourceTable: "adds",
        rows: [draftRow],
        deletedBy: `user:${cleanEmail}`,
        reason: "Advertiser removed draft campaign (mobile)",
      });
    } else if (completedRow) {
      await archiveRowsToRecoveryTrashEdge(supabase, {
        actionType: "mobile_user_cancel_ad",
        sourceTable: "completed_ads",
        rows: [completedRow],
        deletedBy: `user:${cleanEmail}`,
        reason: "Advertiser removed completed campaign (mobile)",
      });
    }

    await Promise.allSettled([
      supabase.from("adds").delete().eq("id", adId).eq("user_email", cleanEmail),
      supabase.from("completed_ads").delete().eq("id", adId).eq("user_email", cleanEmail),
      supabase.from("addscompleted").delete().eq("id", adId).eq("user_email", cleanEmail),
      clearAdBookmarksEdge(supabase, adId),
    ]);
    return jsonResponse({ success: true, refunded: 0, message: "Campaign removed." });
  }

  const highlightId = String(body?.highlightId || "").trim();
  const [newsLookup, activeLookup] = await Promise.all([
    supabase.from("news").select("*").eq("id", highlightId).maybeSingle(),
    supabase.from("newsactive").select("*").eq("id", highlightId).maybeSingle(),
  ]);
  const targetHl = newsLookup.data || activeLookup.data;
  if (!targetHl) {
    return errorResponse("Highlight not found.", 404);
  }
  if (String(targetHl.user_email || "").toLowerCase().trim() !== cleanEmail) {
    return errorResponse("Forbidden: You do not own this highlight.", 403);
  }
  await archiveRowsToRecoveryTrashEdge(supabase, {
    actionType: "mobile_user_delete_highlight",
    sourceTable: newsLookup.data ? "news" : "newsactive",
    rows: [targetHl],
    deletedBy: `user:${cleanEmail}`,
    reason: "Publisher removed highlight (mobile)",
  });
  const imgUrl = String(targetHl.image_url || "").trim();
  await Promise.allSettled([
    supabase.from("bidded_highlights").delete().eq("highlight_id", highlightId),
    supabase.from("news").delete().eq("id", highlightId).eq("user_email", cleanEmail),
    supabase.from("newsactive").delete().eq("id", highlightId).eq("user_email", cleanEmail),
  ]);
  if (imgUrl) {
    const marker = "/news/";
    const idx = imgUrl.indexOf(marker);
    if (idx >= 0) {
      try {
        const storagePath = decodeURIComponent(imgUrl.slice(idx + marker.length).split("?")[0]).trim();
        if (storagePath && (await isNewsStoragePathSafeToDeleteEdge(supabase, storagePath, cleanEmail))) {
          await supabase.storage.from("news").remove([storagePath]).catch(() => {});
        }
      } catch {
        // Skip malformed URI
      }
    }
  }
  return jsonResponse({ success: true });
}

export async function handleRateListeners(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const adId = String(body?.ad_id || body?.adId || "").trim();
  const starRating = Number.parseInt(String(body?.star_rating ?? body?.starRating ?? 0), 10);

  if (!adId) return errorResponse("Missing required field: ad_id", 400);
  if (!Number.isFinite(starRating) || starRating < 1 || starRating > 5) {
    return errorResponse("Star rating must be an integer between 1 and 5.", 400);
  }

  const [compRes, addsCompRes, activeRes, draftRes] = await Promise.all([
    supabase.from("completed_ads").select("id, user_email").eq("id", adId).maybeSingle(),
    supabase.from("addscompleted").select("id, user_email").eq("id", adId).maybeSingle(),
    supabase.from("addsactive").select("id, user_email").eq("id", adId).maybeSingle(),
    supabase.from("adds").select("id, user_email").eq("id", adId).maybeSingle(),
  ]);

  const ownedAd = compRes.data || addsCompRes.data || activeRes.data || draftRes.data;
  if (!ownedAd) return errorResponse("Campaign not found.", 404);
  if (String(ownedAd.user_email || "").toLowerCase().trim() !== cleanEmail) {
    return errorResponse("You do not own this campaign and cannot rate its listeners.", 403);
  }

  const { data: existingRating } = await supabase
    .from("completed_ads_ratings")
    .select("id, star_rating")
    .eq("ad_id", adId)
    .eq("advertiser_email", cleanEmail)
    .maybeSingle();

  if (existingRating) {
    return errorResponse(
      `You have already rated this campaign (${existingRating.star_rating} Stars).`,
      409,
    );
  }

  const scoreIncrement = getScoreIncrementForStars(starRating);
  const { error: rpcErr } = await supabase.rpc("apply_ad_rating_to_listeners", {
    p_ad_id: adId,
    p_advertiser_email: cleanEmail,
    p_star_rating: starRating,
  });

  if (rpcErr) {
    const errMsg = String(rpcErr.message || "").toLowerCase();
    if (errMsg.includes("already been rated") || errMsg.includes("duplicate")) {
      return errorResponse("You have already rated this campaign.", 409);
    }

    await Promise.resolve(
      supabase.from("completed_ads_ratings").insert([
        { ad_id: adId, advertiser_email: cleanEmail, star_rating: starRating, score_increment: scoreIncrement },
      ]),
    ).catch(() => {});

    const { data: impressions } = await supabase
      .from("ad_impressions")
      .select("user_email")
      .eq("ad_id", adId)
      .limit(500);

    const listenerEmails = Array.from(
      new Set(
        (impressions || [])
          .map((i: { user_email: string }) => String(i.user_email || "").toLowerCase().trim())
          .filter(Boolean),
      ),
    );

    if (listenerEmails.length > 0) {
      const { data: listeners } = await supabase
        .from("users")
        .select("id, email, monetization_clicks, attention_worth_score, atw_tier, is_affiliate, is_career")
        .in("email", listenerEmails);

      for (const l of listeners || []) {
        const prevLevel = parseNumericAtwLevel(l.atw_tier);
        const isExemptListener = Boolean(
          l.is_affiliate || l.is_career || AFFILIATE_EMAILS.has(String(l.email || "").toLowerCase().trim()),
        );
        const nextScore = Math.min(
          1000000,
          Math.round((Number(l.attention_worth_score ?? 0.1) + scoreIncrement) * 10000) / 10000,
        );
        const atw = computeAtwTierDetails({
          email: l.email,
          clicks: l.monetization_clicks,
          attentionWorthScore: nextScore,
          currentTier: l.atw_tier,
          isAffiliate: l.is_affiliate,
          isCareer: l.is_career,
        });
        await supabase.from("users").update({ attention_worth_score: nextScore, atw_tier: atw.tier }).eq("id", l.id);

        if (!isExemptListener && atw.tierLevel >= 2 && atw.tierLevel > prevLevel) {
          await checkAndInsertEdgeMilestoneNotifications(supabase, {
            email: l.email,
            prevClicks: Number(l.monetization_clicks || 0),
            prevMonetized: true,
            prevAtwTier: l.atw_tier,
            nextClicks: Number(l.monetization_clicks || 0),
            nextMonetized: true,
            nextAtwTier: atw.tier,
            attentionWorthScore: nextScore,
            isExempt: isExemptListener,
            hasCancelled: false,
          });
        }
      }
    }
  }

  return jsonResponse({
    success: true,
    star_rating: starRating,
    score_increment: scoreIncrement,
    message: `Thank you for rating! +${scoreIncrement.toFixed(2)} Attention Score applied to participating listeners.`,
  });
}

export async function handleReportAd(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
  // deno-lint-ignore no-explicit-any
  supabaseReadOnlyArg?: any,
): Promise<Response> {
  const adId = String(body?.adId || body?.ad_id || "").trim();
  const rawType = String(body?.reportType || body?.type || "").toLowerCase().trim();
  const reason = body?.reason ? String(body.reason).slice(0, 500) : null;

  const normalizedType =
    rawType === "block_ad" || rawType === "ad"
      ? "ad"
      : rawType === "block_advertiser" || rawType === "advertiser"
      ? "advertiser"
      : rawType === "dont_show"
      ? "dont_show"
      : "";

  if (!adId || !normalizedType) {
    return errorResponse("Valid adId and reportType (ad, advertiser, dont_show) are required.", 400);
  }

  const burstRl = await checkEdgeRateLimit("report_burst:" + cleanEmail, 15, 60);
  if (!burstRl.allowed) {
    return errorResponse("Too many report requests. Please try again shortly.", 429);
  }

  let targetAdvertiser = "";
  const detailRes = await upstashPipeline([["GET", "ad:detail:" + adId]]).catch(() => null);
  const cachedDetailRaw = detailRes?.[0]?.result;
  if (typeof cachedDetailRaw === "string" && cachedDetailRaw) {
    try {
      const parsed = JSON.parse(cachedDetailRaw);
      if (parsed?.user_email) {
        targetAdvertiser = String(parsed.user_email).toLowerCase().trim();
      }
    } catch {}
  }

  if (!targetAdvertiser) {
    const supabaseReadOnly = supabaseReadOnlyArg || getEdgeReadOnlyClient(supabase);
    const [{ data: adRow }, { data: hlRow }] = await Promise.all([
      supabaseReadOnly.from("addsactive").select("user_email").eq("id", adId).maybeSingle(),
      supabaseReadOnly.from("newsactive").select("user_email").eq("id", adId).maybeSingle(),
    ]);
    targetAdvertiser = String(adRow?.user_email || hlRow?.user_email || "").toLowerCase().trim();
    if (!targetAdvertiser) {
      const [{ data: fallbackAd }, { data: fallbackCompleted }, { data: fallbackNews }] = await Promise.all([
        supabaseReadOnly.from("adds").select("user_email").eq("id", adId).maybeSingle(),
        supabaseReadOnly.from("completed_ads").select("user_email").eq("id", adId).maybeSingle(),
        supabaseReadOnly.from("news").select("user_email").eq("id", adId).maybeSingle(),
      ]);
      const resolvedEmail =
        fallbackAd?.user_email || fallbackCompleted?.user_email || fallbackNews?.user_email;
      if (resolvedEmail) {
        targetAdvertiser = String(resolvedEmail).toLowerCase().trim();
      }
    }
  }

  if (normalizedType === "advertiser" && !targetAdvertiser) {
    return errorResponse("Advertiser not found for this campaign.", 404);
  }

  const reportRateKey = `ratelimit:report:${cleanEmail}`;
  let upstashCounterIncremented = false;
  const rollbackUpstashCounter = async () => {
    if (upstashCounterIncremented) {
      upstashCounterIncremented = false;
      await upstashPipeline([["DECR", reportRateKey]]).catch(() => null);
    }
  };

  if (normalizedType === "ad" || normalizedType === "advertiser") {
    const incrOut = await upstashPipeline([["INCR", reportRateKey]]).catch(() => null);
    const newCount = Number(incrOut?.[0]?.result ?? 0);
    if (newCount > 0) {
      if (newCount === 1) {
        await upstashPipeline([["EXPIRE", reportRateKey, 86400]]).catch(() => null);
      }
      if (newCount > 4) {
        await upstashPipeline([["DECR", reportRateKey]]).catch(() => null);
        return errorResponse("Limit reached, try again later.", 429);
      }
      upstashCounterIncremented = true;
    }
  }

  let alreadyReported = false;
  let handledByRpc = false;

  if (typeof supabase?.rpc === "function") {
    try {
      const { data: rpcData, error: rpcErr } = await supabase.rpc("submit_ad_report_atomic", {
        p_reporter_email: cleanEmail,
        p_ad_id: adId,
        p_advertiser_email: targetAdvertiser || null,
        p_report_type: normalizedType,
        p_reason: reason,
        p_daily_limit: 4,
      });

      if (!rpcErr && rpcData && typeof rpcData === "object") {
        handledByRpc = true;
        const resObj = rpcData as Record<string, unknown>;
        if (resObj.rateLimited) {
          await rollbackUpstashCounter();
          return errorResponse("Limit reached, try again later.", 429);
        }
        if (resObj.success === false && !resObj.alreadyReported) {
          await rollbackUpstashCounter();
          return errorResponse(
            String(resObj.error || "Unable to submit report right now. Please try again."),
            500,
          );
        }
        alreadyReported = Boolean(resObj.alreadyReported);
        if (alreadyReported) {
          await rollbackUpstashCounter();
        }
      } else if (rpcErr && !isMissingEdgeReportRpcError(rpcErr)) {
        await rollbackUpstashCounter();
        return errorResponse("Unable to submit report right now. Please try again.", 500);
      }
    } catch {
      // Fallback to direct queries below
    }
  }

  if (!handledByRpc) {
    if (normalizedType === "ad" || normalizedType === "advertiser") {
      const { data: existingReport } = await supabase
        .from("ad_reports")
        .select("id")
        .eq("reporter_email", cleanEmail)
        .eq("ad_id", adId)
        .eq("report_type", normalizedType)
        .maybeSingle();

      if (existingReport?.id) {
        alreadyReported = true;
        await rollbackUpstashCounter();
      } else {
        if (!upstashCounterIncremented) {
          const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
          const { data: recentReports } = await supabase
            .from("ad_reports")
            .select("id")
            .eq("reporter_email", cleanEmail)
            .gte("created_at", sinceIso)
            .limit(4);
          if (Array.isArray(recentReports) && recentReports.length >= 4) {
            return errorResponse("Limit reached, try again later.", 429);
          }
        }

        const { error: reportErr } = await supabase.from("ad_reports").insert({
          reporter_email: cleanEmail,
          ad_id: adId,
          advertiser_email: targetAdvertiser || null,
          report_type: normalizedType,
          reason,
          status: "pending",
        });
        if (reportErr) {
          if (reportErr.code === "23505") {
            alreadyReported = true;
            await rollbackUpstashCounter();
          } else {
            await rollbackUpstashCounter();
            return errorResponse("Unable to submit report right now. Please try again.", 500);
          }
        }
      }
    }

    if (normalizedType === "ad" || normalizedType === "dont_show") {
      const { error: blockErr } = await supabase.from("blocked_ads").upsert(
        { reporter_email: cleanEmail, ad_id: adId },
        { onConflict: "reporter_email,ad_id" },
      );
      if (blockErr) return errorResponse("Failed to save ad block preference.", 500);
    } else if (normalizedType === "advertiser" && targetAdvertiser) {
      const { error: blockAdvErr } = await supabase.from("blocked_advertisers").upsert(
        { reporter_email: cleanEmail, advertiser_email: targetAdvertiser },
        { onConflict: "reporter_email,advertiser_email" },
      );
      if (blockAdvErr) return errorResponse("Failed to save advertiser block preference.", 500);
    }
  }

  if (normalizedType === "ad" || normalizedType === "dont_show") {
    await upstashPipeline([
      ["SADD", `blocked:ads:${cleanEmail}`, adId],
      ["EXPIRE", `blocked:ads:${cleanEmail}`, 86400 * 90],
      ["DEL", `feed:ad_ids:${cleanEmail}`, `feed:profiles:${cleanEmail}`],
    ]).catch(() => null);
  } else if (normalizedType === "advertiser" && targetAdvertiser) {
    await upstashPipeline([
      ["SADD", `blocked:advertisers:${cleanEmail}`, targetAdvertiser],
      ["EXPIRE", `blocked:advertisers:${cleanEmail}`, 86400 * 90],
      ["DEL", `feed:ad_ids:${cleanEmail}`, `feed:profiles:${cleanEmail}`],
    ]).catch(() => null);
  }

  return jsonResponse({
    success: true,
    alreadyReported,
    reportType: normalizedType,
    message: alreadyReported
      ? "This report was already submitted and the campaign remains hidden from your feed."
      : "Report submitted successfully.",
  });
}

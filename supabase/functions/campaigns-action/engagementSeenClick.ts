import { isCtaButtonAllowedForCategoryEdge } from "../_shared/adPricing.ts";
import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { AFFILIATE_EMAILS, errorResponse, jsonResponse } from "../_shared/cors.ts";
import { evaluateKinematics } from "../_shared/kinematics.ts";
import { checkAndInsertEdgeMilestoneNotifications } from "../_shared/milestoneNotifications.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";

async function tryBurnSeenFeedProgress(token: string): Promise<boolean> {
  if (!token) return true;
  try {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const tokenHash = Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const res = await upstashPipeline([
      ["SET", `used:feed_progress:${tokenHash}`, "1", "EX", 1800, "NX"],
    ]);
    if (res) return res[0]?.result === "OK";
  } catch {}
  return true;
}
import { computeCampaignBroadeningPlanEdge } from "../_shared/targeting.ts";

const CLICK_TYPE_CANONICAL_MAP: Record<string, string> = {
  phone: "phone",
  whatsapp: "whatsapp",
  website: "website",
  visit_website: "website",
  brand_visit: "website",
  share: "website",
  email: "email",
  ios: "ios",
  android: "android",
  read_more: "read_more",
  watch_now: "watch_now",
  action_watch_now: "watch_now",
  poll: "poll",
  poll_vote: "poll",
  product_cta: "product_cta",
  card: "product_cta",
  buy: "product_cta",
  buy_now: "product_cta",
  shop: "product_cta",
  order: "product_cta",
  get: "product_cta",
  add: "product_cta",
  book: "product_cta",
  comment: "product_cta",
  learn_more: "product_cta",
  sign_up: "product_cta",
  download: "product_cta",
  apply: "product_cta",
  contact: "product_cta",
};

const CLICK_COLUMN_MAP: Record<string, string> = {
  phone: "clicks_phone",
  whatsapp: "clicks_whatsapp",
  website: "clicks_website",
  email: "clicks_email",
  ios: "clicks_ios",
  android: "clicks_android",
  read_more: "clicks_read_more",
  watch_now: "clicks_watch_now",
  product_cta: "clicks_product_cta",
  poll: "clicks_poll",
};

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

export async function handleRecordSeen(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const adId = String(body?.adId || body?.ad_id || "").trim();
  if (!adId) return errorResponse("Ad ID is required.", 400);

  const seenRate = await checkEdgeRateLimit(`seen_user:${cleanEmail}`, 60, 60);
  if (!seenRate.allowed) {
    return errorResponse("Too many impression updates. Please wait a moment.", 429, {
      retryAfter: seenRate.retryAfter,
    });
  }

  const token = String(
    body?.token || body?.verification_token || body?._token || body?.earnToken || "",
  ).trim();
  const servedAtRaw = body?.servedAt ?? body?.served_at ?? body?._served_at;
  const secret = getFeedSigningSecret();

  if (!secret) {
    return errorResponse("Something went wrong, please try again.", 500);
  }
  if (!token || servedAtRaw === undefined || servedAtRaw === null) {
    return errorResponse("Verification token and timestamp are required.", 403);
  }
  const parsedServedAt = Number.parseInt(String(servedAtRaw), 10);
  const nowMs = Date.now();
  if (!Number.isFinite(parsedServedAt) || parsedServedAt > nowMs + 60_000 || nowMs - parsedServedAt > 1_800_000) {
    return errorResponse("Feed verification token expired. Please refresh feed.", 403);
  }
  const validToken = await verifyEdgeFeedHmac(token, `${adId}:${cleanEmail}:${servedAtRaw}`, secret);
  if (!validToken) {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return errorResponse("Cryptographic feed token verification failed.", 403, {
      code: "FRAUD_INTERCEPTED",
      intercepted: true,
    });
  }

  const progressAllowed = await tryBurnSeenFeedProgress(token);
  if (!progressAllowed) {
    return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
  }

  const [{ data: user }, { data: activeAdRow }] = await Promise.all([
    supabase
      .from("users")
      .select(
        "id, monetization_clicks, monetized, has_cancelled_monetization, attention_worth_score, atw_tier, is_affiliate, is_career, ad_account_status, is_blocked, blocked_until",
      )
      .eq("email", cleanEmail)
      .maybeSingle(),
    supabase
      .from("addsactive")
      .select("id, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at")
      .eq("id", adId)
      .maybeSingle(),
  ]);

  if (!user || user.ad_account_status === "deactivated") {
    return errorResponse("Account not active.", 403);
  }
  if (user.is_blocked && (!user.blocked_until || new Date(user.blocked_until).getTime() > nowMs)) {
    return errorResponse("Your account is currently blocked.", 403, { code: "ACCOUNT_BLOCKED" });
  }
  if (!activeAdRow || activeAdRow.is_paused || activeAdRow.completed_at) {
    return errorResponse("Active campaign not found.", 404);
  }
  if (activeAdRow.user_email && String(activeAdRow.user_email).toLowerCase().trim() === cleanEmail) {
    return jsonResponse({ success: true, isOwner: true });
  }

  const broadeningPlan = computeCampaignBroadeningPlanEdge(activeAdRow, nowMs);
  const { data: impBefore } = await supabase
    .from("ad_impressions")
    .select("view_count")
    .eq("ad_id", adId)
    .eq("user_email", cleanEmail)
    .maybeSingle();
  const capBefore = Math.max(1, Number(broadeningPlan.effectiveUserCap || activeAdRow.user_frequency_cap || 1));
  if (Number(impBefore?.view_count || 0) >= capBefore) {
    return jsonResponse({ success: true, duplicate: true, frequencyCapped: true });
  }

  const [{ data: seenRpcRes, error: rpcErr }, { data: clickProgress }] = await Promise.all([
    supabase.rpc("record_ad_seen", { p_ad_id: adId, p_user_email: cleanEmail }),
    supabase.rpc("increment_user_click_progress", { p_email: cleanEmail, p_count: 1 }),
  ]);

  const seenFailed = Boolean(
    rpcErr ||
      seenRpcRes === false ||
      (typeof seenRpcRes === "object" && seenRpcRes !== null && (seenRpcRes as { success?: boolean }).success === false),
  );

  let impressionCount: number | undefined =
    !seenFailed && typeof seenRpcRes === "object" && seenRpcRes !== null && typeof (seenRpcRes as { impression_count?: number }).impression_count === "number"
      ? Number((seenRpcRes as { impression_count: number }).impression_count)
      : undefined;

  if (seenFailed) {
    const [{ data: adRow }, { data: existingImp }] = await Promise.all([
      supabase
        .from("addsactive")
        .select("id, is_admin_post, impression_count, impressions, user_frequency_cap, daily_impression_count, last_reset_date")
        .eq("id", adId)
        .maybeSingle(),
      supabase
        .from("ad_impressions")
        .select("id, view_count, today_view_count, last_viewed_at")
        .eq("ad_id", adId)
        .eq("user_email", cleanEmail)
        .maybeSingle(),
    ]);

    const nowIso = new Date().toISOString();
    const todayUtc = nowIso.slice(0, 10);
    const cap = Math.max(capBefore, Number(adRow?.user_frequency_cap ?? adRow?.frequency_cap ?? 1));
    if (!existingImp || Number(existingImp.view_count || 0) < cap) {
      if (existingImp?.id) {
        const lastDate = existingImp.last_viewed_at ? String(existingImp.last_viewed_at).slice(0, 10) : "";
        const nextToday = lastDate === todayUtc ? Number(existingImp.today_view_count || 0) + 1 : 1;
        await supabase
          .from("ad_impressions")
          .update({
            view_count: Number(existingImp.view_count || 0) + 1,
            today_view_count: nextToday,
            last_viewed_at: nowIso,
          })
          .eq("id", existingImp.id);
      } else {
        await supabase
          .from("ad_impressions")
          .insert({
            ad_id: adId,
            user_email: cleanEmail,
            view_count: 1,
            today_view_count: 1,
            last_viewed_at: nowIso,
          });
      }
      if (adRow) {
        const prevReset = adRow.last_reset_date ? String(adRow.last_reset_date).slice(0, 10) : "";
        const nextDaily = prevReset === todayUtc ? Number(adRow.daily_impression_count || 0) + 1 : 1;
        const nextImpCount = Number(adRow.impression_count || 0) + 1;
        const targetImps = Number(adRow.impressions || 0);
        const isExhausted = !adRow.is_admin_post && targetImps > 0 && nextImpCount >= targetImps;
        impressionCount = nextImpCount;

        await Promise.allSettled([
          supabase
            .from("addsactive")
            .update({
              impression_count: nextImpCount,
              daily_impression_count: nextDaily,
              last_reset_date: todayUtc,
              ...(isExhausted ? { completed_at: nowIso } : {}),
            })
            .eq("id", adId),
          supabase
            .from("adds")
            .update({
              impression_count: nextImpCount,
              daily_impression_count: nextDaily,
              last_reset_date: todayUtc,
              ...(isExhausted ? { completed_at: nowIso } : {}),
            })
            .eq("id", adId),
        ]);
        if (isExhausted) {
          await Promise.resolve(supabase.rpc("archive_completed_ad", { p_ad_id: adId })).catch(() => {});
        }
      }
    }
  } else if (impressionCount === undefined) {
    impressionCount = Number(activeAdRow.impression_count || 0) + 1;
  }

  const prevClicks = Number(user.monetization_clicks || 0);
  const hasCancelled = Boolean(user.has_cancelled_monetization);
  const isExempt = Boolean(user.is_affiliate || user.is_career || AFFILIATE_EMAILS.has(cleanEmail));
  const prevMonetized =
    !hasCancelled &&
    (isExempt || ["true", "yes", "1", "t"].includes(String(user.monetized || "").toLowerCase()));

  const progRow = Array.isArray(clickProgress) ? clickProgress[0] : clickProgress;
  let newCount =
    progRow && typeof progRow.new_click_count === "number"
      ? Number(progRow.new_click_count)
      : 0;
  let isMon = Boolean(progRow?.is_now_monetized);

  const usedRpc = newCount > 0;
  if (!usedRpc) {
    newCount = prevClicks + 1;
  }

  isMon = !hasCancelled && (isExempt || isMon || prevMonetized || newCount >= 500);

  const atw = computeAtwTierDetails({
    email: cleanEmail,
    clicks: newCount,
    attentionWorthScore: user.attention_worth_score,
    currentTier: user.atw_tier,
    isAffiliate: user.is_affiliate,
    isCareer: user.is_career,
  });

  if (!usedRpc || atw.tier !== user.atw_tier || (isMon && !prevMonetized)) {
    const updatePayload: Record<string, unknown> = {
      atw_tier: atw.tier,
      monetized: hasCancelled ? "false" : isMon ? "true" : "false",
      last_active_at: new Date().toISOString(),
    };
    if (!usedRpc) {
      updatePayload.monetization_clicks = newCount;
    }
    if (!hasCancelled && isMon && !prevMonetized) {
      updatePayload.monetized_at = new Date().toISOString();
    }
    await supabase.from("users").update(updatePayload).eq("id", user.id);
  }

  const milestoneRes = await checkAndInsertEdgeMilestoneNotifications(supabase, {
    email: cleanEmail,
    prevClicks,
    prevMonetized,
    prevAtwTier: user.atw_tier,
    nextClicks: newCount,
    nextMonetized: isMon,
    nextAtwTier: atw.tier,
    attentionWorthScore: user.attention_worth_score,
    isExempt,
    hasCancelled,
  });

  upstashPipeline([
    ["DEL", `user:profile:${cleanEmail}`],
    ["DEL", `monetize:status:v2:${cleanEmail}`],
    ["DEL", `monetize:status:${cleanEmail}`],
    ["SET", `user:live_clicks:v2:${cleanEmail}`, String(newCount), "EX", 86400],
  ]).catch(() => {});

  return jsonResponse({
    success: true,
    clicksCount: newCount || undefined,
    impressionCount,
    seen: impressionCount,
    isMonetized: hasCancelled ? false : isMon,
    atwTier: atw.tier,
    milestoneNotified: milestoneRes.monetizationNotified || milestoneRes.atwNotified,
    monetizationUnlocked: milestoneRes.monetizationNotified,
    atwUpgraded: milestoneRes.atwNotified,
  });
}

export async function handleRecordClick(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const adId = String(body?.adId || body?.ad_id || "").trim();
  const rawClickType = String(body?.clickType || body?.click_type || "product_cta").toLowerCase().trim();
  if (!adId || !rawClickType) {
    return errorResponse("Missing adId or clickType", 400);
  }

  const userClickRate = await checkEdgeRateLimit(`click_user:${cleanEmail}`, 30, 60);
  if (!userClickRate.allowed) {
    return errorResponse("Too many click requests. Please wait a moment.", 429, {
      retryAfter: userClickRate.retryAfter,
    });
  }

  const canonicalClickType = CLICK_TYPE_CANONICAL_MAP[rawClickType] || "product_cta";
  const clickColumn = CLICK_COLUMN_MAP[canonicalClickType] || "clicks_product_cta";

  // Verify feed token (mandatory to prevent forged CTA click farming)
  const token = String(
    body?.token || body?.verification_token || body?._token || body?.earnToken || "",
  ).trim();
  const servedAtRaw = body?.servedAt ?? body?.served_at ?? body?._served_at;
  if (!token || servedAtRaw === undefined || servedAtRaw === null) {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return errorResponse("Verification token and timestamp are required.", 403, {
      code: "FRAUD_INTERCEPTED",
      intercepted: true,
    });
  }
  {
    const secret = getFeedSigningSecret();
    if (!secret) {
      return errorResponse("Something went wrong, please try again.", 500);
    }
    const parsedServedAt = Number.parseInt(String(servedAtRaw), 10);
    const nowMs = Date.now();
    if (!Number.isFinite(parsedServedAt) || parsedServedAt > nowMs + 60_000 || nowMs - parsedServedAt > 1_800_000) {
      return errorResponse("Feed verification token expired. Please refresh feed.", 403);
    }
    const validToken = await verifyEdgeFeedHmac(token, `${adId}:${cleanEmail}:${servedAtRaw}`, secret);
    if (!validToken) {
      await Promise.resolve(
        supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
      ).catch(() => {});
      return errorResponse("Cryptographic feed token verification failed.", 403, {
        code: "FRAUD_INTERCEPTED",
        intercepted: true,
      });
    }
  }

  if (
    body?.isTrusted === false ||
    (Array.isArray(body?.telemetry) && body.telemetry.length > 0 && !evaluateKinematics(body.telemetry).isHuman)
  ) {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return errorResponse("Automated or fraudulent click blocked.", 403, {
      code: "FRAUD_INTERCEPTED",
      intercepted: true,
    });
  }

  const { data: activeAdRow } = await supabase
    .from("addsactive")
    .select(`id, ad_type, user_email, is_paused, completed_at, ${clickColumn}`)
    .eq("id", adId)
    .maybeSingle();

  let activeAd = activeAdRow;
  let isRecentlyCompleted = false;
  if (!activeAd) {
    const { data: completedAdRow } = await supabase
      .from("completed_ads")
      .select(`id, ad_type, user_email, completed_at, ${clickColumn}`)
      .eq("id", adId)
      .maybeSingle();
    if (completedAdRow?.completed_at) {
      const ageMs = Date.now() - new Date(String(completedAdRow.completed_at)).getTime();
      if (Number.isFinite(ageMs) && ageMs >= -60_000 && ageMs <= 24 * 60 * 60 * 1000) {
        activeAd = { ...completedAdRow, is_paused: false };
        isRecentlyCompleted = true;
      }
    }
  }

  if (!activeAd || activeAd.is_paused || (!isRecentlyCompleted && activeAd.completed_at)) {
    return errorResponse("Active campaign not found.", 404);
  }

  if (activeAd.user_email && String(activeAd.user_email).toLowerCase().trim() === cleanEmail) {
    return jsonResponse({ success: true, isOwner: true, clickType: canonicalClickType });
  }

  if (!isCtaButtonAllowedForCategoryEdge(activeAd.ad_type, canonicalClickType)) {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return errorResponse("Disallowed CTA click for this ad category.", 403, {
      code: "FRAUD_INTERCEPTED",
      intercepted: true,
    });
  }

  // 15s deduplication lock per (user, adId, canonicalClickType)
  const dedup = await checkEdgeRateLimit(`click:${cleanEmail}:${adId}:${canonicalClickType}`, 1, 15);
  if (!dedup.allowed) {
    return jsonResponse({ success: true, duplicate: true, clickType: canonicalClickType });
  }

  // Atomic click counter increment via RPC with safe multi-table fallback
  const { error: bulkErr } = await supabase.rpc("increment_ad_clicks_bulk", {
    p_ad_id: adId,
    p_click_type: canonicalClickType,
    p_count: 1,
  });

  if (bulkErr) {
    const { error: singleErr } = await supabase.rpc("increment_ad_click", {
      p_ad_id: adId,
      p_click_type: canonicalClickType,
    });
    if (singleErr) {
      const currentCount = Math.max(0, Number((activeAd as Record<string, unknown>)[clickColumn] || 0));
      const tables = isRecentlyCompleted ? ["completed_ads", "adds"] : ["addsactive", "adds"];
      await Promise.allSettled(
        tables.map((t) =>
          supabase
            .from(t)
            .update({ [clickColumn]: currentCount + 1 })
            .eq("id", adId),
        ),
      );
    }
  }

  return jsonResponse({
    success: true,
    clickType: canonicalClickType,
  });
}

export async function handleRecordHighlightImpression(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const highlightId = String(body?.highlightId || body?.highlight_id || body?.id || "").trim();
  if (!highlightId) {
    return errorResponse("Missing highlightId.", 400);
  }

  const hlImpRate = await checkEdgeRateLimit(`hl_imp_user:${cleanEmail}`, 60, 60);
  if (!hlImpRate.allowed) {
    return errorResponse("Too many highlight impression requests. Please wait a moment.", 429, {
      retryAfter: hlImpRate.retryAfter,
    });
  }

  const dedup = await checkEdgeRateLimit(`hl:imp:${cleanEmail}:${highlightId}`, 1, 15);
  const { data: row } = await supabase
    .from("newsactive")
    .select("id, user_email, impression_count")
    .eq("id", highlightId)
    .maybeSingle();

  if (!row) {
    return errorResponse("Active highlight not found.", 404);
  }

  if (row.user_email && String(row.user_email).toLowerCase().trim() === cleanEmail) {
    return jsonResponse({
      success: true,
      isOwner: true,
      highlightId,
      impressionCount: Number(row.impression_count || 0),
      views: Number(row.impression_count || 0),
    });
  }

  if (!dedup.allowed) {
    return jsonResponse({
      success: true,
      duplicate: true,
      highlightId,
      impressionCount: Number(row.impression_count || 0),
      views: Number(row.impression_count || 0),
    });
  }

  const { error: rpcErr } = await supabase.rpc("increment_highlight_impressions_bulk", {
    p_highlight_id: highlightId,
    p_count: 1,
  });

  const nextCount = Number(row.impression_count || 0) + 1;
  if (rpcErr) {
    await Promise.allSettled([
      supabase.from("newsactive").update({ impression_count: nextCount }).eq("id", highlightId),
      supabase.from("news").update({ impression_count: nextCount }).eq("id", highlightId),
    ]);
  }

  return jsonResponse({
    success: true,
    highlightId,
    count: nextCount,
    impressionCount: nextCount,
    views: nextCount,
  });
}

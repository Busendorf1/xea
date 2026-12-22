import { isAdminEmail } from "./cors.ts";
import {
  computeHighlightTierDailyNgnEdge,
  convertUsdToNgnEdge,
  getCanonicalHighlightFloorRateNgnEdge,
  getLocalizedAdFloorRateEdge,
  getUserCurrencyEdge,
  resolveUserPricingCountryEdge,
} from "./adPricing.ts";

// deno-lint-ignore no-explicit-any
async function syncBiddedAdEdge(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  params: {
    adId: string;
    userEmail: string;
    adType?: string | null;
    industry?: unknown;
    costPerImpression?: unknown;
    bidPrice?: unknown;
    isBidded?: unknown;
    isAdminPost?: unknown;
  },
) {
  const rate = Number(params.bidPrice || params.costPerImpression || 0);
  if (params.isAdminPost || !params.isBidded || !Number.isFinite(rate) || rate <= 0 || !params.adId) {
    return;
  }
  const firstInd = Array.isArray(params.industry) ? params.industry[0] : params.industry;
  const industry = String(params.adType || firstInd || "business").trim().toLowerCase() || "business";
  try {
    await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", params.adId);
    await supabaseAdmin.from("bidded_ads").insert([
      {
        ad_id: params.adId,
        user_email: params.userEmail.toLowerCase().trim(),
        industry,
        bid_price: rate,
        is_active: true,
      },
    ]);
  } catch {
    // Non-blocking secondary index sync
  }
}

function stripDraftOnlyColumns(payload: Record<string, unknown>) {
  delete payload.status;
  delete payload.approved_at;
  delete payload.payment_status;
  delete payload.editing_id;
}

function getUpstashRestConfigEdge(): { url: string; token: string } | null {
  if (typeof Deno === "undefined") return null;
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ""), token };
}

async function runUpstashPipelineEdge(
  cfg: { url: string; token: string },
  commands: Array<Array<string | number>>,
  timeoutMs = 1500,
): Promise<Array<{ result?: unknown; error?: string }> | null> {
  if (commands.length === 0) return [];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${cfg.url}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify(commands),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function scanAndDeleteEdgePattern(
  cfg: { url: string; token: string },
  pattern: string,
  excludeKeys?: Set<string>,
): Promise<void> {
  const keysToDelete: string[] = [];
  let cursor = "0";
  const maxIterations = 20;
  const maxKeys = 500;

  for (let i = 0; i < maxIterations; i++) {
    const scanRes = await runUpstashPipelineEdge(cfg, [
      ["SCAN", cursor, "MATCH", pattern, "COUNT", 100],
    ]);
    const tuple = scanRes?.[0]?.result;
    if (!Array.isArray(tuple) || tuple.length < 2) break;
    cursor = String(tuple[0] ?? "0");
    const batch = Array.isArray(tuple[1]) ? tuple[1] : [];
    for (const rawKey of batch) {
      const k = String(rawKey || "");
      if (!k || excludeKeys?.has(k)) continue;
      keysToDelete.push(k);
      if (keysToDelete.length >= maxKeys) break;
    }
    if (cursor === "0" || keysToDelete.length >= maxKeys) break;
  }

  if (keysToDelete.length === 0) return;

  const delCommands: Array<Array<string | number>> = [];
  const chunkSize = 100;
  for (let i = 0; i < keysToDelete.length; i += chunkSize) {
    delCommands.push(["DEL", ...keysToDelete.slice(i, i + chunkSize)]);
  }
  await runUpstashPipelineEdge(cfg, delCommands);
}

async function invalidateActivatedAdCacheEdge(adId: string): Promise<void> {
  const cfg = getUpstashRestConfigEdge();
  if (!cfg) return;
  try {
    const directKeys = ["campaigns:shared_pool:v1", "bids:zset:global"];
    if (adId) {
      directKeys.push(`ad:detail:${adId}`, `ad:public:status:${adId}`);
    }
    await Promise.allSettled([
      runUpstashPipelineEdge(cfg, [["DEL", ...directKeys]]),
      scanAndDeleteEdgePattern(cfg, "pool:country:zset:*"),
    ]);
  } catch {
    // Best-effort cache invalidation must never block paid resource activation
  }
}

async function invalidateActivatedHighlightCacheEdge(): Promise<void> {
  const cfg = getUpstashRestConfigEdge();
  if (!cfg) return;
  try {
    await Promise.allSettled([
      runUpstashPipelineEdge(cfg, [
        ["DEL", "highlights:active_pool:v3"],
        ["INCR", "highlights:v3:ver"],
      ]),
      scanAndDeleteEdgePattern(cfg, "highlights:*", new Set(["highlights:v3:ver"])),
    ]);
  } catch {
    // Best-effort cache invalidation must never block paid resource activation
  }
}

export async function activatePaidResource(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  payTypeRaw: string,
  userEmail: string,
  amountPaid: number,
  metadata: Record<string, unknown> = {},
): Promise<{ success: boolean; error?: string; activatedId?: string; message?: string }> {
  const payType = payTypeRaw.toLowerCase().trim();
  const cleanEmail = userEmail.toLowerCase().trim();
  const isAdmin = isAdminEmail(cleanEmail);

  if (!payType || payType === "wallet_fund") {
    return { success: false, error: "Direct wallet funding is disabled." };
  }

  if (payType === "continue_campaign") {
    const adId = String(metadata.ad_id || metadata.adId || "").trim();
    if (!adId) return { success: false, error: "Missing ad_id." };
    const { data: compAd } = await supabaseAdmin
      .from("completed_ads")
      .select("*")
      .eq("id", adId)
      .eq("user_email", cleanEmail)
      .maybeSingle();
    if (!compAd) return { success: false, error: "Completed campaign not found." };

    const isAdAdmin = isAdmin || Boolean(compAd.is_admin_post);
    const {
      status: _st,
      payment_status: _ps,
      completed_at: _ca,
      ...restAd
    } = compAd;
    let preservedBookmarkCount = Math.max(0, Number(compAd.bookmark_count || 0));
    try {
      const { count: liveBmCount } = await supabaseAdmin
        .from("ad_bookmarks")
        .select("id", { count: "exact", head: true })
        .eq("ad_id", adId);
      if (typeof liveBmCount === "number") {
        preservedBookmarkCount = Math.max(preservedBookmarkCount, liveBmCount);
      }
    } catch {}
    let resolvedMutualTargets: string[] = Array.isArray(compAd.mutual_targets)
      ? compAd.mutual_targets.map((e: unknown) => String(e ?? "").toLowerCase().trim()).filter(Boolean)
      : [];
    if (compAd.display_mutual_button !== false) {
      try {
        const { data: ownerProf } = await supabaseAdmin
          .from("users")
          .select("mutuals")
          .eq("email", cleanEmail)
          .maybeSingle();
        const rawMutuals = Array.isArray(ownerProf?.mutuals) ? ownerProf.mutuals : [];
        const fresh = Array.from(
          new Set(
            rawMutuals
              .map((m: unknown) => String(m ?? "").toLowerCase().trim())
              .filter((m: string) => Boolean(m) && m !== cleanEmail)
          )
        ).slice(0, 50) as string[];
        if (fresh.length > 0) resolvedMutualTargets = fresh;
      } catch {}
    } else {
      resolvedMutualTargets = [];
    }
    const activePayload: Record<string, unknown> = {
      ...restAd,
      mutual_targets: resolvedMutualTargets,
      bookmark_count: preservedBookmarkCount,
      approved_at: compAd.approved_at || new Date().toISOString(),
      admin_statement: null,
      is_paused: false,
      is_rollover: false,
      broadening_stage: 0,
      rollover_started_at: null,
      rollover_notified_at: null,
      completed_at: null,
      created_at: new Date().toISOString(),
      impression_count: 0,
      mutual_impression_count: 0,
      clicks_phone: 0,
      clicks_whatsapp: 0,
      clicks_website: 0,
      clicks_email: 0,
      clicks_product_cta: 0,
      clicks_ios: 0,
      clicks_android: 0,
      clicks_watch_now: 0,
      clicks_read_more: 0,
      clicks_poll: 0,
      ...(isAdAdmin
        ? { is_admin_post: true, total_cost: 0, cost_per_impression: 0, bid_price: 0, is_bidded: false }
        : {}),
    };
    const { data: insAd, error: insErr } = await supabaseAdmin
      .from("addsactive")
      .upsert([activePayload])
      .select("id")
      .single();
    if (insErr) return { success: false, error: insErr.message };
    await supabaseAdmin.from("completed_ads").delete().eq("id", adId).eq("user_email", cleanEmail);
    await syncBiddedAdEdge(supabaseAdmin, {
      adId,
      userEmail: cleanEmail,
      adType: compAd.ad_type,
      industry: compAd.industry,
      costPerImpression: activePayload.cost_per_impression,
      bidPrice: activePayload.bid_price,
      isBidded: activePayload.is_bidded,
      isAdminPost: isAdAdmin,
    });
    const continuedAdId = String(insAd?.id || adId);
    await invalidateActivatedAdCacheEdge(continuedAdId);
    return { success: true, activatedId: continuedAdId, message: "Campaign continued & live!" };
  }

  if (payType === "publish_ad") {
    const adId = String(metadata.ad_id || metadata.adId || "").trim();
    if (!adId) return { success: false, error: "Missing ad_id." };

    const { data: draft } = await supabaseAdmin.from("adds").select("*").eq("id", adId).maybeSingle();
    if (!draft) return { success: false, error: "Campaign draft not found." };
    if (String(draft.user_email || "").toLowerCase().trim() !== cleanEmail) {
      return { success: false, error: "Campaign ownership verification failed." };
    }

    const isAdAdmin = isAdmin || Boolean(draft.is_admin_post);
    if (!isAdAdmin) {
      const stmt = String(draft.admin_statement || "").trim();
      if (!stmt.startsWith("APPROVED:")) {
        return { success: false, error: "Campaign must be approved by an administrator before publishing." };
      }
      const approvedMs = Date.parse(stmt.slice("APPROVED:".length).trim());
      if (Number.isFinite(approvedMs) && Date.now() - approvedMs > 72 * 60 * 60 * 1000) {
        return { success: false, error: "Campaign approval window (72 hours) has expired. Please resubmit." };
      }
    }
    const editingId = String(draft.editing_id || metadata.editingId || metadata.editing_id || "").trim();
    if (editingId) {
      const { data: activeRow } = await supabaseAdmin
        .from("addsactive")
        .select("id, user_email")
        .eq("id", editingId)
        .maybeSingle();
      if (!activeRow || String(activeRow.user_email || "").toLowerCase().trim() !== cleanEmail) {
        return { success: false, error: "Cannot edit another user's active campaign." };
      }

      const { error: updErr } = await supabaseAdmin
        .from("addsactive")
        .update({
          ad_type: draft.ad_type,
          ad_content: draft.ad_content,
          ad_media_type: draft.ad_media_type,
          ad_media: draft.ad_media,
          ad_action_buttons: draft.ad_action_buttons,
          action_phone: draft.action_phone,
          action_whatsapp: draft.action_whatsapp,
          action_website: draft.action_website,
          action_email: draft.action_email,
          product_cta_type: draft.product_cta_type,
          product_cta_link: draft.product_cta_link,
          poll_question: draft.poll_question ?? null,
          poll_options: draft.poll_options ?? [],
          poll_vote_counts: draft.poll_vote_counts ?? [],
          poll_total_votes: Number(draft.poll_total_votes || 0),
          post_style: draft.post_style ?? "standard",
          allow_bookmark: draft.allow_bookmark !== false,
          custom_brand_name: draft.custom_brand_name ?? null,
          custom_logo_url: draft.custom_logo_url ?? null,
          custom_sponsor_name: draft.custom_sponsor_name ?? null,
          custom_sponsor_handle: draft.custom_sponsor_handle ?? null,
          custom_sponsor_logo: draft.custom_sponsor_logo ?? null,
          gender: draft.gender,
          age_range: draft.age_range,
          country: draft.country,
          state: draft.state,
          province: draft.province,
          interest: draft.interest,
          industry: draft.industry,
          behavior: draft.behavior,
          lifestyle: draft.lifestyle,
          personality: draft.personality,
          employment_status: draft.employment_status,
          impressions: draft.impressions,
          total_cost: isAdAdmin ? 0 : draft.total_cost,
          cost_per_impression: isAdAdmin ? 0 : draft.cost_per_impression,
          bid_price: isAdAdmin ? 0 : (draft.bid_price || draft.cost_per_impression),
          is_bidded: !isAdAdmin && Boolean(draft.is_bidded),
          is_admin_post: isAdAdmin,
          user_frequency_cap: draft.user_frequency_cap ?? draft.frequency_cap ?? 1,
          admin_statement: draft.admin_statement,
        })
        .eq("id", editingId);
      if (updErr) return { success: false, error: updErr.message };
      await syncBiddedAdEdge(supabaseAdmin, {
        adId: editingId,
        userEmail: cleanEmail,
        adType: draft.ad_type,
        industry: draft.industry,
        costPerImpression: draft.cost_per_impression,
        bidPrice: draft.bid_price,
        isBidded: draft.is_bidded,
        isAdminPost: isAdAdmin,
      });
      await supabaseAdmin.from("adds").delete().eq("id", adId);
      await invalidateActivatedAdCacheEdge(editingId);
      return { success: true, activatedId: editingId, message: "Campaign updated and published." };
    }

    const activePayload: Record<string, unknown> = { ...draft };
    stripDraftOnlyColumns(activePayload);
    activePayload.impression_count = draft.impression_count || 0;
    activePayload.mutual_impression_count = draft.mutual_impression_count || 0;
    if (draft.display_mutual_button !== false) {
      const existingTargets = Array.isArray(draft.mutual_targets)
        ? draft.mutual_targets.map((e: unknown) => String(e ?? "").toLowerCase().trim()).filter(Boolean)
        : [];
      if (existingTargets.length === 0) {
        try {
          const { data: ownerProf } = await supabaseAdmin
            .from("users")
            .select("mutuals")
            .eq("email", cleanEmail)
            .maybeSingle();
          const rawMutuals = Array.isArray(ownerProf?.mutuals) ? ownerProf.mutuals : [];
          activePayload.mutual_targets = Array.from(
            new Set(
              rawMutuals
                .map((m: unknown) => String(m ?? "").toLowerCase().trim())
                .filter((m: string) => Boolean(m) && m !== cleanEmail)
            )
          ).slice(0, 50);
        } catch {}
      }
    } else {
      activePayload.mutual_targets = [];
    }
    if (isAdAdmin) {
      activePayload.is_admin_post = true;
      activePayload.cost_per_impression = 0;
      activePayload.total_cost = 0;
      activePayload.bid_price = 0;
      activePayload.is_bidded = false;
    }

    const { data: inserted, error: insErr } = await supabaseAdmin
      .from("addsactive")
      .insert([activePayload])
      .select("id")
      .single();
    if (insErr) return { success: false, error: insErr.message };

    const activatedAdId = String(inserted?.id || adId);
    await syncBiddedAdEdge(supabaseAdmin, {
      adId: activatedAdId,
      userEmail: cleanEmail,
      adType: draft.ad_type,
      industry: draft.industry,
      costPerImpression: draft.cost_per_impression,
      bidPrice: draft.bid_price,
      isBidded: draft.is_bidded,
      isAdminPost: isAdAdmin,
    });
    await supabaseAdmin.from("adds").delete().eq("id", adId);
    await invalidateActivatedAdCacheEdge(activatedAdId);
    return { success: true, activatedId: activatedAdId, message: "Campaign published live!" };
  }

  if (payType === "publish_highlight") {
    const hlId = String(metadata.highlight_id || metadata.highlightId || "").trim();
    if (!hlId) return { success: false, error: "Missing highlight_id." };

    const { data: draft } = await supabaseAdmin.from("news").select("*").eq("id", hlId).maybeSingle();
    if (!draft) return { success: false, error: "Highlight draft not found." };
    if (String(draft.user_email || "").toLowerCase().trim() !== cleanEmail) {
      return { success: false, error: "Highlight ownership verification failed." };
    }

    const isHlAdmin = isAdmin || Boolean(draft.is_admin_post);
    if (!isHlAdmin) {
      const stmt = String(draft.admin_statement || "").trim();
      if (!stmt.startsWith("APPROVED:")) {
        return { success: false, error: "Highlight must be approved by an administrator before publishing." };
      }
      const approvedMs = Date.parse(stmt.slice("APPROVED:".length).trim());
      if (Number.isFinite(approvedMs) && Date.now() - approvedMs > 72 * 60 * 60 * 1000) {
        return { success: false, error: "Highlight approval window (72 hours) has expired. Please resubmit." };
      }
    }
    const days = Math.max(1, Math.min(90, Math.floor(Number(draft.campaign_days || metadata.campaign_days || 1))));
    const parsedStartMs = draft.scheduled_start_at ? new Date(draft.scheduled_start_at).getTime() : NaN;
    const startMs = Number.isFinite(parsedStartMs) && parsedStartMs > Date.now() ? parsedStartMs : Date.now();
    const expiresAt = new Date(startMs + days * 86400 * 1000).toISOString();

    const editingId = String(draft.editing_id || metadata.editingId || metadata.editing_id || "").trim();
    if (editingId) {
      const { data: activeRow } = await supabaseAdmin
        .from("newsactive")
        .select("id, user_email")
        .eq("id", editingId)
        .maybeSingle();
      if (!activeRow || String(activeRow.user_email || "").toLowerCase().trim() !== cleanEmail) {
        return { success: false, error: "Cannot edit another user's active highlight." };
      }

      const { error: updErr } = await supabaseAdmin
        .from("newsactive")
        .update({
          title: draft.title,
          content: draft.content,
          image_url: draft.image_url ?? draft.media_url ?? null,
          interest: draft.interest ?? draft.category ?? "general",
          country: draft.country ?? null,
          state: draft.state ?? null,
          province: draft.province ?? null,
          custom_sponsor_name: draft.custom_sponsor_name ?? null,
          custom_sponsor_handle: draft.custom_sponsor_handle ?? null,
          custom_sponsor_logo: draft.custom_sponsor_logo ?? null,
          custom_brand_name: draft.custom_brand_name ?? null,
          custom_logo_url: draft.custom_logo_url ?? null,
          post_style: draft.post_style ?? "standard",
          is_ai_content: Boolean(draft.is_ai_content),
          highlight_type: String(draft.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status",
          daily_retarget_cap:
            String(draft.highlight_type || "").trim().toLowerCase() === "feed"
              ? Math.max(1, Math.min(3, Math.floor(Number(draft.daily_retarget_cap || 1))))
              : 1,
          broadening_stage: 0,
          campaign_days: days,
          total_cost: isHlAdmin ? 0 : draft.total_cost,
          bid_price: isHlAdmin ? 0 : draft.bid_price,
          is_bidded: !isHlAdmin && Boolean(draft.is_bidded),
          is_admin_post: isHlAdmin,
          expires_at: expiresAt,
          admin_statement: draft.admin_statement,
        })
        .eq("id", editingId);
      if (updErr) return { success: false, error: updErr.message };
      await supabaseAdmin.from("news").delete().eq("id", hlId);
      await invalidateActivatedHighlightCacheEdge();
      return { success: true, activatedId: editingId, message: "Highlight updated live!" };
    }

    const activePayload: Record<string, unknown> = { ...draft };
    stripDraftOnlyColumns(activePayload);
    activePayload.campaign_days = days;
    activePayload.expires_at = expiresAt;
    if (isHlAdmin) {
      activePayload.is_admin_post = true;
      activePayload.total_cost = 0;
      activePayload.bid_price = 0;
      activePayload.is_bidded = false;
    }

    const { data: inserted, error: insErr } = await supabaseAdmin
      .from("newsactive")
      .insert([activePayload])
      .select("id")
      .single();
    if (insErr) return { success: false, error: insErr.message };
    await supabaseAdmin.from("news").delete().eq("id", hlId);
    await invalidateActivatedHighlightCacheEdge();
    return { success: true, activatedId: String(inserted?.id || hlId), message: "Highlight published live!" };
  }

  if (payType === "boost_campaign") {
    const adId = String(metadata.ad_id || metadata.adId || "").trim();
    const addImps = Math.max(0, Number(
      metadata.additional_impressions ?? metadata.additionalImpressions ?? metadata.addImpressions ?? metadata.add_impressions ?? 0,
    ));
    const addDays = Math.max(0, Math.floor(Number(metadata.additional_days ?? metadata.addDays ?? metadata.additionalDays ?? 0)));
    const rawFreqCap = metadata.user_frequency_cap ?? metadata.userFrequencyCap;
    const normalizedFreqCap =
      rawFreqCap !== undefined && rawFreqCap !== null && rawFreqCap !== "" &&
      Number.isFinite(Number(rawFreqCap)) && Number(rawFreqCap) > 0
        ? Math.max(1, Math.min(5_000_000, Math.floor(Number(rawFreqCap))))
        : undefined;

    const { data: ad } = await supabaseAdmin.from("addsactive").select("*").eq("id", adId).maybeSingle();
    if (!ad) return { success: false, error: "Active campaign not found." };
    if (String(ad.user_email || "").toLowerCase().trim() !== cleanEmail && !isAdmin) {
      return { success: false, error: "Unauthorized campaign boost activation." };
    }

    const isAdAdminPost = isAdmin || Boolean(ad.is_admin_post);
    const adStmt = String(ad.admin_statement || "").trim();
    const adStmtUpper = adStmt.toUpperCase();
    const isPausedByAdmin = Boolean(
      adStmt &&
        !adStmt.startsWith("APPROVED:") &&
        !adStmt.toLowerCase().startsWith("status:") &&
        !adStmt.startsWith("REJECTED:")
    );
    if (
      !isAdAdminPost &&
      (ad.is_paused === true ||
        adStmtUpper.startsWith("REJECTED:") ||
        adStmtUpper.startsWith("BLOCKED:") ||
        isPausedByAdmin)
    ) {
      return { success: false, error: "Campaign cannot be boosted while paused or under moderation review." };
    }

    const userCountry = await resolveUserPricingCountryEdge(supabaseAdmin, cleanEmail);
    const isUsdUser = getUserCurrencyEdge(userCountry) === "USD";
    const adCategory = String(ad.ad_type || "individual").trim().toLowerCase();
    const floorLocal = getLocalizedAdFloorRateEdge(adCategory, userCountry);
    const adFloorRate = isUsdUser ? convertUsdToNgnEdge(floorLocal) : floorLocal;
    const eps = isUsdUser ? 0.0005 : 0.001;

    const currentCpi = Math.max(adFloorRate, Number(ad.bid_price || ad.cost_per_impression || adFloorRate));
    // Security: NEVER fall back to unvalidated raw metadata.cost_per_impression during activation.
    const rawValidatedCpi =
      metadata.newCostPerImpression !== undefined && metadata.newCostPerImpression !== null && metadata.newCostPerImpression !== ""
        ? Number(metadata.newCostPerImpression)
        : currentCpi;
    const newCpi = isAdAdminPost
      ? 0
      : Number.isFinite(rawValidatedCpi) && rawValidatedCpi >= currentCpi - eps
        ? rawValidatedCpi
        : currentCpi;

    // Defense-in-depth invariant: verify amountPaid actually covers addImps * newCpi + upgradeCost
    if (!isAdAdminPost) {
      const remaining = Math.max(0, Math.max(0, Number(ad.impressions || 0)) - Math.max(0, Number(ad.impression_count || 0)));
      const upgradeCost = newCpi > currentCpi ? (newCpi - currentCpi) * remaining : 0;
      const requiredPaid = Math.round((addImps * newCpi + upgradeCost) * 100) / 100;
      if (!Number.isFinite(amountPaid) || amountPaid + 1 < requiredPaid) {
        return { success: false, error: "Paid amount does not cover requested campaign boost CPI and impressions." };
      }
    }

    const nextImps = Number(ad.impressions || 0) + addImps;
    const nextTotal = isAdAdminPost ? 0 : Number(ad.total_cost || 0) + amountPaid;
    const isBidded = !isAdAdminPost && (Boolean(ad.is_bidded) || newCpi > adFloorRate + eps);

    const updatePayload: Record<string, unknown> = {
      impressions: nextImps,
      total_cost: nextTotal,
      cost_per_impression: newCpi,
      bid_price: isAdAdminPost ? 0 : Math.max(Number(ad.bid_price || 0), newCpi),
      is_bidded: isBidded,
      is_admin_post: isAdAdminPost,
      completed_at: null,
      is_paused: false,
      ...(addDays > 0 ? { campaign_days: Math.min(90, Number(ad.campaign_days || 1) + addDays) } : {}),
      ...(normalizedFreqCap !== undefined ? { user_frequency_cap: normalizedFreqCap } : {}),
      ...(metadata.gender ? { gender: metadata.gender } : {}),
      ...(metadata.country !== undefined ? { country: metadata.country } : {}),
      ...(metadata.state !== undefined ? { state: metadata.state } : {}),
      ...(metadata.province !== undefined ? { province: metadata.province } : {}),
      ...(metadata.industry ? { industry: Array.isArray(metadata.industry) ? metadata.industry : [metadata.industry] } : {}),
      ...(metadata.interest ? { interest: Array.isArray(metadata.interest) ? metadata.interest : [metadata.interest] } : {}),
    };

    const { error: updErr } = await supabaseAdmin.from("addsactive").update(updatePayload).eq("id", adId);
    if (updErr) return { success: false, error: updErr.message };
    await syncBiddedAdEdge(supabaseAdmin, {
      adId,
      userEmail: cleanEmail,
      adType: ad.ad_type,
      industry: ad.industry,
      costPerImpression: newCpi,
      bidPrice: Math.max(Number(ad.bid_price || 0), newCpi),
      isBidded,
      isAdminPost: isAdAdminPost,
    });
    await supabaseAdmin.from("adds").update(updatePayload).eq("id", adId);
    await invalidateActivatedAdCacheEdge(adId);
    return { success: true, activatedId: adId, message: "Campaign boosted successfully." };
  }

  if (payType === "boost_highlight") {
    const hlId = String(metadata.highlight_id || metadata.highlightId || metadata.ad_id || "").trim();
    const { data: hl } = await supabaseAdmin.from("newsactive").select("*").eq("id", hlId).maybeSingle();
    if (!hl) return { success: false, error: "Active highlight not found." };

    const hlOwner = String(hl.user_email || "").toLowerCase().trim();
    if (!isAdmin && hlOwner && hlOwner !== cleanEmail) {
      return { success: false, error: "Highlight ownership verification failed." };
    }
    const hlStmtRaw = String(hl.admin_statement || "").trim();
    const hlStmtUpper = hlStmtRaw.toUpperCase();
    const hlPausedByAdmin = Boolean(
      hlStmtRaw &&
        !hlStmtRaw.startsWith("APPROVED:") &&
        !hlStmtRaw.toLowerCase().startsWith("status:") &&
        !hlStmtRaw.startsWith("REJECTED:"),
    );
    if (hlStmtUpper.startsWith("REJECTED:") || hlStmtUpper.startsWith("BLOCKED:") || hlPausedByAdmin || hl.is_paused === true) {
      return { success: false, error: "Moderated, paused, or blocked highlights cannot be boosted." };
    }

    const isHlAdminPost = isAdmin || Boolean(hl.is_admin_post);
    const userCountry = await resolveUserPricingCountryEdge(supabaseAdmin, cleanEmail);
    const hlType = String(hl.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status";
    const curRetargetCap = hlType === "feed" ? Math.max(1, Math.min(3, Math.floor(Number(hl.daily_retarget_cap || 1)))) : 1;
    const nextRetargetCap = hlType === "feed"
      ? Math.max(1, Math.min(3, Math.floor(Number(metadata.daily_retarget_cap ?? metadata.dailyRetargetCap ?? curRetargetCap))))
      : 1;
    const floorNgn = computeHighlightTierDailyNgnEdge(userCountry, hlType, nextRetargetCap);
    const isUsdUser = getUserCurrencyEdge(userCountry) === "USD";
    const currentDays = Math.max(1, Math.min(90, Math.floor(Number(hl.campaign_days || 1))));
    const addDays = Math.max(0, Math.floor(Number(metadata.additional_days ?? metadata.addDays ?? metadata.additionalDays ?? 0)));
    const nextDays = Math.min(90, currentDays + addDays);

    const explicitCurrency = String(metadata.currency ?? "").trim().toUpperCase();
    const isExplicitUsdInput = explicitCurrency === "USD";
    const currentDaily = Number(hl.bid_price || 0) > 0 ? Number(hl.bid_price) : floorNgn;
    const canonicalCustomNgn = Number(metadata.custom_priority_bid_ngn ?? 0);
    const rawCustomPriority = Number(metadata.customPriorityBid ?? metadata.custom_priority_bid ?? 0);
    const customPriorityNgn =
      Number.isFinite(canonicalCustomNgn) && canonicalCustomNgn > 0
        ? canonicalCustomNgn
        : Number.isFinite(rawCustomPriority) && rawCustomPriority > 0
          ? isExplicitUsdInput
            ? convertUsdToNgnEdge(rawCustomPriority)
            : rawCustomPriority
          : 0;
    const rawNewBid = metadata.newBidPrice ?? metadata.new_bid_price ?? metadata.cost_per_impression;
    const baseDaily = Math.max(currentDaily, floorNgn);
    let newBid = isHlAdminPost
      ? 0
      : Math.round((baseDaily + customPriorityNgn / Math.max(1, nextDays)) * 100) / 100;
    if (!isHlAdminPost && customPriorityNgn <= 0 && rawNewBid !== undefined && rawNewBid !== null && Number.isFinite(Number(rawNewBid)) && Number(rawNewBid) > 0) {
      const parsedBid = Number(rawNewBid);
      const normalizedBid = isExplicitUsdInput ? convertUsdToNgnEdge(parsedBid) : parsedBid;
      newBid = Math.max(baseDaily, normalizedBid);
    }
    if (!isHlAdminPost) {
      const maxFundedDailyBid =
        Math.round(((Number(hl.total_cost || 0) + Math.max(0, amountPaid) + 1) / Math.max(1, nextDays)) * 100) / 100;
      if (Number.isFinite(maxFundedDailyBid) && maxFundedDailyBid > 0) {
        newBid = Math.min(newBid, Math.max(baseDaily, maxFundedDailyBid));
      }
    }

    const curExpiry = hl.expires_at
      ? new Date(hl.expires_at).getTime()
      : hl.scheduled_end_at
      ? new Date(hl.scheduled_end_at).getTime()
      : Date.now();
    const baseExpiry = Number.isFinite(curExpiry) ? Math.max(curExpiry, Date.now()) : Date.now();
    const nextExpiry = addDays > 0
      ? new Date(baseExpiry + addDays * 86400 * 1000).toISOString()
      : hl.expires_at || hl.scheduled_end_at || new Date(baseExpiry).toISOString();

    const isBidded = !isHlAdminPost && (Boolean(hl.is_bidded) || newBid > floorNgn + 0.01 || customPriorityNgn > 0);
    const hlBoostUpdate = {
      bid_price: newBid,
      is_bidded: isBidded,
      daily_retarget_cap: nextRetargetCap,
      total_cost: isHlAdminPost ? 0 : Number(hl.total_cost || 0) + amountPaid,
      is_boosted: true,
      boosted_amount: isHlAdminPost ? 0 : Number(hl.boosted_amount || 0) + amountPaid,
      boosted_at: new Date().toISOString(),
      campaign_days: nextDays,
      expires_at: nextExpiry,
      ...(addDays > 0 || hl.scheduled_end_at ? { scheduled_end_at: nextExpiry } : {}),
      ...(metadata.country !== undefined ? { country: metadata.country } : {}),
      ...(metadata.state !== undefined ? { state: metadata.state } : {}),
      ...(metadata.province !== undefined ? { province: metadata.province } : {}),
      ...(metadata.interest
        ? { interest: Array.isArray(metadata.interest) ? metadata.interest[0] : metadata.interest }
        : {}),
      is_admin_post: isHlAdminPost,
    };
    const { error: updErr } = await supabaseAdmin
      .from("newsactive")
      .update(hlBoostUpdate)
      .eq("id", hlId);
    if (updErr) return { success: false, error: updErr.message };
    await supabaseAdmin.from("news").update(hlBoostUpdate).eq("id", hlId);
    await invalidateActivatedHighlightCacheEdge();
    return { success: true, activatedId: hlId, message: "Highlight boosted successfully." };
  }

  return { success: false, error: `Unsupported payment type "${payType}".` };
}

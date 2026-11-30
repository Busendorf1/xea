import { isAdminEmail } from "./cors.ts";
import {
  applyProductSalesSubsidyEdge,
  convertUsdToNgnEdge,
  getCanonicalHighlightFloorRateNgnEdge,
  getLocalizedAdFloorRateEdge,
  getUserCurrencyEdge,
  isVerifiedSubscriberProductLinkEdge,
  resolveUserPricingCountryEdge,
} from "./adPricing.ts";

const BRAND_SUBSCRIPTION_FEE_NGN = 150000;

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
  const isAdmin = Boolean(metadata.is_admin_post || isAdminEmail(cleanEmail));

  if (!payType || payType === "wallet_fund") {
    return { success: false, error: "Direct wallet funding is disabled." };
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
      return { success: true, activatedId: editingId, message: "Campaign updated and published." };
    }

    const activePayload: Record<string, unknown> = { ...draft };
    stripDraftOnlyColumns(activePayload);
    activePayload.impression_count = draft.impression_count || 0;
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
    const days = Math.max(1, Math.min(90, Number(draft.campaign_days || metadata.campaign_days || 1)));
    const startAt = draft.scheduled_start_at ? new Date(draft.scheduled_start_at) : new Date();
    const expiresAt = draft.expires_at || draft.scheduled_end_at ||
      new Date(startAt.getTime() + days * 86400 * 1000).toISOString();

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
          is_ai_content: Boolean(draft.is_ai_content),
          campaign_days: days,
          bid_price: isHlAdmin ? 0 : draft.bid_price,
          is_bidded: !isHlAdmin && Boolean(draft.is_bidded),
          is_admin_post: isHlAdmin,
          expires_at: expiresAt,
          admin_statement: draft.admin_statement,
        })
        .eq("id", editingId);
      if (updErr) return { success: false, error: updErr.message };
      await supabaseAdmin.from("news").delete().eq("id", hlId);
      return { success: true, activatedId: editingId, message: "Highlight updated live!" };
    }

    const activePayload: Record<string, unknown> = { ...draft };
    stripDraftOnlyColumns(activePayload);
    activePayload.campaign_days = days;
    activePayload.expires_at = expiresAt;
    if (isHlAdmin) {
      activePayload.is_admin_post = true;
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

    const isAdAdminPost = isAdmin || Boolean(ad.is_admin_post);
    const userCountry = await resolveUserPricingCountryEdge(supabaseAdmin, cleanEmail);
    const isUsdUser = getUserCurrencyEdge(userCountry) === "USD";
    const adCategory = String(ad.ad_type || "individual").trim().toLowerCase();
    const baseFloorLocal = getLocalizedAdFloorRateEdge(adCategory, userCountry);
    const subsidyQualified = adCategory === "product_sales"
      ? await isVerifiedSubscriberProductLinkEdge(supabaseAdmin, ad.product_cta_link)
      : false;
    const floorLocal = subsidyQualified ? applyProductSalesSubsidyEdge(baseFloorLocal) : baseFloorLocal;
    const adFloorRate = isUsdUser ? convertUsdToNgnEdge(floorLocal) : floorLocal;
    const eps = isUsdUser ? 0.0005 : 0.001;

    const newCpi = isAdAdminPost
      ? 0
      : Number(metadata.newCostPerImpression || metadata.new_cpi || metadata.cost_per_impression || ad.cost_per_impression || adFloorRate);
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
    return { success: true, activatedId: adId, message: "Campaign boosted successfully." };
  }

  if (payType === "boost_highlight") {
    const hlId = String(metadata.highlight_id || metadata.highlightId || metadata.ad_id || "").trim();
    const { data: hl } = await supabaseAdmin.from("newsactive").select("*").eq("id", hlId).maybeSingle();
    if (!hl) return { success: false, error: "Active highlight not found." };

    const isHlAdminPost = isAdmin || Boolean(hl.is_admin_post);
    const userCountry = await resolveUserPricingCountryEdge(supabaseAdmin, cleanEmail);
    const floorNgn = getCanonicalHighlightFloorRateNgnEdge(userCountry);
    const isUsdUser = getUserCurrencyEdge(userCountry) === "USD";
    const currentDays = Math.max(1, Math.min(90, Math.floor(Number(hl.campaign_days || 1))));
    const addDays = Math.max(0, Math.floor(Number(metadata.additional_days ?? metadata.addDays ?? metadata.additionalDays ?? 0)));
    const nextDays = Math.min(90, currentDays + addDays);

    const currentDaily = Number(hl.bid_price || 0) > 0 ? Number(hl.bid_price) : floorNgn;
    const rawNewBid = metadata.newBidPrice ?? metadata.new_bid_price ?? metadata.cost_per_impression;
    let newBid = isHlAdminPost ? 0 : currentDaily;
    if (!isHlAdminPost && rawNewBid !== undefined && rawNewBid !== null && Number.isFinite(Number(rawNewBid)) && Number(rawNewBid) > 0) {
      const parsedBid = Number(rawNewBid);
      const normalizedBid = isUsdUser && parsedBid < 500 ? convertUsdToNgnEdge(parsedBid) : parsedBid;
      newBid = Math.max(currentDaily, normalizedBid);
    }

    const curExpiry = hl.expires_at ? new Date(hl.expires_at).getTime() : Date.now();
    const baseExpiry = Number.isFinite(curExpiry) ? Math.max(curExpiry, Date.now()) : Date.now();
    const nextExpiry = addDays > 0
      ? new Date(baseExpiry + addDays * 86400 * 1000).toISOString()
      : hl.expires_at;

    const isBidded = !isHlAdminPost && (Boolean(hl.is_bidded) || newBid > floorNgn + 0.01);
    const { error: updErr } = await supabaseAdmin
      .from("newsactive")
      .update({
        bid_price: newBid,
        is_bidded: isBidded,
        total_cost: isHlAdminPost ? 0 : Number(hl.total_cost || 0) + amountPaid,
        campaign_days: nextDays,
        expires_at: nextExpiry,
        is_admin_post: isHlAdminPost,
      })
      .eq("id", hlId);
    if (updErr) return { success: false, error: updErr.message };
    return { success: true, activatedId: hlId, message: "Highlight boosted successfully." };
  }

  if (payType === "business_subscription" || payType === "brand_subscription") {
    const subId = String(metadata.subscriber_id || metadata.brand_id || "").trim();
    if (!subId) return { success: false, error: "Missing subscriber_id." };
    const { data: subRow } = await supabaseAdmin
      .from("premium_subscribers")
      .select("id, user_email, status")
      .eq("id", subId)
      .maybeSingle();
    if (!subRow) return { success: false, error: "Business subscription record not found." };
    if (String(subRow.user_email || "").toLowerCase().trim() !== cleanEmail) {
      return { success: false, error: "Business subscription ownership verification failed." };
    }
    if (subRow.status !== "approved" && subRow.status !== "active") {
      return { success: false, error: "Business subscription has not been approved by moderation." };
    }
    if (!isAdmin && amountPaid < BRAND_SUBSCRIPTION_FEE_NGN - 1) {
      return { success: false, error: "Paid amount is below the required business subscription fee." };
    }
    const nextExpiry = new Date(Date.now() + 30 * 86400 * 1000).toISOString();
    await supabaseAdmin
      .from("premium_subscribers")
      .update({
        status: "active",
        payment_status: "paid",
        paid_at: new Date().toISOString(),
        expires_at: nextExpiry,
        paid_amount: amountPaid,
      })
      .eq("id", subId)
      .eq("user_email", cleanEmail);
    return { success: true, activatedId: subId, message: "Business subscription activated." };
  }

  return { success: false, error: `Unsupported payment type "${payType}".` };
}

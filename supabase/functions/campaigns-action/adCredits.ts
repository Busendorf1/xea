import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { computeAdCreditReachSummaryEdge } from "../_shared/adCredits.ts";
import {
  getOrLoadCachedUserAdCreditEdge,
  invalidateUserAdCreditEdge,
} from "../_shared/adCreditCache.ts";
import {
  isValidAdCategoryEdge,
  validateAdCtasForCategoryEdge,
  validatePollPayloadEdge,
} from "../_shared/adPricing.ts";
import { validateSafeUrl, validateTrustedMediaUrlEdge } from "../_shared/urlValidation.ts";

// deno-lint-ignore no-explicit-any
export async function handleGetAdCreditEdge(supabase: any, userEmail: string) {
  const emailLower = userEmail.toLowerCase().trim();
  try {
    const result = await getOrLoadCachedUserAdCreditEdge<
      { kind: "missing" } | { kind: "error" }
    >(emailLower, async () => {
      const { data, error } = await supabase.rpc("get_active_user_ad_credit_atomic", {
        p_user_email: emailLower,
      });
      if (error) {
        const msg = String(error.message || "").toLowerCase();
        if (error.code === "PGRST202" || msg.includes("does not exist") || msg.includes("could not find")) {
          return { cacheable: false, value: { kind: "missing" } };
        }
        return { cacheable: false, value: { kind: "error" } };
      }
      const credit = data?.credit || null;
      const reachSummary = credit
        ? computeAdCreditReachSummaryEdge({
            totalAttentions: Number(credit.total_attentions || 0),
            frequencyCap: Number(credit.frequency_cap || 1),
            campaignDays: Number(credit.campaign_days || 1),
          })
        : null;
      return { cacheable: true, payload: { credit, reachSummary } };
    });

    if (!result.fromCache && !result.cacheable) {
      if (result.value.kind === "missing") {
        return jsonResponse({ credit: null, reachSummary: null });
      }
      return errorResponse("Unable to load ad credit.", 500);
    }

    return jsonResponse(result.payload);
  } catch {
    return jsonResponse({ credit: null, reachSummary: null });
  }
}

function isSafeExternalOrMediaUrl(raw: unknown): boolean {
  const s = String(raw ?? "").trim();
  if (!s) return true;
  return validateSafeUrl(s, { allowRelativePath: false, maxLength: 2048 }).valid;
}

function normalizeAdMediaForStorage(raw: unknown): { ok: boolean; value: string | null } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "null") return { ok: true, value: null };
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return normalizeAdMediaForStorage(parsed);
        }
      } catch {
        return { ok: false, value: null };
      }
    }
    if (!validateTrustedMediaUrlEdge(trimmed).valid) return { ok: false, value: null };
    return { ok: true, value: trimmed };
  }
  if (Array.isArray(raw)) {
    const urls = raw
      .map((item) => String(item ?? "").trim())
      .filter((u) => u.length > 0 && u.toLowerCase() !== "null")
      .slice(0, 10);
    for (const u of urls) {
      if (!validateTrustedMediaUrlEdge(u).valid) return { ok: false, value: null };
    }
    if (urls.length === 0) return { ok: true, value: null };
    return { ok: true, value: urls.length === 1 ? urls[0] : JSON.stringify(urls) };
  }
  return { ok: false, value: null };
}

function normalizeMutualTargetsEdge(raw: unknown, ownerEmail: string): string[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
    ? raw.replace(/^\{|\}$/g, "").split(",")
    : [];
  const out: string[] = [];
  const seen = new Set<string>();
  const owner = ownerEmail.toLowerCase().trim();
  for (const item of list) {
    const clean = String(item ?? "").replace(/^["']+|["']+$/g, "").trim().toLowerCase();
    if (!clean || clean === owner || !clean.includes("@") || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 200) break;
  }
  return out;
}

export async function handleSubmitAdCreditAdEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userEmail: string,
  body: Record<string, unknown>,
) {
  const emailLower = userEmail.toLowerCase().trim();
  const creditId = String(body.creditId || body.credit_id || "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(creditId)) {
    return errorResponse("Valid ad credit ID is required.", 400);
  }
  const adData = (
    body.adData && typeof body.adData === "object" ? body.adData : body
  ) as Record<string, unknown>;

  const rawIsBidded = adData.isBidded ?? adData.is_bidded;
  const wantsBid =
    rawIsBidded === true ||
    String(rawIsBidded ?? "").trim().toLowerCase() === "true" ||
    Number(adData.bidPrice ?? adData.bid_price ?? 0) > 0;
  if (wantsBid) {
    return errorResponse("Ad credits cannot use bidding or ad funds.", 400, {
      code: "AD_CREDIT_NO_BID",
    });
  }
  const rawPayMethod = String(
    body.paymentMethod ?? body.payment_method ?? adData.paymentMethod ?? adData.payment_method ?? "",
  )
    .trim()
    .toLowerCase();
  const wantsPaidFund =
    Number(adData.totalCost ?? adData.total_cost ?? 0) > 0 ||
    Number(adData.costPerImpression ?? adData.cost_per_impression ?? 0) > 0 ||
    (rawPayMethod !== "" && !["ad_credit", "credit", "free"].includes(rawPayMethod));
  if (wantsPaidFund) {
    return errorResponse("Ad credits cannot be combined with ad funds or paid checkout.", 400, {
      code: "AD_CREDIT_NO_FUND",
    });
  }

  const adType = String(adData.adType || adData.ad_type || "").trim().toLowerCase();
  if (!adType || !isValidAdCategoryEdge(adType)) {
    return errorResponse("Select a valid ad category.", 400);
  }

  // Mirror Web account restriction check and server-derived mutual targets
  const { data: userProfile } = await supabase
    .from("users")
    .select("id, ad_account_status, ad_ban_until, mutuals")
    .eq("email", emailLower)
    .maybeSingle();
  if (userProfile) {
    const adStatus = String(userProfile.ad_account_status || "").toLowerCase().trim();
    const banUntilMs = userProfile.ad_ban_until
      ? new Date(String(userProfile.ad_ban_until)).getTime()
      : NaN;
    const restricted =
      adStatus === "perm_banned" ||
      adStatus === "admin_perm_banned" ||
      adStatus === "banned" ||
      adStatus === "suspended" ||
      adStatus === "temp_blocked" ||
      adStatus === "deactivated" ||
      (adStatus === "temp_banned" && (!Number.isFinite(banUntilMs) || banUntilMs > Date.now()));
    if (restricted) {
      return errorResponse("Your advertising access is currently restricted.", 403);
    }
  }

  const adContent = String(adData.adContent ?? adData.ad_content ?? "").trim().slice(0, 2000);
  const mediaRes = normalizeAdMediaForStorage(adData.adMedia ?? adData.ad_media);
  if (!mediaRes.ok) {
    return errorResponse("Invalid ad media URL.", 400);
  }
  const hlsUrlRaw = adData.hlsUrl ?? adData.hls_url ?? null;
  if (hlsUrlRaw) {
    const hlsCheck = validateTrustedMediaUrlEdge(hlsUrlRaw);
    if (!hlsCheck.valid) {
      return errorResponse(hlsCheck.error || "Invalid HLS stream URL.", 400);
    }
  }
  if (!adContent && !mediaRes.value && !hlsUrlRaw) {
    return errorResponse("Add text or media to your campaign before submitting.", 400);
  }

  const urlFields = [
    adData.actionWebsite ?? adData.action_website,
    adData.productCtaLink ?? adData.product_cta_link,
    adData.actionIos ?? adData.action_ios,
    adData.actionAndroid ?? adData.action_android,
    adData.actionWatchNow ?? adData.action_watch_now,
  ];
  for (const uf of urlFields) {
    if (uf && !isSafeExternalOrMediaUrl(uf)) {
      return errorResponse("Invalid CTA link URL.", 400);
    }
  }

  const ctaCheck = validateAdCtasForCategoryEdge({
    adType,
    actionPhone: adData.actionPhone ?? adData.action_phone,
    actionWhatsapp: adData.actionWhatsapp ?? adData.action_whatsapp,
    actionEmail: adData.actionEmail ?? adData.action_email,
    actionWebsite: adData.actionWebsite ?? adData.action_website,
    productCtaLink: adData.productCtaLink ?? adData.product_cta_link,
    productCtaType: adData.productCtaType ?? adData.product_cta_type,
    actionIos: adData.actionIos ?? adData.action_ios,
    actionAndroid: adData.actionAndroid ?? adData.action_android,
    actionWatchNow: adData.actionWatchNow ?? adData.action_watch_now,
    adActionButtons: adData.adActionButtons ?? adData.ad_action_buttons,
  });
  if (!ctaCheck.ok) {
    return errorResponse(ctaCheck.error, 400);
  }

  const pollValidation = validatePollPayloadEdge({
    adActionButtons: adData.adActionButtons ?? adData.ad_action_buttons,
    pollQuestion: adData.pollQuestion ?? adData.poll_question,
    pollOptions: adData.pollOptions ?? adData.poll_options,
  });
  if (!pollValidation.ok) {
    return errorResponse(pollValidation.error, 400);
  }
  const hasPoll = pollValidation.hasPoll;
  const pollQuestion = pollValidation.pollQuestion;
  const pollOptions = pollValidation.pollOptions;

  const displayMutual = Boolean(adData.displayMutualButton ?? adData.display_mutual_button);
  const mutualTargets = displayMutual
    ? normalizeMutualTargetsEdge(userProfile?.mutuals, emailLower)
    : [];

  const targetLocations = Array.isArray(adData.targetLocations) ? adData.targetLocations : [];
  const adRowPayload = {
    title: String(adData.title || "").trim().slice(0, 120),
    ad_content: adContent,
    ad_type: adType,
    ad_media: mediaRes.value,
    ad_media_type: adData.adMediaType ?? adData.ad_media_type ?? null,
    hls_url: hlsUrlRaw ? String(hlsUrlRaw).trim() : null,
    targeting_all: Boolean(adData.targetingAll ?? adData.targeting_all),
    country: adData.country ?? null,
    state: adData.state ?? null,
    province: targetLocations.length > 0 ? targetLocations.join("; ") : adData.province ?? null,
    gender: adData.gender ?? null,
    age_range: adData.ageRange ?? adData.age_range ?? null,
    employment_status: adData.employmentStatus ?? adData.employment_status ?? null,
    industry: adData.industry ?? null,
    interest: adData.interest ?? null,
    lifestyle: adData.lifestyle ?? null,
    behavior: adData.behavior ?? null,
    personality: adData.personality ?? null,
    display_mutual_button: displayMutual,
    mutual_targets: mutualTargets,
    allow_bookmark: (adData.allowBookmark ?? adData.allow_bookmark) !== false,
    product_name: adData.productName ?? adData.product_name ?? null,
    product_price: adData.productPrice ?? adData.product_price ?? null,
    product_cta_type: adData.productCtaType ?? adData.product_cta_type ?? null,
    product_cta_link: adData.productCtaLink ?? adData.product_cta_link ?? null,
    action_phone: adData.actionPhone ?? adData.action_phone ?? null,
    action_whatsapp: adData.actionWhatsapp ?? adData.action_whatsapp ?? null,
    action_email: adData.actionEmail ?? adData.action_email ?? null,
    action_website: adData.actionWebsite ?? adData.action_website ?? null,
    action_ios: adData.actionIos ?? adData.action_ios ?? null,
    action_android: adData.actionAndroid ?? adData.action_android ?? null,
    action_watch_now: adData.actionWatchNow ?? adData.action_watch_now ?? null,
    ad_action_buttons: adData.adActionButtons ?? adData.ad_action_buttons ?? null,
    poll_question: hasPoll ? pollQuestion : null,
    poll_options: hasPoll ? pollOptions : [],
    poll_vote_counts: hasPoll ? pollOptions.map(() => 0) : [],
    is_ai_content: Boolean(adData.isAiContent ?? adData.is_ai_content),
  };

  const adId = crypto.randomUUID();
  const idempotencyKey = String(
    body.idempotencyKey || `credit_ad:${creditId}:${adId}`,
  )
    .trim()
    .slice(0, 128);

  const { data, error } = await supabase.rpc("redeem_ad_credit_for_ad_atomic", {
    p_user_email: emailLower,
    p_credit_id: creditId,
    p_ad_id: adId,
    p_ad_row: adRowPayload,
    p_idempotency_key: idempotencyKey,
  });

  if (error || data?.success === false) {
    const code = String(data?.code || "");
    if (
      error ||
      code === "CREDIT_NOT_FOUND" ||
      code === "CREDIT_ALREADY_USED" ||
      code === "CREDIT_UNAVAILABLE" ||
      code === "CREDIT_RESET" ||
      code === "CREDIT_EXPIRED"
    ) {
      await invalidateUserAdCreditEdge(emailLower).catch(() => {});
    }
    const status =
      code === "CREDIT_NOT_FOUND"
        ? 404
        : code === "CREDIT_ALREADY_USED" || code === "CREDIT_UNAVAILABLE" || code === "CREDIT_RESET" || code === "CREDIT_EXPIRED"
        ? 409
        : 400;
    return errorResponse(
      String(data?.error || error?.message || "Failed to redeem ad credit."),
      status,
      { code },
    );
  }

  await invalidateUserAdCreditEdge(emailLower).catch(() => {});

  return jsonResponse({
    success: true,
    adId: data.adId,
    creditId: data.creditId,
    totalAttentions: data.totalAttentions,
    frequencyCap: data.frequencyCap,
    campaignDays: data.campaignDays,
    message:
      "Your free ad credit campaign has been submitted for review. Once approved, it will go live immediately to unmonetized users.",
  });
}

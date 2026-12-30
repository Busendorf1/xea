import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { computeAdCreditReachSummary } from "@/lib/ads/adCredits";
import {
  getOrLoadCachedUserAdCredit,
  invalidateCachedUserAdCredit,
} from "@/lib/ads/adCreditCache";
import { validateAdCtasForCategory, validatePollPayload } from "@/lib/ads/ctaRestrictions";
import {
  isPrivateOrIpLiteralHostname,
  validateTrustedMediaUrl,
  validateTrustedMediaUrlList,
} from "@/lib/security/mediaUrlValidation";
import { isValidAdCategory } from "@/lib/utils/currency";
import { invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import { normalizeMutualTargets } from "@/lib/ads/mutualTargets";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const BLOCKED_CTA_SCHEMES = ["javascript:", "data:", "vbscript:", "file:", "blob:"];

function isSafeHttpsCtaUrl(raw: unknown): boolean {
  if (raw === null || raw === undefined) return true;
  const s = String(raw).trim();
  if (!s) return true;
  if (s.length > 2048 || CONTROL_CHAR_RE.test(s) || s.includes("\\")) return false;
  const lower = s.toLowerCase();
  if (BLOCKED_CTA_SCHEMES.some((p) => lower.startsWith(p))) return false;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== "https:") return false;
    if (!parsed.hostname || isPrivateOrIpLiteralHostname(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function normalizeAndValidateAdMedia(raw: unknown): {
  valid: boolean;
  value: string | null;
  error?: string;
} {
  if (raw === null || raw === undefined) return { valid: true, value: null };
  if (Array.isArray(raw)) {
    const urls = raw
      .map((u) => String(u ?? "").trim())
      .filter((u) => u.length > 0 && u.toLowerCase() !== "null")
      .slice(0, 10);
    for (const u of urls) {
      const check = validateTrustedMediaUrl(u);
      if (!check.valid) return { valid: false, value: null, error: check.error };
    }
    if (urls.length === 0) return { valid: true, value: null };
    return { valid: true, value: urls.length === 1 ? urls[0] : JSON.stringify(urls) };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toLowerCase() === "null") return { valid: true, value: null };
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return normalizeAndValidateAdMedia(parsed);
        }
      } catch {
        return { valid: false, value: null, error: "Invalid ad media URL list." };
      }
    }
    const listCheck = validateTrustedMediaUrlList(trimmed);
    if (!listCheck.valid) return { valid: false, value: null, error: listCheck.error };
    return { valid: true, value: listCheck.sanitized };
  }
  return { valid: false, value: null, error: "Invalid ad media URL." };
}

export async function GET(req: NextRequest) {
  const rlIp = await checkRateLimit(req, {
    limit: 3000,
    windowSeconds: 60,
    identifierPrefix: "ad_credits_get_ip",
  });
  if (!rlIp.allowed && rlIp.response) return rlIp.response;

  const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
  if (!email) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
  }
  const emailLower = email.toLowerCase().trim();

  const rlUser = await checkRateLimit(req, {
    limit: 60,
    windowSeconds: 60,
    identifierPrefix: "ad_credits_get_user",
    identifier: emailLower,
  });
  if (!rlUser.allowed && rlUser.response) return rlUser.response;

  try {
    const result = await getOrLoadCachedUserAdCredit<
      { kind: "missing" } | { kind: "error" }
    >(emailLower, async () => {
      const { data, error } = await supabaseAdmin.rpc("get_active_user_ad_credit_atomic", {
        p_user_email: emailLower,
      });
      if (error) {
        // Fail gracefully when migration is not yet applied (do not cache DB errors)
        const msg = String(error.message || "").toLowerCase();
        if (error.code === "PGRST202" || msg.includes("does not exist") || msg.includes("could not find")) {
          return { cacheable: false, value: { kind: "missing" } };
        }
        return { cacheable: false, value: { kind: "error" } };
      }

      const credit = data?.credit || null;
      const reachSummary = credit
        ? computeAdCreditReachSummary({
            totalAttentions: Number(credit.total_attentions || 0),
            frequencyCap: Number(credit.frequency_cap || 1),
            campaignDays: Number(credit.campaign_days || 1),
          })
        : null;

      return { cacheable: true, payload: { credit, reachSummary } };
    });

    if (!result.fromCache && !result.cacheable) {
      if (result.value.kind === "missing") {
        return NextResponse.json({ credit: null, reachSummary: null }, { headers: NO_STORE_HEADERS });
      }
      return NextResponse.json({ error: "Unable to load ad credit." }, { status: 500, headers: NO_STORE_HEADERS });
    }

    return NextResponse.json(result.payload, { headers: NO_STORE_HEADERS });
  } catch {
    return NextResponse.json({ credit: null, reachSummary: null }, { headers: NO_STORE_HEADERS });
  }
}

export async function POST(req: NextRequest) {
  const rlIp = await checkRateLimit(req, {
    limit: 300,
    windowSeconds: 60,
    identifierPrefix: "ad_credits_post_ip",
  });
  if (!rlIp.allowed && rlIp.response) return rlIp.response;

  const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
  if (!email) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
  }
  const emailLower = email.toLowerCase().trim();

  const rlUser = await checkRateLimit(req, {
    limit: 15,
    windowSeconds: 60,
    identifierPrefix: "ad_credits_post_user",
    identifier: emailLower,
  });
  if (!rlUser.allowed && rlUser.response) return rlUser.response;

  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request body." }, { status: 400, headers: NO_STORE_HEADERS });
    }

    const creditId = String(body.creditId || body.credit_id || "").trim();
    if (!/^[0-9a-f-]{36}$/i.test(creditId)) {
      return NextResponse.json({ error: "Valid ad credit ID is required." }, { status: 400, headers: NO_STORE_HEADERS });
    }

    const adData = (body.adData && typeof body.adData === "object" ? body.adData : body) as Record<string, any>;
    const rawIsBidded = adData.isBidded ?? adData.is_bidded;
    const wantsBid =
      rawIsBidded === true ||
      String(rawIsBidded ?? "").trim().toLowerCase() === "true" ||
      Number(adData.bidPrice ?? adData.bid_price ?? 0) > 0;
    if (wantsBid) {
      return NextResponse.json(
        { error: "Ad credits cannot use bidding or ad funds.", code: "AD_CREDIT_NO_BID" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const rawPayMethod = String(
      body.paymentMethod ?? body.payment_method ?? adData.paymentMethod ?? adData.payment_method ?? ""
    )
      .trim()
      .toLowerCase();
    const wantsPaidFund =
      Number(adData.totalCost ?? adData.total_cost ?? 0) > 0 ||
      Number(adData.costPerImpression ?? adData.cost_per_impression ?? 0) > 0 ||
      (rawPayMethod !== "" && !["ad_credit", "credit", "free"].includes(rawPayMethod));
    if (wantsPaidFund) {
      return NextResponse.json(
        { error: "Ad credits cannot be combined with ad funds or paid checkout.", code: "AD_CREDIT_NO_FUND" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const adType = String(adData.adType || adData.ad_type || "").trim().toLowerCase();
    if (!adType || !isValidAdCategory(adType)) {
      return NextResponse.json({ error: "Select a valid ad category." }, { status: 400, headers: NO_STORE_HEADERS });
    }

    const { data: userProfile } = await supabaseAdmin
      .from("users")
      .select("id, ad_account_status, ad_ban_until, ad_ban_reason, mutuals")
      .eq("email", emailLower)
      .maybeSingle();

    if (userProfile) {
      const adStatus = String(userProfile.ad_account_status || "").toLowerCase().trim();
      const banUntilMs = userProfile.ad_ban_until ? new Date(userProfile.ad_ban_until).getTime() : NaN;
      const restricted =
        adStatus === "perm_banned" ||
        adStatus === "admin_perm_banned" ||
        adStatus === "banned" ||
        adStatus === "suspended" ||
        adStatus === "temp_blocked" ||
        adStatus === "deactivated" ||
        (adStatus === "temp_banned" && (!Number.isFinite(banUntilMs) || banUntilMs > Date.now()));
      if (restricted) {
        return NextResponse.json(
          { error: "Your advertising access is currently restricted." },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }
    }

    const mediaCheck = normalizeAndValidateAdMedia(adData.adMedia ?? adData.ad_media);
    if (!mediaCheck.valid) {
      return NextResponse.json(
        { error: mediaCheck.error || "Invalid ad media URL." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const hlsCheck = validateTrustedMediaUrl(adData.hlsUrl ?? adData.hls_url);
    if (!hlsCheck.valid) {
      return NextResponse.json(
        { error: hlsCheck.error || "Invalid HLS stream URL." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const ctaUrlFields = [
      adData.actionWebsite ?? adData.action_website,
      adData.productCtaLink ?? adData.product_cta_link,
      adData.actionIos ?? adData.action_ios,
      adData.actionAndroid ?? adData.action_android,
      adData.actionWatchNow ?? adData.action_watch_now,
    ];
    for (const uf of ctaUrlFields) {
      if (uf && !isSafeHttpsCtaUrl(uf)) {
        return NextResponse.json(
          { error: "Invalid CTA link URL." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
    }

    const ctaCheck = validateAdCtasForCategory({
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
      return NextResponse.json({ error: ctaCheck.error }, { status: 400, headers: NO_STORE_HEADERS });
    }

    const pollValidation = validatePollPayload({
      adActionButtons: adData.adActionButtons ?? adData.ad_action_buttons,
      pollQuestion: adData.pollQuestion ?? adData.poll_question,
      pollOptions: adData.pollOptions ?? adData.poll_options,
    });
    if (!pollValidation.ok) {
      return NextResponse.json({ error: pollValidation.error }, { status: 400, headers: NO_STORE_HEADERS });
    }

    const displayMutual = Boolean(adData.displayMutualButton ?? adData.display_mutual_button);
    const mutualTargets = displayMutual
      ? normalizeMutualTargets(userProfile?.mutuals || [], emailLower)
      : [];

    const adContentTrimmed = String(adData.adContent ?? adData.ad_content ?? "").trim().slice(0, 2000);
    const normalizedAdMedia: string | null = mediaCheck.value;
    if (!adContentTrimmed && !normalizedAdMedia && !(adData.hlsUrl ?? adData.hls_url)) {
      return NextResponse.json(
        { error: "Add text or media to your campaign before submitting." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const adRowPayload: Record<string, unknown> = {
      title: String(adData.title || "").trim().slice(0, 120),
      ad_content: adContentTrimmed,
      ad_type: adType,
      ad_media: normalizedAdMedia,
      ad_media_type: adData.adMediaType ?? adData.ad_media_type ?? null,
      hls_url: adData.hlsUrl ?? adData.hls_url ?? null,
      targeting_all: Boolean(adData.targetingAll ?? adData.targeting_all),
      country: adData.country ?? null,
      state: adData.state ?? null,
      province: Array.isArray(adData.targetLocations) && adData.targetLocations.length > 0
        ? adData.targetLocations.join("; ")
        : adData.province ?? null,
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
      poll_question: pollValidation.hasPoll ? pollValidation.pollQuestion : null,
      poll_options: pollValidation.hasPoll ? pollValidation.pollOptions : [],
      poll_vote_counts: pollValidation.hasPoll ? pollValidation.pollOptions.map(() => 0) : [],
      is_ai_content: Boolean(adData.isAiContent ?? adData.is_ai_content),
    };

    const adId = crypto.randomUUID();
    const idempotencyKey = String(
      req.headers.get("x-idempotency-key") || body.idempotencyKey || `credit_ad:${creditId}:${adId}`
    )
      .trim()
      .slice(0, 128);

    const { data, error } = await supabaseAdmin.rpc("redeem_ad_credit_for_ad_atomic", {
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
        await invalidateCachedUserAdCredit(emailLower).catch(() => {});
      }
      const status =
        code === "CREDIT_NOT_FOUND"
          ? 404
          : code === "CREDIT_ALREADY_USED" || code === "CREDIT_UNAVAILABLE" || code === "CREDIT_RESET" || code === "CREDIT_EXPIRED"
          ? 409
          : 400;
      return NextResponse.json(
        { error: data?.error || error?.message || "Failed to redeem ad credit.", code },
        { status, headers: NO_STORE_HEADERS }
      );
    }

    await Promise.allSettled([
      invalidateCachedUserCampaigns(emailLower),
      invalidateCachedUserAdCredit(emailLower),
    ]);

    return NextResponse.json(
      {
        success: true,
        adId: data.adId,
        creditId: data.creditId,
        totalAttentions: data.totalAttentions,
        frequencyCap: data.frequencyCap,
        campaignDays: data.campaignDays,
        message:
          "Your free ad credit campaign has been submitted for review. Once approved, it will go live immediately to unmonetized users.",
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: any) {
    console.error("Error redeeming ad credit:", err?.message || err);
    return NextResponse.json(
      { error: "Unexpected error redeeming ad credit." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

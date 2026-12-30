// app/api/payments/initialize/route.ts
import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { bridgeMobilePaymentCallbackUrl } from "../../../../lib/payment/paymentLookup";
import { sanitizeRedirectUrl } from "@/lib/security/redirectHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, * as redisMod from "@/lib/redis";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { validateAndComputeAdPricing } from "../../../../lib/ads/pricingEnforcement";
import { assessAdDeliveryCapacity } from "../../../../lib/ads/capacityEstimator";
import {
  convertUsdToNgn,
  getCanonicalHighlightFloorRateNgn,
  getUserCurrency,
} from "../../../../lib/utils/currency";
import { primeUserIdCache, resolveUserIdByEmail } from "@/lib/auth/userIdResolver";

const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._:-]+$/;
const RELEASE_OWNED_KEY_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

function safeIsRedisReady(): boolean {
  try {
    return typeof redisMod.isRedisReady === "function" ? Boolean(redisMod.isRedisReady()) : false;
  } catch {
    return false;
  }
}

function safeIsRedisQuotaExceeded(): boolean {
  try {
    return typeof (redisMod as any).isRedisQuotaExceeded === "function"
      ? Boolean((redisMod as any).isRedisQuotaExceeded())
      : false;
  } catch {
    return false;
  }
}

function extractInitTargetSignature(type: unknown, metadata: any, body?: any): string {
  const m = metadata && typeof metadata === "object" ? metadata : {};
  const t = String(type || "").toLowerCase().trim();
  const adId = String(m.adId ?? m.ad_id ?? m.adData?.id ?? "").trim();
  const hlId = String(m.highlightId ?? m.highlight_id ?? m.editingId ?? m.editing_id ?? "").trim();
  const imp = t === "ad" ? String(m.adData?.impressions ?? "") : "";
  const days =
    t === "ad"
      ? String(m.adData?.campaignDays ?? m.adData?.campaign_days ?? "")
      : t === "highlight"
        ? String(m.campaign_days ?? m.campaignDays ?? "")
        : "";
  const currency = String(m.currency ?? body?.currency ?? "").trim().toUpperCase();
  return `${adId}|${hlId}|${imp}|${days}|${currency}`;
}

function doesInitRowMatchRequest(
  existingPay: any,
  reqType: unknown,
  reqMeta: any,
  expectedAmount?: number
): boolean {
  const existingType = String(existingPay?.type || "").toLowerCase().trim();
  const normReqType = String(reqType || "").toLowerCase().trim();
  if (existingType !== normReqType) return false;
  if (
    expectedAmount !== undefined &&
    Math.abs(Number(existingPay?.amount || 0) - expectedAmount) > 0.01
  ) {
    return false;
  }
  const exMeta = (existingPay?.metadata || {}) as Record<string, any>;
  const rMeta = reqMeta && typeof reqMeta === "object" ? reqMeta : {};
  const exAdId = String(exMeta.adId ?? exMeta.ad_id ?? exMeta.adData?.id ?? "").trim();
  const reqAdId = String(rMeta.adId ?? rMeta.ad_id ?? rMeta.adData?.id ?? "").trim();
  if (exAdId !== reqAdId) return false;
  const exHlId = String(exMeta.highlightId ?? exMeta.highlight_id ?? exMeta.editingId ?? exMeta.editing_id ?? "").trim();
  const reqHlId = String(rMeta.highlightId ?? rMeta.highlight_id ?? rMeta.editingId ?? rMeta.editing_id ?? "").trim();
  if (exHlId !== reqHlId) return false;
  if (normReqType === "ad") {
    const exImp = exMeta.adData?.impressions;
    const reqImp = rMeta.adData?.impressions;
    if (exImp !== undefined && reqImp !== undefined && Number(exImp) !== Number(reqImp)) {
      return false;
    }
    const exDays = exMeta.adData?.campaignDays ?? exMeta.adData?.campaign_days;
    const reqDays = rMeta.adData?.campaignDays ?? rMeta.adData?.campaign_days;
    if (exDays !== undefined && reqDays !== undefined && Math.floor(Number(exDays)) !== Math.floor(Number(reqDays))) {
      return false;
    }
  } else if (normReqType === "highlight") {
    const exDays = exMeta.campaign_days ?? exMeta.campaignDays;
    const reqDays = rMeta.campaign_days ?? rMeta.campaignDays;
    if (exDays !== undefined && reqDays !== undefined && Math.floor(Number(exDays)) !== Math.floor(Number(reqDays))) {
      return false;
    }
  }
  return true;
}

function resolveInitReplayResponse(
  existingPay: any,
  canonicalInitRef: string,
  emailLower: string,
  reqType: unknown,
  reqMeta: any,
  expectedAmount?: number
): { response: NextResponse; keepIdem: boolean } {
  const existingOwner = String(existingPay?.user_email || "").toLowerCase().trim();
  if (existingOwner && existingOwner !== emailLower) {
    return {
      keepIdem: false,
      response: NextResponse.json(
        { error: "Idempotency key conflict.", code: "IDEMPOTENCY_CONFLICT" },
        { status: 409 }
      ),
    };
  }
  const existingStatus = String(existingPay?.status || "").toLowerCase().trim();
  const existingMeta = (existingPay?.metadata || {}) as Record<string, any>;
  const existingUrl = String(existingMeta.authorization_url || existingMeta.checkout_url || "").trim();
  if (existingStatus === "success" || existingStatus === "completed" || existingStatus === "activating") {
    return {
      keepIdem: true,
      response: NextResponse.json(
        { error: "This payment has already been completed or is activating.", reference: canonicalInitRef },
        { status: 409 }
      ),
    };
  }
  if (existingStatus === "pending") {
    if (!doesInitRowMatchRequest(existingPay, reqType, reqMeta, expectedAmount)) {
      return {
        keepIdem: false,
        response: NextResponse.json(
          { error: "Idempotency key reuse detected with different payment parameters." },
          { status: 409 }
        ),
      };
    }
    if (existingUrl) {
      return {
        keepIdem: true,
        response: NextResponse.json({
          success: true,
          reused: true,
          authorization_url: existingUrl,
          checkout_url: existingUrl,
          reference: canonicalInitRef,
          gatewayReference: String(existingPay.gateway_reference || existingMeta.gateway_reference || canonicalInitRef),
        }),
      };
    }
    return {
      keepIdem: true,
      response: NextResponse.json(
        { error: "Duplicate payment initialization is already in progress.", reference: canonicalInitRef },
        { status: 409 }
      ),
    };
  }
  return {
    keepIdem: false,
    response: NextResponse.json(
      { error: "Duplicate payment initialization detected.", reference: canonicalInitRef },
      { status: 409 }
    ),
  };
}

async function lookupExistingInitPayment(canonicalInitRef: string): Promise<any | null> {
  try {
    const primary = await supabaseAdmin
      .from("payments")
      .select("user_email, status, type, amount, gateway_reference, metadata")
      .eq("reference", canonicalInitRef)
      .maybeSingle();
    if (!primary.error) return primary.data || null;
    if (String(primary.error.message || "").includes("gateway_reference")) {
      const fb = await supabaseAdmin
        .from("payments")
        .select("user_email, status, type, amount, metadata")
        .eq("reference", canonicalInitRef)
        .maybeSingle();
      return fb.data || null;
    }
    return null;
  } catch {
    return null;
  }
}

export async function POST(req: NextRequest) {
  let idemRedisKey = "";
  let idemPayloadHash = "";
  let idemAcquired = false;
  let keepIdemKey = false;

  const releasePayInitIdempotencyIfOwned = async () => {
    if (!idemAcquired || !idemRedisKey) return;
    idemAcquired = false;
    if (!safeIsRedisReady()) return;
    try {
      if (typeof (redisConnection as any).eval === "function" && idemPayloadHash) {
        await (redisConnection as any).eval(RELEASE_OWNED_KEY_LUA, 1, idemRedisKey, idemPayloadHash);
      } else if (typeof (redisConnection as any).get === "function" && typeof (redisConnection as any).del === "function") {
        const cur = await redisConnection.get(idemRedisKey).catch(() => null);
        if (cur === idemPayloadHash) {
          await redisConnection.del(idemRedisKey);
        }
      }
    } catch {}
  };

  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailInitLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 20,
      windowSeconds: 60,
      identifier: emailInitLower,
      identifierPrefix: "payments_initialize",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const body = await req.json();
    const { type, amount, metadata, callbackUrl, channels } = body;

    // Optional x-idempotency-key payload-hash binding (enforced whenever supplied)
    const rawHeaderIdem = (req.headers.get("x-idempotency-key") || "").trim();
    const rawBodyIdem =
      body?.idempotencyKey !== undefined && body?.idempotencyKey !== null
        ? String(body.idempotencyKey).trim()
        : body?.idempotency_key !== undefined && body?.idempotency_key !== null
          ? String(body.idempotency_key).trim()
          : "";
    const rawIdemKey = rawHeaderIdem || rawBodyIdem;
    if (
      rawIdemKey &&
      (rawIdemKey.length < 8 || rawIdemKey.length > 128 || !IDEMPOTENCY_KEY_RE.test(rawIdemKey))
    ) {
      return NextResponse.json(
        { error: "Invalid 'x-idempotency-key'. Must be 8-128 characters using letters, numbers, '.', '_', ':', or '-'." },
        { status: 400 }
      );
    }
    const safeIdemKey = rawIdemKey;
    const canonicalInitRef = safeIdemKey
      ? `pay_${crypto.createHash("sha256").update(`${emailInitLower}:${safeIdemKey}`).digest("hex").slice(0, 24)}`
      : `pay_${Date.now()}_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;

    if (safeIdemKey && safeIsRedisReady() && !safeIsRedisQuotaExceeded()) {
      idemRedisKey = `idempotency:pay_init:${emailInitLower}:${safeIdemKey}`;
      idemPayloadHash = crypto
        .createHash("sha256")
        .update(`${emailInitLower}|${type}|${String(amount ?? "")}|${extractInitTargetSignature(type, metadata, body)}`)
        .digest("hex");
      const acquired = await redisConnection.set(idemRedisKey, idemPayloadHash, "EX", 3600, "NX").catch(() => "OUTAGE");
      if (acquired && acquired !== "OUTAGE") {
        idemAcquired = true;
      } else if (!acquired && safeIsRedisReady() && !safeIsRedisQuotaExceeded()) {
        const existingHash = await redisConnection.get(idemRedisKey).catch(() => null);
        if (existingHash && existingHash !== idemPayloadHash) {
          return NextResponse.json(
            { error: "Idempotency key reuse detected with different payment parameters." },
            { status: 409 }
          );
        }
        const existingPay = await lookupExistingInitPayment(canonicalInitRef);
        if (existingPay) {
          const replay = resolveInitReplayResponse(
            existingPay,
            canonicalInitRef,
            emailInitLower,
            type,
            metadata
          );
          return replay.response;
        }
        return NextResponse.json(
          { error: "Duplicate payment initialization detected." },
          { status: 409 }
        );
      }
    }

    // Closed-loop non-refundable payment policy:
    // Depositing money into wallet is strictly prohibited. Only direct payments for ads & highlights are allowed here.
    if (!["ad", "highlight", "publish_ad", "publish_highlight", "continue_campaign"].includes(type)) {
      return NextResponse.json(
        { error: "Depositing money to wallet is not allowed. Only non-refundable payments for ads and highlights are permitted." },
        { status: 400 }
      );
    }

    const { isAdminEmail } = await import("@/lib/authHelper");
    const isAdmin = isAdminEmail(email);
    if (isAdmin) {
      const safeCallback = sanitizeRedirectUrl(
        typeof callbackUrl === "string" && callbackUrl.trim() ? callbackUrl.trim() : "/logged-in"
      );
      const separator = safeCallback.includes("?") ? "&" : "?";
      const redirectUrl = `${safeCallback}${separator}admin_free=true`;
      const ref = `ADMIN_FREE_${Date.now()}`;
      return NextResponse.json({
        success: true,
        status: true,
        authorization_url: redirectUrl,
        reference: ref,
        data: {
          authorization_url: redirectUrl,
          reference: ref,
        },
      });
    }

    // Verify advertiser account status & 24h security hold before initializing external payment
    const emailLower = email.toLowerCase().trim();
    let userCountry: string | null = null;
    let resolvedUserId: string | null = null;
    if (!isAdmin) {
      const userRecRes = await supabaseAdmin
        .from("users")
        .select("id, ad_account_status, ad_ban_until, ad_ban_reason, country, security_hold_until")
        .eq("email", emailLower)
        .maybeSingle();
      let userRecord: any = userRecRes.data;
      const userRecErr = userRecRes.error;

      if (
        userRecErr &&
        (userRecErr.code === "42703" ||
          String(userRecErr.message || "").includes("security_hold_until"))
      ) {
        const fb = await supabaseAdmin
          .from("users")
          .select("id, ad_account_status, ad_ban_until, ad_ban_reason, country")
          .eq("email", emailLower)
          .maybeSingle();
        userRecord = fb.data;
      }
      if (userRecord?.id) {
        resolvedUserId = String(userRecord.id);
        primeUserIdCache(emailLower, resolvedUserId);
      }

      const dbHasHoldColumn = !userRecErr && Boolean(userRecord);
      const { resolveActiveSecurityHold } = await import("@/lib/security/securityHoldHelper");
      const holdStatus = await resolveActiveSecurityHold({
        emailLower,
        dbUser: userRecord,
        dbHasHoldColumn,
        redisConnection,
        actionLabel: "Payments",
      });
      if (holdStatus.active) {
        return NextResponse.json(
          {
            error: holdStatus.errorMessage,
            ...(holdStatus.holdUntilIso ? { securityHoldUntil: holdStatus.holdUntilIso } : {}),
          },
          { status: 403 }
        );
      }

      userCountry = userRecord?.country || null;

      if (userRecord) {
        const isRestricted =
          userRecord.ad_account_status === "perm_banned" ||
          userRecord.ad_account_status === "deactivated" ||
          (userRecord.ad_account_status === "temp_banned" &&
            userRecord.ad_ban_until &&
            new Date(userRecord.ad_ban_until) > new Date());

        if (isRestricted) {
          const reasonText = userRecord.ad_ban_reason ? ` (${userRecord.ad_ban_reason})` : "";
          const message =
            userRecord.ad_account_status === "temp_banned"
              ? `Your advertising access is temporarily paused${reasonText}. Please check back once the review period ends or reach out via Help Center.`
              : `Your advertising access is currently paused${reasonText}. Please contact our Help Center if you'd like to appeal or learn more.`;

          return NextResponse.json({ error: message, restricted: true }, { status: 403 });
        }
      }
    }

    // Determine and enforce amount server-side based on business rules (canonically in NGN)
    let verifiedAmount = 0;
    if (type === "highlight") {
      const rawDays = parseInt(metadata?.campaign_days || 1, 10);
      if (!Number.isFinite(rawDays) || rawDays < 1 || rawDays > 90) {
        return NextResponse.json({ error: "Highlight duration must be between 1 and 90 days." }, { status: 400 });
      }
      const days = Math.floor(rawDays);
      const isBidded = !!metadata?.is_bidded;
      const hlType = String(metadata?.highlight_type ?? metadata?.highlightType ?? "").trim().toLowerCase() === "feed" ? "feed" : "status";
      let floorRateNgn = getCanonicalHighlightFloorRateNgn(userCountry, hlType);
      if (hlType === "feed") {
        const cap = Math.max(1, Math.min(3, Math.floor(Number(metadata?.daily_retarget_cap ?? metadata?.dailyRetargetCap ?? 1))));
        for (let i = 1; i < cap; i++) floorRateNgn = Number((floorRateNgn * 2.75).toFixed(2));
      }
      const explicitCurrency = String(metadata?.currency ?? body?.currency ?? "")
        .trim()
        .toUpperCase();
      const isExplicitUsdInput = explicitCurrency === "USD";
      const rawBid = metadata?.bid_price ? parseFloat(String(metadata.bid_price)) : 0;
      if (!Number.isFinite(rawBid) || rawBid < 0) {
        return NextResponse.json({ error: "Invalid highlight bid price." }, { status: 400 });
      }
      const bidNgn = rawBid > 0 ? (isExplicitUsdInput ? convertUsdToNgn(rawBid) : rawBid) : floorRateNgn;
      const dailyRateNgn = isBidded ? Math.max(floorRateNgn, bidNgn) : floorRateNgn;
      verifiedAmount = Math.round(dailyRateNgn * days);
      if (metadata) {
        metadata.campaign_days = days;
        metadata.bid_price = dailyRateNgn;
      }

      // Verify ownership of caller-supplied editingId BEFORE checking/setting 24h edit rate limit
      const editingId = metadata?.editingId;
      if (editingId) {
        const [{ data: hlDraft }, { data: hlActive }] = await Promise.all([
          supabaseAdmin.from("news").select("id, user_email").eq("id", editingId).maybeSingle(),
          supabaseAdmin.from("newsactive").select("id, user_email").eq("id", editingId).maybeSingle(),
        ]);
        const ownerEmail = String((hlActive || hlDraft)?.user_email || "").toLowerCase().trim();
        if ((hlDraft || hlActive) && ownerEmail && ownerEmail !== email.toLowerCase().trim()) {
          return NextResponse.json(
            { error: "Forbidden: You do not own this highlight." },
            { status: 403 }
          );
        }
        if (hlDraft || hlActive) {
          const editLimitKey = `ratelimit:edit_highlight:${editingId}`;
          const isEditLimited = await redisConnection.get(editLimitKey).catch(() => null);
          if (isEditLimited) {
            return NextResponse.json({ error: "Limit reached, try again later." }, { status: 429 });
          }
          await redisConnection.set(editLimitKey, "1", "EX", 86400).catch(() => {});
        }
      }
    } else if (type === "ad") {
      const adData = metadata?.adData;
      if (!adData) {
        return NextResponse.json({ error: "Ad details missing from metadata" }, { status: 400 });
      }
      const clientAmount = parseFloat(amount);
      if (!Number.isFinite(clientAmount) || clientAmount <= 0) {
        return NextResponse.json({ error: "Invalid payment amount" }, { status: 400 });
      }

      const resolvedProductCtaLink =
        typeof adData.productCtaType === "string" && adData.productCtaType.trim().toLowerCase() === "none"
          ? null
          : adData.productCtaLink || null;

      const pricing = await validateAndComputeAdPricing(supabaseAdmin, {
        adType: adData.adType,
        impressions: adData.impressions,
        costPerImpression: adData.costPerImpression,
        isBidded: adData.isBidded,
        bidPrice: adData.bidPrice,
        clientTotalCost: clientAmount,
        productCtaLink: resolvedProductCtaLink,
        userCountry,
        isAdmin: false,
      });

      if (!pricing.ok) {
        return NextResponse.json({ error: pricing.error }, { status: pricing.status });
      }

      const rawDays = adData.campaignDays ?? adData.campaign_days ?? 1;
      const parsedCampaignDays = Number(rawDays);
      if (!Number.isFinite(parsedCampaignDays) || parsedCampaignDays < 1 || parsedCampaignDays > 90) {
        return NextResponse.json({ error: "Campaign duration must be between 1 and 90 days." }, { status: 400 });
      }
      const normalizedCampaignDays = Math.floor(parsedCampaignDays);

      const capacity = await assessAdDeliveryCapacity(supabaseAdmin, {
        requestedImpressions: pricing.impressionsCount,
        userFrequencyCap: adData.userFrequencyCap || 1,
        campaignDays: normalizedCampaignDays,
        targetingAll: Boolean(adData.targetingAll),
        country: adData.country || null,
        state: adData.state || null,
        province: adData.province || null,
        gender: adData.gender || null,
        ageRange: adData.ageRange || null,
        employmentStatus: adData.employmentStatus || null,
        industry: adData.industry || [],
        interest: adData.interest || [],
        lifestyle: adData.lifestyle || [],
        behavior: adData.behavior || [],
        personality: adData.personality || [],
        advertiserEmail: email.toLowerCase().trim(),
      });
      if (capacity.telemetryAvailable && !capacity.allowed) {
        return NextResponse.json(
          {
            error: capacity.message,
            capacityCapped: true,
            maxOrderableImpressions: capacity.maxOrderableImpressions,
          },
          { status: 400 }
        );
      }

      // Bill and store canonically in NGN (C-02)
      verifiedAmount = pricing.canonicalTotalCostNgn;
      adData.adType = pricing.adCategory;
      adData.impressions = pricing.impressionsCount;
      adData.costPerImpression = pricing.canonicalRateNgn;
      adData.bidPrice = pricing.isBidded ? pricing.canonicalRateNgn : null;
      adData.totalCost = verifiedAmount;

      // Verify ownership of caller-supplied adData.id BEFORE checking/setting 24h edit rate limit (prevents edit DoS / hijack)
      if (
        adData.isAdCreditCampaign === true ||
        adData.is_ad_credit_campaign === true ||
        adData.adCreditId ||
        adData.ad_credit_id
      ) {
        return NextResponse.json(
          {
            error: "Ad-credit campaigns cannot be boosted, bid on, or funded with ad funds.",
            code: "AD_CREDIT_NO_FUND",
          },
          { status: 403 }
        );
      }
      const adId = adData.id;
      if (adId) {
        const selectCols = "id, user_email, is_ad_credit_campaign, unmonetized_only";
        const [draftRes, activeRes] = await Promise.all([
          supabaseAdmin.from("adds").select(selectCols).eq("id", adId).maybeSingle(),
          supabaseAdmin.from("addsactive").select(selectCols).eq("id", adId).maybeSingle(),
        ]);
        let existingAd: any = draftRes.data;
        let existingActiveAd: any = activeRes.data;
        if (draftRes.error?.code === "42703" || /column .* does not exist/i.test(String(draftRes.error?.message || ""))) {
          existingAd = (await supabaseAdmin.from("adds").select("id, user_email").eq("id", adId).maybeSingle()).data;
        }
        if (activeRes.error?.code === "42703" || /column .* does not exist/i.test(String(activeRes.error?.message || ""))) {
          existingActiveAd = (await supabaseAdmin.from("addsactive").select("id, user_email").eq("id", adId).maybeSingle()).data;
        }
        const existingRow = existingActiveAd || existingAd;
        if (existingRow) {
          const ownerEmail = String(existingRow.user_email || "").toLowerCase().trim();
          if (ownerEmail && ownerEmail !== email.toLowerCase().trim()) {
            return NextResponse.json(
              { error: "Forbidden: You do not own this campaign." },
              { status: 403 }
            );
          }
          if (
            existingAd?.is_ad_credit_campaign === true ||
            existingAd?.unmonetized_only === true ||
            existingActiveAd?.is_ad_credit_campaign === true ||
            existingActiveAd?.unmonetized_only === true
          ) {
            return NextResponse.json(
              {
                error: "Ad-credit campaigns cannot be boosted, bid on, or funded with ad funds.",
                code: "AD_CREDIT_NO_FUND",
              },
              { status: 403 }
            );
          }
          const editLimitKey = `ratelimit:edit_ad:${adId}`;
          const isEditLimited = await redisConnection.get(editLimitKey).catch(() => null);
          if (isEditLimited) {
            return NextResponse.json({
              error: "Limit reached, try again later."
            }, { status: 429 });
          }
          await redisConnection.set(editLimitKey, "1", "EX", 86400).catch(() => {});
        }
      }
    } else if (type === "publish_ad") {
      const adId = metadata?.adId;
      if (!adId) {
        return NextResponse.json({ error: "Missing adId parameter" }, { status: 400 });
      }
      const { data: adRow, error: adErr } = await supabaseAdmin
        .from("adds")
        .select(
          "ad_type, impressions, cost_per_impression, total_cost, product_cta_link, product_cta_type, is_bidded, bid_price, is_admin_post, is_ad_credit_campaign, unmonetized_only, admin_statement, user_email, targeting_all, country, state, province, gender, age_range, employment_status, industry, interest, lifestyle, behavior, personality, campaign_days, user_frequency_cap"
        )
        .eq("id", adId)
        .eq("user_email", email.toLowerCase().trim())
        .maybeSingle();

      if (adErr || !adRow) {
        return NextResponse.json({ error: "Campaign not found in review queue" }, { status: 404 });
      }
      if (adRow.is_ad_credit_campaign === true || adRow.unmonetized_only === true) {
        return NextResponse.json(
          { error: "Ad-credit campaigns cannot be boosted, bid on, or funded with ad funds.", code: "AD_CREDIT_NO_FUND" },
          { status: 403 }
        );
      }

      if (!adRow.admin_statement || !adRow.admin_statement.startsWith("APPROVED:")) {
        return NextResponse.json({ error: "Campaign has not been approved for publishing." }, { status: 400 });
      }

      const approvedTs = adRow.admin_statement.replace("APPROVED:", "").trim();
      const approvedDate = new Date(approvedTs);
      if (!approvedTs || isNaN(approvedDate.getTime())) {
        return NextResponse.json({ error: "Approval timestamp is invalid." }, { status: 400 });
      }
      if (approvedDate.getTime() < Date.now() - 72 * 60 * 60 * 1000) {
        return NextResponse.json({ error: "This approved campaign has expired (exceeded 3 days)." }, { status: 400 });
      }

      const clientAmount = parseFloat(amount);
      if (!Number.isFinite(clientAmount)) {
        return NextResponse.json({ error: "Invalid payment amount." }, { status: 400 });
      }

      if (!adRow.is_admin_post) {
        const pricing = await validateAndComputeAdPricing(supabaseAdmin, {
          adType: adRow.ad_type,
          impressions: adRow.impressions,
          costPerImpression: adRow.cost_per_impression,
          isBidded: adRow.is_bidded,
          bidPrice: adRow.bid_price,
          clientTotalCost: clientAmount,
          productCtaLink: adRow.product_cta_link,
          userCountry,
          isAdmin: false,
          storedInCanonicalNgn: true,
        });
        if (!pricing.ok) {
          return NextResponse.json({ error: pricing.error }, { status: pricing.status });
        }
        const capacity = await assessAdDeliveryCapacity(supabaseAdmin, {
          requestedImpressions: pricing.impressionsCount,
          userFrequencyCap: adRow.user_frequency_cap ?? 1,
          campaignDays: adRow.campaign_days ?? 1,
          targetingAll: Boolean(adRow.targeting_all),
          country: adRow.country ?? null,
          state: adRow.state ?? null,
          province: adRow.province ?? null,
          gender: adRow.gender ?? null,
          ageRange: adRow.age_range ?? null,
          employmentStatus: adRow.employment_status ?? null,
          industry: adRow.industry ?? null,
          interest: adRow.interest ?? null,
          lifestyle: adRow.lifestyle ?? null,
          behavior: adRow.behavior ?? null,
          personality: adRow.personality ?? null,
          advertiserEmail: email.toLowerCase().trim(),
        });
        if (capacity.telemetryAvailable && !capacity.allowed) {
          return NextResponse.json(
            {
              error: capacity.message,
              capacityCapped: true,
              maxOrderableImpressions: capacity.maxOrderableImpressions,
            },
            { status: 400 }
          );
        }
        const storedCost = Number(adRow.total_cost || 0);
        if (storedCost <= 0 || Math.abs(storedCost - pricing.canonicalTotalCostNgn) > 1) {
          return NextResponse.json(
            { error: "Stored campaign cost does not match current category floor pricing." },
            { status: 400 }
          );
        }
        verifiedAmount = pricing.canonicalTotalCostNgn;
      } else {
        const costVal = Number(adRow.total_cost || 0);
        if (Math.abs(clientAmount - costVal) > 1) {
          return NextResponse.json({ error: "Cost validation mismatch." }, { status: 400 });
        }
        verifiedAmount = costVal;
      }
    } else if (type === "publish_highlight") {
      const highlightId = metadata?.highlightId;
      if (!highlightId) {
        return NextResponse.json({ error: "Missing highlightId parameter" }, { status: 400 });
      }
      const { data: hlRow, error: hlErr } = await supabaseAdmin
        .from("news")
        .select("campaign_days, bid_price, is_bidded, highlight_type, daily_retarget_cap, admin_statement, user_email")
        .eq("id", highlightId)
        .eq("user_email", email.toLowerCase().trim())
        .maybeSingle();

      if (hlErr || !hlRow) {
        return NextResponse.json({ error: "Highlight not found in review queue" }, { status: 404 });
      }

      if (!hlRow.admin_statement || !hlRow.admin_statement.startsWith("APPROVED:")) {
        return NextResponse.json({ error: "Highlight has not been approved for publishing." }, { status: 400 });
      }

      const approvedHlTs = hlRow.admin_statement.replace("APPROVED:", "").trim();
      const approvedHlDate = new Date(approvedHlTs);
      if (!approvedHlTs || isNaN(approvedHlDate.getTime())) {
        return NextResponse.json({ error: "Approval timestamp is invalid." }, { status: 400 });
      }
      if (approvedHlDate.getTime() < Date.now() - 72 * 60 * 60 * 1000) {
        return NextResponse.json({ error: "This approved highlight has expired (exceeded 3 days)." }, { status: 400 });
      }

      const days = Math.max(1, Math.min(90, Math.floor(Number(hlRow.campaign_days || 1))));
      const hlType = String(hlRow.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status";
      let floorRateNgn = getCanonicalHighlightFloorRateNgn(userCountry, hlType);
      if (hlType === "feed") {
        const cap = Math.max(1, Math.min(3, Math.floor(Number(hlRow.daily_retarget_cap || 1))));
        for (let i = 1; i < cap; i++) floorRateNgn = Number((floorRateNgn * 2.75).toFixed(2));
      }
      const isUsdUser = getUserCurrency(userCountry) === "USD";
      const storedRate = hlRow.is_bidded && hlRow.bid_price ? Number(hlRow.bid_price) : floorRateNgn;
      const rateNgn = Math.max(floorRateNgn, storedRate);
      const expectedHlCost = Math.round(days * rateNgn);
      const clientAmount = parseFloat(amount);
      const matchesDirect = Math.abs(clientAmount - expectedHlCost) <= 1;
      const matchesFromUsd = isUsdUser && Math.abs(convertUsdToNgn(clientAmount) - expectedHlCost) <= 750;
      if (!Number.isFinite(clientAmount) || (!matchesDirect && !matchesFromUsd)) {
        return NextResponse.json({ error: "Cost validation mismatch." }, { status: 400 });
      }
      verifiedAmount = expectedHlCost;
    } else if (type === "continue_campaign") {
      const adId = metadata?.adId || metadata?.ad_id;
      if (!adId) {
        return NextResponse.json({ error: "Missing adId parameter" }, { status: 400 });
      }
      const { data: compRow } = await supabaseAdmin
        .from("completed_ads")
        .select("*")
        .eq("id", adId)
        .eq("user_email", emailLower)
        .maybeSingle();

      if (!compRow) {
        return NextResponse.json({ error: "Completed campaign not found." }, { status: 404 });
      }
      if (compRow.is_ad_credit_campaign === true || compRow.unmonetized_only === true) {
        return NextResponse.json(
          { error: "Ad-credit campaigns cannot be continued with ad funds, boosted, or bid on.", code: "AD_CREDIT_NO_FUND" },
          { status: 403 }
        );
      }
      const stmtUpper = String(compRow.admin_statement || "").toUpperCase();
      if (stmtUpper.startsWith("REJECTED:") || stmtUpper.startsWith("BLOCKED:")) {
        return NextResponse.json({ error: "Campaign requires admin review before continuing." }, { status: 403 });
      }
      const clientAmount = parseFloat(amount);
      if (!Number.isFinite(clientAmount)) {
        return NextResponse.json({ error: "Invalid payment amount." }, { status: 400 });
      }
      if (!compRow.is_admin_post) {
        const pricing = await validateAndComputeAdPricing(supabaseAdmin, {
          adType: compRow.ad_type,
          impressions: compRow.impressions,
          costPerImpression: compRow.cost_per_impression,
          isBidded: compRow.is_bidded,
          bidPrice: compRow.bid_price,
          clientTotalCost: clientAmount,
          productCtaLink: compRow.product_cta_link,
          userCountry,
          isAdmin: false,
          storedInCanonicalNgn: true,
        });
        if (!pricing.ok) {
          return NextResponse.json({ error: pricing.error }, { status: pricing.status });
        }
        const contExtUsed = Math.max(0, Math.min(30, Math.floor(Number(compRow.extension_days_used || 0))));
        const contBaseDays = contExtUsed > 0
          ? Math.max(1, Math.min(90, Math.floor(Number(compRow.campaign_days || 1)) - contExtUsed))
          : Math.max(1, Math.min(90, Math.floor(Number(compRow.campaign_days || 1))));
        const capacity = await assessAdDeliveryCapacity(supabaseAdmin, {
          requestedImpressions: pricing.impressionsCount,
          userFrequencyCap: compRow.user_frequency_cap ?? 1,
          campaignDays: contBaseDays,
          targetingAll: Boolean(compRow.targeting_all),
          country: compRow.country ?? null,
          state: compRow.state ?? null,
          province: compRow.province ?? null,
          gender: compRow.gender ?? null,
          ageRange: compRow.age_range ?? null,
          employmentStatus: compRow.employment_status ?? null,
          industry: compRow.industry ?? null,
          interest: compRow.interest ?? null,
          lifestyle: compRow.lifestyle ?? null,
          behavior: compRow.behavior ?? null,
          personality: compRow.personality ?? null,
          advertiserEmail: emailLower,
        });
        if (capacity.telemetryAvailable && !capacity.allowed) {
          return NextResponse.json(
            {
              error: capacity.message,
              capacityCapped: true,
              maxOrderableImpressions: capacity.maxOrderableImpressions,
            },
            { status: 400 }
          );
        }
        verifiedAmount = pricing.canonicalTotalCostNgn;
      } else {
        verifiedAmount = Number(compRow.total_cost || 0);
      }
    }

    if (verifiedAmount <= 0) {
      return NextResponse.json(
        { error: "Campaign requires no payment or has a zero balance." },
        { status: 400 }
      );
    }

    const rawInitMeta = metadata && typeof metadata === "object" ? (metadata as Record<string, any>) : {};
    const { isAdminPost: _dropTopAdminPost, is_admin_post: _dropTopAdminPostSnake, ...cleanTopMeta } = rawInitMeta;
    const sanitizedAdData =
      cleanTopMeta.adData && typeof cleanTopMeta.adData === "object"
        ? (() => {
            const {
              isAdminPost: _dropAdAdminPost,
              is_admin_post: _dropAdAdminPostSnake,
              ...restAdData
            } = cleanTopMeta.adData as Record<string, any>;
            return restAdData;
          })()
        : cleanTopMeta.adData;
    const sanitizedMetadata = {
      ...cleanTopMeta,
      ...(cleanTopMeta.adData !== undefined ? { adData: sanitizedAdData } : {}),
    };

    const paymentMetadata = {
      ...sanitizedMetadata,
      type,
      user_email: emailLower,
      non_refundable: true,
      provider: PayoutProvider.getActiveGateway(),
    };

    const rawCallback =
      typeof callbackUrl === "string" && callbackUrl.trim()
        ? sanitizeRedirectUrl(callbackUrl.trim())
        : `${req.nextUrl.origin}/logged-in`;

    // Persist pending payment row BEFORE creating gateway session so no checkout session is orphaned
    if (!resolvedUserId) {
      resolvedUserId = await resolveUserIdByEmail(emailLower);
    }
    const preInitRef = canonicalInitRef;
    let retryingFailedRow = false;
    if (safeIdemKey) {
      const existingPay = await lookupExistingInitPayment(canonicalInitRef);
      if (existingPay) {
        const existingStatus = String(existingPay.status || "").toLowerCase().trim();
        if (existingStatus === "failed") {
          const existingOwner = String(existingPay.user_email || "").toLowerCase().trim();
          if (existingOwner && existingOwner !== emailLower) {
            return NextResponse.json(
              { error: "Idempotency key conflict.", code: "IDEMPOTENCY_CONFLICT" },
              { status: 409 }
            );
          }
          retryingFailedRow = true;
        } else {
          const replay = resolveInitReplayResponse(
            existingPay,
            canonicalInitRef,
            emailLower,
            type,
            paymentMetadata,
            verifiedAmount
          );
          keepIdemKey = replay.keepIdem;
          return replay.response;
        }
      }
    }

    let hasGatewayRefCol = true;
    let preInsertError: { code?: string; message?: string } | null = null;
    if (retryingFailedRow) {
      const updRes = await supabaseAdmin
        .from("payments")
        .update({
          gateway_reference: preInitRef,
          amount: verifiedAmount,
          status: "pending",
          type,
          description: `Payment for ${type.replace("_", " ")}`,
          metadata: paymentMetadata,
        })
        .eq("reference", preInitRef)
        .eq("user_email", emailLower)
        .eq("status", "failed")
        .select("reference")
        .maybeSingle();
      preInsertError = updRes.error;
      if (preInsertError && String(preInsertError.message || "").includes("gateway_reference")) {
        hasGatewayRefCol = false;
        const fbUpd = await supabaseAdmin
          .from("payments")
          .update({
            amount: verifiedAmount,
            status: "pending",
            type,
            description: `Payment for ${type.replace("_", " ")}`,
            metadata: paymentMetadata,
          })
          .eq("reference", preInitRef)
          .eq("user_email", emailLower)
          .eq("status", "failed")
          .select("reference")
          .maybeSingle();
        preInsertError = fbUpd.error;
        if (!preInsertError && !fbUpd.data) {
          const raced = await lookupExistingInitPayment(canonicalInitRef);
          if (raced) {
            const replay = resolveInitReplayResponse(
              raced,
              canonicalInitRef,
              emailLower,
              type,
              paymentMetadata,
              verifiedAmount
            );
            keepIdemKey = replay.keepIdem;
            return replay.response;
          }
          return NextResponse.json(
            { error: "Duplicate payment initialization is already in progress.", reference: canonicalInitRef },
            { status: 409 }
          );
        }
      } else if (!preInsertError && !updRes.data) {
        const raced = await lookupExistingInitPayment(canonicalInitRef);
        if (raced) {
          const replay = resolveInitReplayResponse(
            raced,
            canonicalInitRef,
            emailLower,
            type,
            paymentMetadata,
            verifiedAmount
          );
          keepIdemKey = replay.keepIdem;
          return replay.response;
        }
        return NextResponse.json(
          { error: "Duplicate payment initialization is already in progress.", reference: canonicalInitRef },
          { status: 409 }
        );
      }
    } else {
      const insRes = await supabaseAdmin.from("payments").insert({
        user_email: emailLower,
        ...(resolvedUserId ? { user_id: resolvedUserId } : {}),
        reference: preInitRef,
        gateway_reference: preInitRef,
        amount: verifiedAmount,
        status: "pending",
        type,
        description: `Payment for ${type.replace("_", " ")}`,
        metadata: paymentMetadata,
      });
      preInsertError = insRes.error;
      if (preInsertError && String(preInsertError.message || "").includes("gateway_reference")) {
        hasGatewayRefCol = false;
        const fbIns = await supabaseAdmin.from("payments").insert({
          user_email: emailLower,
          ...(resolvedUserId ? { user_id: resolvedUserId } : {}),
          reference: preInitRef,
          amount: verifiedAmount,
          status: "pending",
          type,
          description: `Payment for ${type.replace("_", " ")}`,
          metadata: paymentMetadata,
        });
        preInsertError = fbIns.error;
      }
    }

    if (preInsertError) {
      if (safeIdemKey && String(preInsertError.code || "") === "23505") {
        const raced = await lookupExistingInitPayment(canonicalInitRef);
        if (raced) {
          const replay = resolveInitReplayResponse(
            raced,
            canonicalInitRef,
            emailLower,
            type,
            paymentMetadata,
            verifiedAmount
          );
          keepIdemKey = replay.keepIdem;
          return replay.response;
        }
        keepIdemKey = true;
        return NextResponse.json(
          { error: "Duplicate payment initialization is already in progress.", reference: canonicalInitRef },
          { status: 409 }
        );
      }
      console.error("❌ Error pre-inserting payment record:", preInsertError);
      return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
    }

    const { appendPaymentRefToRedirectUrl } = await import("@/lib/payment/kora");
    const callbackWithRef = appendPaymentRefToRedirectUrl(rawCallback, canonicalInitRef, type);

    // Initialize with Kora gateway using canonical reference
    let paymentData: { authorization_url: string; reference: string; access_code?: string };
    try {
      paymentData = await PayoutProvider.initializePayment({
        email: emailLower,
        amountInNaira: verifiedAmount,
        callbackUrl: bridgeMobilePaymentCallbackUrl(callbackWithRef, req.nextUrl.origin),
        metadata: paymentMetadata,
        channels,
        narration:
          type === "publish_ad" || type === "continue_campaign"
            ? "Paayh Ad Payment"
            : type === "publish_highlight" || type === "highlight"
            ? "Paayh Highlight"
            : type === "boost_campaign" || type === "boost" || type === "boost_highlight"
            ? "Paayh Boost"
            : `Paayh ${type.replace(/_/g, " ")}`.slice(0, 25),
        reference: canonicalInitRef,
      });
    } catch (initErr) {
      await supabaseAdmin
        .from("payments")
        .update({ status: "failed" })
        .eq("reference", preInitRef);
      throw initErr;
    }

    // Bind gateway_reference cleanly (keep canonical reference stable when equal; record any gateway alias)
    const boundRef = paymentData.reference || canonicalInitRef;
    const boundMetadata = {
      ...paymentMetadata,
      kora_reference: boundRef,
      gateway_reference: boundRef,
      authorization_url: paymentData.authorization_url,
      checkout_url: paymentData.authorization_url,
    };
    const updatePayload = hasGatewayRefCol
      ? {
          gateway_reference: boundRef,
          metadata: boundMetadata,
        }
      : {
          metadata: boundMetadata,
        };
    const { error: bindErr } = await supabaseAdmin
      .from("payments")
      .update(updatePayload)
      .eq("reference", canonicalInitRef);

    // Gateway session is already live; keep Redis idempotency lock held to prevent double checkout creation
    keepIdemKey = true;

    if (bindErr) {
      console.error("❌ Error binding payment record reference:", bindErr);
      return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      authorization_url: paymentData.authorization_url,
      checkout_url: paymentData.authorization_url,
      reference: canonicalInitRef,
      gatewayReference: boundRef,
    });
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/payments/initialize:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  } finally {
    if (!keepIdemKey) {
      await releasePayInitIdempotencyIfOwned();
    }
  }
}

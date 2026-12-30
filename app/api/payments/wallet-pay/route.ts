import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import redisConnection from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "@/lib/redis/clusterKeys";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import {
  spendWalletBalanceAtomic,
  refundWalletDeductionAtomic,
} from "@/lib/services/payoutSettlementService";
import {
  verifyTransactionPin,
  resolveStoredWalletPinHash,
} from "@/lib/security/walletPinHelper";
import { validateAndComputeAdPricing } from "../../../../lib/ads/pricingEnforcement";
import {
  checkWalletAdCapacity,
  evaluateHighlightWalletCost,
  executeWalletActivation,
  isApprovalValidWithin72Hours,
} from "@/lib/payment/walletPayActivations";
import { primeUserIdCache, resolveUserIdByEmail } from "@/lib/auth/userIdResolver";

const RELEASE_OWNED_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

function extractWalletPayTargetSignature(type: unknown, metadata: any, body?: any): string {
  const m = metadata && typeof metadata === "object" ? metadata : {};
  const t = String(type || "").toLowerCase().trim();
  const adId = String(m.adId ?? m.ad_id ?? body?.adId ?? m.adData?.id ?? "").trim();
  const hlId = String(
    m.highlightId ?? m.highlight_id ?? body?.highlightId ?? m.editingId ?? m.editing_id ?? ""
  ).trim();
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

export async function POST(req: NextRequest) {
  let walletLockKey: string | null = null;
  let walletLockToken = "";
  let lockAcquired = false;
  let idempotencyKeyRedis: string | null = null;
  let idempotencyPayloadHash = "";
  let walletDeducted = false;
  let deductionCompleted = false;
  let emailLowerRef = "";
  let amountNumRef = 0;
  let referenceRef = "";
  let deductionType = "";

  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    emailLowerRef = emailLower;

    const rl = await checkRateLimit(req, {
      limit: 20,
      windowSeconds: 60,
      identifier: emailLower,
      identifierPrefix: "payments_wallet_pay",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }
    const body = await req.json();
    const { type, amount, metadata } = body;
    deductionType = String(type || "");

    // Closed-loop non-refundable policy: Only Ad & Highlight campaigns allowed (no wallet deposits)
    const validTypes = ["ad", "highlight", "publish_ad", "publish_highlight", "continue_campaign"];
    if (!validTypes.includes(type)) {
      return NextResponse.json(
        { error: "Invalid payment type. Only non-refundable payments for ads and highlights are allowed." },
        { status: 400 }
      );
    }

    const { isAdminEmail } = await import("@/lib/authHelper");
    const isAdmin = isAdminEmail(emailLower);
    let amountNum = Number(amount ?? 0);
    if (!Number.isFinite(amountNum)) amountNum = 0;
    amountNumRef = amountNum;

    if (!isAdmin && amountNum <= 0) {
      return NextResponse.json({ error: "Invalid payment amount" }, { status: 400 });
    }

    const isFreeAdminPublish = isAdmin && amountNum <= 0;

    // Fetch user PIN hash, country & 24h security hold; require 4-Digit Wallet PIN for non-free transactions
    const userPinRes = await supabaseAdmin
      .from("users")
      .select("id, wallet_pin_hash, passphrase, country, security_hold_until, wallet_pin_failed_attempts, wallet_pin_locked_until")
      .eq("email", emailLower)
      .maybeSingle();
    let userPinData = userPinRes.data;
    let userPinErr = userPinRes.error;
    let userHasLockCols = !userPinErr;

    if (
      userPinErr &&
      (userPinErr.code === "42703" ||
        String(userPinErr.message || "").includes("wallet_pin_") ||
        String(userPinErr.message || "").includes("security_hold_until"))
    ) {
      userHasLockCols = false;
      const errMsg = String(userPinErr.message || "").toLowerCase();
      const missingPinHash = errMsg.includes("wallet_pin_hash");
      const missingHold = errMsg.includes("security_hold_until");
      const fbCols = [
        "id",
        ...(missingPinHash ? [] : ["wallet_pin_hash"]),
        "passphrase",
        "country",
        ...(missingHold ? [] : ["security_hold_until"]),
      ].join(", ");
      const fb = await supabaseAdmin
        .from("users")
        .select(fbCols)
        .eq("email", emailLower)
        .maybeSingle();
      userPinData = fb.data as any;
      userPinErr = fb.error;
      if (userPinErr && userPinErr.code === "42703") {
        const fbMin = await supabaseAdmin
          .from("users")
          .select("id, passphrase, country")
          .eq("email", emailLower)
          .maybeSingle();
        userPinData = fbMin.data as any;
        userPinErr = fbMin.error;
      }
    }
    let resolvedUserId: string | null = (userPinData as any)?.id ? String((userPinData as any).id) : null;
    if (resolvedUserId) {
      primeUserIdCache(emailLower, resolvedUserId);
    }

    if (!isFreeAdminPublish) {
      const dbHasHoldColumn = Boolean(
        !userPinErr && userPinData && "security_hold_until" in userPinData
      );
      const { resolveActiveSecurityHold } = await import("@/lib/security/securityHoldHelper");
      const holdStatus = await resolveActiveSecurityHold({
        emailLower,
        dbUser: userPinData as any,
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

      const rawUnlockToken = body?.walletUnlockToken;
      if (
        rawUnlockToken !== undefined &&
        rawUnlockToken !== null &&
        (typeof rawUnlockToken !== "string" || rawUnlockToken.length > 256)
      ) {
        return NextResponse.json(
          { error: "Invalid wallet unlock token." },
          { status: 400 }
        );
      }

      const providedPin = [body?.pin, body?.walletPin, body?.transactionPin].find(
        (v) => v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "")
      );

      const storedPinHash = resolveStoredWalletPinHash(userPinData);
      const directPinHash =
        typeof userPinData?.wallet_pin_hash === "string"
          ? userPinData.wallet_pin_hash.trim()
          : "";
      const pinCheck = await verifyTransactionPin({
        email: emailLower,
        pin: typeof providedPin === "string" ? providedPin : undefined,
        walletUnlockToken: typeof rawUnlockToken === "string" ? rawUnlockToken : undefined,
        storedPinHash,
        usePassphraseFallback: Boolean(storedPinHash && !directPinHash),
        userId: resolvedUserId,
        dbLockState:
          userHasLockCols &&
          userPinData &&
          ("wallet_pin_failed_attempts" in userPinData || "wallet_pin_locked_until" in userPinData)
            ? {
                wallet_pin_failed_attempts: (userPinData as any).wallet_pin_failed_attempts,
                wallet_pin_locked_until: (userPinData as any).wallet_pin_locked_until,
              }
            : undefined,
      });

      if (!pinCheck.valid) {
        return NextResponse.json(
          {
            error: pinCheck.error,
            code: pinCheck.code,
            attemptsRemaining: pinCheck.attemptsRemaining,
            retryAfter: pinCheck.retryAfter,
          },
          { status: pinCheck.statusCode || 401 }
        );
      }
    }

    // 1. Acquire per-user wallet mutex (60s TTL, UUID owner token) BEFORE reading drafts
    walletLockKey = `lock:wallet:${emailLower}`;
    const redisMod = await import("@/lib/redis");
    const redisAvailable = typeof redisMod.isRedisReady === "function" ? redisMod.isRedisReady() : true;
    if (redisAvailable) {
      const ownerToken = crypto.randomUUID();
      const acquired = await redisConnection.set(walletLockKey, ownerToken, "EX", 60, "NX").catch(() => null);
      if (!acquired) {
        return NextResponse.json(
          { error: "Another wallet transaction is currently in progress. Please wait a moment." },
          { status: 429 }
        );
      }
      walletLockToken = ownerToken;
      lockAcquired = true;
    } else if (process.env.NODE_ENV === "production" && !process.env.VITEST && !isFreeAdminPublish) {
      return NextResponse.json(
        { error: "Wallet lock service temporarily unavailable. Please try again shortly." },
        { status: 503 }
      );
    }

    // 1b. Pre-validate payload, ownership, approval, expiry, cost & rate limits BEFORE deducting balance
    let prevalidatedAd: Record<string, any> | null = null;
    let prevalidatedHl: Record<string, any> | null = null;

    if (type === "ad") {
      const adData = metadata?.adData;
      if (!adData) {
        return NextResponse.json({ error: "Ad details missing from metadata" }, { status: 400 });
      }
      if (!isAdmin) {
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
          clientTotalCost: amountNum,
          productCtaLink: resolvedProductCtaLink,
          userCountry: userPinData?.country,
          isAdmin: false,
        });

        if (!pricing.ok) {
          return NextResponse.json({ error: pricing.error }, { status: pricing.status });
        }

        const rawDays = adData.campaignDays ?? adData.campaign_days ?? 1;
        const parsedCampaignDays = Number(rawDays);
        if (!Number.isFinite(parsedCampaignDays) || parsedCampaignDays < 1 || parsedCampaignDays > 90) {
          return NextResponse.json(
            { error: "Campaign duration must be between 1 and 90 days." },
            { status: 400 }
          );
        }
        const normalizedCampaignDays = Math.floor(parsedCampaignDays);

        const capBlock = await checkWalletAdCapacity(adData, pricing.impressionsCount, normalizedCampaignDays, emailLower);
        if (capBlock) return capBlock;

        // Store and bill canonically in NGN (C-02)
        adData.adType = pricing.adCategory;
        adData.impressions = pricing.impressionsCount;
        adData.costPerImpression = pricing.canonicalRateNgn;
        adData.bidPrice = pricing.isBidded ? pricing.canonicalRateNgn : null;
        adData.totalCost = pricing.canonicalTotalCostNgn;
        amountNum = pricing.canonicalTotalCostNgn;
        amountNumRef = amountNum;
      }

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

      if (adData.id) {
        const selectCols = "id, user_email, is_ad_credit_campaign, unmonetized_only";
        const [draftRes, activeRes] = await Promise.all([
          supabaseAdmin.from("adds").select(selectCols).eq("id", adData.id).maybeSingle(),
          supabaseAdmin.from("addsactive").select(selectCols).eq("id", adData.id).maybeSingle(),
        ]);
        let existingAd: any = draftRes.data;
        let existingActiveAd: any = activeRes.data;
        if (draftRes.error?.code === "42703" || /column .* does not exist/i.test(String(draftRes.error?.message || ""))) {
          existingAd = (await supabaseAdmin.from("adds").select("id, user_email").eq("id", adData.id).maybeSingle()).data;
        }
        if (activeRes.error?.code === "42703" || /column .* does not exist/i.test(String(activeRes.error?.message || ""))) {
          existingActiveAd = (await supabaseAdmin.from("addsactive").select("id, user_email").eq("id", adData.id).maybeSingle()).data;
        }
        const existingOwner = existingAd?.user_email || existingActiveAd?.user_email;
        if (existingOwner && String(existingOwner).toLowerCase().trim() !== emailLower) {
          return NextResponse.json({ error: "Forbidden: You do not own this campaign." }, { status: 403 });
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
        if (existingAd || existingActiveAd) {
          const editLimitKey = `ratelimit:edit_ad:${adData.id}`;
          const isEditLimited = await redisConnection.get(editLimitKey).catch(() => null);
          if (isEditLimited) {
            return NextResponse.json({ error: "Limit reached, try again later." }, { status: 429 });
          }
        }
      }
    } else if (type === "highlight") {
      if (!metadata?.title || !metadata?.content) {
        return NextResponse.json({ error: "Highlight title and content are required" }, { status: 400 });
      }
      const rawDays = parseInt(metadata?.campaign_days || 1, 10);
      if (!Number.isFinite(rawDays) || rawDays < 1 || rawDays > 90) {
        return NextResponse.json({ error: "Highlight duration must be between 1 and 90 days." }, { status: 400 });
      }
      const days = Math.floor(rawDays);
      const hlCostCheck = evaluateHighlightWalletCost({
        campaignDays: days,
        highlightType: metadata?.highlight_type ?? metadata?.highlightType,
        dailyRetargetCap: metadata?.daily_retarget_cap ?? metadata?.dailyRetargetCap,
        isBidded: !!metadata?.is_bidded,
        bidPrice: metadata?.bid_price,
        currency: metadata?.currency ?? body?.currency,
        amountNum,
        userCountry: userPinData?.country,
        isAdmin,
      });
      if (!hlCostCheck.ok) {
        return NextResponse.json({ error: hlCostCheck.error }, { status: 400 });
      }
      if (!isAdmin) {
        amountNum = hlCostCheck.expectedCost;
        amountNumRef = amountNum;
        metadata.campaign_days = days;
        metadata.bid_price = hlCostCheck.dailyRateNgn;
      }
      if (metadata?.editingId) {
        const [{ data: existingHl }, { data: existingActiveHl }] = await Promise.all([
          supabaseAdmin.from("news").select("id, user_email").eq("id", metadata.editingId).maybeSingle(),
          supabaseAdmin.from("newsactive").select("id, user_email").eq("id", metadata.editingId).maybeSingle(),
        ]);
        const targetHl = existingHl || existingActiveHl;
        if (!targetHl) {
          return NextResponse.json({ error: "Highlight not found for editing." }, { status: 404 });
        }
        if (String(targetHl.user_email || "").toLowerCase().trim() !== emailLower) {
          return NextResponse.json({ error: "Forbidden: You do not own this highlight." }, { status: 403 });
        }
        const editLimitKey = `ratelimit:edit_highlight:${metadata.editingId}`;
        const isEditLimited = await redisConnection.get(editLimitKey).catch(() => null);
        if (isEditLimited) {
          return NextResponse.json({ error: "Limit reached, try again later." }, { status: 429 });
        }
      }
    } else if (type === "publish_ad") {
      const adId = metadata?.adId || body.adId;
      if (!adId) {
        return NextResponse.json({ error: "Missing adId parameter" }, { status: 400 });
      }
      const { data: adCheck, error: adCheckErr } = await supabaseAdmin
        .from("adds")
        .select("*")
        .eq("id", adId)
        .eq("user_email", emailLower)
        .maybeSingle();

      if (adCheckErr || !adCheck) {
        return NextResponse.json({ error: "Campaign not found in review queue" }, { status: 404 });
      }
      if (adCheck.is_ad_credit_campaign === true || adCheck.unmonetized_only === true) {
        return NextResponse.json(
          { error: "Ad-credit campaigns cannot be boosted, bid on, or funded with ad funds.", code: "AD_CREDIT_NO_FUND" },
          { status: 403 }
        );
      }
      const approvalCheck = isApprovalValidWithin72Hours(adCheck.admin_statement);
      if (!approvalCheck.valid) {
        return NextResponse.json({ error: approvalCheck.reason }, { status: 400 });
      }
      const expectedAdCost = Number(adCheck.total_cost || 0);
      if (!isAdmin && !adCheck.is_admin_post) {
        const pricing = await validateAndComputeAdPricing(supabaseAdmin, {
          adType: adCheck.ad_type,
          impressions: adCheck.impressions,
          costPerImpression: adCheck.cost_per_impression,
          isBidded: adCheck.is_bidded,
          bidPrice: adCheck.bid_price,
          clientTotalCost: amountNum,
          productCtaLink: adCheck.product_cta_link,
          userCountry: userPinData?.country,
          isAdmin: false,
          storedInCanonicalNgn: true,
        });
        if (!pricing.ok) {
          return NextResponse.json({ error: pricing.error }, { status: pricing.status });
        }
        const capBlock = await checkWalletAdCapacity(adCheck, pricing.impressionsCount, adCheck.campaign_days ?? 1, emailLower);
        if (capBlock) return capBlock;
        if (expectedAdCost <= 0 || Math.abs(expectedAdCost - pricing.canonicalTotalCostNgn) > 1) {
          return NextResponse.json(
            { error: "Cost validation mismatch. Payment amount does not match campaign configuration." },
            { status: 400 }
          );
        }
        amountNum = pricing.canonicalTotalCostNgn;
        amountNumRef = amountNum;
      } else if (!isAdmin && (expectedAdCost <= 0 || Math.abs(amountNum - expectedAdCost) > 1)) {
        return NextResponse.json(
          { error: "Cost validation mismatch. Payment amount does not match campaign configuration." },
          { status: 400 }
        );
      }
      prevalidatedAd = adCheck;
    } else if (type === "publish_highlight") {
      const highlightId = metadata?.highlightId || body.highlightId;
      if (!highlightId) {
        return NextResponse.json({ error: "Missing highlightId parameter" }, { status: 400 });
      }
      const { data: hlCheck, error: hlCheckErr } = await supabaseAdmin
        .from("news")
        .select("*")
        .eq("id", highlightId)
        .eq("user_email", emailLower)
        .maybeSingle();

      if (hlCheckErr || !hlCheck) {
        return NextResponse.json({ error: "Highlight not found in review queue" }, { status: 404 });
      }
      const approvalCheck = isApprovalValidWithin72Hours(hlCheck.admin_statement);
      if (!approvalCheck.valid) {
        return NextResponse.json({ error: approvalCheck.reason }, { status: 400 });
      }
      const days = Math.max(1, Math.min(90, Math.floor(Number(hlCheck.campaign_days || 1))));
      const hlCostCheck = evaluateHighlightWalletCost({
        campaignDays: days,
        highlightType: hlCheck.highlight_type ?? metadata?.highlight_type ?? metadata?.highlightType,
        dailyRetargetCap: hlCheck.daily_retarget_cap ?? metadata?.daily_retarget_cap ?? metadata?.dailyRetargetCap,
        isBidded: Boolean(hlCheck.is_bidded),
        bidPrice: hlCheck.bid_price,
        currency: "NGN",
        amountNum,
        userCountry: userPinData?.country,
        isAdmin,
      });
      if (!hlCostCheck.ok) {
        return NextResponse.json({ error: hlCostCheck.error }, { status: 400 });
      }
      if (!isAdmin) {
        amountNum = hlCostCheck.expectedCost;
        amountNumRef = amountNum;
      }
      prevalidatedHl = hlCheck;
    } else if (type === "continue_campaign") {
      const adId = metadata?.adId || metadata?.ad_id || body.adId;
      if (!adId) {
        return NextResponse.json({ error: "Missing adId parameter" }, { status: 400 });
      }
      const { data: compCheck } = await supabaseAdmin
        .from("completed_ads")
        .select("*")
        .eq("id", adId)
        .eq("user_email", emailLower)
        .maybeSingle();

      if (!compCheck) {
        return NextResponse.json({ error: "Completed campaign not found." }, { status: 404 });
      }
      if (compCheck.is_ad_credit_campaign === true || compCheck.unmonetized_only === true) {
        return NextResponse.json(
          { error: "Ad-credit campaigns cannot be continued with ad funds, boosted, or bid on.", code: "AD_CREDIT_NO_FUND" },
          { status: 403 }
        );
      }
      const stmtUpper = String(compCheck.admin_statement || "").toUpperCase();
      if (stmtUpper.startsWith("REJECTED:") || stmtUpper.startsWith("BLOCKED:")) {
        return NextResponse.json({ error: "This campaign cannot be continued without moderation review." }, { status: 403 });
      }
      if (!isAdmin && !compCheck.is_admin_post) {
        const pricing = await validateAndComputeAdPricing(supabaseAdmin, {
          adType: compCheck.ad_type,
          impressions: compCheck.impressions,
          costPerImpression: compCheck.cost_per_impression,
          isBidded: compCheck.is_bidded,
          bidPrice: compCheck.bid_price,
          clientTotalCost: amountNum,
          productCtaLink: compCheck.product_cta_link,
          userCountry: userPinData?.country,
          isAdmin: false,
          storedInCanonicalNgn: true,
        });
        if (!pricing.ok) {
          return NextResponse.json({ error: pricing.error }, { status: pricing.status });
        }
        const contExtUsed = Math.max(0, Math.min(30, Math.floor(Number(compCheck.extension_days_used || 0))));
        const contBaseDays = contExtUsed > 0
          ? Math.max(1, Math.min(90, Math.floor(Number(compCheck.campaign_days || 1)) - contExtUsed))
          : Math.max(1, Math.min(90, Math.floor(Number(compCheck.campaign_days || 1))));
        const capBlock = await checkWalletAdCapacity(compCheck, pricing.impressionsCount, contBaseDays, emailLower);
        if (capBlock) return capBlock;
        amountNum = pricing.canonicalTotalCostNgn;
        amountNumRef = amountNum;
      }
      prevalidatedAd = compCheck;
    }

    // 2. Check advertiser account restrictions (per-user wallet mutex already acquired above)
    const { data: user, error: userError } = await supabaseAdmin
      .from("users")
      .select("balance, ad_account_status, ad_ban_until, ad_ban_reason")
      .eq("email", emailLower)
      .maybeSingle();

    if (userError || !user) {
      console.error("❌ Error fetching user balance for wallet payment:", userError);
      return NextResponse.json({ error: "User profile not found" }, { status: 404 });
    }

    if (!isAdmin) {
      const isRestricted =
        user.ad_account_status === "perm_banned" ||
        user.ad_account_status === "deactivated" ||
        (user.ad_account_status === "temp_banned" &&
          user.ad_ban_until &&
          new Date(user.ad_ban_until) > new Date());

      if (isRestricted) {
        const reasonText = user.ad_ban_reason ? ` (${user.ad_ban_reason})` : "";
        const message =
          user.ad_account_status === "temp_banned"
            ? `Your advertising access is temporarily paused${reasonText}. Please check back once the review period ends or reach out via Help Center.`
            : `Your advertising access is currently paused${reasonText}. Please contact our Help Center if you'd like to appeal or learn more.`;

        return NextResponse.json({ error: message, restricted: true }, { status: 403 });
      }
    }

    const rawHeaderIdem = (req.headers.get("x-idempotency-key") || "").trim();
    const rawBodyIdem =
      body?.idempotencyKey !== undefined && body?.idempotencyKey !== null
        ? String(body.idempotencyKey).trim()
        : body?.idempotency_key !== undefined && body?.idempotency_key !== null
          ? String(body.idempotency_key).trim()
          : "";
    const rawClientIdem = rawHeaderIdem || rawBodyIdem;
    if (
      rawClientIdem &&
      (rawClientIdem.length < 8 ||
        rawClientIdem.length > 128 ||
        !/^[a-zA-Z0-9._:-]+$/.test(rawClientIdem))
    ) {
      return NextResponse.json(
        {
          error:
            "Invalid 'x-idempotency-key'. Must be 8-128 characters using letters, numbers, '.', '_', ':', or '-'.",
        },
        { status: 400 }
      );
    }
    const safeClientIdem = rawClientIdem;
    if (safeClientIdem) {
      if (!redisAvailable) {
        return NextResponse.json(
          { error: "Idempotency verification service is temporarily unavailable. Please try again shortly." },
          { status: 503 }
        );
      }
      idempotencyKeyRedis = `idempotency:wallet_pay:${emailLower}:${safeClientIdem}`;
      idempotencyPayloadHash = crypto
        .createHash("sha256")
        .update(
          `${emailLower}|${type}|${Math.round(amountNum * 100)}|${extractWalletPayTargetSignature(type, metadata, body)}`
        )
        .digest("hex");
      const idemOk = await redisConnection
        .set(idempotencyKeyRedis, idempotencyPayloadHash, "EX", 86400, "NX")
        .catch(() => "OUTAGE");
      if (idemOk === "OUTAGE") {
        idempotencyKeyRedis = null;
        return NextResponse.json(
          { error: "Idempotency verification service is temporarily unavailable. Please try again shortly." },
          { status: 503 }
        );
      }
      if (!idemOk) {
        const existingHash = await redisConnection.get(idempotencyKeyRedis).catch(() => null);
        return NextResponse.json(
          {
            error:
              existingHash && existingHash !== idempotencyPayloadHash
                ? "Idempotency key reuse detected with different payment parameters."
                : "Duplicate payment request detected. This operation has already been submitted.",
          },
          { status: 409 }
        );
      }
    }
    const reference = safeClientIdem
      ? `wallet_${crypto
          .createHash("sha256")
          .update(`${emailLower}:${safeClientIdem}`)
          .digest("hex")
          .slice(0, 24)}`
      : `wallet_${crypto.randomUUID()}`;
    referenceRef = reference;

    let rollbackFailed = false;
    const rollbackWallet = async (reason: string) => {
      if (walletDeducted && !deductionCompleted && amountNum > 0) {
        const refundRes = await refundWalletDeductionAtomic(
          emailLower,
          amountNum,
          reason,
          reference
        ).catch((refundErr) => ({
          success: false,
          code: "RPC_ERROR",
          error: refundErr instanceof Error ? refundErr.message : String(refundErr),
          needsReconciliation: true,
        }));
        if (refundRes?.success) {
          walletDeducted = false;
          rollbackFailed = false;
          await supabaseAdmin.from("payments").update({ status: "reversed" }).eq("reference", reference);
        } else {
          rollbackFailed = true;
          console.error(
            JSON.stringify({
              level: "critical",
              event: "wallet_pay_refund_failed",
              reference,
              reason,
              code: refundRes?.code,
              error: refundRes?.error || "Refund RPC returned unsuccessful",
              needsReconciliation: Boolean(refundRes?.needsReconciliation ?? true),
              timestamp: new Date().toISOString(),
            })
          );
        }
        return;
      }
      if (rollbackFailed) {
        return;
      }
      await supabaseAdmin.from("payments").update({ status: "reversed" }).eq("reference", reference);
    };

    // 4. Deduct user balance atomically when amount > 0
    if (amountNum > 0) {
      const spendRes = await spendWalletBalanceAtomic(
        emailLower,
        amountNum,
        `wallet_pay_${type}`,
        reference
      );
      if (!spendRes.success) {
        const isConflict = spendRes.code === "IDEMPOTENCY_CONFLICT";
        const isForbidden =
          spendRes.code === "SECURITY_HOLD" || spendRes.code === "ACCOUNT_RESTRICTED";
        const isBusyOrUnavailable =
          Boolean(spendRes.rpcFailed) ||
          Boolean(spendRes.isAmbiguousTimeout) ||
          spendRes.code === "LOCK_TIMEOUT" ||
          spendRes.code === "RPC_UNAVAILABLE" ||
          spendRes.code === "RPC_ERROR";
        if (
          !isConflict &&
          !isBusyOrUnavailable &&
          idempotencyKeyRedis &&
          typeof (redisConnection as any).eval === "function"
        ) {
          await (redisConnection as any).eval(RELEASE_OWNED_LOCK_LUA, 1, idempotencyKeyRedis, idempotencyPayloadHash).catch(() => {});
        }
        return NextResponse.json(
          {
            error: spendRes.error || "Insufficient fund",
            ...(spendRes.code ? { code: spendRes.code } : {}),
          },
          { status: isConflict ? 409 : isForbidden ? 403 : isBusyOrUnavailable ? 503 : 400 }
        );
      }
      if (spendRes.alreadyProcessed) {
        // NEVER set walletDeducted = true and NEVER refund on an already-processed replay
        return NextResponse.json(
          {
            error: "Duplicate payment request detected. This payment has already been processed.",
            already_processed: true,
            reference,
          },
          { status: 409 }
        );
      }
      walletDeducted = true;
    }

    // 5. Create payment record (server-authoritative fields placed AFTER spread so client metadata cannot spoof them)
    const walletPaymentMetadata = {
      ...(metadata || {}),
      type,
      user_email: emailLower,
      non_refundable: true,
    };

    if (!resolvedUserId) {
      resolvedUserId = await resolveUserIdByEmail(emailLower);
    }
    const { error: insertPaymentError } = await supabaseAdmin.from("payments").insert({
      user_email: emailLower,
      ...(resolvedUserId ? { user_id: resolvedUserId } : {}),
      reference,
      amount: amountNum,
      status: "success",
      type,
      description: `payment for ${type} using Wallet Balance`,
      metadata: walletPaymentMetadata,
    });

    if (insertPaymentError) {
      console.error("❌ Error logging wallet payment record:", insertPaymentError);
      const isDuplicatePayment =
        String((insertPaymentError as { code?: unknown })?.code || "") === "23505";
      if (walletDeducted && amountNum > 0 && isDuplicatePayment) {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "wallet_pay_duplicate_payment_after_deduct",
            reference,
            amount: amountNum,
            timestamp: new Date().toISOString(),
          })
        );
        return NextResponse.json(
          {
            error: "Duplicate payment reference detected. This transaction has been flagged for reconciliation.",
            needsReconciliation: true,
            reference,
          },
          { status: 409 }
        );
      }
      let refundSucceeded = !walletDeducted || amountNum <= 0;
      if (walletDeducted && amountNum > 0) {
        const refundRes = await refundWalletDeductionAtomic(
          emailLower,
          amountNum,
          "wallet_pay_ledger_insert_failed",
          reference
        ).catch((refundErr) => {
          console.error("🚨 CRITICAL: Failed wallet refund after payment insert error:", reference, refundErr);
          return {
            success: false,
            error: refundErr instanceof Error ? refundErr.message : String(refundErr),
            needsReconciliation: true,
          };
        });
        refundSucceeded = Boolean(refundRes?.success);
        if (refundSucceeded) {
          walletDeducted = false;
        } else {
          console.error(
            JSON.stringify({
              level: "critical",
              event: "wallet_pay_insert_rollback_failed",
              reference,
              error: refundRes?.error || "Refund RPC returned unsuccessful",
              timestamp: new Date().toISOString(),
            })
          );
        }
      }
      if (
        refundSucceeded &&
        idempotencyKeyRedis &&
        typeof (redisConnection as any).eval === "function"
      ) {
        await (redisConnection as any).eval(RELEASE_OWNED_LOCK_LUA, 1, idempotencyKeyRedis, idempotencyPayloadHash).catch(() => {});
      }
      return NextResponse.json(
        {
          error: refundSucceeded
            ? "Failed to record wallet payment. Your balance has been restored."
            : "Failed to record wallet payment. Your refund is queued for immediate reconciliation; please check your statement or contact support.",
          ...(refundSucceeded ? {} : { needsReconciliation: true, reference }),
        },
        { status: 500 }
      );
    }

    // 6. Perform business logic (with automatic balance rollback if DB write fails)
    const activationResponse = await executeWalletActivation({
      type,
      email,
      emailLower,
      isAdmin,
      amountNum,
      reference,
      body,
      metadata: metadata || {},
      prevalidatedAd,
      prevalidatedHl,
      rollbackWallet,
      markDeductionCompleted: () => {
        deductionCompleted = true;
      },
    });
    if (activationResponse) {
      if (rollbackFailed) {
        return NextResponse.json(
          {
            error:
              "Payment activation failed and your automatic refund could not be confirmed. It has been flagged for immediate reconciliation; please check your statement or contact support.",
            needsReconciliation: true,
            reference,
          },
          { status: 500 }
        );
      }
      return activationResponse;
    }
    // Invalidate cached profile, statement cache, and user campaigns in Redis
    await invalidateCachedProfile(emailLower);
    const { invalidateCachedUserCampaigns } = await import("@/lib/utils/cache");
    await Promise.all([
      invalidateCachedUserCampaigns(emailLower).catch(() => {}),
      redisConnection.incr(`statement:ver:${emailLower}`).catch(() => {}),
      deleteRedisKeysClusterSafe(redisConnection, [
        `statement:payments:${emailLower}`,
        `statement:all:${emailLower}`,
      ]),
    ]);

    return NextResponse.json({
      success: true,
      reference,
    });
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/payments/wallet-pay:", err);
    if (walletDeducted && !deductionCompleted && emailLowerRef && amountNumRef > 0 && referenceRef) {
      const refundRes = await refundWalletDeductionAtomic(
        emailLowerRef,
        amountNumRef,
        `wallet_pay_${deductionType}_exception`,
        referenceRef
      ).catch(() => ({ success: false }));
      if (refundRes?.success) {
        try {
          await supabaseAdmin.from("payments").update({ status: "reversed" }).eq("reference", referenceRef);
        } catch {}
      } else {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "wallet_pay_exception_refund_failed",
            reference: referenceRef,
            timestamp: new Date().toISOString(),
          })
        );
        return NextResponse.json(
          {
            error:
              "An unexpected error occurred and your automatic refund could not be confirmed. It has been flagged for immediate reconciliation; please check your statement or contact support.",
            needsReconciliation: true,
            reference: referenceRef,
          },
          { status: 500 }
        );
      }
    }
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  } finally {
    if (lockAcquired && walletLockKey && walletLockToken) {
      if (typeof (redisConnection as any).eval === "function") {
        await (redisConnection as any)
          .eval(RELEASE_OWNED_LOCK_LUA, 1, walletLockKey, walletLockToken)
          .catch(() => {});
      } else if (typeof (redisConnection as any).get === "function") {
        const cur = await Promise.resolve(redisConnection.get(walletLockKey)).catch(() => null);
        if (cur === walletLockToken) {
          await Promise.resolve(redisConnection.del(walletLockKey)).catch(() => {});
        }
      }
    }
  }
}

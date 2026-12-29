import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { invalidateAllHighlights, invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import { primeUserIdCache, resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import { convertUsdToNgn, getCanonicalHighlightFloorRateNgn } from "@/lib/utils/currency";
import { evictHighlightMetaFromL1Cache } from "@/lib/utils/cache/evictionRegistry";
import { validateTrustedMediaUrl } from "@/lib/security/mediaUrlValidation";

const MAX_HIGHLIGHT_CUSTOM_PRIORITY_BID_NGN = 50_000_000;
const MAX_HIGHLIGHT_DAILY_RATE_NGN = 100_000_000;
const IDEMPOTENCY_TTL_SECONDS = 300;
const RELEASE_LOCK_LUA =
  'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end';

function toSafeIdempotencySuffix(rawKey: string): string {
  if (/^[A-Za-z0-9_.:-]{8,128}$/.test(rawKey)) return rawKey;
  return crypto.createHash("sha256").update(rawKey).digest("hex").slice(0, 32);
}

const BLOCKED_URL_SCHEMES = ["javascript:", "data:", "vbscript:", "file:", "blob:"];
function isPrivateHostnameWeb(hostname: string): boolean {
  const h = hostname.toLowerCase().trim().replace(/^\[+|\]+$/g, "").replace(/\.+$/, "");
  if (!h) return true;
  if (
    h === "localhost" || h.endsWith(".localhost") || h === "127.0.0.1" || h === "0.0.0.0" ||
    h === "::1" || h === "::" || h === "0:0:0:0:0:0:0:1" || h === "0:0:0:0:0:0:0:0" ||
    h.endsWith(".local") || h.endsWith(".internal")
  ) return true;
  if (h.includes(":") || h.startsWith("::ffff:") || /^f[cd][0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h)) return true;
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  const labels = h.split(".");
  if (labels.length > 0 && labels.every((lbl) => /^(?:0x[0-9a-f]+|\d+)$/i.test(lbl))) return true;
  return (
    /^127\./.test(h) || /^0\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(h) || /^169\.254\./.test(h) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)
  );
}
function validateSafeUrlWeb(rawUrl: unknown, allowRelativePath: boolean): { valid: boolean; sanitized: string | null; error?: string } {
  if (rawUrl === null || rawUrl === undefined) return { valid: true, sanitized: null };
  const str = String(rawUrl).trim();
  if (!str) return { valid: true, sanitized: null };
  if (str.length > 2048) return { valid: false, sanitized: null, error: "URL exceeds maximum length." };
  const lower = str.toLowerCase();
  if (BLOCKED_URL_SCHEMES.some((s) => lower.startsWith(s))) {
    return { valid: false, sanitized: null, error: "Unsafe URL scheme is not allowed." };
  }
  if (str.includes("\\") || str.startsWith("/\\") || str.startsWith("\\/")) {
    return { valid: false, sanitized: null, error: "Unsafe URL format is not allowed." };
  }
  if (allowRelativePath && str.startsWith("/") && !str.startsWith("//")) {
    return { valid: true, sanitized: str };
  }
  try {
    const parsed = new URL(str);
    if (parsed.protocol !== "https:") return { valid: false, sanitized: null, error: "Only secure HTTPS URLs are permitted." };
    if (parsed.username || parsed.password) return { valid: false, sanitized: null, error: "Embedded URL credentials are not permitted." };
    if (!parsed.hostname || isPrivateHostnameWeb(parsed.hostname)) {
      return { valid: false, sanitized: null, error: "Private or local network URLs are not permitted." };
    }
    return { valid: true, sanitized: parsed.toString() };
  } catch {
    return { valid: false, sanitized: null, error: "Invalid URL format." };
  }
}
function isMissingColumnErrorWeb(err: { code?: unknown; message?: unknown } | null | undefined): boolean {
  if (!err) return false;
  return err.code === "42703" || /column .* does not exist/i.test(String(err.message || ""));
}

function computeHighlightTierDailyNgn(
  advertiserCountry: string | null | undefined,
  highlightType: "status" | "feed",
  dailyRetargetCap: number
): number {
  const baseNgn = getCanonicalHighlightFloorRateNgn(advertiserCountry || null, highlightType);
  if (highlightType !== "feed") return baseNgn;
  const clamped = Math.max(1, Math.min(3, Math.floor(Number(dailyRetargetCap || 1))));
  let fee = baseNgn;
  for (let i = 1; i < clamped; i++) {
    fee = Number((fee * 2.75).toFixed(2));
  }
  return fee;
}

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  let idemLockKey = "";
  let idemResultKey = "";
  let idemLockToken = "";
  let idemLockAcquired = false;
  let idemCommitted = false;
  let redisModRef: typeof import("@/lib/redis") | null = null;

  const releaseIdemLock = async () => {
    if (!idemLockAcquired || idemCommitted || !idemLockKey || !idemLockToken) return;
    try {
      const mod = redisModRef ?? (await import("@/lib/redis"));
      if (mod.isRedisReady() && typeof (mod.default as any).eval === "function") {
        await (mod.default as any).eval(RELEASE_LOCK_LUA, 1, idemLockKey, idemLockToken).catch(() => {});
      }
    } catch {}
  };

  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized. Please log in." }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();

    // Per-user rate limit (CGNAT-safe) to prevent retry storms / spam floods at 500M+ scale
    const rateLimit = await checkRateLimit(req, {
      limit: 15,
      windowSeconds: 60,
      identifierPrefix: "highlight_submit",
      identifier: emailLower,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const body = await req.json();
    const highlightData = body?.highlightData || body;
    const rawIdemKey = String(
      req.headers.get("x-idempotency-key") ||
        body?.idempotencyKey ||
        body?.idempotency_key ||
        highlightData?.idempotencyKey ||
        highlightData?.idempotency_key ||
        ""
    ).trim();

    if (rawIdemKey.length >= 8) {
      redisModRef = await import("@/lib/redis").catch(() => null);
      if (redisModRef && redisModRef.isRedisReady()) {
        const suffix = toSafeIdempotencySuffix(rawIdemKey);
        idemLockKey = `idempotency:highlight_submit:${emailLower}:${suffix}`;
        idemResultKey = `idempotency:highlight_submit:result:${emailLower}:${suffix}`;
        idemLockToken = crypto.randomUUID();
        const acquired = await redisModRef.default
          .set(idemLockKey, idemLockToken, "EX", IDEMPOTENCY_TTL_SECONDS, "NX")
          .catch(() => "OUTAGE");
        if (acquired === "OK") {
          idemLockAcquired = true;
        } else if (!acquired && redisModRef.isRedisReady()) {
          const cachedRaw = await redisModRef.default.get(idemResultKey).catch(() => null);
          if (cachedRaw) {
            try {
              const cachedPayload = JSON.parse(cachedRaw);
              if (cachedPayload && typeof cachedPayload === "object") {
                return NextResponse.json(
                  { ...cachedPayload, success: true, replayed: true },
                  { status: 200 }
                );
              }
            } catch {}
          }
          return NextResponse.json(
            { error: "Duplicate highlight submission detected. Please wait a moment." },
            { status: 409 }
          );
        }
      }
    }

    // Check advertiser account status
    const { data: userProfile } = await supabaseAdmin
      .from("users")
      .select("id, country, ad_account_status, ad_ban_until, ad_ban_reason")
      .eq("email", emailLower)
      .maybeSingle();
    if (userProfile?.id) {
      primeUserIdCache(emailLower, String(userProfile.id));
    }

    if (userProfile) {
      const isRestricted =
        userProfile.ad_account_status === "perm_banned" ||
        userProfile.ad_account_status === "deactivated" ||
        (userProfile.ad_account_status === "temp_banned" &&
          userProfile.ad_ban_until &&
          new Date(userProfile.ad_ban_until) > new Date());

      if (isRestricted) {
        const reasonText = userProfile.ad_ban_reason ? ` (${userProfile.ad_ban_reason})` : "";
        return NextResponse.json(
          {
            error: `Your advertising access is currently restricted${reasonText}. Please contact our Help Center.`,
          },
          { status: 403 }
        );
      }
    }

    const editingId =
      body?.editingId || body?.editing_id || highlightData?.editingId || highlightData?.editing_id || null;

    if (!highlightData || typeof highlightData !== "object") {
      return NextResponse.json({ error: "Missing highlight data." }, { status: 400 });
    }

    const rawHlTargetLocations = Array.isArray(
      highlightData.targetLocations ?? highlightData.target_locations
    )
      ? (highlightData.targetLocations ?? highlightData.target_locations)
          .map((loc: unknown) => String(loc ?? "").trim())
          .filter(Boolean)
      : [];
    const resolvedInterest = String(
      highlightData.interest ?? highlightData.category ?? ""
    ).trim() || "General";
    const resolvedCountry =
      typeof highlightData.country === "string" && highlightData.country.trim()
        ? highlightData.country.trim()
        : null;
    const resolvedState =
      typeof highlightData.state === "string" && highlightData.state.trim()
        ? highlightData.state.trim()
        : null;
    const rawHlProvince =
      typeof highlightData.province === "string" && highlightData.province.trim()
        ? highlightData.province.trim()
        : typeof highlightData.location === "string" && highlightData.location.trim()
          ? highlightData.location.trim()
          : "";
    const resolvedProvince =
      rawHlProvince || (rawHlTargetLocations.length > 0 ? rawHlTargetLocations.join("; ") : null);

    // Enforce 2-Campaign Approved Payment Limit
    // Enforce highlight queue limits (max 3 in review; max 2 approved unpaid before payment required)
    if (!editingId) {
      const { data: userPendingNews, error: pendingErr } = await supabaseAdmin
        .from("news")
        .select("id, admin_statement")
        .eq("user_email", emailLower)
        .limit(25);

      if (!pendingErr && userPendingNews) {
        const { evaluateCampaignQueueLimits } = await import("@/lib/ads/queueLimits");
        const queueState = evaluateCampaignQueueLimits(userPendingNews, "highlight");

        if (!queueState.canSubmitNew) {
          return NextResponse.json(
            {
              error:
                queueState.errorMessage ||
                "You have reached the highlight review or payment queue limit.",
              limitReached: true,
              limitType: queueState.blockReason,
              pendingCount: queueState.approvedUnpaidCount,
              inReviewCount: queueState.inReviewCount,
            },
            { status: 400 }
          );
        }
      }
    }

    const isBidded = !!(highlightData.isBidded ?? highlightData.is_bidded);
    const rawBidPrice = highlightData.bidPrice ?? highlightData.bid_price;
    const parsedBidPrice = rawBidPrice !== undefined && rawBidPrice !== null && rawBidPrice !== ""
      ? parseFloat(String(rawBidPrice))
      : null;
    if (parsedBidPrice !== null && (!Number.isFinite(parsedBidPrice) || parsedBidPrice < 0)) {
      return NextResponse.json({ error: "Invalid highlight bid price." }, { status: 400 });
    }
    const bidPrice = parsedBidPrice;
    const highlightType =
      String(highlightData.highlightType ?? highlightData.highlight_type ?? "").trim().toLowerCase() === "feed"
        ? "feed"
        : "status";
    const dailyRetargetCap =
      highlightType === "feed"
        ? Math.max(1, Math.min(3, Math.floor(Number(highlightData.dailyRetargetCap ?? highlightData.daily_retarget_cap ?? 1))))
        : 1;
    const rawCampaignDays = Number(highlightData.campaignDays ?? highlightData.campaign_days ?? 1);
    if (!Number.isFinite(rawCampaignDays) || rawCampaignDays < 1 || rawCampaignDays > 90) {
      return NextResponse.json({ error: "Campaign duration must be between 1 and 90 days." }, { status: 400 });
    }
    const campaignDays = Math.floor(rawCampaignDays);
    const rawImageUrl = highlightData.image_url || highlightData.imageUrl;
    const mediaCheck = validateTrustedMediaUrl(rawImageUrl);
    if (!mediaCheck.valid) {
      return NextResponse.json({ error: mediaCheck.error || "Invalid media URL." }, { status: 400 });
    }
    const finalImageUrl = mediaCheck.sanitized;
    const linkCheck = validateSafeUrlWeb(
      highlightData.link ?? highlightData.cta_link ?? highlightData.ctaLink,
      false
    );
    if (!linkCheck.valid) {
      return NextResponse.json({ error: linkCheck.error || "Invalid link URL." }, { status: 400 });
    }
    const resolvedIsAiContent = !!(highlightData.isAiContent ?? highlightData.is_ai_content);
    const { isAdminEmail } = await import("@/lib/authHelper");
    const { sanitizeAdminBrandName, sanitizeAdminExternalUrl } = await import(
      "@/lib/admin/adminCampaignShared"
    );
    const isAdmin = isAdminEmail(emailLower);
    const resolvedSponsorName = isAdmin
      ? sanitizeAdminBrandName(
          highlightData.customBrandName ??
            highlightData.custom_brand_name ??
            highlightData.customSponsorName ??
            highlightData.custom_sponsor_name
        )
      : null;
    const resolvedSponsorHandle = isAdmin
      ? sanitizeAdminBrandName(
          highlightData.customSponsorHandle ?? highlightData.custom_sponsor_handle
        )
      : null;
    let resolvedSponsorLogo: string | null = null;
    if (isAdmin) {
      const logoRes = sanitizeAdminExternalUrl(
        highlightData.customLogoUrl ??
          highlightData.custom_logo_url ??
          highlightData.customSponsorLogo ??
          highlightData.custom_sponsor_logo,
        "Custom Logo URL"
      );
      if (!logoRes.ok) {
        return NextResponse.json({ error: logoRes.error }, { status: 400 });
      }
      resolvedSponsorLogo = logoRes.url;
    }

    const rawScheduledStart = highlightData.scheduledStartAt || highlightData.scheduled_start_at || null;
    let parsedScheduledStart: string | null = null;
    if (rawScheduledStart && typeof rawScheduledStart === "string" && rawScheduledStart !== "immediate") {
      const dt = new Date(rawScheduledStart);
      if (!isNaN(dt.getTime())) {
        parsedScheduledStart = dt.toISOString();
      }
    }

    if (!finalImageUrl) {
      return NextResponse.json({ error: "Highlight cover image is required." }, { status: 400 });
    }

    let ownerCountryForPricing: string | null = userProfile?.country || null;
    let preloadedActiveHl: any = null;
    let preloadedDraftHl: any = null;
    let existingOwnerEmail: string | null = null;
    if (editingId) {
      const [{ data: activeHl }, { data: draftHl }] = await Promise.all([
        supabaseAdmin
          .from("newsactive")
          .select("id, user_email, campaign_days, bid_price, is_bidded, highlight_type, daily_retarget_cap, total_cost, boosted_amount, is_admin_post")
          .eq("id", editingId)
          .maybeSingle(),
        supabaseAdmin
          .from("news")
          .select("id, user_email, boosted_amount")
          .eq("id", editingId)
          .maybeSingle(),
      ]);
      preloadedActiveHl = activeHl;
      preloadedDraftHl = draftHl;
      existingOwnerEmail = activeHl?.user_email || draftHl?.user_email || null;
      if (!activeHl && !draftHl) {
        return NextResponse.json({ error: "Highlight not found." }, { status: 404 });
      }
      if (existingOwnerEmail && String(existingOwnerEmail).toLowerCase().trim() !== emailLower && !isAdmin) {
        return NextResponse.json(
          { error: "Forbidden: You do not have permission to edit this highlight." },
          { status: 403 }
        );
      }
      const normalizedOwner = existingOwnerEmail ? String(existingOwnerEmail).toLowerCase().trim() : emailLower;
      if (isAdmin && normalizedOwner !== emailLower) {
        const { data: ownerProf } = await supabaseAdmin
          .from("users")
          .select("country")
          .eq("email", normalizedOwner)
          .maybeSingle();
        ownerCountryForPricing = ownerProf?.country ?? null;
      }
    }

    const advertiserCountry = ownerCountryForPricing;
    const explicitCurrency = String(highlightData.currency ?? body?.currency ?? "")
      .trim()
      .toUpperCase();
    const isExplicitUsdInput = explicitCurrency === "USD";
    const normalizedBidNgn =
      bidPrice !== null && bidPrice > 0
        ? isExplicitUsdInput
          ? convertUsdToNgn(bidPrice)
          : bidPrice
        : null;
    const newTierDailyNgn = computeHighlightTierDailyNgn(
      advertiserCountry,
      highlightType,
      dailyRetargetCap
    );

    if (!isAdmin && normalizedBidNgn !== null && normalizedBidNgn < newTierDailyNgn - 0.01) {
      return NextResponse.json(
        {
          error: `Highlight bid rate cannot be below floor rate of ${newTierDailyNgn}.`,
        },
        { status: 400 }
      );
    }

    const rawCustomPriorityInput =
      highlightData.customPriorityBid ??
      highlightData.custom_priority_bid ??
      highlightData.bid_bonus ??
      highlightData.bidBonus ??
      body?.customPriorityBid ??
      body?.custom_priority_bid ??
      body?.bid_bonus ??
      body?.bidBonus;
    let parsedCustomPriorityNgn = 0;
    if (
      rawCustomPriorityInput !== undefined &&
      rawCustomPriorityInput !== null &&
      rawCustomPriorityInput !== ""
    ) {
      const rawCustomNum = Number(rawCustomPriorityInput);
      if (!Number.isFinite(rawCustomNum) || rawCustomNum < 0) {
        return NextResponse.json(
          { error: "Custom priority bid must be a valid non-negative number." },
          { status: 400 }
        );
      }
      parsedCustomPriorityNgn =
        rawCustomNum > 0
          ? isExplicitUsdInput
            ? convertUsdToNgn(rawCustomNum)
            : rawCustomNum
          : 0;
      if (parsedCustomPriorityNgn > MAX_HIGHLIGHT_CUSTOM_PRIORITY_BID_NGN) {
        return NextResponse.json(
          {
            error: `Custom priority bid cannot exceed ${MAX_HIGHLIGHT_CUSTOM_PRIORITY_BID_NGN}.`,
          },
          { status: 400 }
        );
      }
    }

    const baseDailyRateNgn = isAdmin
      ? 0
      : normalizedBidNgn !== null
      ? Math.max(newTierDailyNgn, normalizedBidNgn)
      : newTierDailyNgn;
    const bidBonusNgn = isAdmin ? 0 : parsedCustomPriorityNgn;
    const effectiveDailyRateNgn = isAdmin
      ? 0
      : Math.round((baseDailyRateNgn + bidBonusNgn) * 100) / 100;
    if (!isAdmin && effectiveDailyRateNgn > MAX_HIGHLIGHT_DAILY_RATE_NGN) {
      return NextResponse.json(
        { error: `Highlight daily bid rate cannot exceed ${MAX_HIGHLIGHT_DAILY_RATE_NGN}.` },
        { status: 400 }
      );
    }
    const canonicalTotalCostNgn = isAdmin
      ? 0
      : Math.round(campaignDays * effectiveDailyRateNgn * 100) / 100;
    const effectiveIsBidded =
      !isAdmin &&
      (bidBonusNgn > 0 ||
        baseDailyRateNgn > newTierDailyNgn + 0.01 ||
        (isBidded && normalizedBidNgn !== null && normalizedBidNgn >= newTierDailyNgn));
    const canonicalBidPrice = isAdmin ? 0 : effectiveIsBidded ? effectiveDailyRateNgn : null;

    if (editingId) {
      const activeHl = preloadedActiveHl;
      const draftHl = preloadedDraftHl;
      const existingOwner = existingOwnerEmail;

      const preservedBoostedAmount = isAdmin
        ? 0
        : Math.max(
            0,
            Number((activeHl as any)?.boosted_amount ?? 0),
            Number((draftHl as any)?.boosted_amount ?? 0)
          );

      const isDeliveringActive = !!activeHl;
      let isBudgetIncreased = false;
      if (activeHl) {
        const origDays = Math.max(1, Number(activeHl.campaign_days || 1));
        const origHlType =
          String((activeHl as any).highlight_type || "").trim().toLowerCase() === "feed"
            ? "feed"
            : "status";
        const origRetargetCap =
          origHlType === "feed"
            ? Math.max(1, Math.min(3, Math.floor(Number((activeHl as any).daily_retarget_cap || 1))))
            : 1;
        const origDefaultRate = computeHighlightTierDailyNgn(
          advertiserCountry,
          origHlType,
          origRetargetCap
        );
        const origRate =
          activeHl.is_bidded && activeHl.bid_price ? Number(activeHl.bid_price) : origDefaultRate;
        const storedOrigBase = Number((activeHl as any).total_cost);
        const origCost =
          Number.isFinite(storedOrigBase) && storedOrigBase > 0
            ? storedOrigBase
            : origDays * origRate;
        isBudgetIncreased = !isAdmin && canonicalTotalCostNgn > origCost + 0.01;
      }

      // Preserve historical active highlight total_cost when editing without increasing budget (matches Edge)
      const persistedTotalCostNgn =
        !isAdmin && isDeliveringActive && !isBudgetIncreased && activeHl && Number(activeHl.total_cost || 0) > 0
          ? Math.max(0, Number(activeHl.total_cost || 0))
          : canonicalTotalCostNgn;

      // Upsert into news scoped to owner email so existing drafts cannot be hijacked
      const ownerEmailForUpdate = existingOwner ? String(existingOwner).toLowerCase().trim() : emailLower;
      const baseHighlightRow = {
        id: editingId,
        title: highlightData.title,
        content: highlightData.content,
        image_url: finalImageUrl,
        interest: resolvedInterest,
        country: resolvedCountry,
        state: resolvedState,
        province: resolvedProvince,
        campaign_days: campaignDays,
        highlight_type: highlightType,
        daily_retarget_cap: dailyRetargetCap,
        broadening_stage: 0,
        is_bidded: effectiveIsBidded,
        bid_price: canonicalBidPrice,
        total_cost: persistedTotalCostNgn,
        boosted_amount: preservedBoostedAmount,
        custom_sponsor_name: resolvedSponsorName,
        custom_sponsor_handle: resolvedSponsorHandle,
        ...(isAdmin
          ? {
              custom_brand_name: resolvedSponsorName,
              custom_logo_url: resolvedSponsorLogo,
            }
          : {}),
        admin_statement: "Status: Pending review",
        user_email: ownerEmailForUpdate,
        is_admin_post: isAdmin,
        is_paused: false,
      };

      const fullEditPayload: Record<string, any> = {
        ...baseHighlightRow,
        is_ai_content: resolvedIsAiContent,
        status: "pending_review",
        approved_at: null,
        payment_status: isDeliveringActive && !isBudgetIncreased ? "active_edit" : "unpaid",
        ...(isDeliveringActive ? { editing_id: editingId } : {}),
        ...(parsedScheduledStart ? { scheduled_start_at: parsedScheduledStart } : {}),
      };

      const runEditWrite = async (payload: Record<string, any>) => {
        if (draftHl) {
          let query = supabaseAdmin.from("news").update(payload).eq("id", editingId);
          if (!isAdmin) query = query.eq("user_email", emailLower);
          return query;
        }
        return supabaseAdmin.from("news").insert(payload);
      };

      let { error: writeErr } = await runEditWrite(fullEditPayload);
      if (writeErr && isMissingColumnErrorWeb(writeErr)) {
        const fallbackPayload: Record<string, any> = { ...fullEditPayload };
        const msg = String(writeErr.message || "").toLowerCase();
        if (msg.includes("editing_id")) delete fallbackPayload.editing_id;
        if (msg.includes("scheduled_start_at")) delete fallbackPayload.scheduled_start_at;
        if (msg.includes("custom_brand_name")) delete fallbackPayload.custom_brand_name;
        if (msg.includes("custom_logo_url")) delete fallbackPayload.custom_logo_url;
        if (msg.includes("status") && !msg.includes("payment_status")) delete fallbackPayload.status;
        if (msg.includes("approved_at")) delete fallbackPayload.approved_at;
        if (msg.includes("payment_status")) delete fallbackPayload.payment_status;
        const retry = await runEditWrite(fallbackPayload);
        writeErr = retry.error;
      }
      if (writeErr) throw writeErr;
      idemCommitted = true;

      evictHighlightMetaFromL1Cache(String(editingId));
      if (!isDeliveringActive) {
        let delQuery = supabaseAdmin.from("newsactive").delete().eq("id", editingId);
        if (!isAdmin) delQuery = delQuery.eq("user_email", emailLower);
        let deletedActiveCount = 0;
        if (typeof (delQuery as any)?.select === "function") {
          const delRes = await (delQuery as any).select("id");
          deletedActiveCount = Array.isArray(delRes?.data) ? delRes.data.length : 0;
        } else {
          await delQuery;
        }
        // Only invalidate global highlight pool & hl:highest_bid:* if a live row was actually removed;
        // unapproved draft edits must never trigger hl:highest_bid:* Redis SCAN storms.
        if (deletedActiveCount > 0) {
          await invalidateAllHighlights().catch(() => {});
        }
      }

      const ownerUserId =
        ownerEmailForUpdate === emailLower && userProfile?.id
          ? String(userProfile.id)
          : await resolveUserIdByEmail(ownerEmailForUpdate);
      const notifRow = {
        user_email: ownerEmailForUpdate,
        ...(ownerUserId ? { user_id: ownerUserId } : {}),
        title: "Highlight In Review",
        message: `Your updated highlight "${highlightData.title}" is in review.`,
      };
      await supabaseAdmin.from("notifications").insert([notifRow]);
      const { dispatchNotificationWebhook } = await import("@/lib/webhookDispatcher");
      dispatchNotificationWebhook(notifRow).catch(() => {});

      const cacheJobs: Promise<unknown>[] = [invalidateCachedUserCampaigns(ownerEmailForUpdate)];
      if (ownerEmailForUpdate !== emailLower) {
        cacheJobs.push(invalidateCachedUserCampaigns(emailLower));
      }
      try {
        const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
        if (isRedisReady()) {
          cacheJobs.push(redisConnection.del(`hl:meta:${editingId}`).catch(() => {}));
          if (typeof (redisConnection as any).incr === "function") {
            cacheJobs.push(redisConnection.incr("admin:campaigns:version").catch(() => {}));
          }
        }
      } catch {}
      await Promise.allSettled(cacheJobs);
      const { recordUserConsent } = await import("@/lib/security/consentLog");
      void recordUserConsent({
        email: emailLower,
        policyType: "advertiser_guidelines",
        source: "highlight_submit",
        req,
        metadata: { highlightId: String(editingId), isEdit: true },
      });
      const editResponsePayload = {
        success: true,
        message: "Highlight updated and placed in review.",
        highlightId: editingId,
        totalCost: persistedTotalCostNgn,
        status: "pending_review",
        admin_statement: "Status: Pending review",
      };
      if (idemLockAcquired && idemResultKey && redisModRef?.isRedisReady()) {
        await redisModRef.default
          .set(idemResultKey, JSON.stringify(editResponsePayload), "EX", IDEMPOTENCY_TTL_SECONDS)
          .catch(() => {});
      }
      return NextResponse.json(editResponsePayload);
    }

    const baseInsertRow: Record<string, any> = {
      title: highlightData.title,
      content: highlightData.content,
      image_url: finalImageUrl,
      interest: resolvedInterest,
      country: resolvedCountry,
      state: resolvedState,
      province: resolvedProvince,
      campaign_days: campaignDays,
      highlight_type: highlightType,
      daily_retarget_cap: dailyRetargetCap,
      broadening_stage: 0,
      is_bidded: effectiveIsBidded,
      bid_price: canonicalBidPrice,
      total_cost: canonicalTotalCostNgn,
      custom_sponsor_name: resolvedSponsorName,
      custom_sponsor_handle: resolvedSponsorHandle,
      ...(isAdmin
        ? {
            custom_brand_name: resolvedSponsorName,
            custom_logo_url: resolvedSponsorLogo,
          }
        : {}),
      user_email: emailLower,
      is_admin_post: isAdmin,
      is_ai_content: resolvedIsAiContent,
      admin_statement: "Status: Pending review",
      is_paused: false,
    };

    let { data: inserted, error: insertErr } = await supabaseAdmin
      .from("news")
      .insert([
        {
          ...baseInsertRow,
          ...(parsedScheduledStart ? { scheduled_start_at: parsedScheduledStart } : {}),
        },
      ])
      .select("id")
      .single();

    if (
      insertErr &&
      isMissingColumnErrorWeb(insertErr) &&
      /(scheduled_start_at|custom_brand_name|custom_logo_url)/i.test(
        String(insertErr.message || "")
      )
    ) {
      const fallbackInsertRow: Record<string, any> = { ...baseInsertRow };
      const msgLower = String(insertErr.message || "").toLowerCase();
      if (msgLower.includes("custom_brand_name")) delete fallbackInsertRow.custom_brand_name;
      if (msgLower.includes("custom_logo_url")) delete fallbackInsertRow.custom_logo_url;
      const fbInsert = await supabaseAdmin
        .from("news")
        .insert([
          {
            ...fallbackInsertRow,
            ...(parsedScheduledStart && !msgLower.includes("scheduled_start_at")
              ? { scheduled_start_at: parsedScheduledStart }
              : {}),
          },
        ])
        .select("id")
        .single();
      inserted = fbInsert.data;
      insertErr = fbInsert.error;
    }

    if (insertErr) throw insertErr;
    idemCommitted = true;

    if (inserted?.id) {
      await supabaseAdmin.from("newsactive").delete().eq("id", inserted.id);
    }

    const ownerUserId = userProfile?.id
      ? String(userProfile.id)
      : await resolveUserIdByEmail(emailLower);
    const notifRow = {
      user_email: emailLower,
      ...(ownerUserId ? { user_id: ownerUserId } : {}),
      title: "Highlight Submitted",
      message: `"${highlightData.title}" is in review. Pay in My Highlights once approved.`,
    };
    await Promise.all([
      Promise.resolve(supabaseAdmin.from("notifications").insert([notifRow])).catch(() => {}),
      invalidateCachedUserCampaigns(emailLower).catch(() => {}),
      (async () => {
        try {
          const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
          if (isRedisReady() && typeof (redisConnection as any).incr === "function") {
            await redisConnection.incr("admin:campaigns:version").catch(() => {});
          }
        } catch {}
      })(),
    ]);
    const { dispatchNotificationWebhook } = await import("@/lib/webhookDispatcher");
    dispatchNotificationWebhook(notifRow).catch(() => {});
    const { recordUserConsent } = await import("@/lib/security/consentLog");
    void recordUserConsent({
      email: emailLower,
      policyType: "advertiser_guidelines",
      source: "highlight_submit",
      req,
      metadata: { highlightId: String(inserted?.id || "") },
    });

    const createResponsePayload = {
      success: true,
      message: "Highlight submitted for review. Once approved, pay in My Highlights to go live.",
      highlightId: inserted?.id,
      totalCost: canonicalTotalCostNgn,
      status: "pending_review",
      admin_statement: "Status: Pending review",
    };
    if (idemLockAcquired && idemResultKey && redisModRef?.isRedisReady()) {
      await redisModRef.default
        .set(idemResultKey, JSON.stringify(createResponsePayload), "EX", IDEMPOTENCY_TTL_SECONDS)
        .catch(() => {});
    }
    return NextResponse.json(createResponsePayload);
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/highlights/submit:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  } finally {
    await releaseIdemLock();
  }
}

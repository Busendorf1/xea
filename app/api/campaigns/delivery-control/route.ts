import { after, NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  isMissingDeliveryControlColumnError,
  validateDeliveryControlInput,
} from "@/lib/ads/deliveryControl";
import { isMissingRpcFunctionError } from "@/lib/ads/activeEditMerge";

const AD_CONTROL_SELECT_FIELDS =
  "id, user_email, ad_type, country, targeting_all, is_admin_post, is_paused, completed_at, impressions, impression_count, cost_per_impression, created_at, approved_at, scheduled_start_at, scheduled_end_at, campaign_days, user_frequency_cap, is_rollover, rollover_started_at, broadening_stage, extension_days_used, allow_new_signups, allow_smart_broadening, broadening_control_updated_at";

const AD_CONTROL_SELECT_FALLBACK =
  "id, user_email, ad_type, country, targeting_all, is_admin_post, is_paused, completed_at, impressions, impression_count, cost_per_impression, created_at, approved_at, scheduled_start_at, scheduled_end_at, campaign_days, user_frequency_cap, is_rollover, rollover_started_at, broadening_stage";

async function invalidateAdCaches(
  adId: string,
  ownerEmail: string,
  meta?: {
    adType?: string | null;
    isAdminPost?: boolean;
    country?: string | string[] | null;
    exitedRollover?: boolean;
  }
) {
  const { evictAdFromL1FeedCaches, invalidateCachedUserCampaigns } = await import(
    "@/lib/utils/cache"
  );
  if (typeof evictAdFromL1FeedCaches === "function") {
    evictAdFromL1FeedCaches(adId);
  }
  await invalidateCachedUserCampaigns(ownerEmail).catch(() => {});
  if (isRedisReady()) {
    const [{ evictAdFromRedisCategoryPools }, { deleteRedisKeysClusterSafe }] = await Promise.all([
      import("@/lib/feed/categoryPoolKeys"),
      import("@/lib/redis/clusterKeys"),
    ]);
    const delKeys = [`ad:detail:${adId}`, `ad:public:status:${adId}`];
    if (meta?.exitedRollover) {
      delKeys.push(`rollover:notified:${adId}`);
    }
    await Promise.allSettled([
      deleteRedisKeysClusterSafe(redisConnection, delKeys).catch(() => {}),
      evictAdFromRedisCategoryPools(redisConnection, adId, {
        adType: meta?.adType ?? null,
        isAdminPost: Boolean(meta?.isAdminPost),
        country:
          typeof meta?.country === "string" || Array.isArray(meta?.country)
            ? meta.country
            : null,
      }).catch(() => {}),
      typeof (redisConnection as any).incr === "function"
        ? redisConnection.incr("feed:pool:version").catch(() => {})
        : Promise.resolve(),
      typeof (redisConnection as any).incr === "function"
        ? redisConnection.incr("admin:campaigns:version").catch(() => {})
        : Promise.resolve(),
    ]);
  }
}

function scheduleNewSignupSupplyWarmup(ad: {
  id: string;
  country?: string | string[] | null;
  targeting_all?: boolean | null;
}) {
  const runWarmup = async () => {
    try {
      const { enqueueNewSignupSupplyRefresh, warmNewSignupSupplyForAd } = await import(
        "@/lib/ads/newSignupSupply"
      );
      const count = await warmNewSignupSupplyForAd(ad, supabaseAdmin);
      if (count === null) {
        enqueueNewSignupSupplyRefresh([ad.id]);
      }
    } catch {
      try {
        const { enqueueNewSignupSupplyRefresh } = await import("@/lib/ads/newSignupSupply");
        enqueueNewSignupSupplyRefresh([ad.id]);
      } catch {}
    }
  };
  try {
    after(runWarmup);
  } catch {
    runWarmup().catch(() => {});
  }
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const cleanAdId = String((body as any).adId || "").trim();
    if (!cleanAdId || cleanAdId.length > 128 || /[\s:]/.test(cleanAdId)) {
      return NextResponse.json({ error: "Invalid campaign ID" }, { status: 400 });
    }

    const emailLower = email.toLowerCase().trim();
    const isAdmin = isAdminEmail(emailLower);

    if (!isAdmin) {
      const rl = await checkRateLimit(req, {
        limit: 20,
        windowSeconds: 3600,
        identifierPrefix: "ad_delivery_control",
        identifier: emailLower,
      });
      if (!rl.allowed) {
        if (rl.response?.status === 403) return rl.response;
        return NextResponse.json(
          { error: "Too many updates. Please wait a bit and try again." },
          { status: 429, headers: rl.response?.headers }
        );
      }
    }

    const rawExtendDays =
      (body as any).extendDays !== undefined ? (body as any).extendDays : (body as any).extend_days;
    const rawAllowNewSignups =
      (body as any).allowNewSignups !== undefined
        ? (body as any).allowNewSignups
        : (body as any).allow_new_signups;
    const rawAllowSmartBroadening =
      (body as any).allowSmartBroadening !== undefined
        ? (body as any).allowSmartBroadening
        : (body as any).allow_smart_broadening;
    const applyAll = Boolean((body as any).applyAll ?? (body as any).apply_all);

    if (
      !applyAll &&
      rawExtendDays !== undefined &&
      rawExtendDays !== null &&
      (!Number.isFinite(Number(rawExtendDays)) ||
        !Number.isInteger(Number(rawExtendDays)) ||
        Number(rawExtendDays) < 0 ||
        Number(rawExtendDays) > 3)
    ) {
      return NextResponse.json(
        {
          code: "INVALID_EXTENSION_STEP",
          error: "You can only extend a campaign by 1 to 3 days at a time.",
        },
        { status: 400 }
      );
    }

    const parsedExtendDays =
      rawExtendDays === undefined || rawExtendDays === null ? 0 : Math.floor(Number(rawExtendDays));
    const parsedAllowNewSignups =
      typeof rawAllowNewSignups === "boolean" ? rawAllowNewSignups : null;
    const parsedAllowSmartBroadening =
      typeof rawAllowSmartBroadening === "boolean" ? rawAllowSmartBroadening : null;

    if (
      !applyAll &&
      parsedExtendDays === 0 &&
      parsedAllowNewSignups === null &&
      parsedAllowSmartBroadening === null
    ) {
      return NextResponse.json(
        { code: "NO_CHANGES", error: "Choose at least one option to update." },
        { status: 400 }
      );
    }

    // Prefer atomic Postgres RPC (row-locked FOR UPDATE prevents concurrent cap bypass).
    if (typeof (supabaseAdmin as any).rpc === "function") {
      const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc(
        "apply_ad_delivery_control",
        {
          p_ad_id: cleanAdId,
          p_actor_email: emailLower,
          p_is_admin: isAdmin,
          p_extend_days: parsedExtendDays,
          p_allow_new_signups: parsedAllowNewSignups,
          p_allow_smart_broadening: parsedAllowSmartBroadening,
          p_apply_all: applyAll,
        }
      );

      if (!rpcErr && rpcRes && typeof rpcRes === "object") {
        if ((rpcRes as any).success === true) {
          const ownerEmail =
            String((rpcRes as any).user_email || emailLower).toLowerCase().trim() || emailLower;
          const exitedRollover = Boolean((rpcRes as any).exited_rollover);
          const inRolloverExtRequired = Boolean((rpcRes as any).in_rollover_extension_required);
          await invalidateAdCaches(cleanAdId, ownerEmail, {
            adType: (rpcRes as any).ad_type,
            isAdminPost: false,
            country: (rpcRes as any).country,
            exitedRollover,
          });
          if (
            Boolean((rpcRes as any).allow_new_signups) &&
            (rpcRes as any).allow_smart_broadening === false
          ) {
            scheduleNewSignupSupplyWarmup({
              id: cleanAdId,
              country: (rpcRes as any).country ?? null,
              targeting_all: Boolean((rpcRes as any).targeting_all),
            });
          }
          return NextResponse.json({
            success: true,
            adId: cleanAdId,
            campaign_days: (rpcRes as any).campaign_days,
            scheduled_end_at: (rpcRes as any).scheduled_end_at,
            extension_days_used: (rpcRes as any).extension_days_used,
            remaining_extension_days: (rpcRes as any).remaining_extension_days,
            applied_extend_days: (rpcRes as any).applied_extend_days,
            allow_new_signups: (rpcRes as any).allow_new_signups,
            allow_smart_broadening: (rpcRes as any).allow_smart_broadening,
            broadening_control_updated_at: (rpcRes as any).broadening_control_updated_at,
            is_rollover: (rpcRes as any).is_rollover,
            rollover_started_at: (rpcRes as any).rollover_started_at ?? null,
            rollover_notified_at: (rpcRes as any).rollover_notified_at ?? null,
            broadening_stage: (rpcRes as any).broadening_stage,
            reset_rollover: Boolean((rpcRes as any).reset_rollover),
            exited_rollover: exitedRollover,
            in_rollover_extension_required: inRolloverExtRequired,
            message:
              Number((rpcRes as any).applied_extend_days || 0) > 0
                ? `Campaign extended by ${(rpcRes as any).applied_extend_days} ${
                    Number((rpcRes as any).applied_extend_days) === 1 ? "day" : "days"
                  } and delivery settings saved.`
                : inRolloverExtRequired
                ? "Preferences saved, but this campaign is still in Rollover Mode. Extend by +1 to +3 days to exit rollover and apply these settings."
                : "Delivery & broadening settings saved.",
          });
        }

        const code = String((rpcRes as any).code || "BAD_REQUEST");
        const status =
          code === "NOT_FOUND"
            ? 404
            : code === "FORBIDDEN"
            ? 403
            : code === "UNAUTHORIZED"
            ? 401
            : 400;
        return NextResponse.json(
          { code, error: String((rpcRes as any).error || "Unable to update delivery settings.") },
          { status }
        );
      }

      if (rpcErr && !isMissingRpcFunctionError(rpcErr, "apply_ad_delivery_control")) {
        console.error("❌ apply_ad_delivery_control RPC error:", rpcErr.message || rpcErr);
        return NextResponse.json(
          { error: "Unable to update delivery settings right now. Please try again." },
          { status: 500 }
        );
      }
    }

    // Fallback for pre-migration / mocked environments
    const primaryRes = await supabaseAdmin
      .from("addsactive")
      .select(AD_CONTROL_SELECT_FIELDS)
      .eq("id", cleanAdId)
      .maybeSingle();

    let ad: Record<string, any> | null = (primaryRes.data as Record<string, any> | null) ?? null;
    let adErr = primaryRes.error;
    let missingCols = false;
    if (adErr && isMissingDeliveryControlColumnError(adErr)) {
      missingCols = true;
      const fb = await supabaseAdmin
        .from("addsactive")
        .select(AD_CONTROL_SELECT_FALLBACK)
        .eq("id", cleanAdId)
        .maybeSingle();
      ad = (fb.data as Record<string, any> | null) ?? null;
      adErr = fb.error;
    }

    if (adErr) {
      return NextResponse.json({ error: "Unable to load campaign." }, { status: 500 });
    }
    if (!ad) {
      return NextResponse.json({ error: "Active campaign not found." }, { status: 404 });
    }
    if (!isAdmin && String((ad as any).user_email || "").toLowerCase().trim() !== emailLower) {
      return NextResponse.json(
        { error: "Access denied. You do not own this campaign." },
        { status: 403 }
      );
    }

    if (missingCols) {
      return NextResponse.json(
        {
          code: "MIGRATION_PENDING",
          error: "Delivery control migration has not been applied yet.",
        },
        { status: 503 }
      );
    }

    const plan = validateDeliveryControlInput(
      {
        extendDays: parsedExtendDays,
        allowNewSignups: parsedAllowNewSignups,
        allowSmartBroadening: parsedAllowSmartBroadening,
        applyAll,
      },
      ad as Record<string, any>
    );

    if (!plan.ok) {
      return NextResponse.json({ code: plan.code, error: plan.error }, { status: 400 });
    }

    const nextRolloverStartedAt = plan.nextIsRollover
      ? (ad as any).rollover_started_at ?? null
      : null;
    const nextRolloverNotifiedAt = plan.nextIsRollover
      ? (ad as any).rollover_notified_at ?? null
      : null;
    const updatePayload: Record<string, unknown> = {
      campaign_days: plan.nextCampaignDays,
      scheduled_end_at: plan.nextScheduledEndAt,
      is_rollover: plan.nextIsRollover,
      rollover_started_at: nextRolloverStartedAt,
      ...(plan.exitedRollover ? { rollover_notified_at: null } : {}),
      broadening_stage: plan.nextBroadeningStage,
      extension_days_used: plan.nextExtensionDaysUsed,
      allow_new_signups: plan.nextAllowNewSignups,
      allow_smart_broadening: plan.nextAllowSmartBroadening,
      broadening_control_updated_at: plan.updatedAt,
    };

    const [activeUpd, addsUpd] = await Promise.all([
      supabaseAdmin.from("addsactive").update(updatePayload).eq("id", cleanAdId),
      supabaseAdmin.from("adds").update(updatePayload).eq("id", cleanAdId),
    ]);

    if (activeUpd.error) {
      if (isMissingDeliveryControlColumnError(activeUpd.error)) {
        return NextResponse.json(
          { error: "Delivery control migration has not been applied yet." },
          { status: 503 }
        );
      }
      return NextResponse.json(
        { error: activeUpd.error.message || "Failed to update campaign." },
        { status: 500 }
      );
    }
    if (addsUpd.error) {
      console.warn("⚠️ Delivery control mirror update to adds failed:", addsUpd.error.message);
    }

    const ownerEmail =
      String((ad as any).user_email || emailLower).toLowerCase().trim() || emailLower;
    await invalidateAdCaches(cleanAdId, ownerEmail, {
      adType: (ad as any).ad_type,
      isAdminPost: Boolean((ad as any).is_admin_post),
      country: (ad as any).country,
      exitedRollover: plan.exitedRollover,
    });
    if (plan.nextAllowNewSignups && !plan.nextAllowSmartBroadening) {
      scheduleNewSignupSupplyWarmup({
        id: cleanAdId,
        country: (ad as any).country ?? null,
        targeting_all: Boolean((ad as any).targeting_all),
      });
    }

    return NextResponse.json({
      success: true,
      adId: cleanAdId,
      campaign_days: plan.nextCampaignDays,
      scheduled_end_at: plan.nextScheduledEndAt,
      extension_days_used: plan.nextExtensionDaysUsed,
      remaining_extension_days: plan.remainingExtensionDays,
      applied_extend_days: plan.appliedExtendDays,
      allow_new_signups: plan.nextAllowNewSignups,
      allow_smart_broadening: plan.nextAllowSmartBroadening,
      broadening_control_updated_at: plan.updatedAt,
      is_rollover: plan.nextIsRollover,
      rollover_started_at: nextRolloverStartedAt,
      rollover_notified_at: nextRolloverNotifiedAt,
      broadening_stage: plan.nextBroadeningStage,
      reset_rollover: plan.resetRollover,
      exited_rollover: plan.exitedRollover,
      in_rollover_extension_required: plan.inRolloverExtensionRequired,
      message:
        plan.appliedExtendDays > 0
          ? `Campaign extended by ${plan.appliedExtendDays} ${
              plan.appliedExtendDays === 1 ? "day" : "days"
            } and delivery settings saved.`
          : plan.inRolloverExtensionRequired
          ? "Preferences saved, but this campaign is still in Rollover Mode. Extend by +1 to +3 days to exit rollover and apply these settings."
          : "Delivery & broadening settings saved.",
    });
  } catch (err: any) {
    console.error("❌ Error in /api/campaigns/delivery-control:", err);
    return NextResponse.json(
      { error: "Something went wrong, please try again." },
      { status: 500 }
    );
  }
}

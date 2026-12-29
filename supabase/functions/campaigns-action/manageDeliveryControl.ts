import { errorResponse, isAdminEmail, jsonResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import {
  evictAdFromRedisCategoryPoolsEdge,
  invalidateUserCampaignsCacheEdge,
} from "../_shared/categoryPool.ts";
import {
  MAX_AD_EXTENSION_STEP_DAYS,
  MAX_AD_TOTAL_EXTENSION_DAYS,
  computeExtendedScheduleEdge,
  isMissingDeliveryControlColumnErrorEdge,
  normalizeDeliveryControlEdge,
} from "../_shared/deliveryControl.ts";
import {
  NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY_EDGE,
  NEW_SIGNUP_SUPPLY_DIRTY_TTL_SEC_EDGE,
  warmNewSignupSupplyForAdEdge,
} from "../_shared/newSignupSupply.ts";
import { evictAdFromEdgeL1FeedCaches } from "./feedAds.ts";

const EDGE_CONTROL_SELECT =
  "id, user_email, ad_type, country, targeting_all, is_admin_post, is_paused, completed_at, impressions, impression_count, cost_per_impression, created_at, approved_at, scheduled_start_at, scheduled_end_at, campaign_days, user_frequency_cap, is_rollover, rollover_started_at, broadening_stage, extension_days_used, allow_new_signups, allow_smart_broadening, broadening_control_updated_at";

const EDGE_CONTROL_SELECT_FALLBACK =
  "id, user_email, ad_type, country, targeting_all, is_admin_post, is_paused, completed_at, impressions, impression_count, cost_per_impression, created_at, approved_at, scheduled_start_at, scheduled_end_at, campaign_days, user_frequency_cap, is_rollover, rollover_started_at, broadening_stage";

function isMissingRpcErr(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; message?: unknown };
  const code = String(rec.code || "").toUpperCase();
  const msg = String(rec.message || "").toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    (msg.includes("apply_ad_delivery_control") &&
      (msg.includes("does not exist") || msg.includes("could not find")))
  );
}

async function invalidateEdgeAdCaches(
  adId: string,
  ownerEmail: string,
  meta?: {
    adType?: unknown;
    country?: string | string[] | null;
    enqueueNewSignupSupply?: boolean;
    exitedRollover?: boolean;
  },
): Promise<void> {
  try {
    evictAdFromEdgeL1FeedCaches(adId);
  } catch {}
  const delKeys = [`ad:detail:${adId}`, `ad:public:status:${adId}`];
  if (meta?.exitedRollover) {
    delKeys.push(`rollover:notified:${adId}`);
  }
  const cmds: Array<Array<string | number>> = [
    ...delKeys.map((k): Array<string | number> => ["DEL", k]),
    ["INCR", "feed:pool:version"],
    ["INCR", "admin:campaigns:version"],
  ];
  if (meta?.enqueueNewSignupSupply) {
    cmds.push(
      ["SADD", NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY_EDGE, adId],
      ["EXPIRE", NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY_EDGE, NEW_SIGNUP_SUPPLY_DIRTY_TTL_SEC_EDGE],
    );
  }
  await Promise.allSettled([
    invalidateUserCampaignsCacheEdge(ownerEmail),
    evictAdFromRedisCategoryPoolsEdge(adId, {
      adType: meta?.adType,
      isAdminPost: false,
      country: meta?.country ?? null,
    }),
    upstashPipeline(cmds, 600),
  ]);
}

function scheduleEdgeSupplyWarmup(
  ad: { id: string; country?: string | string[] | null; targeting_all?: boolean | null },
  // deno-lint-ignore no-explicit-any
  supabase: any,
): void {
  const promise = warmNewSignupSupplyForAdEdge(ad, supabase).catch(() => null);
  const edgeRuntime = (globalThis as Record<string, unknown>).EdgeRuntime as
    | { waitUntil?: (p: Promise<unknown>) => void }
    | undefined;
  if (typeof edgeRuntime?.waitUntil === "function") {
    try {
      edgeRuntime.waitUntil(promise);
    } catch {}
  }
}

export async function handleUpdateDeliveryControl(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const cleanAdId = String(body?.adId ?? body?.ad_id ?? "").trim();
  if (!cleanAdId || cleanAdId.length > 128 || /[\s:]/.test(cleanAdId)) {
    return errorResponse("Invalid campaign ID.", 400);
  }

  const emailLower = cleanEmail.toLowerCase().trim();
  const isAdmin = isAdminEmail(emailLower);

  const rawExtendDays = body?.extendDays !== undefined ? body.extendDays : body?.extend_days;
  const rawAllowNewSignups =
    body?.allowNewSignups !== undefined ? body.allowNewSignups : body?.allow_new_signups;
  const rawAllowSmartBroadening =
    body?.allowSmartBroadening !== undefined
      ? body.allowSmartBroadening
      : body?.allow_smart_broadening;
  const applyAll = Boolean(body?.applyAll ?? body?.apply_all);

  if (
    !applyAll &&
    rawExtendDays !== undefined &&
    rawExtendDays !== null &&
    (!Number.isFinite(Number(rawExtendDays)) ||
      !Number.isInteger(Number(rawExtendDays)) ||
      Number(rawExtendDays) < 0 ||
      Number(rawExtendDays) > MAX_AD_EXTENSION_STEP_DAYS)
  ) {
    return errorResponse(
      "You can only extend a campaign by 1 to 3 days at a time.",
      400,
      { code: "INVALID_EXTENSION_STEP" },
    );
  }

  const extendDays =
    rawExtendDays === undefined || rawExtendDays === null ? 0 : Math.floor(Number(rawExtendDays));
  const allowNewSignups =
    typeof rawAllowNewSignups === "boolean" ? rawAllowNewSignups : null;
  const allowSmartBroadening =
    typeof rawAllowSmartBroadening === "boolean" ? rawAllowSmartBroadening : null;

  if (!applyAll && extendDays === 0 && allowNewSignups === null && allowSmartBroadening === null) {
    return errorResponse("Choose at least one option to update.", 400, { code: "NO_CHANGES" });
  }

  if (typeof supabase?.rpc === "function") {
    const { data: rpcRes, error: rpcErr } = await supabase.rpc("apply_ad_delivery_control", {
      p_ad_id: cleanAdId,
      p_actor_email: emailLower,
      p_is_admin: isAdmin,
      p_extend_days: extendDays,
      p_allow_new_signups: allowNewSignups,
      p_allow_smart_broadening: allowSmartBroadening,
      p_apply_all: applyAll,
    });

    if (!rpcErr && rpcRes && typeof rpcRes === "object") {
      if (rpcRes.success === true) {
        const ownerEmail = String(rpcRes.user_email || emailLower).toLowerCase().trim() || emailLower;
        const shouldWarmNewSignup =
          Boolean(rpcRes.allow_new_signups) && rpcRes.allow_smart_broadening === false;
        const countryMeta =
          typeof rpcRes.country === "string" || Array.isArray(rpcRes.country)
            ? (rpcRes.country as string | string[])
            : null;
        const exitedRollover = Boolean(rpcRes.exited_rollover);
        const inRolloverExtRequired = Boolean(rpcRes.in_rollover_extension_required);
        await invalidateEdgeAdCaches(cleanAdId, ownerEmail, {
          adType: rpcRes.ad_type,
          country: countryMeta,
          enqueueNewSignupSupply: shouldWarmNewSignup,
          exitedRollover,
        });
        if (shouldWarmNewSignup) {
          scheduleEdgeSupplyWarmup(
            { id: cleanAdId, country: countryMeta, targeting_all: Boolean(rpcRes.targeting_all) },
            supabase,
          );
        }
        const applied = Number(rpcRes.applied_extend_days || 0);
        return jsonResponse({
          success: true,
          adId: cleanAdId,
          campaign_days: rpcRes.campaign_days,
          scheduled_end_at: rpcRes.scheduled_end_at,
          extension_days_used: rpcRes.extension_days_used,
          remaining_extension_days: rpcRes.remaining_extension_days,
          applied_extend_days: applied,
          allow_new_signups: rpcRes.allow_new_signups,
          allow_smart_broadening: rpcRes.allow_smart_broadening,
          broadening_control_updated_at: rpcRes.broadening_control_updated_at,
          is_rollover: rpcRes.is_rollover,
          rollover_started_at: rpcRes.rollover_started_at ?? null,
          rollover_notified_at: rpcRes.rollover_notified_at ?? null,
          broadening_stage: rpcRes.broadening_stage,
          reset_rollover: Boolean(rpcRes.reset_rollover),
          exited_rollover: exitedRollover,
          in_rollover_extension_required: inRolloverExtRequired,
          message:
            applied > 0
              ? `Campaign extended by ${applied} ${applied === 1 ? "day" : "days"} and delivery settings saved.`
              : inRolloverExtRequired
              ? "Preferences saved, but this campaign is still in Rollover Mode. Extend by +1 to +3 days to exit rollover and apply these settings."
              : "Delivery & broadening settings saved.",
        });
      }
      const code = String(rpcRes.code || "BAD_REQUEST");
      const status =
        code === "NOT_FOUND" ? 404 : code === "FORBIDDEN" ? 403 : code === "UNAUTHORIZED" ? 401 : 400;
      return errorResponse(String(rpcRes.error || "Unable to update delivery settings."), status, {
        code,
      });
    }

    if (rpcErr && !isMissingRpcErr(rpcErr)) {
      console.error("update_delivery_control RPC error:", rpcErr.message || rpcErr);
      return errorResponse("Unable to update delivery settings right now.", 500);
    }
  }

  let { data: ad, error: adErr } = await supabase
    .from("addsactive")
    .select(EDGE_CONTROL_SELECT)
    .eq("id", cleanAdId)
    .maybeSingle();

  let missingCols = false;
  if (adErr && isMissingDeliveryControlColumnErrorEdge(adErr)) {
    missingCols = true;
    const fb = await supabase
      .from("addsactive")
      .select(EDGE_CONTROL_SELECT_FALLBACK)
      .eq("id", cleanAdId)
      .maybeSingle();
    ad = fb.data;
    adErr = fb.error;
  }

  if (adErr) {
    return errorResponse("Unable to load campaign.", 500);
  }
  if (!ad) {
    return errorResponse("Active campaign not found.", 404);
  }
  if (!isAdmin && String(ad.user_email || "").toLowerCase().trim() !== emailLower) {
    return errorResponse("Access denied. You do not own this campaign.", 403);
  }

  if (missingCols) {
    return errorResponse("Delivery control migration has not been applied yet.", 503, {
      code: "MIGRATION_PENDING",
    });
  }

  const targetImps = Math.max(0, Number(ad.impressions || 0));
  const deliveredImps = Math.max(0, Number(ad.impression_count || 0));
  if (Boolean(ad.is_admin_post) || Number(ad.cost_per_impression || 0) <= 0 || targetImps <= 0) {
    return errorResponse("Delivery controls apply to paid campaigns only.", 400, {
      code: "PLATFORM_POST",
    });
  }
  if (ad.completed_at || deliveredImps >= targetImps) {
    return errorResponse("Completed campaigns cannot be extended.", 400, {
      code: "CAMPAIGN_COMPLETED",
    });
  }

  const current = normalizeDeliveryControlEdge(ad);
  const appliedExtend = applyAll
    ? Math.min(MAX_AD_EXTENSION_STEP_DAYS, current.remainingExtensionDays)
    : extendDays;
  if (!applyAll && appliedExtend > current.remainingExtensionDays) {
    return errorResponse(
      current.remainingExtensionDays === 0
        ? `Maximum total extension of ${MAX_AD_TOTAL_EXTENSION_DAYS} days (1 month) has been reached.`
        : `Only ${current.remainingExtensionDays} extension days remaining (30-day maximum).`,
      400,
      { code: "EXTENSION_LIMIT_REACHED" },
    );
  }

  const nextNewSignups = applyAll
    ? true
    : allowNewSignups !== null
    ? allowNewSignups
    : current.allowNewSignups;
  const nextSmart = applyAll
    ? true
    : allowSmartBroadening !== null
    ? allowSmartBroadening
    : current.allowSmartBroadening;
  const nextUsed = current.extensionDaysUsed + appliedExtend;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const sched = computeExtendedScheduleEdge(ad, appliedExtend, nowMs);

  const prevStage = Number(ad.broadening_stage || 0) >= 2 ? 2 : Number(ad.broadening_stage || 0) === 1 ? 1 : 0;
  const prevRollover = Boolean(ad.is_rollover);
  const impressionRatio = targetImps > 0 ? Math.min(1, deliveredImps / targetImps) : 1;
  let nextStage = prevStage;
  let nextRollover = prevRollover;
  let resetRollover = false;
  if (sched.durationRatioAfter < 0.8) {
    resetRollover = prevRollover || prevStage > 0;
    nextStage = 0;
    nextRollover = false;
  } else if (sched.durationRatioAfter < 1.0) {
    resetRollover = prevRollover || prevStage >= 2;
    nextRollover = false;
    if ((!nextSmart && !nextNewSignups) || impressionRatio >= 0.8) {
      nextStage = 0;
    } else if (nextStage >= 2) {
      nextStage = 1;
    }
  }

  const exitedRollover = prevRollover && !nextRollover;
  const inRolloverExtRequired =
    sched.durationRatioAfter >= 1.0 &&
    appliedExtend === 0 &&
    (nextNewSignups !== current.allowNewSignups || nextSmart !== current.allowSmartBroadening);
  const nextRolloverStartedAt = nextRollover ? ad.rollover_started_at ?? null : null;
  const nextRolloverNotifiedAt = nextRollover ? ad.rollover_notified_at ?? null : null;
  const patch: Record<string, unknown> = {
    campaign_days: sched.nextCampaignDays,
    scheduled_end_at: new Date(sched.nextEndMs).toISOString(),
    is_rollover: nextRollover,
    rollover_started_at: nextRolloverStartedAt,
    ...(exitedRollover ? { rollover_notified_at: null } : {}),
    broadening_stage: nextStage,
    extension_days_used: nextUsed,
    allow_new_signups: nextNewSignups,
    allow_smart_broadening: nextSmart,
    broadening_control_updated_at: nowIso,
  };

  const [actRes, addsRes] = await Promise.all([
    supabase.from("addsactive").update(patch).eq("id", cleanAdId),
    supabase.from("adds").update(patch).eq("id", cleanAdId),
  ]);
  if (actRes?.error) {
    if (isMissingDeliveryControlColumnErrorEdge(actRes.error)) {
      return errorResponse("Delivery control migration has not been applied yet.", 503, {
        code: "MIGRATION_PENDING",
      });
    }
    return errorResponse("Failed to update delivery settings.", 500);
  }
  if (addsRes?.error) {
    console.warn("update_delivery_control mirror update to adds failed:", addsRes.error.message);
  }

  const ownerEmail = String(ad.user_email || emailLower).toLowerCase().trim() || emailLower;
  const shouldWarmNewSignup = nextNewSignups && !nextSmart;
  const countryMeta =
    typeof ad.country === "string" || Array.isArray(ad.country)
      ? (ad.country as string | string[])
      : null;
  await invalidateEdgeAdCaches(cleanAdId, ownerEmail, {
    adType: ad.ad_type,
    country: countryMeta,
    enqueueNewSignupSupply: shouldWarmNewSignup,
    exitedRollover,
  });
  if (shouldWarmNewSignup) {
    scheduleEdgeSupplyWarmup(
      { id: cleanAdId, country: countryMeta, targeting_all: Boolean(ad.targeting_all) },
      supabase,
    );
  }

  return jsonResponse({
    success: true,
    adId: cleanAdId,
    campaign_days: sched.nextCampaignDays,
    scheduled_end_at: new Date(sched.nextEndMs).toISOString(),
    extension_days_used: nextUsed,
    remaining_extension_days: Math.max(0, MAX_AD_TOTAL_EXTENSION_DAYS - nextUsed),
    applied_extend_days: appliedExtend,
    allow_new_signups: nextNewSignups,
    allow_smart_broadening: nextSmart,
    broadening_control_updated_at: nowIso,
    is_rollover: nextRollover,
    rollover_started_at: nextRolloverStartedAt,
    rollover_notified_at: nextRolloverNotifiedAt,
    broadening_stage: nextStage,
    reset_rollover: resetRollover,
    exited_rollover: exitedRollover,
    in_rollover_extension_required: inRolloverExtRequired,
    message:
      appliedExtend > 0
        ? `Campaign extended by ${appliedExtend} ${appliedExtend === 1 ? "day" : "days"} and delivery settings saved.`
        : inRolloverExtRequired
        ? "Preferences saved, but this campaign is still in Rollover Mode. Extend by +1 to +3 days to exit rollover and apply these settings."
        : "Delivery & broadening settings saved.",
  });
}

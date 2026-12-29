import { NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { isExemptFromBarriersAndInactivity } from "../adminHelper";
import { incrementCachedMutualCount, invalidateCachedProfile } from "@/lib/utils/cache";
import { bufferAdMutualImpression } from "@/lib/impressionBuffer";
import { REDIS_KEY_MUTUAL_ADDS, resolveBufferShardKey } from "@/lib/impressions/constants";
import { dispatchEarningWebhook } from "@/lib/webhookDispatcher";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { computeCampaignBroadeningPlan } from "@/lib/targetingEngine";
import { checkAndNotifyClickAndAtwMilestones } from "@/lib/notifications/milestoneNotifications";
import { isEmailInMutualTargets } from "@/lib/ads/mutualTargets";
import { resolveClickHouseCountry, resolveClickHouseDeviceType } from "@/lib/utils/deviceType";
import {
  analyzeGeoPipelineTail,
  extractViewerGeoFromHeaders,
  getGeoPipelinePlan,
  normalizeGeoCountryCode,
  normalizeGeoRegionCode,
  queueGeoCommandsOnPipe,
} from "@/lib/ads/geoDistribution";
import { scheduleAdGeoDelta, scheduleAdGeoPatch } from "@/lib/ads/adGeoBuffer";
import { isExplicitlyDisabledMonetized } from "@/lib/utils/monetizationStatus";

export interface MutualClaimInput {
  request?: Pick<Request, "headers"> | null;
  adId: string;
  emailKey: string;
  deviceId?: string | null;
  deviceType?: string;
  country?: string;
  cachedProf?: Record<string, any> | null;
  adDetail?: Record<string, any> | null;
  progressAlreadyCounted?: boolean;
  tokenHash?: string;
}

export interface MutualClaimOutput {
  errorResponse?: NextResponse;
  updatedBalance: number | null;
  liveClicks: number;
  atomicCap?: number;
  maxCap?: number;
  attentionWorthScore?: number | null;
  milestoneNotified?: boolean;
  monetizationUnlocked?: boolean;
  atwUpgraded?: boolean;
  pacingSynced?: boolean;
}

function isMissingRecordMutualClickRpcError(err: unknown): boolean {
  const errCode = String((err as { code?: unknown } | null)?.code || "");
  const errMsg = String((err as { message?: unknown } | null)?.message || "").trim();
  return (
    /^(42883|PGRST202)$/i.test(errCode) ||
    /(?:could not find the function\b[^\n]*record_mutual_click_atomic\b|function\s+(?:public\.)?record_mutual_click_atomic\b[^\n]*does not exist|undefined function|^(?:function )?(?:does not exist|missing)$)/i.test(
      errMsg
    )
  );
}

export async function processMutualClaim(input: MutualClaimInput): Promise<MutualClaimOutput> {
  const { adId, emailKey, deviceId, adDetail } = input;
  const deviceType = input.deviceType || resolveClickHouseDeviceType(input.request);
  const geoCountry = input.country || resolveClickHouseCountry(input.request);
  const extractedGeo = extractViewerGeoFromHeaders(input.request);
  const overrideGeoCountry = input.country ? normalizeGeoCountryCode(input.country) : "XX";
  const resolvedGeoCountry =
    overrideGeoCountry !== "XX" ? overrideGeoCountry : extractedGeo.country;
  const viewerGeo = {
    country: resolvedGeoCountry,
    region: normalizeGeoRegionCode(resolvedGeoCountry, extractedGeo.region),
  };
  const progressAlreadyCounted = Boolean(input.progressAlreadyCounted);
  const mutualTokenHash = String(input.tokenHash || "").trim();
  let updatedBalance: number | null = null;
  let liveClicks = 0;
  let attentionWorthScore: number | null | undefined;
  let publisherEmail: string | null = null;
  let updatedMutualCount = 0;
  let updatedImpressionCount: number | undefined;
  let milestoneNotified = false;
  let monetizationUnlocked = false;
  let atwUpgraded = false;
  let hasCancelledResolved = false;
  let isExemptResolved = false;
  let atomicCap = 1;
  let maxCap = 3;
  let handledByRpc = false;
  let isMutualTargetViewer = isEmailInMutualTargets(adDetail?.mutual_targets, emailKey);
  let needMutualGeoView = false;
  let rpcMilestonePayload: {
    prevClicks: number;
    prevMonetized: boolean;
    prevAtwTier: unknown;
    nextMonetized: boolean;
    nextAtwTier: unknown;
  } | null = null;

  if (adDetail) {
    try {
      const plan = computeCampaignBroadeningPlan(adDetail as any);
      atomicCap = plan.effectiveUserCap;
      maxCap = plan.maxPossibleUserCap ?? atomicCap;
    } catch {}
  }

  try {
    const redisReady = isRedisReady();

    let isMissingAtomicMutualRpc = false;
    try {
      let { data: rpcData, error: rpcErr } = progressAlreadyCounted
        ? await supabaseAdmin.rpc("record_mutual_click_atomic", {
            p_ad_id: adId,
            p_user_email: emailKey,
            p_skip_ad_impression: true,
            p_skip_progress_counter: true,
          })
        : await supabaseAdmin.rpc("record_mutual_click_atomic", {
            p_ad_id: adId,
            p_user_email: emailKey,
            p_skip_ad_impression: redisReady,
          });

      // Pre-P0#3 3-arg fallback if p_skip_progress_counter is not yet deployed in Postgres
      if (rpcErr && progressAlreadyCounted && isMissingRecordMutualClickRpcError(rpcErr)) {
        const retry3 = await supabaseAdmin.rpc("record_mutual_click_atomic", {
          p_ad_id: adId,
          p_user_email: emailKey,
          p_skip_ad_impression: true,
        });
        rpcData = retry3.data;
        rpcErr = retry3.error;
      }

      if (rpcErr) {
        const errCode = String((rpcErr as { code?: unknown })?.code || "");
        const errMsg = String((rpcErr as { message?: unknown })?.message || "").trim();
        isMissingAtomicMutualRpc = isMissingRecordMutualClickRpcError(rpcErr);
        if (!isMissingAtomicMutualRpc) {
          console.error("❌ record_mutual_click_atomic failed (refusing unsafe legacy fallback):", {
            adId,
            email: emailKey,
            code: errCode,
            error: errMsg,
          });
          return {
            errorResponse: NextResponse.json(
              {
                success: false,
                code: "MUTUAL_RPC_UNAVAILABLE",
                error: "Unable to add mutual right now. Please try again shortly.",
              },
              { status: 503 }
            ),
            updatedBalance: null,
            liveClicks: 0,
          };
        }
      } else if (rpcData && typeof rpcData === "object") {
        const rpcObj = rpcData as any;
        const isAlreadyMutualRes =
          rpcObj.code === "ALREADY_MUTUAL" ||
          rpcObj.already_mutual === true ||
          rpcObj.alreadyMutual === true;
        if (rpcObj.success === false || isAlreadyMutualRes) {
          const errCode = isAlreadyMutualRes ? "ALREADY_MUTUAL" : String(rpcObj.code || "");
          const statusCode =
            errCode === "CAMPAIGN_NOT_FOUND" || errCode === "USER_NOT_FOUND"
              ? 404
              : errCode === "ALREADY_MUTUAL"
              ? 409
              : errCode === "USER_SUSPENDED" || errCode === "ACCOUNT_DEACTIVATED"
              ? 403
              : 400;
          return {
            errorResponse: NextResponse.json(
              {
                success: false,
                ...(errCode ? { code: errCode } : {}),
                ...(errCode === "ALREADY_MUTUAL" ? { alreadyMutual: true } : {}),
                error: String(
                  rpcObj.error ||
                    (errCode === "ALREADY_MUTUAL"
                      ? "You are already mutual with this advertiser."
                      : "Unable to record mutual.")
                ),
              },
              { status: statusCode }
            ),
            updatedBalance:
              rpcObj.balance !== undefined ? Number(rpcObj.balance) : null,
            liveClicks: Number(rpcObj.clicks ?? 0),
          };
        }

        if ((rpcData as any).success === true) {
          handledByRpc = true;
          updatedBalance = Number((rpcData as any).balance ?? 0);
          liveClicks = Number((rpcData as any).clicks ?? 0);
          publisherEmail = (rpcData as any).publisher_email
            ? String((rpcData as any).publisher_email).toLowerCase().trim()
            : null;
          updatedMutualCount = Number((rpcData as any).mutual_count ?? 0);
          updatedImpressionCount =
            (rpcData as any).impression_count !== undefined
              ? Number((rpcData as any).impression_count)
              : undefined;
          attentionWorthScore = (rpcData as any).attention_worth_score;
          hasCancelledResolved = Boolean((rpcData as any).has_cancelled_monetization);
          isExemptResolved = Boolean((rpcData as any).is_exempt);
          if (typeof (rpcData as any).is_mutual_target === "boolean") {
            isMutualTargetViewer = Boolean((rpcData as any).is_mutual_target);
          }
          if ((rpcData as any).user_frequency_cap) {
            const rpcCap = Math.max(1, Number((rpcData as any).user_frequency_cap));
            atomicCap = Math.max(atomicCap, rpcCap);
            maxCap = Math.max(maxCap, atomicCap);
          }

          rpcMilestonePayload = {
            prevClicks: Number((rpcData as any).prev_clicks ?? Math.max(0, liveClicks - 1)),
            prevMonetized: Boolean((rpcData as any).prev_monetized),
            prevAtwTier: (rpcData as any).prev_atw_tier,
            nextMonetized: Boolean((rpcData as any).monetized),
            nextAtwTier: (rpcData as any).atw_tier,
          };
          // Defer Redis buffer, milestone notifications, and ClickHouse streaming
          // until outside the RPC try/catch so a post-commit side-effect error can
          // NEVER falsely return 503 MUTUAL_RPC_UNAVAILABLE.
        }
      }
    } catch (atomicErr) {
      const errMsg = String((atomicErr as { message?: unknown })?.message || "").trim();
      isMissingAtomicMutualRpc = isMissingRecordMutualClickRpcError(atomicErr);
      if (!isMissingAtomicMutualRpc) {
        console.error("❌ record_mutual_click_atomic threw (refusing unsafe legacy fallback):", {
          adId,
          email: emailKey,
          error: errMsg,
        });
        return {
          errorResponse: NextResponse.json(
            {
              success: false,
              code: "MUTUAL_RPC_UNAVAILABLE",
              error: "Unable to add mutual right now. Please try again shortly.",
            },
            { status: 503 }
          ),
          updatedBalance: null,
          liveClicks: 0,
        };
      }
    }

    if (handledByRpc) {
      // Mutual+ views are FREE/SEPARATE from paid impressions: NEVER increment paid
      // buffer:{ad_impressions} or touch paid ad:budget_rem. Only increment
      // mutual_impression_count (and ClickHouse "mutual_view") when the viewer is
      // actually in mutual_targets AND used:feed_progress was not already burned,
      // so non-mutual Mutual+ clicks never inflate the advertiser's mutual reach metric.
      const recordMutualImpression = !progressAlreadyCounted && isMutualTargetViewer;
      if (recordMutualImpression) {
        if (redisReady) {
          Promise.resolve()
            .then(() => bufferAdMutualImpression(adId))
            .catch(() => {});
        }
        needMutualGeoView = true;
      }

      const clickHouseEventId = mutualTokenHash
        ? `${recordMutualImpression ? "mutual_view" : "mutual"}_${adId}_${mutualTokenHash.slice(0, 32)}`
        : undefined;
      const [milestoneRes] = await Promise.all([
        !progressAlreadyCounted && rpcMilestonePayload
          ? checkAndNotifyClickAndAtwMilestones({
              email: emailKey,
              prevClicks: rpcMilestonePayload.prevClicks,
              prevMonetized: rpcMilestonePayload.prevMonetized,
              prevAtwTier: rpcMilestonePayload.prevAtwTier as string | null | undefined,
              nextClicks: liveClicks,
              nextMonetized: rpcMilestonePayload.nextMonetized,
              nextAtwTier: rpcMilestonePayload.nextAtwTier as string | null | undefined,
              attentionWorthScore,
              isExempt: isExemptResolved,
              hasCancelled: hasCancelledResolved,
            }).catch(() => null)
          : Promise.resolve(null),
        import("@/lib/clickhouse")
          .then(({ streamImpressionsToClickHouse }) =>
            streamImpressionsToClickHouse([
              {
                ...(clickHouseEventId ? { event_id: clickHouseEventId } : {}),
                ad_id: adId,
                user_email: emailKey,
                cost_per_impression: 0,
                interaction_type: recordMutualImpression ? "mutual_view" : "mutual",
                device_type: deviceType,
                country: geoCountry,
              },
            ])
          )
          .catch(() => {}),
      ]);

      if (milestoneRes) {
        monetizationUnlocked = Boolean(milestoneRes.monetizationNotified);
        atwUpgraded = Boolean(milestoneRes.atwNotified);
        milestoneNotified = monetizationUnlocked || atwUpgraded;
      }
    }

    // DEPRECATED (pre-MAM-#2 rollout fallback only):
    // Reached strictly when `public.record_mutual_click_atomic` does not exist on the target DB.
    // Remove this block once all environments have applied MAM #2+.
    if (!handledByRpc && isMissingAtomicMutualRpc) {
      const [{ data: adRow }, { data: dbUserBefore }] = await Promise.all([
        supabaseAdmin
          .from("addsactive")
          .select("id, user_email, impression_count, mutual_adds_count, mutual_targets, user_frequency_cap, impressions, cost_per_impression, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, is_admin_post, is_paused, completed_at")
          .eq("id", adId)
          .maybeSingle(),
        supabaseAdmin
          .from("users")
          .select(
            "id, balance, monetization_clicks, monetized, has_cancelled_monetization, atw_tier, attention_worth_score, is_affiliate, is_career, mutuals, mutual_count"
          )
          .eq("email", emailKey)
          .maybeSingle(),
      ]);

      if (!adRow || adRow.is_paused || adRow.completed_at) {
        return {
          errorResponse: NextResponse.json(
            { success: false, error: "Active campaign not found." },
            { status: 404 }
          ),
          updatedBalance: null,
          liveClicks: 0,
        };
      }

      publisherEmail = adRow.user_email ? String(adRow.user_email).toLowerCase().trim() : null;
      if (publisherEmail && publisherEmail === emailKey) {
        return {
          errorResponse: NextResponse.json(
            { success: false, error: "You cannot add mutual from your own advertisement." },
            { status: 400 }
          ),
          updatedBalance: null,
          liveClicks: 0,
        };
      }

      // Security (C-16): Normalize existing mutuals before checking ALREADY_MUTUAL / 50-mutual cap
      const existingMutualsBefore = Array.isArray(dbUserBefore?.mutuals)
        ? dbUserBefore.mutuals.map((m: any) => String(m).toLowerCase().trim()).filter(Boolean)
        : [];
      const currentMutualCountBefore = Math.max(
        Number(dbUserBefore?.mutual_count || 0),
        existingMutualsBefore.length
      );

      // Stop ALREADY_MUTUAL click farming on fallback path too
      if (publisherEmail && existingMutualsBefore.includes(publisherEmail)) {
        return {
          errorResponse: NextResponse.json(
            {
              success: false,
              code: "ALREADY_MUTUAL",
              alreadyMutual: true,
              error: "You are already mutual with this advertiser.",
            },
            { status: 409 }
          ),
          updatedBalance: Number(dbUserBefore?.balance ?? 0),
          liveClicks: Number(dbUserBefore?.monetization_clicks ?? 0),
        };
      }

      // Security (C-16): Enforce 50-mutual cap before mutating mutuals
      if (
        publisherEmail &&
        !existingMutualsBefore.includes(publisherEmail) &&
        currentMutualCountBefore >= 50
      ) {
        return {
          errorResponse: NextResponse.json(
            { success: false, code: "MUTUAL_LIMIT_REACHED", error: "Mutual limit reached (50 max)." },
            { status: 400 }
          ),
          updatedBalance: Number(dbUserBefore?.balance ?? 0),
          liveClicks: Number(dbUserBefore?.monetization_clicks ?? 0),
        };
      }

      let legacyRpcSucceeded = false;
      try {
        console.warn(
          "[processMutualClaim] DEPRECATED legacy handle_mutual_click fallback invoked (record_mutual_click_atomic missing)",
          { adId, email: emailKey }
        );
        const legacyRes = await supabaseAdmin.rpc("handle_mutual_click", {
          p_ad_id: adId,
          p_user_email: emailKey,
        });
        const legacyData = legacyRes?.data;
        if (!legacyRes?.error && (legacyData === -1 || legacyData === -2)) {
          return {
            errorResponse: NextResponse.json(
              {
                success: false,
                code: "USER_SUSPENDED",
                error: "Account is currently suspended.",
              },
              { status: 403 }
            ),
            updatedBalance: Number(dbUserBefore?.balance ?? 0),
            liveClicks: Number(dbUserBefore?.monetization_clicks ?? 0),
          };
        }
        if (!legacyRes?.error && legacyData === -3) {
          return {
            errorResponse: NextResponse.json(
              {
                success: false,
                code: "CAMPAIGN_CAP_REACHED",
                error: "Ad view limit reached or frequency capped.",
              },
              { status: 400 }
            ),
            updatedBalance: Number(dbUserBefore?.balance ?? 0),
            liveClicks: Number(dbUserBefore?.monetization_clicks ?? 0),
          };
        }
        legacyRpcSucceeded = Boolean(
          !legacyRes?.error &&
            (legacyData === true || (typeof legacyData === "number" && legacyData > 0))
        );
      } catch {
        legacyRpcSucceeded = false;
      }

      const { data: dbUserAfter } = await supabaseAdmin
        .from("users")
        .select(
          "id, balance, monetization_clicks, monetized, has_cancelled_monetization, atw_tier, attention_worth_score, is_affiliate, is_career, mutuals, mutual_count"
        )
        .eq("email", emailKey)
        .maybeSingle();

      const userRow = dbUserAfter || dbUserBefore;
      if (userRow) {
        const prevClicks = Number(dbUserBefore?.monetization_clicks || 0);
        const afterClicks = Number(userRow.monetization_clicks || 0);
        const isExemptMut = isExemptFromBarriersAndInactivity(emailKey, userRow as any);
        const hasCancelledMut = Boolean((userRow as any).has_cancelled_monetization);
        const isDisabledMut = isExplicitlyDisabledMonetized(userRow.monetized);
        const nextClicks = hasCancelledMut || progressAlreadyCounted
          ? prevClicks
          : afterClicks > prevClicks
          ? afterClicks
          : prevClicks + 1;
        const rawMutuals = Array.isArray(userRow.mutuals)
          ? userRow.mutuals.map((m: any) => String(m).toLowerCase().trim()).filter(Boolean)
          : [];
        if (publisherEmail && !rawMutuals.includes(publisherEmail) && rawMutuals.length < 50) {
          rawMutuals.push(publisherEmail);
        }
        const nextMutualCount = Math.min(50, Math.max(Number(userRow.mutual_count || 0), rawMutuals.length));
        isExemptResolved = isExemptMut;
        hasCancelledResolved = hasCancelledMut;
        attentionWorthScore = (userRow as any).attention_worth_score;
        const mutTier = computeAtwTierDetails(
          nextClicks,
          (userRow as any).atw_tier,
          isExemptMut,
          attentionWorthScore
        );
        const nextMonetized =
          !hasCancelledMut &&
          !isDisabledMut &&
          (isExemptMut ||
            userRow.monetized === true ||
            userRow.monetized === "true" ||
            userRow.monetized === "yes" ||
            userRow.monetized === "1" ||
            userRow.monetized === "t" ||
            nextClicks >= 500);

        const prevMonetized = Boolean(
          dbUserBefore &&
            !hasCancelledMut &&
            !isExplicitlyDisabledMonetized(dbUserBefore.monetized) &&
            (dbUserBefore.monetized === true ||
              dbUserBefore.monetized === "true" ||
              dbUserBefore.monetized === "yes" ||
              dbUserBefore.monetized === "1" ||
              dbUserBefore.monetized === "t")
        );

        const mutUpdatePayload: Record<string, unknown> = {
          mutuals: rawMutuals,
          mutual_count: nextMutualCount,
          ...(hasCancelledMut
            ? isDisabledMut
              ? {}
              : { monetized: "false" }
            : progressAlreadyCounted
            ? {}
            : {
                monetization_clicks: nextClicks,
                atw_tier: mutTier.tierCode,
                ...(!isDisabledMut && nextMonetized ? { monetized: "true" } : {}),
                ...(!isDisabledMut && nextMonetized && !prevMonetized
                  ? { monetized_at: new Date().toISOString() }
                  : {}),
              }),
          last_active_at: new Date().toISOString(),
        };
        let mutUpdateQuery: any = supabaseAdmin
          .from("users")
          .update(mutUpdatePayload)
          .eq("id", userRow.id);
        if (mutUpdatePayload.monetized !== undefined && typeof mutUpdateQuery?.or === "function") {
          mutUpdateQuery = mutUpdateQuery.or("monetized.is.null,monetized.neq.no");
        }
        await mutUpdateQuery;

        const milestoneRes = !progressAlreadyCounted
          ? await checkAndNotifyClickAndAtwMilestones({
              email: emailKey,
              prevClicks,
              prevMonetized,
              prevAtwTier: (dbUserBefore as any)?.atw_tier,
              nextClicks,
              nextMonetized,
              nextAtwTier: mutTier.tierCode,
              attentionWorthScore,
              isExempt: isExemptMut,
              hasCancelled: hasCancelledMut,
            }).catch(() => null)
          : null;

        if (milestoneRes) {
          monetizationUnlocked = Boolean(milestoneRes.monetizationNotified);
          atwUpgraded = Boolean(milestoneRes.atwNotified);
          milestoneNotified = monetizationUnlocked || atwUpgraded;
        }

        updatedBalance = Number(userRow.balance) || 0;
        liveClicks = nextClicks;
        updatedMutualCount = nextMutualCount;
      }

      if (adRow) {
        isMutualTargetViewer = isEmailInMutualTargets((adRow as any).mutual_targets, emailKey);
        try {
          const plan = computeCampaignBroadeningPlan(adRow as any);
          atomicCap = plan.effectiveUserCap;
          maxCap = plan.maxPossibleUserCap ?? atomicCap;
        } catch {
          atomicCap = Math.max(1, Number((adRow as any).user_frequency_cap || 1));
          maxCap = atomicCap;
        }
        const nextMutAdds = Number(adRow.mutual_adds_count || 0) + 1;
        updatedImpressionCount = Number(adRow.impression_count || 0);
        // Only increment mutual_impression_count when the viewer is in mutual_targets and
        // progress was not already counted. Only increment mutual_adds_count if legacy
        // handle_mutual_click did not already increment it. NEVER increment paid impression_count.
        const recordFallbackMutualImpression = !progressAlreadyCounted && isMutualTargetViewer;
        // Legacy handle_mutual_click does not record geo views, so track mutual geo views
        // regardless of whether legacyRpcSucceeded is true or false.
        if (recordFallbackMutualImpression) {
          needMutualGeoView = true;
        }
        if (!legacyRpcSucceeded) {
          if (redisReady) {
            if (recordFallbackMutualImpression) {
              bufferAdMutualImpression(adId).catch(() => {});
            }
            if (typeof (redisConnection as any).hincrby === "function") {
              redisConnection
                .hincrby(resolveBufferShardKey(REDIS_KEY_MUTUAL_ADDS, adId), adId, 1)
                .catch(() => {});
            } else {
              supabaseAdmin
                .from("addsactive")
                .update({ mutual_adds_count: nextMutAdds })
                .eq("id", adId)
                .then(() => {}, () => {});
              supabaseAdmin
                .from("adds")
                .update({ mutual_adds_count: nextMutAdds })
                .eq("id", adId)
                .then(() => {}, () => {});
            }
          } else {
            if (recordFallbackMutualImpression) {
              bufferAdMutualImpression(adId).catch(() => {});
            }
            await Promise.all([
              supabaseAdmin
                .from("addsactive")
                .update({ mutual_adds_count: nextMutAdds })
                .eq("id", adId),
              supabaseAdmin
                .from("adds")
                .update({ mutual_adds_count: nextMutAdds })
                .eq("id", adId),
            ]);
          }
        }
      }

      const emitFallbackMutualView = !progressAlreadyCounted && isMutualTargetViewer;
      const fallbackChEventId = mutualTokenHash
        ? `${emitFallbackMutualView ? "mutual_view" : "mutual"}_${adId}_${mutualTokenHash.slice(0, 32)}`
        : undefined;
      const { streamImpressionsToClickHouse } = await import("@/lib/clickhouse");
      streamImpressionsToClickHouse([
        {
          ...(fallbackChEventId ? { event_id: fallbackChEventId } : {}),
          ad_id: adId,
          user_email: emailKey,
          cost_per_impression: 0,
          interaction_type: emitFallbackMutualView ? "mutual_view" : "mutual",
          device_type: deviceType,
          country: geoCountry,
        },
      ]).catch(() => {});
    }
  } catch (mErr) {
    console.error("❌ DB mutual error in /api/earn:", mErr);
  }

  const shouldTrackMutualViewFreq = !progressAlreadyCounted && isMutualTargetViewer;
  let mutualGeoCommitted = false;
  if (isRedisReady()) {
    const mutualNowIso = new Date().toISOString();
    const mutualToday = mutualNowIso.slice(0, 10);
    try {
      const pipe =
        typeof (redisConnection as any).pipeline === "function"
          ? redisConnection.pipeline()
          : null;
      if (pipe && typeof (pipe as any).set === "function" && typeof (pipe as any).del === "function") {
        let cmdCount = 0;
        // Never bump user:live_clicks:v2 for cancelled users or when progress was already counted.
        if (!hasCancelledResolved && !progressAlreadyCounted) {
          pipe.set(`user:live_clicks:v2:${emailKey}`, String(liveClicks), "EX", 86400 * 30);
          cmdCount++;
        }
        // NOTE: record_mutual_click_atomic already increments mutual_adds_count by +1
        // atomically in Postgres regardless of p_skip_ad_impression — do NOT also HINCRBY
        // buffer:{ad_mutual_adds} here (prevents +2 double-counting).
        // Only bump user:freq* / user:last_viewed for mutual target views so non-mutual
        // Mutual+ clicks never frequency-cap a subsequent paid /api/seen or Earn+ impression.
        if (shouldTrackMutualViewFreq && typeof (pipe as any).hincrby === "function") {
          pipe.hincrby(`user:freq:${emailKey}:${mutualToday}`, adId, 1);
          cmdCount++;
          pipe.expire(`user:freq:${emailKey}:${mutualToday}`, 86400 * 2);
          cmdCount++;
          pipe.hincrby(`user:freq_lifetime:${emailKey}`, adId, 1);
          cmdCount++;
          pipe.expire(`user:freq_lifetime:${emailKey}`, 86400 * 60);
          cmdCount++;
        }
        if (shouldTrackMutualViewFreq && typeof (pipe as any).hset === "function") {
          pipe.hset(`user:last_viewed:${emailKey}`, adId, mutualNowIso);
          cmdCount++;
          pipe.expire(`user:last_viewed:${emailKey}`, 86400 * 60);
          cmdCount++;
        }
        pipe.del(`monetize:status:v2:${emailKey}`);
        cmdCount++;
        pipe.del(`monetize:status:${emailKey}`);
        cmdCount++;
        pipe.del(`user:profile:${emailKey}`);
        cmdCount++;
        // Append geo commands AFTER del so existing pipeline ordering stays intact (0 extra RTTs).
        const geoPlan = needMutualGeoView
          ? getGeoPipelinePlan(adId, viewerGeo, "view", 1)
          : null;
        const geoStartIdx = cmdCount;
        let queuedGeo = false;
        if (needMutualGeoView && geoPlan) {
          queuedGeo = queueGeoCommandsOnPipe(pipe, adId, viewerGeo, "view", 1);
        }
        const pipeRes = await pipe.exec().catch(() => null);
        if (queuedGeo && geoPlan && Array.isArray(pipeRes) && pipeRes.length >= geoStartIdx) {
          const geoTail =
            pipeRes.length > geoStartIdx
              ? pipeRes.slice(geoStartIdx, geoStartIdx + geoPlan.cmdCount)
              : [];
          const geoCheck = analyzeGeoPipelineTail(geoPlan, geoTail);
          if (geoCheck.allCommitted) {
            mutualGeoCommitted = true;
          } else if (geoCheck.succeeded.country || geoCheck.succeeded.region) {
            scheduleAdGeoPatch(adId, viewerGeo, "view", {
              country: geoCheck.missing.country,
              region: geoCheck.missing.region,
              dirty: geoCheck.missing.dirty,
              delta: 1,
            });
            mutualGeoCommitted = true;
          }
        }
        await Promise.all([
          incrementCachedMutualCount(emailKey).catch(() => {}),
          invalidateCachedProfile(emailKey).catch(() => {}),
        ]);
      } else {
        await Promise.all([
          incrementCachedMutualCount(emailKey),
          !hasCancelledResolved && !progressAlreadyCounted
            ? redisConnection.set(`user:live_clicks:v2:${emailKey}`, String(liveClicks), "EX", 86400 * 30).catch(() => {})
            : Promise.resolve(),
          shouldTrackMutualViewFreq && typeof (redisConnection as any).hincrby === "function"
            ? redisConnection.hincrby(`user:freq:${emailKey}:${mutualToday}`, adId, 1).catch(() => {})
            : Promise.resolve(),
          shouldTrackMutualViewFreq && typeof (redisConnection as any).expire === "function"
            ? redisConnection.expire(`user:freq:${emailKey}:${mutualToday}`, 86400 * 2).catch(() => {})
            : Promise.resolve(),
          shouldTrackMutualViewFreq && typeof (redisConnection as any).hincrby === "function"
            ? redisConnection.hincrby(`user:freq_lifetime:${emailKey}`, adId, 1).catch(() => {})
            : Promise.resolve(),
          shouldTrackMutualViewFreq && typeof (redisConnection as any).expire === "function"
            ? redisConnection.expire(`user:freq_lifetime:${emailKey}`, 86400 * 60).catch(() => {})
            : Promise.resolve(),
          shouldTrackMutualViewFreq && typeof (redisConnection as any).hset === "function"
            ? redisConnection.hset(`user:last_viewed:${emailKey}`, adId, mutualNowIso).catch(() => {})
            : Promise.resolve(),
          shouldTrackMutualViewFreq && typeof (redisConnection as any).expire === "function"
            ? redisConnection.expire(`user:last_viewed:${emailKey}`, 86400 * 60).catch(() => {})
            : Promise.resolve(),
          redisConnection.del(`monetize:status:v2:${emailKey}`).catch(() => {}),
          redisConnection.del(`monetize:status:${emailKey}`).catch(() => {}),
          redisConnection.del(`user:profile:${emailKey}`).catch(() => {}),
        ]);
      }
    } catch {}
  }

  if (needMutualGeoView && !mutualGeoCommitted) {
    scheduleAdGeoDelta(adId, viewerGeo, "view");
  }

  dispatchEarningWebhook({
    event: "ad.mutual_added",
    timestamp: Date.now(),
    data: {
      userEmail: emailKey,
      adId,
      amount: 0,
      newBalance: updatedBalance ?? 0,
      clicks: liveClicks,
      monetized: !hasCancelledResolved && (liveClicks >= 500 || isExemptResolved),
      impressionCount: updatedImpressionCount,
      mutualAdded: publisherEmail,
      mutualCount: updatedMutualCount,
      deviceId: deviceId || null,
    },
  }).catch(() => {});

  return {
    updatedBalance,
    liveClicks,
    atomicCap,
    maxCap,
    attentionWorthScore,
    milestoneNotified,
    monetizationUnlocked,
    atwUpgraded,
    // Skip syncPacingAndSeenSet unless this Mutual+ call actually recorded a mutual target view.
    pacingSynced: !shouldTrackMutualViewFreq,
  };
}

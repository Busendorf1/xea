// lib/payment/processPayment.ts
import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "../redis/clusterKeys";
import { clampFrequencyCap } from "../ads/frequencyCap";
import { syncBiddedAdActivation } from "../ads/biddedAdsSync";
import {
  convertUsdToNgn,
  getCanonicalHighlightFloorRateNgn,
  getLocalizedAdFloorRate,
  getUserCurrency,
} from "../utils/currency";
import {
  applyHighlightBoostUpdate,
  processHighlightSubmissionPayment,
  processPublishHighlightPayment,
  sendIdempotentNotification,
} from "./processPaymentHighlights";
import {
  finalizePublishedAdActivation,
  invalidatePostPaymentCaches,
  persistBoostedAdAndSync,
  persistExtendedSubmittedAdFields,
  validateAndSubmitAdCampaignRpc,
  verifyModerationWindowAndBuildActiveAd,
} from "./processPaymentAdActions";
import {
  ACTIVE_AD_PRESERVED_SELECT_COLS,
  isMissingColumnSelectError,
  mergeActiveAdEditCounters,
} from "../ads/activeEditMerge";
import { normalizeMutualTargets } from "../ads/mutualTargets";
import { resolveUserIdByEmail } from "../auth/userIdResolver";

const RELEASE_PROC_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export async function processSuccessfulPayment(
  reference: string,
  metadata: Record<string, unknown>,
  paidAmount?: number
) {
  // Distributed Redis mutex with owner token (secondary fast-path; Postgres atomic status claim below is authoritative)
  const procLockKey = `lock:payment_proc:${reference}`;
  const procLockToken = crypto.randomUUID();
  let procLockAcquired = false;
  if (isRedisReady()) {
    try {
      const acquired = await redisConnection.set(procLockKey, procLockToken, "EX", 60, "NX");
      if (!acquired) {
        console.log(`ℹ️ Payment ${reference} is currently being processed by another worker.`);
        return { alreadyProcessed: true };
      }
      procLockAcquired = true;
    } catch (lockErr) {
      console.warn("⚠️ Redis lock unavailable in processSuccessfulPayment; relying on atomic DB claim:", lockErr);
    }
  }

  let claimedByWorker = false;
  let completedSuccessfully = false;

  try {
    // 1. Fetch authoritative server-recorded payment row (fail closed if unknown reference)
    const { data: existingPayment, error: fetchError } = await supabaseAdmin
      .from("payments")
      .select("id, status, amount, user_email, type, metadata")
      .eq("reference", reference)
      .maybeSingle();

    if (fetchError) {
      console.error("❌ Error fetching payment status during processing:", fetchError);
      throw fetchError;
    }

    if (!existingPayment) {
      throw new Error(`Payment record not found for reference ${reference}`);
    }

    if (existingPayment.status === "success" || existingPayment.status === "processing") {
      console.log(
        `ℹ️ Payment with reference ${reference} has already been claimed/processed (${existingPayment.status}).`
      );
      return { alreadyProcessed: true };
    }

    // Verify gateway amount paid matches server-expected payment amount
    const expectedAmount = Number(existingPayment.amount || 0);
    if (expectedAmount > 0) {
      if (
        typeof paidAmount !== "number" ||
        !Number.isFinite(paidAmount) ||
        paidAmount <= 0 ||
        paidAmount < expectedAmount - 0.01
      ) {
        console.error(
          `❌ Payment amount mismatch in processSuccessfulPayment for ${reference}: paid=${paidAmount}, expected=${expectedAmount}`
        );
        throw new Error("Payment amount mismatch: gateway settled less than expected amount");
      }
    }

    // Atomic single-claim DB status transition: prevents double fulfillment if webhook & verify race without Redis
    const { data: claimedRow, error: claimError } = await supabaseAdmin
      .from("payments")
      .update({ status: "processing" })
      .eq("reference", reference)
      .in("status", ["pending", "failed"])
      .select("id")
      .maybeSingle();

    if (claimError) {
      throw claimError;
    }
    if (!claimedRow) {
      return { alreadyProcessed: true };
    }
    claimedByWorker = true;

    // Security (C-07): DB-recorded existingPayment.metadata is strictly authoritative over gateway metadata
    const mergedMetadata = { ...(metadata || {}), ...(existingPayment.metadata || {}) };
    const type = (existingPayment.type || mergedMetadata.type) as string | undefined;
    const rawUserEmail = (existingPayment.user_email ||
      mergedMetadata.user_email ||
      mergedMetadata.userEmail ||
      mergedMetadata.email) as string | undefined;
    const user_email = rawUserEmail ? rawUserEmail.toLowerCase().trim() : undefined;
    if (!type || !user_email) {
      throw new Error("Invalid payment metadata: missing type or user_email");
    }

    console.log(
      `🚀 Processing successful payment for ${user_email}, type: ${type}, reference: ${reference}`
    );

    // 2.A: Publish Approved Ad (Post-Review Direct-to-Feed)
    if (type === "publish_ad" || type === "continue_campaign") {
      const adId = (mergedMetadata.adId || mergedMetadata.ad_id || mergedMetadata.id) as string;
      if (!adId) throw new Error(`Missing adId in ${type} payment metadata`);

      const isContinue = type === "continue_campaign";
      const { data: adToPublish, error: fetchErr } = await supabaseAdmin
        .from(isContinue ? "completed_ads" : "adds")
        .select("*")
        .eq("id", adId)
        .eq("user_email", user_email)
        .maybeSingle();

      if (fetchErr) {
        throw fetchErr;
      }

      let publishedAd: any = null;
      let effectiveAdId = String(adId);
      if (!adToPublish) {
        const retryTargetId = String(
          mergedMetadata.editing_id || mergedMetadata.editingId || adId
        ).trim();
        let { data: alreadyActiveAd } = await supabaseAdmin
          .from("addsactive")
          .select("*")
          .eq("id", retryTargetId)
          .eq("user_email", user_email)
          .maybeSingle();
        if (!alreadyActiveAd && retryTargetId !== String(adId)) {
          const fallbackActive = await supabaseAdmin
            .from("addsactive")
            .select("*")
            .eq("id", adId)
            .eq("user_email", user_email)
            .maybeSingle();
          alreadyActiveAd = fallbackActive.data;
        }

        if (!alreadyActiveAd) {
          throw new Error(
            isContinue
              ? "Completed ad not found for continuation"
              : "Ad not found in review queue for publishing"
          );
        }
        publishedAd = alreadyActiveAd;
        effectiveAdId = String(alreadyActiveAd.id || retryTargetId);
      } else {
        let preservedBookmarkCount = Math.max(0, Number(adToPublish.bookmark_count || 0));
        let preservedPinCount = Math.max(0, Number(adToPublish.pin_count || 0));
        if (isContinue) {
          try {
            const { count: liveBmCount } = await supabaseAdmin
              .from("ad_bookmarks")
              .select("id", { count: "exact", head: true })
              .eq("ad_id", adId);
            if (typeof liveBmCount === "number") {
              preservedBookmarkCount = Math.max(preservedBookmarkCount, liveBmCount);
            }
          } catch {}
          try {
            if (typeof (supabaseAdmin as any)?.rpc === "function") {
              const { data: drainedPin, error: pinDrainErr } = await (supabaseAdmin as any).rpc(
                "drain_ad_pin_shards_for_ad",
                { p_ad_id: adId }
              );
              if (
                !pinDrainErr &&
                drainedPin &&
                typeof drainedPin === "object" &&
                (drainedPin as any).success !== false &&
                (drainedPin as any).found !== false &&
                typeof (drainedPin as any).pinCount === "number" &&
                Number.isFinite((drainedPin as any).pinCount)
              ) {
                preservedPinCount = Math.max(0, Number((drainedPin as any).pinCount));
              }
            }
          } catch {}
        }

        const activeAd = verifyModerationWindowAndBuildActiveAd(
          adToPublish,
          isContinue,
          preservedBookmarkCount,
          preservedPinCount
        );
        if (activeAd.display_mutual_button !== false) {
          let targets = normalizeMutualTargets(activeAd.mutual_targets, user_email);
          if (targets.length === 0 || isContinue) {
            try {
              const { data: ownerProf } = await supabaseAdmin
                .from("users")
                .select("mutuals")
                .eq("email", user_email)
                .maybeSingle();
              const fresh = normalizeMutualTargets(ownerProf?.mutuals, user_email);
              if (fresh.length > 0) targets = fresh;
            } catch {}
          }
          activeAd.mutual_targets = targets;
        } else {
          activeAd.mutual_targets = [];
        }

        const ownerUserId = await resolveUserIdByEmail(user_email);
        const targetActiveAdId =
          !isContinue && adToPublish.editing_id
            ? String(adToPublish.editing_id).trim()
            : String(adId);
        let existingActiveAd: Record<string, any> | null = null;
        if (!isContinue && targetActiveAdId) {
          let { data: activeLookup, error: activeLookupErr } = await supabaseAdmin
            .from("addsactive")
            .select(ACTIVE_AD_PRESERVED_SELECT_COLS)
            .eq("id", targetActiveAdId)
            .maybeSingle();
          if (activeLookupErr && isMissingColumnSelectError(activeLookupErr)) {
            const fbLookup = await supabaseAdmin
              .from("addsactive")
              .select("*")
              .eq("id", targetActiveAdId)
              .maybeSingle();
            activeLookup = fbLookup.data;
            activeLookupErr = fbLookup.error;
          }
          if (activeLookupErr) {
            throw activeLookupErr;
          }
          if (activeLookup && (activeLookup as any).id) {
            const existingOwner = String((activeLookup as any).user_email || "")
              .toLowerCase()
              .trim();
            if (existingOwner && existingOwner !== user_email) {
              throw new Error("Cannot edit another user's active campaign.");
            }
            existingActiveAd = activeLookup as Record<string, any>;
          }
        }

        const isFreeAdminAd =
          Boolean(adToPublish.is_admin_post) ||
          (Number(existingPayment.amount || 0) <= 0 &&
            (await import("@/lib/authHelper")).isAdminEmail(user_email));
        const activeRowForWrite: Record<string, any> = existingActiveAd
          ? mergeActiveAdEditCounters(activeAd, existingActiveAd, {
              targetId: targetActiveAdId,
              isFreeAdmin: isFreeAdminAd,
              ownerUserId,
            })
          : {
              ...activeAd,
              ...(ownerUserId ? { user_id: ownerUserId } : {}),
            };

        const { data: insertedRows, error: insertErr } = existingActiveAd
          ? await supabaseAdmin
              .from("addsactive")
              .update(activeRowForWrite)
              .eq("id", targetActiveAdId)
              .select("*")
          : await supabaseAdmin
              .from("addsactive")
              .upsert([activeRowForWrite])
              .select("*");

        if (insertErr) throw insertErr;

        const [addsDelSettled, completedDelSettled] = await Promise.allSettled([
          Promise.resolve().then(() =>
            supabaseAdmin.from("adds").delete().eq("id", adId).eq("user_email", user_email)
          ),
          isContinue
            ? Promise.resolve().then(() =>
                supabaseAdmin
                  .from("completed_ads")
                  .delete()
                  .eq("id", adId)
                  .eq("user_email", user_email)
              )
            : Promise.resolve({ error: null }),
        ]);
        const addsDelErr =
          addsDelSettled.status === "rejected"
            ? addsDelSettled.reason
            : addsDelSettled.value?.error;
        if (addsDelErr) {
          console.error(
            JSON.stringify({
              level: "error",
              event: "publish_ad_draft_delete_failed",
              adId,
              table: "adds",
              error: addsDelErr?.message || String(addsDelErr),
              timestamp: new Date().toISOString(),
            })
          );
        }
        const completedDelErr =
          completedDelSettled.status === "rejected"
            ? completedDelSettled.reason
            : completedDelSettled.value?.error;
        if (completedDelErr) {
          console.error(
            JSON.stringify({
              level: "error",
              event: "continue_campaign_archive_delete_failed",
              adId,
              table: "completed_ads",
              error: completedDelErr?.message || String(completedDelErr),
              timestamp: new Date().toISOString(),
            })
          );
        }
        if (isContinue && isRedisReady()) {
          try {
            const { data: bmRecipients } = await supabaseAdmin
              .from("ad_bookmarks")
              .select("user_email")
              .eq("ad_id", adId)
              .limit(250);
            if (Array.isArray(bmRecipients) && bmRecipients.length > 0) {
              const bmKeys = bmRecipients
                .map((r: any) => String(r?.user_email || "").toLowerCase().trim())
                .filter(Boolean)
                .flatMap((em: string) => [`bookmark:summary:${em}`, `bookmark:ids:${em}`]);
              if (bmKeys.length > 0) {
                await deleteRedisKeysClusterSafe(redisConnection, bmKeys, 200);
              }
            }
          } catch {}
        }
        publishedAd = insertedRows?.[0] || activeRowForWrite;
        effectiveAdId = String(publishedAd?.id || targetActiveAdId || adId);
      }

      await finalizePublishedAdActivation(
        effectiveAdId,
        user_email,
        publishedAd,
        effectiveAdId !== String(adId) ? [String(adId)] : undefined
      );
    }

    // 2.B: Publish Approved Highlight (Post-Review Direct-to-Feed)
    if (type === "publish_highlight") {
      await processPublishHighlightPayment(
        mergedMetadata,
        user_email,
        Number(existingPayment.amount || 0)
      );
    }

    // 2. Perform business action based on type
    if (type === "highlight") {
      await processHighlightSubmissionPayment(mergedMetadata, user_email, reference);
    } else if (type === "boost_campaign" || type === "boost" || type === "boost_highlight") {
      const {
        ad_id: rawBoostAdId,
        highlight_id: rawBoostHlId,
        additional_impressions = 0,
        additional_days = 0,
        cost_per_impression,
        newCostPerImpression,
        user_frequency_cap,
        gender,
        country,
        state,
        province,
        industry,
        interest,
      } = mergedMetadata as any;
      const ad_id = rawBoostAdId || rawBoostHlId;

      if (ad_id) {
        const boostLockKey = `lock:boost:${String(ad_id).trim()}`;
        const boostLockToken = crypto.randomUUID();
        let boostLockAcquired = false;
        if (isRedisReady() && typeof (redisConnection as any).set === "function") {
          let setRes: unknown;
          try {
            setRes = await redisConnection.set(boostLockKey, boostLockToken, "EX", 60, "NX");
          } catch (boostLockErr) {
            console.error("❌ Redis lock error acquiring lock:boost in processSuccessfulPayment:", boostLockErr);
            throw new Error("Boost lock service temporarily unavailable; please retry payment processing.");
          }
          if (!setRes) {
            throw new Error("Boost update for this campaign is currently in progress; please retry.");
          }
          boostLockAcquired = true;
        }

        let effectiveNotifRate = Number(newCostPerImpression ?? cost_per_impression ?? 35);
        try {
          const cleanOwnerEmail = String(user_email || "").toLowerCase().trim();
          let isCompletedTable = false;
          let adSourceTable: "addsactive" | "completed_ads" | "adds" = "addsactive";
          let { data: ad } = await supabaseAdmin
            .from("addsactive")
            .select("*")
            .eq("id", ad_id)
            .eq("user_email", cleanOwnerEmail)
            .maybeSingle();
          if (!ad) {
            const { data: compAd } = await supabaseAdmin
              .from("completed_ads")
              .select("*")
              .eq("id", ad_id)
              .eq("user_email", cleanOwnerEmail)
              .maybeSingle();
            if (compAd) {
              ad = compAd;
              isCompletedTable = true;
              adSourceTable = "completed_ads";
            } else {
              const { data: queueAd } = await supabaseAdmin
                .from("adds")
                .select("*")
                .eq("id", ad_id)
                .eq("user_email", cleanOwnerEmail)
                .maybeSingle();
              ad = queueAd;
              adSourceTable = "adds";
            }
          }

          if (ad) {
            const { data: advertiserRow } = await supabaseAdmin
              .from("users")
              .select("country")
              .eq("email", user_email)
              .maybeSingle();
            const advertiserCountry = advertiserRow?.country || null;
            const localizedFloorRaw = getLocalizedAdFloorRate(
              String(ad.ad_type || "individual"),
              advertiserCountry
            );
            const categoryFloorNgn =
              getUserCurrency(advertiserCountry) === "USD"
                ? convertUsdToNgn(localizedFloorRaw)
                : localizedFloorRaw;

            const explicitAdCurrency = String((mergedMetadata as any).currency ?? "")
              .trim()
              .toUpperCase();
            const rawBoostCpiInput = newCostPerImpression ?? cost_per_impression;
            const parsedBoostCpiRaw = rawBoostCpiInput ? Number(rawBoostCpiInput) : 0;
            const boostCpiNgn =
              parsedBoostCpiRaw > 0
                ? explicitAdCurrency === "USD"
                  ? convertUsdToNgn(parsedBoostCpiRaw)
                  : parsedBoostCpiRaw
                : 0;
            const currentCost = Math.max(15, Number(ad.cost_per_impression || categoryFloorNgn));
            const effectiveCost = boostCpiNgn > currentCost ? boostCpiNgn : currentCost;
            const isBiddedBoost = Boolean(ad.is_bidded) || effectiveCost > categoryFloorNgn;
            effectiveNotifRate = effectiveCost;

            const boostPaidAmount = Number(paidAmount ?? expectedAmount ?? 0);
            const addImpsNum = Math.max(0, Math.floor(Number(additional_impressions || 0)));
            const addDaysNum = Math.max(0, Math.floor(Number(additional_days || 0)));
            const targetingPatch: Record<string, any> = {};
            const updatePayload: Record<string, any> = {
              cost_per_impression: effectiveCost,
              ...(isBiddedBoost
                ? {
                    bid_price: Math.max(Number(ad.bid_price || 0), effectiveCost),
                    is_bidded: true,
                  }
                : {}),
              ...(boostPaidAmount > 0 && !ad.is_admin_post
                ? {
                    is_boosted: true,
                    boosted_amount: Number((Number(ad.boosted_amount || 0) + boostPaidAmount).toFixed(2)),
                    boosted_at: new Date().toISOString(),
                  }
                : ad.is_admin_post
                ? { total_cost: 0, boosted_amount: 0 }
                : {}),
              completed_at: null,
              is_paused: false,
            };

            if (addImpsNum > 0) {
              updatePayload.impressions = Number(ad.impressions || 100) + addImpsNum;
            }
            if (addDaysNum > 0) {
              const { computeExtendedSchedule } = await import("@/lib/ads/deliveryControl");
              const nextTargetImps = Number(updatePayload.impressions ?? ad.impressions ?? 100);
              const deliveredImps = Math.max(0, Number(ad.impression_count || 0));
              const impRatio = nextTargetImps > 0 ? Math.min(1, deliveredImps / nextTargetImps) : 1;
              const sched = computeExtendedSchedule(ad, addDaysNum, Date.now());
              const prevStage =
                Number(ad.broadening_stage || 0) >= 2
                  ? 2
                  : Number(ad.broadening_stage || 0) === 1
                  ? 1
                  : 0;
              const prevRollover = Boolean(ad.is_rollover);
              const allowNew = Boolean(ad.allow_new_signups);
              const allowSmart = ad.allow_smart_broadening !== false;
              let nextStage = prevStage;
              let nextRollover = prevRollover;
              if (sched.durationRatioAfter < 0.8) {
                nextStage = 0;
                nextRollover = false;
              } else if (sched.durationRatioAfter < 1.0) {
                nextRollover = false;
                if ((!allowSmart && !allowNew) || impRatio >= 0.8) {
                  nextStage = 0;
                } else if (nextStage >= 2) {
                  nextStage = 1;
                }
              }
              updatePayload.campaign_days = Math.min(365, sched.nextCampaignDays);
              updatePayload.scheduled_end_at = new Date(sched.nextEndMs).toISOString();
              updatePayload.is_rollover = nextRollover;
              updatePayload.broadening_stage = nextStage;
              if (!nextRollover) {
                updatePayload.rollover_started_at = null;
                if (prevRollover) {
                  updatePayload.rollover_notified_at = null;
                }
              }
            }
            if (
              user_frequency_cap !== undefined &&
              Number.isFinite(Number(user_frequency_cap)) &&
              Number(user_frequency_cap) > 0
            ) {
              const clampedFreq = clampFrequencyCap(user_frequency_cap, 1);
              updatePayload.user_frequency_cap = clampedFreq;
              targetingPatch.user_frequency_cap = clampedFreq;
            }
            if (gender) {
              updatePayload.gender = gender;
              targetingPatch.gender = gender;
            }
            if (country !== undefined) {
              updatePayload.country = country;
              targetingPatch.country = country;
            }
            if (state !== undefined) {
              updatePayload.state = state;
              targetingPatch.state = state;
            }
            if (province !== undefined) {
              updatePayload.province = province;
              targetingPatch.province = province;
            }
            if (industry) {
              const normInd = Array.isArray(industry) ? industry : [industry];
              updatePayload.industry = normInd;
              targetingPatch.industry = normInd;
            }
            if (interest) {
              const normInt = Array.isArray(interest) ? interest : [interest];
              updatePayload.interest = normInt;
              targetingPatch.interest = normInt;
            }

            await persistBoostedAdAndSync({
              ad_id: String(ad_id),
              user_email,
              ad,
              updatePayload,
              isCompletedTable,
              isBiddedBoost,
              effectiveCost,
              sourceTable: adSourceTable,
              reference,
              addImpressionsNum: addImpsNum,
              addDaysNum,
              boostAmount: boostPaidAmount,
              patch: targetingPatch,
            });
          } else {
            // Check highlight tables
            let hlSourceTable: "newsactive" | "news" = "newsactive";
            let { data: hl } = await supabaseAdmin
              .from("newsactive")
              .select("*")
              .eq("id", ad_id)
              .eq("user_email", user_email)
              .maybeSingle();
            if (!hl) {
              const { data: qHl } = await supabaseAdmin
                .from("news")
                .select("*")
                .eq("id", ad_id)
                .eq("user_email", user_email)
                .maybeSingle();
              hl = qHl;
              hlSourceTable = "news";
            }

            if (hl) {
              const { data: hlUserRow } = await supabaseAdmin
                .from("users")
                .select("country")
                .eq("email", cleanOwnerEmail)
                .maybeSingle();
              const hlType =
                String(hl.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status";
              const curRetargetCap =
                hlType === "feed"
                  ? Math.max(1, Math.min(3, Math.floor(Number(hl.daily_retarget_cap || 1))))
                  : 1;
              const nextRetargetCap =
                hlType === "feed"
                  ? Math.max(
                      1,
                      Math.min(
                        3,
                        Math.floor(
                          Number(
                            mergedMetadata.dailyRetargetCap ??
                              mergedMetadata.daily_retarget_cap ??
                              curRetargetCap
                          )
                        )
                      )
                    )
                  : 1;
              const hlPricingCountry = hlUserRow?.country || null;
              let hlFloorNgn = getCanonicalHighlightFloorRateNgn(hlPricingCountry, hlType);
              if (hlType === "feed") {
                for (let i = 1; i < nextRetargetCap; i++)
                  hlFloorNgn = Number((hlFloorNgn * 2.75).toFixed(2));
              }
              const currentRate =
                hl.is_bidded && hl.bid_price ? Math.max(hlFloorNgn, Number(hl.bid_price)) : hlFloorNgn;
              const currentHlDays = Math.max(1, Math.min(90, Math.floor(Number(hl.campaign_days || 1))));
              const addHlDaysNum = Math.max(0, Math.floor(Number(additional_days || 0)));
              const totalHlDays = Math.max(1, Math.min(90, currentHlDays + addHlDaysNum));
              const canonicalPriorityNgnRaw = Number(mergedMetadata.custom_priority_bid_ngn ?? 0);
              const customPriorityRaw = Number(
                mergedMetadata.customPriorityBid ?? mergedMetadata.custom_priority_bid ?? 0
              );
              const customPriorityLocal =
                Number.isFinite(customPriorityRaw) && customPriorityRaw > 0 ? customPriorityRaw : 0;
              const explicitPriorityCurrency = String(
                mergedMetadata.custom_priority_bid_currency ?? mergedMetadata.currency ?? ""
              )
                .trim()
                .toUpperCase();
              const isExplicitUsdPriority = explicitPriorityCurrency === "USD";
              const customPriorityNgn =
                Number.isFinite(canonicalPriorityNgnRaw) && canonicalPriorityNgnRaw > 0
                  ? canonicalPriorityNgnRaw
                  : customPriorityLocal > 0 && isExplicitUsdPriority
                  ? convertUsdToNgn(customPriorityLocal)
                  : customPriorityLocal;
              const amortizedPriorityPerDay =
                customPriorityNgn > 0 ? Number((customPriorityNgn / totalHlDays).toFixed(2)) : 0;
              const requestedRateRaw = Number(mergedMetadata.newBidPrice ?? cost_per_impression ?? 0);
              const explicitHlRateCurrency = String((mergedMetadata as any).currency ?? "")
                .trim()
                .toUpperCase();
              const requestedRate =
                Number.isFinite(requestedRateRaw) && requestedRateRaw > 0
                  ? explicitHlRateCurrency === "USD"
                    ? convertUsdToNgn(requestedRateRaw)
                    : requestedRateRaw
                  : 0;
              const rawEffectiveRate =
                customPriorityNgn > 0
                  ? Number((Math.max(currentRate, hlFloorNgn) + amortizedPriorityPerDay).toFixed(2))
                  : requestedRate > currentRate
                  ? requestedRate
                  : currentRate;
              const hlBoostPaidNgn = Number(paidAmount ?? expectedAmount ?? 0);
              const maxFundedRate = Number(
                (((Number(hl.total_cost || 0) + Number(hl.boosted_amount || 0) + hlBoostPaidNgn + 1) / totalHlDays)).toFixed(2)
              );
              const effectiveRate = hl.is_admin_post
                ? 0
                : Math.max(hlFloorNgn, Math.min(rawEffectiveRate, Math.max(currentRate, maxFundedRate)));
              effectiveNotifRate = effectiveRate;

              await applyHighlightBoostUpdate({
                ad_id: String(ad_id),
                user_email,
                hl,
                nextRetargetCap,
                hlFloorNgn,
                effectiveRate,
                additional_days: addHlDaysNum,
                hlBoostPaid: hlBoostPaidNgn,
                country,
                state,
                province,
                interest,
                sourceTable: hlSourceTable,
                reference,
              });
            }
          }

          await sendIdempotentNotification(
            user_email,
            type === "boost_highlight" ? "Highlight Boosted" : "Campaign Boosted",
            `Priority boost active at ₦${effectiveNotifRate.toLocaleString()}.`
          );
        } finally {
          if (boostLockAcquired) {
            if (typeof (redisConnection as any).eval === "function") {
              await redisConnection
                .eval(RELEASE_PROC_LOCK_LUA, 1, boostLockKey, boostLockToken)
                .catch(() => {});
            } else {
              await redisConnection.del(boostLockKey).catch(() => {});
            }
          }
        }
      }
    } else if (type === "ad") {
      const adData = mergedMetadata.adData as Record<string, unknown> | undefined;
      if (!adData) {
        throw new Error("Ad data missing from payment metadata");
      }

      const { isBidded, bidPrice, effectiveRate, cleanOwnerEmail } =
        await validateAndSubmitAdCampaignRpc(adData, user_email);

      const rawPollSource = adData.pollOptions ?? adData.poll_options;
      const pollOptsRaw = Array.isArray(rawPollSource)
        ? (rawPollSource as unknown[])
            .map((o: unknown) => String(o ?? "").trim())
            .filter(Boolean)
            .slice(0, 5)
        : [];
      const hasPoll = pollOptsRaw.length >= 2;
      const pollFields = {
        poll_question: String(adData.pollQuestion ?? adData.poll_question ?? "").trim() || null,
        poll_options: pollOptsRaw,
        poll_vote_counts: pollOptsRaw.map(() => 0),
        poll_total_votes: 0,
      };
      const extendedAdFields: Record<string, unknown> = {
        allow_bookmark: (adData.allowBookmark ?? adData.allow_bookmark) !== false,
        ...(adData.isAiContent || adData.is_ai_content ? { is_ai_content: true } : {}),
        ...(adData.postStyle || adData.post_style
          ? { post_style: adData.postStyle ?? adData.post_style }
          : {}),
        ...(adData.customBrandName ?? adData.custom_brand_name
          ? { custom_brand_name: adData.customBrandName ?? adData.custom_brand_name }
          : {}),
        ...(adData.customLogoUrl ?? adData.custom_logo_url
          ? { custom_logo_url: adData.customLogoUrl ?? adData.custom_logo_url }
          : {}),
        ...(adData.customSponsorName ?? adData.custom_sponsor_name
          ? { custom_sponsor_name: adData.customSponsorName ?? adData.custom_sponsor_name }
          : {}),
        ...(adData.customSponsorHandle ?? adData.custom_sponsor_handle
          ? { custom_sponsor_handle: adData.customSponsorHandle ?? adData.custom_sponsor_handle }
          : {}),
        ...(adData.customSponsorLogo ?? adData.custom_sponsor_logo
          ? { custom_sponsor_logo: adData.customSponsorLogo ?? adData.custom_sponsor_logo }
          : {}),
        ...(hasPoll ? pollFields : {}),
      };
      await persistExtendedSubmittedAdFields(
        adData.id,
        cleanOwnerEmail,
        extendedAdFields,
        hasPoll,
        pollFields
      );

      // Authoritative DB/allowlist admin check — NEVER trust client-supplied adData.isAdminPost
      const { isAdminEmail } = await import("@/lib/authHelper");
      let isAuthoritativeAdminPost = Boolean(isAdminEmail(cleanOwnerEmail));
      if (!isAuthoritativeAdminPost) {
        try {
          const { data: adminRoleRow } = await supabaseAdmin
            .from("admin_roles")
            .select("email, is_active")
            .eq("email", cleanOwnerEmail)
            .eq("is_active", true)
            .maybeSingle();
          if (adminRoleRow?.email && adminRoleRow?.is_active === true) {
            isAuthoritativeAdminPost = true;
          }
        } catch {}
      }

      // If ad is bidded, record in bidded_ads table and Redis ZSET for instant priority auction inclusion
      await syncBiddedAdActivation(
        supabaseAdmin,
        {
          adId: String(adData.id),
          userEmail: user_email,
          adType: adData.adType as string,
          industry: adData.industry,
          costPerImpression: effectiveRate as number,
          bidPrice,
          isBidded,
          isAdminPost: isAuthoritativeAdminPost,
        },
        { redis: redisConnection }
      );

      await sendIdempotentNotification(
        user_email,
        "Ad Submitted",
        `Your ad (${adData.impressions} attentions) is in review.`
      );
    }

    // 3. Update the payment record status in DB
    const { error: updateError } = await supabaseAdmin
      .from("payments")
      .update({ status: "success" })
      .eq("reference", reference);

    if (updateError) {
      console.error("❌ Error updating payment record status to success:", updateError);
      throw updateError;
    }
    completedSuccessfully = true;

    // Record Paayh platform fee (₦10 NGN / $0.01 USD) for Admin Overview revenue tracking
    let feeUserCountry: string | null = null;
    try {
      const { data: feeUserRow } = await supabaseAdmin
        .from("users")
        .select("country")
        .eq("email", user_email)
        .maybeSingle();
      if (feeUserRow?.country) {
        feeUserCountry = String(feeUserRow.country);
      }
    } catch {}

    await import("@/lib/payment/platformFeeService")
      .then((m) =>
        m.recordPaayhPlatformFee({
          reference,
          feeType: type,
          userEmail: user_email,
          country: feeUserCountry,
          grossAmountNgn: expectedAmount || Number(paidAmount || 0),
          metadata: { source: "processSuccessfulPayment" },
        })
      )
      .catch(() => {});

    // 4. Invalidate cached profile, user campaigns, statement payments, and monetize status in Redis
    await invalidatePostPaymentCaches(user_email);

    console.log(
      `✅ Payment successfully recorded and business actions completed for: ${reference}`
    );
    return { success: true };
  } finally {
    if (claimedByWorker && !completedSuccessfully) {
      try {
        await supabaseAdmin
          .from("payments")
          .update({ status: "pending" })
          .eq("reference", reference)
          .eq("status", "processing");
      } catch {}
    }
    if (procLockAcquired) {
      if (typeof (redisConnection as any).eval === "function") {
        await redisConnection
          .eval(RELEASE_PROC_LOCK_LUA, 1, procLockKey, procLockToken)
          .catch(() => {});
      } else {
        await redisConnection.del(procLockKey).catch(() => {});
      }
    }
  }
}

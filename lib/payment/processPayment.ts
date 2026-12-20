// lib/payment/processPayment.ts
import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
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
import { normalizeMutualTargets } from "../ads/mutualTargets";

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
      if (!adToPublish) {
        const { data: alreadyActiveAd } = await supabaseAdmin
          .from("addsactive")
          .select("*")
          .eq("id", adId)
          .eq("user_email", user_email)
          .maybeSingle();

        if (!alreadyActiveAd) {
          throw new Error(
            isContinue
              ? "Completed ad not found for continuation"
              : "Ad not found in review queue for publishing"
          );
        }
        publishedAd = alreadyActiveAd;
      } else {
        let preservedBookmarkCount = Math.max(0, Number(adToPublish.bookmark_count || 0));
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
        }

        const activeAd = verifyModerationWindowAndBuildActiveAd(
          adToPublish,
          isContinue,
          preservedBookmarkCount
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

        const { data: insertedRows, error: insertErr } = await supabaseAdmin
          .from("addsactive")
          .upsert([activeAd])
          .select("*");

        if (insertErr) throw insertErr;

        await Promise.all([
          supabaseAdmin.from("adds").delete().eq("id", adId).eq("user_email", user_email),
          isContinue
            ? supabaseAdmin
                .from("completed_ads")
                .delete()
                .eq("id", adId)
                .eq("user_email", user_email)
            : Promise.resolve(),
        ]);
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
                .map((em: string) => `bookmark:summary:${em}`);
              if (bmKeys.length > 0) {
                await redisConnection.del(...bmKeys).catch(() => {});
              }
            }
          } catch {}
        }
        publishedAd = insertedRows?.[0] || activeAd;
      }

      await finalizePublishedAdActivation(adId, user_email, publishedAd);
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
      await processHighlightSubmissionPayment(mergedMetadata, user_email);
    } else if (type === "boost_campaign" || type === "boost" || type === "boost_highlight") {
      const {
        ad_id,
        additional_impressions = 0,
        additional_days = 0,
        cost_per_impression,
        user_frequency_cap,
        gender,
        country,
        state,
        province,
        industry,
        interest,
      } = mergedMetadata as any;

      if (ad_id) {
        const cleanOwnerEmail = String(user_email || "").toLowerCase().trim();
        let isCompletedTable = false;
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
          } else {
            const { data: queueAd } = await supabaseAdmin
              .from("adds")
              .select("*")
              .eq("id", ad_id)
              .eq("user_email", cleanOwnerEmail)
              .maybeSingle();
            ad = queueAd;
          }
        }

        if (ad) {
          const { data: advertiserRow } = await supabaseAdmin
            .from("users")
            .select("country")
            .eq("email", user_email)
            .maybeSingle();
          const advertiserCountry = advertiserRow?.country || ad.country || null;
          const localizedFloorRaw = getLocalizedAdFloorRate(
            String(ad.ad_type || "individual"),
            advertiserCountry
          );
          const categoryFloorNgn =
            getUserCurrency(advertiserCountry) === "USD"
              ? convertUsdToNgn(localizedFloorRaw)
              : localizedFloorRaw;

          const currentCost = Math.max(15, Number(ad.cost_per_impression || categoryFloorNgn));
          const effectiveCost =
            cost_per_impression && Number(cost_per_impression) > currentCost
              ? Number(cost_per_impression)
              : currentCost;
          const isBiddedBoost = Boolean(ad.is_bidded) || effectiveCost > categoryFloorNgn;

          const boostPaidAmount = Number(paidAmount ?? expectedAmount ?? 0);
          const updatePayload: Record<string, any> = {
            cost_per_impression: effectiveCost,
            ...(isBiddedBoost
              ? {
                  bid_price: Math.max(Number(ad.bid_price || 0), effectiveCost),
                  is_bidded: true,
                }
              : {}),
            ...(boostPaidAmount > 0
              ? { total_cost: Number((Number(ad.total_cost || 0) + boostPaidAmount).toFixed(2)) }
              : {}),
            completed_at: null,
            is_paused: false,
          };

          if (Number(additional_impressions) > 0) {
            updatePayload.impressions = Number(ad.impressions || 100) + Number(additional_impressions);
          }
          if (Number(additional_days) > 0) {
            updatePayload.campaign_days = Math.min(
              90,
              Number(ad.campaign_days || 1) + Number(additional_days)
            );
          }
          if (
            user_frequency_cap !== undefined &&
            Number.isFinite(Number(user_frequency_cap)) &&
            Number(user_frequency_cap) > 0
          ) {
            updatePayload.user_frequency_cap = clampFrequencyCap(user_frequency_cap, 1);
          }
          if (gender) updatePayload.gender = gender;
          if (country !== undefined) updatePayload.country = country;
          if (state !== undefined) updatePayload.state = state;
          if (province !== undefined) updatePayload.province = province;
          if (industry) updatePayload.industry = Array.isArray(industry) ? industry : [industry];
          if (interest) updatePayload.interest = Array.isArray(interest) ? interest : [interest];

          await persistBoostedAdAndSync({
            ad_id,
            user_email,
            ad,
            updatePayload,
            isCompletedTable,
            isBiddedBoost,
            effectiveCost,
          });
        } else {
          // Check highlight tables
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
            const hlPricingCountry = hlUserRow?.country || hl.country || null;
            let hlFloorNgn = getCanonicalHighlightFloorRateNgn(hlPricingCountry, hlType);
            if (hlType === "feed") {
              for (let i = 1; i < nextRetargetCap; i++)
                hlFloorNgn = Number((hlFloorNgn * 2.75).toFixed(2));
            }
            const currentRate =
              hl.is_bidded && hl.bid_price ? Math.max(hlFloorNgn, Number(hl.bid_price)) : hlFloorNgn;
            const currentHlDays = Math.max(1, Math.min(90, Math.floor(Number(hl.campaign_days || 1))));
            const totalHlDays = Math.max(1, Math.min(90, currentHlDays + Math.max(0, additional_days)));
            const canonicalPriorityNgnRaw = Number(mergedMetadata.custom_priority_bid_ngn ?? 0);
            const customPriorityRaw = Number(
              mergedMetadata.customPriorityBid ?? mergedMetadata.custom_priority_bid ?? 0
            );
            const customPriorityLocal =
              Number.isFinite(customPriorityRaw) && customPriorityRaw > 0 ? customPriorityRaw : 0;
            const customPriorityNgn =
              Number.isFinite(canonicalPriorityNgnRaw) && canonicalPriorityNgnRaw > 0
                ? canonicalPriorityNgnRaw
                : customPriorityLocal > 0 &&
                  getUserCurrency(hlPricingCountry) === "USD" &&
                  customPriorityLocal < 2000
                ? convertUsdToNgn(customPriorityLocal)
                : customPriorityLocal;
            const amortizedPriorityPerDay =
              customPriorityNgn > 0 ? Number((customPriorityNgn / totalHlDays).toFixed(2)) : 0;
            const requestedRate = Number(mergedMetadata.newBidPrice ?? cost_per_impression ?? 0);
            const rawEffectiveRate =
              customPriorityNgn > 0
                ? Number((Math.max(currentRate, hlFloorNgn) + amortizedPriorityPerDay).toFixed(2))
                : requestedRate > currentRate
                ? requestedRate
                : currentRate;
            const hlBoostPaidNgn = Number(paidAmount ?? expectedAmount ?? 0);
            const maxFundedRate = Number(
              (((Number(hl.total_cost || 0) + hlBoostPaidNgn + 1) / totalHlDays)).toFixed(2)
            );
            const effectiveRate = hl.is_admin_post
              ? 0
              : Math.max(hlFloorNgn, Math.min(rawEffectiveRate, Math.max(currentRate, maxFundedRate)));

            await applyHighlightBoostUpdate({
              ad_id,
              user_email,
              hl,
              nextRetargetCap,
              hlFloorNgn,
              effectiveRate,
              additional_days,
              hlBoostPaid: Number(paidAmount ?? expectedAmount ?? 0),
              country,
              state,
              province,
              interest,
            });
          }
        }

        await sendIdempotentNotification(
          user_email,
          type === "boost_highlight" ? "Highlight Boosted" : "Campaign Boosted",
          `Priority boost active at ₦${Number(cost_per_impression || 25).toLocaleString()}.`
        );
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
          isAdminPost: Boolean(adData.isAdminPost),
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
    void import("@/lib/payment/platformFeeService")
      .then((m) =>
        m.recordPaayhPlatformFee({
          reference,
          feeType: type,
          userEmail: user_email,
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

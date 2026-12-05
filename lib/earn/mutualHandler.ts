import { NextResponse } from "next/server";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { isExemptFromBarriersAndInactivity } from "../adminHelper";
import { incrementCachedMutualCount, invalidateCachedProfile } from "@/lib/utils/cache";
import { bufferAdImpression } from "@/lib/impressionBuffer";
import { dispatchEarningWebhook } from "@/lib/webhookDispatcher";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import { computeCampaignBroadeningPlan } from "@/lib/targetingEngine";
import { checkAndNotifyClickAndAtwMilestones } from "@/lib/notifications/milestoneNotifications";

export interface MutualClaimInput {
  adId: string;
  emailKey: string;
  deviceId?: string | null;
  cachedProf?: Record<string, any> | null;
  adDetail?: Record<string, any> | null;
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
}

export async function processMutualClaim(input: MutualClaimInput): Promise<MutualClaimOutput> {
  const { adId, emailKey, deviceId, adDetail } = input;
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

  if (adDetail) {
    try {
      const plan = computeCampaignBroadeningPlan(adDetail as any);
      atomicCap = plan.effectiveUserCap;
      maxCap = plan.maxPossibleUserCap ?? atomicCap;
    } catch {}
  }

  try {
    const redisReady = isRedisReady();

    try {
      const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc(
        "record_mutual_click_atomic",
        {
          p_ad_id: adId,
          p_user_email: emailKey,
          p_skip_ad_impression: redisReady,
        }
      );

      if (!rpcErr && rpcData && typeof rpcData === "object") {
        if ((rpcData as any).success === false) {
          const errCode = String((rpcData as any).code || "");
          const statusCode =
            errCode === "CAMPAIGN_NOT_FOUND" || errCode === "USER_NOT_FOUND"
              ? 404
              : errCode === "USER_SUSPENDED" || errCode === "ACCOUNT_DEACTIVATED"
              ? 403
              : 400;
          return {
            errorResponse: NextResponse.json(
              {
                success: false,
                ...(errCode ? { code: errCode } : {}),
                error: String((rpcData as any).error || "Unable to record mutual."),
              },
              { status: statusCode }
            ),
            updatedBalance:
              (rpcData as any).balance !== undefined ? Number((rpcData as any).balance) : null,
            liveClicks: Number((rpcData as any).clicks ?? 0),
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
          if ((rpcData as any).user_frequency_cap) {
            const rpcCap = Math.max(1, Number((rpcData as any).user_frequency_cap));
            atomicCap = Math.max(atomicCap, rpcCap);
            maxCap = Math.max(maxCap, atomicCap);
          }

          if (redisReady) {
            bufferAdImpression(adId).catch(() => {});
          }

          const [milestoneRes] = await Promise.all([
            checkAndNotifyClickAndAtwMilestones({
              email: emailKey,
              prevClicks: Number((rpcData as any).prev_clicks ?? Math.max(0, liveClicks - 1)),
              prevMonetized: Boolean((rpcData as any).prev_monetized),
              prevAtwTier: (rpcData as any).prev_atw_tier,
              nextClicks: liveClicks,
              nextMonetized: Boolean((rpcData as any).monetized),
              nextAtwTier: (rpcData as any).atw_tier,
              attentionWorthScore,
              isExempt: Boolean((rpcData as any).is_exempt),
              hasCancelled: Boolean((rpcData as any).has_cancelled_monetization),
            }).catch(() => null),
            import("@/lib/clickhouse")
              .then(({ streamImpressionsToClickHouse }) =>
                streamImpressionsToClickHouse([
                  {
                    ad_id: adId,
                    user_email: emailKey,
                    cost_per_impression: 0,
                    interaction_type: "mutual",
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
      }
    } catch {
      // Fall through to clean direct fallback below
    }

    if (!handledByRpc) {
      const [{ data: adRow }, { data: dbUserBefore }] = await Promise.all([
        supabaseAdmin
          .from("addsactive")
          .select("id, user_email, impression_count, mutual_adds_count, user_frequency_cap, impressions, cost_per_impression, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, is_admin_post, is_paused, completed_at")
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

      // Security (C-16): Enforce 50-mutual cap before mutating mutuals
      const existingMutualsBefore = Array.isArray(dbUserBefore?.mutuals)
        ? dbUserBefore.mutuals.map((m: any) => String(m).toLowerCase().trim()).filter(Boolean)
        : [];
      const currentMutualCountBefore = Math.max(
        Number(dbUserBefore?.mutual_count || 0),
        existingMutualsBefore.length
      );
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

      await Promise.resolve(
        supabaseAdmin.rpc("handle_mutual_click", {
          p_ad_id: adId,
          p_user_email: emailKey,
        })
      ).catch(() => {});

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
        const nextClicks = afterClicks > prevClicks ? afterClicks : prevClicks + 1;
        const rawMutuals = Array.isArray(userRow.mutuals)
          ? userRow.mutuals.map((m: any) => String(m).toLowerCase().trim()).filter(Boolean)
          : [];
        if (publisherEmail && !rawMutuals.includes(publisherEmail) && rawMutuals.length < 50) {
          rawMutuals.push(publisherEmail);
        }
        const nextMutualCount = Math.min(50, Math.max(Number(userRow.mutual_count || 0), rawMutuals.length));
        const isExemptMut = isExemptFromBarriersAndInactivity(emailKey, userRow as any);
        const hasCancelledMut = Boolean((userRow as any).has_cancelled_monetization);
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
            (dbUserBefore.monetized === true ||
              dbUserBefore.monetized === "true" ||
              dbUserBefore.monetized === "yes" ||
              dbUserBefore.monetized === "1" ||
              dbUserBefore.monetized === "t")
        );

        await supabaseAdmin
          .from("users")
          .update({
            mutuals: rawMutuals,
            mutual_count: nextMutualCount,
            monetization_clicks: nextClicks,
            atw_tier: mutTier.tierCode,
            ...(nextMonetized ? { monetized: "true" } : {}),
            ...(nextMonetized && !prevMonetized ? { monetized_at: new Date().toISOString() } : {}),
            last_active_at: new Date().toISOString(),
          })
          .eq("id", userRow.id);

        const milestoneRes = await checkAndNotifyClickAndAtwMilestones({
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
        }).catch(() => null);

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
        try {
          const plan = computeCampaignBroadeningPlan(adRow as any);
          atomicCap = plan.effectiveUserCap;
          maxCap = plan.maxPossibleUserCap ?? atomicCap;
        } catch {
          atomicCap = Math.max(1, Number((adRow as any).user_frequency_cap || 1));
          maxCap = atomicCap;
        }
        const nextImp = Number(adRow.impression_count || 0) + 1;
        const nextMutAdds = Number(adRow.mutual_adds_count || 0) + 1;
        updatedImpressionCount = nextImp;
        if (redisReady) {
          bufferAdImpression(adId).catch(() => {});
          if (typeof (redisConnection as any).hincrby === "function") {
            redisConnection.hincrby("buffer:ad_mutual_adds", adId, 1).catch(() => {});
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
          await Promise.all([
            supabaseAdmin
              .from("addsactive")
              .update({ impression_count: nextImp, mutual_adds_count: nextMutAdds })
              .eq("id", adId),
            supabaseAdmin
              .from("adds")
              .update({ impression_count: nextImp, mutual_adds_count: nextMutAdds })
              .eq("id", adId),
          ]);
        }
      }

      const { streamImpressionsToClickHouse } = await import("@/lib/clickhouse");
      streamImpressionsToClickHouse([
        {
          ad_id: adId,
          user_email: emailKey,
          cost_per_impression: 0,
          interaction_type: "mutual",
        },
      ]).catch(() => {});
    }
  } catch (mErr) {
    console.error("❌ DB mutual error in /api/earn:", mErr);
  }

  if (isRedisReady()) {
    try {
      const pipe =
        typeof (redisConnection as any).pipeline === "function"
          ? redisConnection.pipeline()
          : null;
      if (pipe && typeof (pipe as any).set === "function" && typeof (pipe as any).del === "function") {
        pipe.set(`user:live_clicks:v2:${emailKey}`, String(liveClicks), "EX", 86400 * 30);
        if (handledByRpc && typeof (pipe as any).hincrby === "function") {
          pipe.hincrby("buffer:ad_mutual_adds", adId, 1);
        }
        pipe.del(
          `monetize:status:v2:${emailKey}`,
          `monetize:status:${emailKey}`,
          `user:profile:${emailKey}`
        );
        await Promise.all([
          pipe.exec().catch(() => {}),
          incrementCachedMutualCount(emailKey).catch(() => {}),
          invalidateCachedProfile(emailKey).catch(() => {}),
        ]);
      } else {
        await Promise.all([
          incrementCachedMutualCount(emailKey),
          handledByRpc && typeof (redisConnection as any).hincrby === "function"
            ? redisConnection.hincrby("buffer:ad_mutual_adds", adId, 1).catch(() => {})
            : Promise.resolve(),
          redisConnection.set(`user:live_clicks:v2:${emailKey}`, String(liveClicks), "EX", 86400 * 30).catch(() => {}),
          redisConnection.del(`monetize:status:v2:${emailKey}`).catch(() => {}),
          redisConnection.del(`monetize:status:${emailKey}`).catch(() => {}),
          redisConnection.del(`user:profile:${emailKey}`).catch(() => {}),
        ]);
      }
    } catch {}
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
  };
}

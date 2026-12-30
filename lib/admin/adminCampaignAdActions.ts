import crypto from "crypto";
import { NextResponse } from "next/server";
import supabaseAdmin from "../utils/dbAdmin";
import redisConnection, { isRedisReady } from "../redis";
import { deleteRedisKeysClusterSafe } from "../redis/clusterKeys";
import { purgeStorageMedia } from "../utils/storageCleaner";
import { archiveRowsToRecoveryTrash } from "../services/recoveryService";
import { dispatchFeedDropWebhook, dispatchNotificationWebhook } from "../webhookDispatcher";
import { invalidateUserNotificationCaches } from "../notifications/notificationCache";
import {
  ALLOWED_AD_EDIT_FIELDS,
  invalidateAdminCampaignCache,
  normalizeAdminAdRecord,
  pickAllowedFields,
  validateAdminModerationStatement,
} from "./adminCampaignShared";
import {
  handleDirectPostAd,
  handleSaveAdEdit,
  syncActiveAdBiddedState,
} from "./adminCampaignEditAndDirect";
import { mergeActiveAdEditCounters } from "../ads/activeEditMerge";
import { invalidateActiveRetargetAdvertisersCache } from "../ads/savedAudienceServer";

const inProcessAdApproveLocks = new Map<string, Promise<void>>();
const RELEASE_LOCK_LUA = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

function isUndefinedColError(err: any): boolean {
  if (!err) return false;
  const msg = String(err.message || err.details || "");
  return err.code === "42703" || msg.includes("does not exist") || msg.includes("schema cache");
}

function hasArchiveFailure(results: PromiseSettledResult<unknown>[]): boolean {
  return results.some(
    (r) =>
      r.status === "rejected" ||
      r.value === null ||
      (typeof r.value === "object" &&
        r.value !== null &&
        ((r.value as any).error || (r.value as any).success === false))
  );
}

async function withAdApproveLock<T>(
  advertiserEmail: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = advertiserEmail.toLowerCase().trim();
  const prev = inProcessAdApproveLocks.get(key) || Promise.resolve();
  let releaseLocal!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseLocal = resolve;
  });
  const chained = prev.then(() => current);
  inProcessAdApproveLocks.set(key, chained);

  await prev;

  const lockKey = `lock:ad_approve:${key}`;
  const lockToken = crypto.randomUUID();
  let acquiredRedisLock = false;
  let redisLockContended = false;
  try {
    if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
      try {
        const res = await (redisConnection as any).set(lockKey, lockToken, "PX", 10_000, "NX");
        if (res === "OK") {
          acquiredRedisLock = true;
        } else {
          redisLockContended = true;
        }
      } catch {
        acquiredRedisLock = false;
      }
    }
    if (redisLockContended) {
      return NextResponse.json(
        { error: "Another ad approval for this advertiser is in progress. Please retry." },
        { status: 409 }
      ) as unknown as T;
    }
    return await fn();
  } finally {
    if (acquiredRedisLock) {
      try {
        if (typeof (redisConnection as any)?.eval === "function") {
          await (redisConnection as any).eval(RELEASE_LOCK_LUA, 1, lockKey, lockToken);
        }
      } catch {}
    }
    releaseLocal();
    if (inProcessAdApproveLocks.get(key) === chained) {
      inProcessAdApproveLocks.delete(key);
    }
  }
}

export async function handleAdminAdCampaignAction(
  action: string,
  adminEmail: string,
  now: string,
  id?: string,
  payload?: Record<string, any>
): Promise<NextResponse> {
  if (action === "approve_ad") {
    if (!id) return NextResponse.json({ error: "Ad ID is required" }, { status: 400 });

    const { data: pendingAd, error: fetchErr } = await supabaseAdmin
      .from("adds")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (fetchErr || !pendingAd) {
      return NextResponse.json({ error: "Ad not found in pending review queue" }, { status: 404 });
    }

    if (pendingAd.admin_statement?.startsWith("APPROVED:") || pendingAd.status === "approved") {
      return NextResponse.json({
        success: true,
        message: "Ad campaign has already been approved and is awaiting payment.",
      });
    }

    const { data: activeAd } = await supabaseAdmin
      .from("addsactive")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    const isDeliveringActive = !!activeAd;
    const payStatusLower = String(pendingAd.payment_status || "").toLowerCase().trim();
    const activeTotalSpend =
      Math.max(0, Number(activeAd?.total_cost || 0) || 0) +
      Math.max(0, Number(activeAd?.boosted_amount || 0) || 0);
    const pendingTotalSpend =
      Math.max(0, Number(pendingAd.total_cost || 0) || 0) +
      Math.max(0, Number(pendingAd.boosted_amount || 0) || 0);
    const isBudgetIncreased =
      payStatusLower === "unpaid" &&
      (pendingTotalSpend > activeTotalSpend + 0.01 ||
        Number(pendingAd.impressions || 0) > Number(activeAd?.impressions || 0) ||
        Number(pendingAd.campaign_days || 0) > Number(activeAd?.campaign_days || 0));

    // Security (Active-Edit TOCTOU): If an active-campaign creative edit was submitted while live,
    // and the live campaign finished/archived before admin approval, NEVER fall through and publish
    // a fresh 0-impression campaign for free!
    if (payStatusLower === "active_edit" && !isDeliveringActive) {
      await supabaseAdmin.from("adds").delete().eq("id", id);
      return NextResponse.json(
        {
          error:
            "This live campaign already completed before the edit was approved. It cannot be republished without a new paid order.",
        },
        { status: 409 }
      );
    }

    if (isDeliveringActive && !isBudgetIncreased) {
      const updatedFields = pickAllowedFields(pendingAd, ALLOWED_AD_EDIT_FIELDS);
      // Never clobber a live campaign's schedule/extension end timestamp during a creative edit approval.
      if (activeAd.scheduled_start_at) {
        delete updatedFields.scheduled_start_at;
      }
      if (activeAd.scheduled_end_at) {
        const activeEndMs = Date.parse(String(activeAd.scheduled_end_at));
        const pendingEndMs = updatedFields.scheduled_end_at
          ? Date.parse(String(updatedFields.scheduled_end_at))
          : NaN;
        if (!Number.isFinite(pendingEndMs) || (Number.isFinite(activeEndMs) && pendingEndMs < activeEndMs)) {
          delete updatedFields.scheduled_end_at;
        }
      }
      const { data: updatedActiveAd, error: updateActiveErr } = await supabaseAdmin
        .from("addsactive")
        .update(updatedFields)
        .eq("id", id)
        .select("*")
        .maybeSingle();

      if (updateActiveErr) throw updateActiveErr;

      await syncActiveAdBiddedState(id, updatedActiveAd);
      invalidateActiveRetargetAdvertisersCache();
      const { error: delEditErr } = await supabaseAdmin.from("adds").delete().eq("id", id);
      if (delEditErr) {
        console.error("❌ Failed to delete applied active ad edit from pending queue:", delEditErr);
      }

      const notifRow = {
        user_email: String(pendingAd.user_email || "").toLowerCase().trim(),
        title: "Ad Edit Live",
        message: "Your ad edit was approved and applied to your live campaign.",
      };
      await supabaseAdmin.from("notifications").insert([notifRow]);
      await invalidateUserNotificationCaches(notifRow.user_email);
      dispatchNotificationWebhook(notifRow).catch(() => {});

      await invalidateAdminCampaignCache(adminEmail, action, id, payload?.statement || payload?.reason, payload, pendingAd.user_email);
      return NextResponse.json({
        success: true,
        message: "Active ad edit approved! Applied directly to live campaign without requiring payment.",
      });
    }

    const advertiserEmail = String(pendingAd.user_email || "").toLowerCase().trim();
    const runApprove = async (): Promise<NextResponse> => {
      // Only enforce the 2-unpaid ad queue cap when approving an unpaid ad
      if (advertiserEmail && payStatusLower !== "paid") {
        const { data: existingQueue, error: queueErr } = await supabaseAdmin
          .from("adds")
          .select("id, admin_statement, completed_at")
          .eq("user_email", advertiserEmail)
          .is("completed_at", null);
        if (queueErr) throw queueErr;
        const { evaluateCampaignQueueLimits } = await import("@/lib/ads/queueLimits");
        const queueState = evaluateCampaignQueueLimits(existingQueue, "ad", id);
        if (!queueState.canApproveMore) {
          return NextResponse.json(
            {
              error:
                "Advertiser already has 2 approved unpaid ads awaiting payment. They must pay or delete one before another can be approved.",
            },
            { status: 400 }
          );
        }
      }

      const approvedStatement = `APPROVED:${now}`;

      // If the campaign was already paid prior to approval, publish live immediately instead of stranding in adds
      if (payStatusLower === "paid") {
        const targetActiveAdId = pendingAd.editing_id
          ? String(pendingAd.editing_id).trim()
          : String(id);
        let parentActiveAd: Record<string, any> | null =
          activeAd && targetActiveAdId === String(id) ? activeAd : null;
        if (!parentActiveAd && pendingAd.editing_id && targetActiveAdId !== String(id)) {
          const { data: editingParent, error: editingParentErr } = await supabaseAdmin
            .from("addsactive")
            .select("*")
            .eq("id", targetActiveAdId)
            .maybeSingle();
          if (editingParentErr) {
            console.error("❌ Error fetching parent active ad during paid approve_ad:", editingParentErr);
            return NextResponse.json(
              { error: "Failed to load parent active campaign before approval." },
              { status: 500 }
            );
          }
          if (editingParent && (editingParent as any).id) {
            const parentOwner = String((editingParent as any).user_email || "")
              .toLowerCase()
              .trim();
            const pendingOwner = String(pendingAd.user_email || "")
              .toLowerCase()
              .trim();
            if (parentOwner && pendingOwner && parentOwner !== pendingOwner) {
              return NextResponse.json(
                { error: "Cannot merge paid ad edit into another advertiser's active campaign." },
                { status: 403 }
              );
            }
            parentActiveAd = editingParent as Record<string, any>;
          }
        }

        // Defense-in-depth against legacy "paid" active-edit rows whose parent campaign already completed
        if (!pendingAd.is_admin_post) {
          try {
            const checkIds = Array.from(new Set([String(id), targetActiveAdId]));
            const lookups: Promise<any>[] = [];
            for (const cid of checkIds) {
              lookups.push(
                Promise.resolve().then(() =>
                  supabaseAdmin.from("completed_ads").select("id").eq("id", cid).maybeSingle()
                )
              );
              lookups.push(
                Promise.resolve().then(() =>
                  supabaseAdmin.from("addscompleted").select("id").eq("id", cid).maybeSingle()
                )
              );
            }
            const compResults = await Promise.all(lookups);
            if (!parentActiveAd && compResults.some((r) => Boolean(r?.data))) {
              return NextResponse.json(
                {
                  error:
                    "Campaign ID already exists in completed campaigns and cannot be republished as pre-paid without a new payment.",
                },
                { status: 409 }
              );
            }
          } catch {
            // Optional tables in minimal test mocks
          }
        }
        const {
          status: _st,
          approved_at: _aa,
          payment_status: _ps,
          editing_id: _eid,
          ...publishPayload
        } = pendingAd;
        const isCreditCampaign =
          pendingAd.is_ad_credit_campaign === true || pendingAd.unmonetized_only === true;
        const creditDays = Math.max(1, Math.min(90, Math.floor(Number(pendingAd.campaign_days || 1))));
        const creditEndIso = new Date(Date.parse(now) + creditDays * 86_400_000).toISOString();
        const basePublishRow: Record<string, any> = {
          ...publishPayload,
          ...(isCreditCampaign
            ? {
                is_ad_credit_campaign: true,
                unmonetized_only: true,
                approved_at: now,
                scheduled_end_at: creditEndIso,
                is_rollover: false,
                broadening_stage: 0,
                allow_smart_broadening: false,
                allow_new_signups: false,
              }
            : {}),
          admin_statement: parentActiveAd ? null : approvedStatement,
          is_paused: false,
        };
        const writeRow = parentActiveAd
          ? mergeActiveAdEditCounters(basePublishRow, parentActiveAd, {
              targetId: targetActiveAdId,
              isFreeAdmin: Boolean(pendingAd.is_admin_post),
            })
          : basePublishRow;
        const { data: liveAd, error: pubErr } = parentActiveAd
          ? await supabaseAdmin
              .from("addsactive")
              .update(writeRow)
              .eq("id", targetActiveAdId)
              .select("*")
              .maybeSingle()
          : await supabaseAdmin
              .from("addsactive")
              .upsert([writeRow], { onConflict: "id" })
              .select("*")
              .maybeSingle();
        if (pubErr) throw pubErr;

        const { error: delPendingErr } = await supabaseAdmin.from("adds").delete().eq("id", id);
        if (delPendingErr) {
          // Roll back addsactive write so the ad is never left duplicated across both tables
          console.error("❌ Failed to delete paid ad from pending queue after publish:", delPendingErr);
          if (parentActiveAd) {
            await supabaseAdmin
              .from("addsactive")
              .upsert([parentActiveAd], { onConflict: "id" })
              .then(() => {}, () => {});
          } else {
            await supabaseAdmin
              .from("addsactive")
              .delete()
              .eq("id", targetActiveAdId)
              .then(() => {}, () => {});
          }
          return NextResponse.json(
            { error: "Failed to finalize paid ad approval; publish was rolled back." },
            { status: 500 }
          );
        }

        await syncActiveAdBiddedState(targetActiveAdId, liveAd || writeRow);
        invalidateActiveRetargetAdvertisersCache();

        const notifRow = {
          user_email: String(pendingAd.user_email || "").toLowerCase().trim(),
          title: isCreditCampaign ? "Ad Credit Campaign Live" : "Ad Approved & Live",
          message: isCreditCampaign
            ? "Your free ad credit campaign was approved and is now live exclusively to unmonetized users!"
            : "Your paid ad campaign was approved and is now live!",
        };
        await supabaseAdmin.from("notifications").insert([notifRow]);
        await invalidateUserNotificationCaches(notifRow.user_email);
        dispatchNotificationWebhook(notifRow).catch(() => {});

        await invalidateAdminCampaignCache(adminEmail, action, targetActiveAdId, payload?.statement || payload?.reason, payload, pendingAd.user_email);
        return NextResponse.json({
          success: true,
          message: "Paid ad campaign approved and published live immediately!",
        });
      }

      const prevAdminStatement = pendingAd.admin_statement ?? null;
      const prevStatus = pendingAd.status ?? null;
      const prevApprovedAt = pendingAd.approved_at ?? null;
      const prevIsPaused = pendingAd.is_paused ?? false;

      let { error: approveErr } = await supabaseAdmin
        .from("adds")
        .update({
          admin_statement: approvedStatement,
          status: "approved_pending_publish",
          approved_at: now,
          is_paused: false,
        })
        .eq("id", id);

      if (
        approveErr &&
        (approveErr.code === "42703" ||
          String(approveErr.message || "").includes("approved_at") ||
          String(approveErr.message || "").includes("status"))
      ) {
        const fb = await supabaseAdmin
          .from("adds")
          .update({
            admin_statement: approvedStatement,
            is_paused: false,
          })
          .eq("id", id);
        approveErr = fb.error;
      }

      if (approveErr) {
        throw approveErr;
      }

      // Post-write guard against cross-instance races when Redis lock is unavailable
      if (advertiserEmail) {
        const { data: postQueue, error: postQueueErr } = await supabaseAdmin
          .from("adds")
          .select("id, admin_statement, completed_at")
          .eq("user_email", advertiserEmail)
          .is("completed_at", null);
        if (postQueueErr) {
          console.error("❌ Failed to verify post-write ad queue limit:", postQueueErr);
          await supabaseAdmin
            .from("adds")
            .update({
              admin_statement: prevAdminStatement,
              status: prevStatus,
              approved_at: prevApprovedAt,
              is_paused: prevIsPaused,
            })
            .eq("id", id)
            .then(
              async (res) => {
                if (res?.error && isUndefinedColError(res.error)) {
                  await supabaseAdmin
                    .from("adds")
                    .update({
                      admin_statement: prevAdminStatement,
                      is_paused: prevIsPaused,
                    })
                    .eq("id", id);
                }
              },
              () => {}
            );
          return NextResponse.json(
            { error: "Failed to verify ad approval limit; approval was rolled back." },
            { status: 500 }
          );
        }
        const { isApprovedQueueRowUnexpired } = await import("@/lib/ads/queueLimits");
        const approvedUnpaidCount = (Array.isArray(postQueue) ? postQueue : []).filter((row: any) =>
          isApprovedQueueRowUnexpired(row)
        ).length;
        if (approvedUnpaidCount > 2) {
          await supabaseAdmin
            .from("adds")
            .update({
              admin_statement: prevAdminStatement,
              status: prevStatus,
              approved_at: prevApprovedAt,
              is_paused: prevIsPaused,
            })
            .eq("id", id)
            .then(
              async (res) => {
                if (res?.error && isUndefinedColError(res.error)) {
                  await supabaseAdmin
                    .from("adds")
                    .update({
                      admin_statement: prevAdminStatement,
                      is_paused: prevIsPaused,
                    })
                    .eq("id", id);
                }
              },
              () => {}
            );
          return NextResponse.json(
            {
              error:
                "Advertiser already has 2 approved unpaid ads awaiting payment. Concurrent approval was rolled back.",
            },
            { status: 409 }
          );
        }
      }

      const notifRow = {
        user_email: String(pendingAd.user_email || "").toLowerCase().trim(),
        title: "Ad Approved",
        message: "Your ad is approved! Complete payment in My Ads within 3 days to go live.",
      };
      await supabaseAdmin.from("notifications").insert([notifRow]);
      await invalidateUserNotificationCaches(notifRow.user_email);
      dispatchNotificationWebhook(notifRow).catch(() => {});

      await invalidateAdminCampaignCache(adminEmail, action, id, payload?.statement || payload?.reason, payload, pendingAd.user_email);
      return NextResponse.json({
        success: true,
        message: "Ad campaign approved! Advertiser has 3 days to publish and pay.",
      });
    };

    return advertiserEmail ? withAdApproveLock(advertiserEmail, runApprove) : runApprove();
  }

  if (action === "reject_ad") {
    if (!id) return NextResponse.json({ error: "Ad ID is required" }, { status: 400 });

    const stmtCheck = validateAdminModerationStatement(payload?.statement, "Rejection statement");
    if (!stmtCheck.ok) return NextResponse.json({ error: stmtCheck.error }, { status: 400 });
    const reasonCheck = validateAdminModerationStatement(payload?.reason, "Rejection reason");
    if (!reasonCheck.ok) return NextResponse.json({ error: reasonCheck.error }, { status: 400 });

    const [{ data: adToReject, error: fetchRejectErr }, { data: liveAdRow, error: liveAdErr }] =
      await Promise.all([
        supabaseAdmin
          .from("adds")
          .select("user_email, total_cost, ad_media, ad_media_url, payment_status")
          .eq("id", id)
          .maybeSingle(),
        supabaseAdmin
          .from("addsactive")
          .select("id")
          .eq("id", id)
          .maybeSingle(),
      ]);

    if (fetchRejectErr || liveAdErr) {
      console.error("❌ Error checking ad before rejection:", fetchRejectErr, liveAdErr);
      return NextResponse.json({ error: "Failed to verify ad status" }, { status: 500 });
    }

    if (!adToReject) {
      if (liveAdRow) {
        return NextResponse.json(
          { error: "Cannot reject an ad that is already live." },
          { status: 409 }
        );
      }
      return NextResponse.json({ error: "Ad not found" }, { status: 404 });
    }

    if (
      String(adToReject.payment_status || "").toLowerCase().trim() === "paid" ||
      Boolean(liveAdRow)
    ) {
      return NextResponse.json(
        { error: "Cannot reject an ad that is already paid or live." },
        { status: 409 }
      );
    }

    const feedbackReason =
      stmtCheck.value || reasonCheck.value || "Did not meet advertising guidelines.";
    const rejectStatement = `REJECTED:${feedbackReason}`;

    const { error: rejectErr } = await supabaseAdmin
      .from("adds")
      .update({
        admin_statement: rejectStatement,
        is_paused: true,
      })
      .eq("id", id);

    if (rejectErr) {
      console.error("❌ Error rejecting ad:", rejectErr);
      return NextResponse.json({ error: "Failed to reject ad campaign" }, { status: 500 });
    }

    const rejectNotif = {
      user_email: String(adToReject.user_email || "").toLowerCase().trim(),
      title: "Ad Revision Requested",
      message: `Admin feedback: "${feedbackReason}". Please visit My Ads to edit and re-submit your campaign.`,
    };
    await supabaseAdmin.from("notifications").insert([rejectNotif]);
    await invalidateUserNotificationCaches(rejectNotif.user_email);
    dispatchNotificationWebhook(rejectNotif).catch(() => {});

    await invalidateAdminCampaignCache(adminEmail, action, id, feedbackReason, payload, adToReject.user_email);
    return NextResponse.json({ success: true, message: "Feedback dropped. Advertiser can now review and adjust the campaign." });
  }

  if (action === "pause_ad" || action === "resume_ad") {
    if (!id) return NextResponse.json({ error: "Ad ID is required" }, { status: 400 });

    const stmtCheck = validateAdminModerationStatement(payload?.statement, "Admin statement");
    if (!stmtCheck.ok) return NextResponse.json({ error: stmtCheck.error }, { status: 400 });

    const isPaused = action === "pause_ad";
    const activeUpdateData: Record<string, any> = { is_paused: isPaused };
    const pendingUpdateData: Record<string, any> = { is_paused: isPaused };

    if (isPaused) {
      if (stmtCheck.value !== undefined) {
        const cleanStmt = stmtCheck.value || null;
        activeUpdateData.admin_statement = cleanStmt;
        pendingUpdateData.admin_statement = cleanStmt;
      }
    } else {
      activeUpdateData.admin_statement = null;

      const { data: existingPending } = await supabaseAdmin
        .from("adds")
        .select("admin_statement")
        .eq("id", id)
        .maybeSingle();

      const pendingStmt = String(existingPending?.admin_statement || "").trim();
      if (
        pendingStmt &&
        !pendingStmt.startsWith("APPROVED:") &&
        !pendingStmt.startsWith("REJECTED:") &&
        !pendingStmt.toLowerCase().startsWith("status:")
      ) {
        pendingUpdateData.admin_statement = null;
      }
    }

    const [activeRes, pendingRes] = await Promise.all([
      supabaseAdmin.from("addsactive").update(activeUpdateData).eq("id", id).select("*").maybeSingle(),
      supabaseAdmin.from("adds").update(pendingUpdateData).eq("id", id).select("id, user_email").maybeSingle(),
    ]);

    if (activeRes.error || pendingRes.error) {
      console.error(`❌ Error in ${action}:`, activeRes.error, pendingRes.error);
      return NextResponse.json(
        { error: `Failed to ${isPaused ? "pause" : "resume"} ad campaign` },
        { status: 500 }
      );
    }

    if (!activeRes?.data && !pendingRes?.data) {
      return NextResponse.json({ error: "Ad not found" }, { status: 404 });
    }

    if (isPaused) {
      await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", id).then(() => {}, () => {});
    } else if (activeRes?.data) {
      await syncActiveAdBiddedState(id, activeRes.data);
      dispatchFeedDropWebhook(activeRes.data).catch(() => {});
    }
    if (activeRes?.data?.retarget_spec) {
      invalidateActiveRetargetAdvertisersCache();
    }

    const targetEmail = activeRes?.data?.user_email || pendingRes?.data?.user_email;
    await invalidateAdminCampaignCache(
      adminEmail,
      action,
      id,
      stmtCheck.value || payload?.reason,
      payload,
      targetEmail
    );
    return NextResponse.json({
      success: true,
      is_paused: isPaused,
      ad: activeRes?.data ? normalizeAdminAdRecord(activeRes.data) : null,
      message: `Ad campaign ${isPaused ? "paused" : "resumed"} successfully.`,
    });
  }

  if (action === "deactivate_ad") {
    if (!id) return NextResponse.json({ error: "Ad ID is required" }, { status: 400 });

    const stmtCheck = validateAdminModerationStatement(payload?.statement, "Deactivation statement");
    if (!stmtCheck.ok) return NextResponse.json({ error: stmtCheck.error }, { status: 400 });
    const reasonCheck = validateAdminModerationStatement(payload?.reason, "Deactivation reason");
    if (!reasonCheck.ok) return NextResponse.json({ error: reasonCheck.error }, { status: 400 });

    const updateData: Record<string, any> = {
      completed_at: now,
      is_paused: true,
    };
    const cleanStatement = stmtCheck.value || reasonCheck.value;
    if (cleanStatement) {
      updateData.admin_statement = cleanStatement;
    }

    const [activeRes, pendingRes] = await Promise.all([
      supabaseAdmin.from("addsactive").update(updateData).eq("id", id).select("id, user_email").maybeSingle(),
      supabaseAdmin.from("adds").update(updateData).eq("id", id).select("id, user_email").maybeSingle(),
      supabaseAdmin.from("bidded_ads").delete().eq("ad_id", id),
    ]);

    if (activeRes.error || pendingRes.error) {
      console.error("❌ Error deactivating ad:", activeRes.error, pendingRes.error);
      return NextResponse.json({ error: "Failed to deactivate ad campaign" }, { status: 500 });
    }

    if (!activeRes?.data && !pendingRes?.data) {
      return NextResponse.json({ error: "Ad not found" }, { status: 404 });
    }
    if (activeRes?.data) {
      invalidateActiveRetargetAdvertisersCache();
    }

    const targetEmail = activeRes?.data?.user_email || pendingRes?.data?.user_email;
    await invalidateAdminCampaignCache(
      adminEmail,
      action,
      id,
      cleanStatement,
      payload,
      targetEmail
    );
    return NextResponse.json({ success: true, message: "Ad campaign deactivated successfully." });
  }

  if (action === "delete_ad") {
    if (!id) return NextResponse.json({ error: "Ad ID is required" }, { status: 400 });

    const [
      { data: activeAd, error: activeFetchErr },
      { data: pendingAd, error: pendingFetchErr },
      { data: completedAd, error: completedFetchErr },
      { data: addsCompletedAd, error: addsCompletedFetchErr },
      { data: bids },
    ] = await Promise.all([
      supabaseAdmin.from("addsactive").select("*").eq("id", id).maybeSingle(),
      supabaseAdmin.from("adds").select("*").eq("id", id).maybeSingle(),
      supabaseAdmin.from("completed_ads").select("*").eq("id", id).maybeSingle(),
      supabaseAdmin.from("addscompleted").select("*").eq("id", id).maybeSingle(),
      supabaseAdmin.from("bidded_ads").select("*").eq("ad_id", id),
    ]);

    if (activeFetchErr || pendingFetchErr || completedFetchErr || addsCompletedFetchErr) {
      console.error(
        "❌ Error loading ad before delete:",
        activeFetchErr,
        pendingFetchErr,
        completedFetchErr,
        addsCompletedFetchErr
      );
      return NextResponse.json({ error: "Failed to load ad campaign for deletion" }, { status: 500 });
    }

    if (!activeAd && !pendingAd && !completedAd && !addsCompletedAd) {
      return NextResponse.json({ error: "Ad not found" }, { status: 404 });
    }

    const targetEmail =
      activeAd?.user_email || pendingAd?.user_email || completedAd?.user_email || addsCompletedAd?.user_email;
    const batchId = crypto.randomUUID();
    const deleteReason = payload?.statement || payload?.reason || "Deleted permanently by admin";
    const archiveBatches: Promise<unknown>[] = [];
    if (activeAd) {
      archiveBatches.push(
        archiveRowsToRecoveryTrash({
          actionType: "admin_delete_ad",
          sourceTable: "addsactive",
          rows: [activeAd],
          batchId,
          deletedBy: `admin:${adminEmail}`,
          reason: deleteReason,
          relatedRowsBySourceId:
            Array.isArray(bids) && bids.length > 0 ? { [id]: [{ table: "bidded_ads", rows: bids }] } : undefined,
        })
      );
    }
    if (pendingAd) {
      archiveBatches.push(
        archiveRowsToRecoveryTrash({
          actionType: "admin_delete_ad",
          sourceTable: "adds",
          rows: [pendingAd],
          batchId,
          deletedBy: `admin:${adminEmail}`,
          reason: deleteReason,
        })
      );
    }
    if (completedAd) {
      archiveBatches.push(
        archiveRowsToRecoveryTrash({
          actionType: "admin_delete_ad",
          sourceTable: "completed_ads",
          rows: [completedAd],
          batchId,
          deletedBy: `admin:${adminEmail}`,
          reason: deleteReason,
        })
      );
    }
    if (addsCompletedAd) {
      archiveBatches.push(
        archiveRowsToRecoveryTrash({
          actionType: "admin_delete_ad",
          sourceTable: "addscompleted",
          rows: [addsCompletedAd],
          batchId,
          deletedBy: `admin:${adminEmail}`,
          reason: deleteReason,
        })
      );
    }
    if (archiveBatches.length > 0) {
      const archiveResults = await Promise.allSettled(archiveBatches);
      if (hasArchiveFailure(archiveResults)) {
        console.error("❌ Aborting delete_ad because recovery archive failed:", archiveResults);
        return NextResponse.json(
          { error: "Failed to archive ad campaign before deletion; delete aborted." },
          { status: 500 }
        );
      }
    }

    const [delActive, delPending, delCompleted, delAddsCompleted] = await Promise.all([
      supabaseAdmin.from("addsactive").delete().eq("id", id),
      supabaseAdmin.from("adds").delete().eq("id", id),
      completedAd
        ? supabaseAdmin.from("completed_ads").delete().eq("id", id)
        : Promise.resolve({ error: null }),
      addsCompletedAd
        ? supabaseAdmin.from("addscompleted").delete().eq("id", id)
        : Promise.resolve({ error: null }),
    ]);

    if (delActive.error || delPending.error || delCompleted.error || delAddsCompleted.error) {
      console.error(
        "❌ Error deleting ad:",
        delActive.error,
        delPending.error,
        delCompleted.error,
        delAddsCompleted.error
      );
      return NextResponse.json({ error: "Failed to delete ad campaign" }, { status: 500 });
    }

    const secondaryCleanupLabels = ["bidded_ads", "ad_reports", "blocked_ads"] as const;
    const secondaryResults = await Promise.allSettled([
      supabaseAdmin.from("bidded_ads").delete().eq("ad_id", id),
      supabaseAdmin.from("ad_reports").delete().eq("ad_id", id),
      supabaseAdmin.from("blocked_ads").delete().eq("ad_id", id),
    ]);
    secondaryResults.forEach((r, idx) => {
      if (r.status === "rejected") {
        console.warn(`⚠️ delete_ad secondary cleanup rejected (${secondaryCleanupLabels[idx]}):`, r.reason);
      } else if (r.value && typeof r.value === "object" && (r.value as any).error) {
        console.warn(
          `⚠️ delete_ad secondary cleanup error (${secondaryCleanupLabels[idx]}):`,
          (r.value as any).error
        );
      }
    });

    const mediaUrls = [
      activeAd?.ad_media,
      activeAd?.ad_media_url,
      pendingAd?.ad_media,
      pendingAd?.ad_media_url,
      completedAd?.ad_media,
      completedAd?.ad_media_url,
      addsCompletedAd?.ad_media,
      addsCompletedAd?.ad_media_url,
    ].filter(Boolean);
    if (mediaUrls.length > 0) {
      await purgeStorageMedia(mediaUrls, "ad-media").catch(() => {});
    }

    if (activeAd?.retarget_spec) {
      invalidateActiveRetargetAdvertisersCache();
    }

    await invalidateAdminCampaignCache(adminEmail, action, id, payload?.statement || payload?.reason, payload, targetEmail);
    return NextResponse.json({ success: true, message: "Ad campaign deleted permanently." });
  }

  if (action === "save_ad_edit") {
    return handleSaveAdEdit(adminEmail, id, payload);
  }

  if (action === "direct_post_ad") {
    return handleDirectPostAd(adminEmail, now, id, payload);
  }

  if (action === "update_delivery_control") {
    const cleanAdId = String(id || payload?.adId || "").trim();
    if (!cleanAdId || cleanAdId.length > 128 || /[\s:]/.test(cleanAdId)) {
      return NextResponse.json({ error: "Invalid campaign ID" }, { status: 400 });
    }
    const rawExtend =
      payload?.extendDays !== undefined ? payload.extendDays : payload?.extend_days;
    const extendDays =
      rawExtend === undefined || rawExtend === null ? 0 : Math.floor(Number(rawExtend));
    const allowNewSignups =
      typeof payload?.allowNewSignups === "boolean"
        ? payload.allowNewSignups
        : typeof payload?.allow_new_signups === "boolean"
        ? payload.allow_new_signups
        : null;
    const allowSmartBroadening =
      typeof payload?.allowSmartBroadening === "boolean"
        ? payload.allowSmartBroadening
        : typeof payload?.allow_smart_broadening === "boolean"
        ? payload.allow_smart_broadening
        : null;
    const applyAll = Boolean(payload?.applyAll ?? payload?.apply_all);

    if (
      !applyAll &&
      (!Number.isFinite(extendDays) || !Number.isInteger(extendDays) || extendDays < 0 || extendDays > 3)
    ) {
      return NextResponse.json(
        { code: "INVALID_EXTENSION_STEP", error: "Extension days must be between 0 and 3." },
        { status: 400 }
      );
    }

    const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc(
      "apply_ad_delivery_control",
      {
        p_ad_id: cleanAdId,
        p_actor_email: adminEmail,
        p_is_admin: true,
        p_extend_days: extendDays,
        p_allow_new_signups: allowNewSignups,
        p_allow_smart_broadening: allowSmartBroadening,
        p_apply_all: applyAll,
      }
    );

    if (rpcErr) {
      console.error("❌ Admin apply_ad_delivery_control RPC error:", rpcErr.message || rpcErr);
      return NextResponse.json(
        { error: rpcErr.message || "Unable to update delivery settings." },
        { status: 500 }
      );
    }
    if (!rpcRes || (rpcRes as any).success !== true) {
      const code = String((rpcRes as any)?.code || "BAD_REQUEST");
      const status = code === "NOT_FOUND" ? 404 : code === "FORBIDDEN" ? 403 : 400;
      return NextResponse.json(
        { code, error: String((rpcRes as any)?.error || "Unable to update delivery settings.") },
        { status }
      );
    }

    const ownerEmail = String((rpcRes as any).user_email || "").toLowerCase().trim() || undefined;
    const exitedRollover = Boolean((rpcRes as any).exited_rollover);
    const inRolloverExtRequired = Boolean((rpcRes as any).in_rollover_extension_required);
    if (isRedisReady()) {
      const delKeys = [`ad:detail:${cleanAdId}`, `ad:public:status:${cleanAdId}`];
      if (exitedRollover) delKeys.push(`rollover:notified:${cleanAdId}`);
      const { evictAdFromRedisCategoryPools } = await import("../feed/categoryPoolKeys");
      await Promise.allSettled([
        deleteRedisKeysClusterSafe(redisConnection, delKeys),
        evictAdFromRedisCategoryPools(redisConnection, cleanAdId, {
          adType: (rpcRes as any).ad_type ?? null,
          isAdminPost: false,
          country:
            typeof (rpcRes as any).country === "string" || Array.isArray((rpcRes as any).country)
              ? (rpcRes as any).country
              : null,
        }).catch(() => {}),
        typeof (redisConnection as any).incr === "function"
          ? redisConnection.incr("feed:pool:version").catch(() => {})
          : Promise.resolve(),
      ]);
    }
    if (
      Boolean((rpcRes as any).allow_new_signups) &&
      (rpcRes as any).allow_smart_broadening === false
    ) {
      try {
        const { enqueueNewSignupSupplyRefresh } = await import("../ads/newSignupSupply");
        enqueueNewSignupSupplyRefresh([cleanAdId]);
      } catch {}
    }

    await invalidateAdminCampaignCache(
      adminEmail,
      action,
      cleanAdId,
      payload?.reason || "Admin delivery control update",
      {
        applied_extend_days: (rpcRes as any).applied_extend_days,
        allow_new_signups: (rpcRes as any).allow_new_signups,
        allow_smart_broadening: (rpcRes as any).allow_smart_broadening,
        exited_rollover: exitedRollover,
      },
      ownerEmail
    );

    const applied = Number((rpcRes as any).applied_extend_days || 0);
    return NextResponse.json({
      success: true,
      data: rpcRes,
      message:
        applied > 0
          ? `Campaign extended by ${applied} ${applied === 1 ? "day" : "days"} and delivery settings saved.`
          : inRolloverExtRequired
          ? "Preferences saved, but this campaign is still in Rollover Mode. Extend by +1 to +3 days to exit rollover and apply these settings."
          : "Delivery & broadening settings saved.",
    });
  }

  if (action === "bulk_update_delivery_control") {
    const rawIds = Array.isArray(payload?.adIds) ? payload.adIds : [];
    const adIds: string[] = Array.from(
      new Set(
        rawIds
          .map((v: unknown) => String(v || "").trim())
          .filter((v: string) => Boolean(v) && v.length <= 128 && !/[\s:]/.test(v))
      )
    ).slice(0, 50);
    if (adIds.length === 0) {
      return NextResponse.json({ error: "Provide 1 to 50 valid campaign IDs." }, { status: 400 });
    }
    const rawExtend =
      payload?.extendDays !== undefined ? payload.extendDays : payload?.extend_days;
    const extendDays =
      rawExtend === undefined || rawExtend === null ? 0 : Math.floor(Number(rawExtend));
    const allowNewSignups =
      typeof payload?.allowNewSignups === "boolean"
        ? payload.allowNewSignups
        : typeof payload?.allow_new_signups === "boolean"
        ? payload.allow_new_signups
        : null;
    const allowSmartBroadening =
      typeof payload?.allowSmartBroadening === "boolean"
        ? payload.allowSmartBroadening
        : typeof payload?.allow_smart_broadening === "boolean"
        ? payload.allow_smart_broadening
        : null;
    const applyAll = Boolean(payload?.applyAll ?? payload?.apply_all);
    if (
      !applyAll &&
      (!Number.isFinite(extendDays) || !Number.isInteger(extendDays) || extendDays < 0 || extendDays > 3)
    ) {
      return NextResponse.json(
        { code: "INVALID_EXTENSION_STEP", error: "Extension days must be between 0 and 3." },
        { status: 400 }
      );
    }
    if (!applyAll && extendDays === 0 && allowNewSignups === null && allowSmartBroadening === null) {
      return NextResponse.json(
        { code: "NO_CHANGES", error: "Choose at least one option to update." },
        { status: 400 }
      );
    }

    let updated = 0;
    let failed = 0;
    let inRolloverExtensionRequiredCount = 0;
    const exitedIds: string[] = [];
    const detailDelKeys: string[] = [];
    const updatedEvictMetas: Array<{
      adId: string;
      adType: unknown;
      country: string | string[] | null;
    }> = [];
    const ownerEmails = new Set<string>();
    const warmupIds: string[] = [];
    const errors: Array<{ adId: string; error: string }> = [];
    const { evictAdFromL1FeedCaches } = await import("../utils/cache");

    const CONCURRENCY = 5;
    for (let i = 0; i < adIds.length; i += CONCURRENCY) {
      const batch = adIds.slice(i, i + CONCURRENCY);
      const settled = await Promise.allSettled(
        batch.map(async (adId) => {
          const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc(
            "apply_ad_delivery_control",
            {
              p_ad_id: adId,
              p_actor_email: adminEmail,
              p_is_admin: true,
              p_extend_days: extendDays,
              p_allow_new_signups: allowNewSignups,
              p_allow_smart_broadening: allowSmartBroadening,
              p_apply_all: applyAll,
            }
          );
          if (rpcErr || !rpcRes || (rpcRes as any).success !== true) {
            throw new Error(
              rpcErr?.message || String((rpcRes as any)?.error || "Update failed")
            );
          }
          return { adId, rpcRes: rpcRes as Record<string, any> };
        })
      );
      for (let j = 0; j < settled.length; j++) {
        const res = settled[j];
        if (res.status === "fulfilled") {
          updated++;
          const { adId, rpcRes } = res.value;
          try {
            evictAdFromL1FeedCaches(adId);
          } catch {}
          detailDelKeys.push(`ad:detail:${adId}`, `ad:public:status:${adId}`);
          updatedEvictMetas.push({
            adId,
            adType: rpcRes.ad_type ?? null,
            country:
              typeof rpcRes.country === "string" || Array.isArray(rpcRes.country)
                ? rpcRes.country
                : null,
          });
          if (rpcRes.exited_rollover) {
            exitedIds.push(adId);
            detailDelKeys.push(`rollover:notified:${adId}`);
          }
          if (rpcRes.in_rollover_extension_required) {
            inRolloverExtensionRequiredCount++;
          }
          if (rpcRes.user_email) ownerEmails.add(String(rpcRes.user_email).toLowerCase().trim());
          if (rpcRes.allow_new_signups && rpcRes.allow_smart_broadening === false) {
            warmupIds.push(adId);
          }
        } else {
          failed++;
          errors.push({ adId: batch[j], error: res.reason?.message || "Update failed" });
        }
      }
    }

    if (isRedisReady() && detailDelKeys.length > 0) {
      const { evictAdFromRedisCategoryPools, FEED_POOL_VERSION_KEY } = await import(
        "../feed/categoryPoolKeys"
      );
      let poolVersion: string | null = null;
      if (typeof (redisConnection as any).get === "function") {
        try {
          const rawVer = await redisConnection.get(FEED_POOL_VERSION_KEY);
          if (rawVer && /^\d+$/.test(String(rawVer))) poolVersion = String(rawVer);
        } catch {}
      }
      const evictAllPools = async () => {
        const POOL_CHUNK = 10;
        for (let i = 0; i < updatedEvictMetas.length; i += POOL_CHUNK) {
          await Promise.allSettled(
            updatedEvictMetas.slice(i, i + POOL_CHUNK).map((meta) =>
              evictAdFromRedisCategoryPools(redisConnection, meta.adId, {
                adType: meta.adType,
                isAdminPost: false,
                country: meta.country,
                poolVersion,
              }).catch(() => {})
            )
          );
        }
      };
      const tasks: Promise<unknown>[] = [
        deleteRedisKeysClusterSafe(redisConnection, detailDelKeys, 200),
        evictAllPools(),
      ];
      if (typeof (redisConnection as any).incr === "function") {
        tasks.push(redisConnection.incr("feed:pool:version").catch(() => {}));
      }
      await Promise.allSettled(tasks);
    }
    if (warmupIds.length > 0) {
      try {
        const { enqueueNewSignupSupplyRefresh } = await import("../ads/newSignupSupply");
        enqueueNewSignupSupplyRefresh(warmupIds);
      } catch {}
    }
    await invalidateAdminCampaignCache(
      adminEmail,
      action,
      adIds[0],
      payload?.reason || `Bulk delivery control update (${updated}/${adIds.length})`,
      {
        total: adIds.length,
        updated,
        failed,
        exitedCount: exitedIds.length,
        inRolloverExtensionRequiredCount,
      }
    );
    if (ownerEmails.size > 0) {
      const { invalidateCachedUserCampaigns } = await import("../utils/cache");
      await Promise.allSettled(
        Array.from(ownerEmails).map((em) => invalidateCachedUserCampaigns(em).catch(() => {}))
      );
    }

    return NextResponse.json({
      success: updated > 0 || failed === 0,
      updated,
      failed,
      total: adIds.length,
      exitedRolloverCount: exitedIds.length,
      inRolloverExtensionRequiredCount,
      errors: errors.slice(0, 10),
      message: `Updated ${updated}/${adIds.length} campaigns${failed > 0 ? ` (${failed} skipped/failed)` : ""}${
        exitedIds.length > 0 ? ` • ${exitedIds.length} exited rollover` : ""
      }${
        inRolloverExtensionRequiredCount > 0
          ? ` • ${inRolloverExtensionRequiredCount} still in rollover (needs +1..+3d)`
          : ""
      }.`,
    });
  }

  if (action === "run_rollover_sweep") {
    const { runRolloverSweep } = await import("../services/rolloverService");
    const result = await runRolloverSweep({ batchSize: 200, maxBatches: 3 });
    await invalidateAdminCampaignCache(
      adminEmail,
      action,
      undefined,
      payload?.reason || "Manual admin rollover sweep",
      result
    );
    return NextResponse.json({
      ...result,
      message: result.skipped
        ? "Rollover sweep is already running in another worker."
        : `Rollover sweep complete: ${result.processedCount} checked, ${result.transitionedCount} entered rollover, ${result.stage1UpdatedCount} Stage 1 updated, ${result.dailyRolledCount} daily caps rolled.`,
    });
  }

  return NextResponse.json({ error: "Unhandled ad action" }, { status: 400 });
}

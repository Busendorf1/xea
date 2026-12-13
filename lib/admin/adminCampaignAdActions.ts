import crypto from "crypto";
import { NextResponse } from "next/server";
import supabaseAdmin from "../utils/dbAdmin";
import { purgeStorageMedia } from "../utils/storageCleaner";
import { archiveRowsToRecoveryTrash } from "../services/recoveryService";
import { dispatchFeedDropWebhook, dispatchNotificationWebhook } from "../webhookDispatcher";
import { invalidateUserNotificationCaches } from "../notifications/notificationCache";
import {
  ALLOWED_AD_EDIT_FIELDS,
  invalidateAdminCampaignCache,
  normalizeAdminAdRecord,
  pickAllowedFields,
} from "./adminCampaignShared";
import {
  handleDirectPostAd,
  handleSaveAdEdit,
  syncActiveAdBiddedState,
} from "./adminCampaignEditAndDirect";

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
    const isBudgetIncreased =
      payStatusLower === "unpaid" &&
      (Number(pendingAd.total_cost || 0) > Number(activeAd?.total_cost || 0) ||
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
      const { data: updatedActiveAd, error: updateActiveErr } = await supabaseAdmin
        .from("addsactive")
        .update(updatedFields)
        .eq("id", id)
        .select("*")
        .maybeSingle();

      if (updateActiveErr) throw updateActiveErr;

      await syncActiveAdBiddedState(id, updatedActiveAd);
      await supabaseAdmin.from("adds").delete().eq("id", id);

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
    if (advertiserEmail) {
      const { data: existingQueue } = await supabaseAdmin
        .from("adds")
        .select("id, admin_statement, completed_at")
        .eq("user_email", advertiserEmail)
        .is("completed_at", null);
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
      // Defense-in-depth against legacy "paid" active-edit rows whose parent campaign already completed
      if (!pendingAd.is_admin_post) {
        try {
          const [{ data: compRow }, { data: legacyCompRow }] = await Promise.all([
            supabaseAdmin.from("completed_ads").select("id").eq("id", id).maybeSingle(),
            supabaseAdmin.from("addscompleted").select("id").eq("id", id).maybeSingle(),
          ]);
          if (compRow || legacyCompRow) {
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
      const { data: liveAd, error: pubErr } = await supabaseAdmin
        .from("addsactive")
        .upsert(
          [
            {
              ...publishPayload,
              admin_statement: approvedStatement,
              is_paused: false,
            },
          ],
          { onConflict: "id" }
        )
        .select("*")
        .maybeSingle();
      if (pubErr) throw pubErr;

      await syncActiveAdBiddedState(id, liveAd || publishPayload);
      await supabaseAdmin.from("adds").delete().eq("id", id);

      const notifRow = {
        user_email: String(pendingAd.user_email || "").toLowerCase().trim(),
        title: "Ad Approved & Live",
        message: "Your paid ad campaign was approved and is now live!",
      };
      await supabaseAdmin.from("notifications").insert([notifRow]);
      await invalidateUserNotificationCaches(notifRow.user_email);
      dispatchNotificationWebhook(notifRow).catch(() => {});

      await invalidateAdminCampaignCache(adminEmail, action, id, payload?.statement || payload?.reason, payload, pendingAd.user_email);
      return NextResponse.json({
        success: true,
        message: "Paid ad campaign approved and published live immediately!",
      });
    }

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
  }

  if (action === "reject_ad") {
    if (!id) return NextResponse.json({ error: "Ad ID is required" }, { status: 400 });

    const { data: adToReject } = await supabaseAdmin
      .from("adds")
      .select("user_email, total_cost, ad_media, ad_media_url")
      .eq("id", id)
      .maybeSingle();

    if (!adToReject) {
      return NextResponse.json({ error: "Ad not found" }, { status: 404 });
    }

    const feedbackReason = payload?.statement || payload?.reason || "Did not meet advertising guidelines.";
    const rejectStatement = `REJECTED:${feedbackReason}`;

    await supabaseAdmin
      .from("adds")
      .update({
        admin_statement: rejectStatement,
        is_paused: true,
      })
      .eq("id", id);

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

    const isPaused = action === "pause_ad";
    const activeUpdateData: Record<string, any> = { is_paused: isPaused };
    const pendingUpdateData: Record<string, any> = { is_paused: isPaused };

    if (isPaused) {
      if (payload?.statement !== undefined && payload?.statement !== null) {
        const cleanStmt = String(payload.statement).trim() || null;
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
      supabaseAdmin.from("adds").update(pendingUpdateData).eq("id", id).select("user_email").maybeSingle(),
    ]);

    if (isPaused) {
      await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", id).then(() => {}, () => {});
    } else if (activeRes?.data) {
      await syncActiveAdBiddedState(id, activeRes.data);
      dispatchFeedDropWebhook(activeRes.data).catch(() => {});
    }

    const targetEmail = activeRes?.data?.user_email || pendingRes?.data?.user_email;
    await invalidateAdminCampaignCache(
      adminEmail,
      action,
      id,
      payload?.statement || payload?.reason,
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

    const updateData: Record<string, any> = {
      completed_at: now,
      is_paused: true,
    };
    if (payload?.statement) {
      updateData.admin_statement = String(payload.statement);
    }

    const [activeRes, pendingRes] = await Promise.all([
      supabaseAdmin.from("addsactive").update(updateData).eq("id", id).select("user_email").maybeSingle(),
      supabaseAdmin.from("adds").update(updateData).eq("id", id).select("user_email").maybeSingle(),
      supabaseAdmin.from("bidded_ads").delete().eq("ad_id", id),
    ]);

    const targetEmail = activeRes?.data?.user_email || pendingRes?.data?.user_email;
    await invalidateAdminCampaignCache(
      adminEmail,
      action,
      id,
      payload?.statement || payload?.reason,
      payload,
      targetEmail
    );
    return NextResponse.json({ success: true, message: "Ad campaign deactivated successfully." });
  }

  if (action === "delete_ad") {
    if (!id) return NextResponse.json({ error: "Ad ID is required" }, { status: 400 });

    const [{ data: activeAd }, { data: pendingAd }, { data: completedAd }, { data: addsCompletedAd }, { data: bids }] =
      await Promise.all([
        supabaseAdmin.from("addsactive").select("*").eq("id", id).maybeSingle(),
        supabaseAdmin.from("adds").select("*").eq("id", id).maybeSingle(),
        supabaseAdmin.from("completed_ads").select("*").eq("id", id).maybeSingle(),
        supabaseAdmin.from("addscompleted").select("*").eq("id", id).maybeSingle(),
        supabaseAdmin.from("bidded_ads").select("*").eq("ad_id", id),
      ]);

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
      await Promise.allSettled(archiveBatches);
    }

    const mediaUrls = activeAd?.ad_media || activeAd?.ad_media_url || pendingAd?.ad_media || pendingAd?.ad_media_url || completedAd?.ad_media || completedAd?.ad_media_url;
    if (mediaUrls) {
      await purgeStorageMedia(mediaUrls, "ad-media").catch(() => {});
    }

    await Promise.allSettled([
      supabaseAdmin.from("bidded_ads").delete().eq("ad_id", id),
      supabaseAdmin.from("ad_reports").delete().eq("ad_id", id),
      supabaseAdmin.from("blocked_ads").delete().eq("ad_id", id),
      supabaseAdmin.from("completed_ads").delete().eq("id", id),
      supabaseAdmin.from("addscompleted").delete().eq("id", id),
    ]);

    const [delActive, delPending] = await Promise.all([
      supabaseAdmin.from("addsactive").delete().eq("id", id),
      supabaseAdmin.from("adds").delete().eq("id", id),
    ]);

    if (delActive.error && delPending.error) {
      console.error("❌ Error deleting ad:", delActive.error, delPending.error);
      return NextResponse.json({ error: "Failed to delete ad campaign" }, { status: 500 });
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

  return NextResponse.json({ error: "Unhandled ad action" }, { status: 400 });
}

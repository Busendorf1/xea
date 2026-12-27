import crypto from "crypto";
import { NextResponse } from "next/server";
import supabaseAdmin from "../utils/dbAdmin";
import redisConnection, { isRedisReady } from "../redis";
import { purgeStorageMedia } from "../utils/storageCleaner";
import { archiveRowsToRecoveryTrash } from "../services/recoveryService";
import { dispatchNotificationWebhook } from "../webhookDispatcher";
import { invalidateUserNotificationCaches } from "../notifications/notificationCache";
import {
  ALLOWED_DIRECT_HIGHLIGHT_FIELDS,
  ALLOWED_HIGHLIGHT_EDIT_FIELDS,
  hasAdminScriptInjection,
  invalidateAdminCampaignCache,
  normalizeAdminPostStyle,
  pickAllowedFields,
  sanitizeAdminBrandName,
  sanitizeAdminExternalUrl,
  validateAdminModerationStatement,
} from "./adminCampaignShared";
import {
  parseTargetEmailsInput,
  sanitizeBehavioralSegments,
} from "../targeting/behavioralSegments";
import { getCanonicalHighlightFloorRateNgn } from "../utils/currency";
import { mergeActiveHighlightEditCounters } from "../ads/activeEditMerge";

const MIGRATION_NEW_HIGHLIGHT_COLUMNS = [
  "post_style",
  "custom_brand_name",
  "custom_logo_url",
  "target_behavior_segments",
  "target_user_emails",
] as const;

const inProcessApproveLocks = new Map<string, Promise<void>>();
const RELEASE_LOCK_LUA = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

async function withHighlightApproveLock<T>(
  advertiserEmail: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = advertiserEmail.toLowerCase().trim();
  const prev = inProcessApproveLocks.get(key) || Promise.resolve();
  let releaseLocal!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseLocal = resolve;
  });
  const chained = prev.then(() => current);
  inProcessApproveLocks.set(key, chained);

  await prev;

  const lockKey = `lock:hl_approve:${key}`;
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
        { error: "Another highlight approval for this advertiser is in progress. Please retry." },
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
    if (inProcessApproveLocks.get(key) === chained) {
      inProcessApproveLocks.delete(key);
    }
  }
}

function isUndefinedColumnError(err: any): boolean {
  if (!err) return false;
  const msg = String(err.message || err.details || "");
  return err.code === "42703" || msg.includes("does not exist") || msg.includes("schema cache");
}

export async function handleAdminHighlightCampaignAction(
  action: string,
  adminEmail: string,
  now: string,
  id?: string,
  payload?: Record<string, any>
): Promise<NextResponse> {
  if (action === "approve_highlight") {
    if (!id) return NextResponse.json({ error: "Highlight ID is required" }, { status: 400 });

    const { data: pendingHighlight, error: fetchHlErr } = await supabaseAdmin
      .from("news")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (fetchHlErr || !pendingHighlight) {
      return NextResponse.json({ error: "Highlight not found in pending review queue" }, { status: 404 });
    }

    if (pendingHighlight.admin_statement?.startsWith("APPROVED:") || pendingHighlight.status === "approved") {
      return NextResponse.json({
        success: true,
        message: "Highlight has already been approved and is awaiting payment.",
      });
    }

    const { data: activeHl } = await supabaseAdmin
      .from("newsactive")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    const isDeliveringActive = !!activeHl;
    const hlOwnerEmail = String(pendingHighlight.user_email || activeHl?.user_email || "").toLowerCase().trim();
    let ownerCountry: string | null = null;
    if (isDeliveringActive && hlOwnerEmail) {
      const { data: ownerRow } = await supabaseAdmin
        .from("users")
        .select("country")
        .eq("email", hlOwnerEmail)
        .maybeSingle();
      ownerCountry = ownerRow?.country || null;
    }
    const computeCanonicalDailyRate = (hl: Record<string, any> | null | undefined): number => {
      if (!hl) return 0;
      const hlType = String(hl.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status";
      let floorRate = getCanonicalHighlightFloorRateNgn(ownerCountry, hlType);
      if (hlType === "feed") {
        const cap = Math.max(1, Math.min(3, Math.floor(Number(hl.daily_retarget_cap || 1))));
        for (let i = 1; i < cap; i++) floorRate = Number((floorRate * 2.75).toFixed(2));
      }
      const rawBid = hl.is_bidded && hl.bid_price ? Number(hl.bid_price) : 0;
      return Math.max(floorRate, Number.isFinite(rawBid) ? rawBid : 0);
    };
    const origDays = Math.max(1, Number(activeHl?.campaign_days || 1));
    const origRate = computeCanonicalDailyRate(activeHl);
    const origCost = origDays * origRate;
    const newDays = Math.max(1, Number(pendingHighlight.campaign_days || 1));
    const newRate = computeCanonicalDailyRate(pendingHighlight);
    const newCost = newDays * newRate;
    const hlPayStatusLower = String(pendingHighlight.payment_status || "").toLowerCase().trim();
    const isBudgetIncreased =
      hlPayStatusLower === "unpaid" &&
      (newCost > origCost || newDays > origDays);

    // Security (Active-Edit TOCTOU): Never republish an expired/completed highlight for free
    if (hlPayStatusLower === "active_edit" && !isDeliveringActive) {
      await supabaseAdmin.from("news").delete().eq("id", id);
      return NextResponse.json(
        {
          error:
            "This live highlight already expired or completed before the edit was approved. It cannot be republished without a new paid order.",
        },
        { status: 409 }
      );
    }

    if (isDeliveringActive && !isBudgetIncreased) {
      const updatedHlFields = pickAllowedFields(pendingHighlight, ALLOWED_HIGHLIGHT_EDIT_FIELDS);

      const { error: updateActiveErr } = await supabaseAdmin
        .from("newsactive")
        .update(updatedHlFields)
        .eq("id", id);

      if (updateActiveErr) throw updateActiveErr;

      const { error: delEditErr } = await supabaseAdmin.from("news").delete().eq("id", id);
      if (delEditErr) {
        console.error("❌ Failed to delete applied active highlight edit from pending queue:", delEditErr);
      }

      const notifRow = {
        user_email: String(pendingHighlight.user_email || "").toLowerCase().trim(),
        title: "Highlight Edit Live",
        message: "Your highlight edit was approved and applied to your live highlight.",
      };
      await supabaseAdmin.from("notifications").insert([notifRow]);
      await invalidateUserNotificationCaches(notifRow.user_email);
      dispatchNotificationWebhook(notifRow).catch(() => {});

      await invalidateAdminCampaignCache(adminEmail, action, id, payload?.statement || payload?.reason, payload, pendingHighlight.user_email);
      return NextResponse.json({
        success: true,
        message: "Active highlight edit approved! Applied directly to live feed without requiring payment.",
      });
    }

    const advertiserEmail = String(pendingHighlight.user_email || "").toLowerCase().trim();
    const runApprove = async (): Promise<NextResponse> => {
      // Only enforce the 2-unpaid highlight queue cap when approving an unpaid highlight
      if (advertiserEmail && hlPayStatusLower !== "paid") {
        const { data: existingHlQueue, error: queueErr } = await supabaseAdmin
          .from("news")
          .select("id, admin_statement")
          .eq("user_email", advertiserEmail);
        if (queueErr) throw queueErr;
        const { evaluateCampaignQueueLimits } = await import("@/lib/ads/queueLimits");
        const queueState = evaluateCampaignQueueLimits(existingHlQueue, "highlight", id);
        if (!queueState.canApproveMore) {
          return NextResponse.json(
            {
              error:
                "Advertiser already has 2 approved unpaid highlights awaiting payment. They must pay or delete one before another can be approved.",
            },
            { status: 400 }
          );
        }
      }

      const approvedStatement = `APPROVED:${now}`;

      // If the highlight was already paid prior to approval, publish live immediately with server-computed expires_at
      if (hlPayStatusLower === "paid") {
        const targetActiveHlId = pendingHighlight.editing_id
          ? String(pendingHighlight.editing_id).trim()
          : String(id);
        let parentActiveHl: Record<string, any> | null =
          activeHl && targetActiveHlId === String(id) ? activeHl : null;
        if (!parentActiveHl && pendingHighlight.editing_id && targetActiveHlId !== String(id)) {
          const { data: editingParentHl, error: editingParentHlErr } = await supabaseAdmin
            .from("newsactive")
            .select("*")
            .eq("id", targetActiveHlId)
            .maybeSingle();
          if (editingParentHlErr) {
            console.error("❌ Error fetching parent active highlight during paid approve_highlight:", editingParentHlErr);
            return NextResponse.json(
              { error: "Failed to load parent active highlight before approval." },
              { status: 500 }
            );
          }
          if (editingParentHl && (editingParentHl as any).id) {
            const parentOwner = String((editingParentHl as any).user_email || "")
              .toLowerCase()
              .trim();
            const pendingOwner = String(pendingHighlight.user_email || "")
              .toLowerCase()
              .trim();
            if (parentOwner && pendingOwner && parentOwner !== pendingOwner) {
              return NextResponse.json(
                { error: "Cannot merge paid highlight edit into another advertiser's active highlight." },
                { status: 403 }
              );
            }
            parentActiveHl = editingParentHl as Record<string, any>;
          }
        }

        const {
          status: _st,
          approved_at: _aa,
          payment_status: _ps,
          editing_id: _eid,
          ...publishHlPayload
        } = pendingHighlight;
        const days = Math.max(1, Math.min(90, Math.floor(Number(pendingHighlight.campaign_days || 1))));
        const parsedStartMs = pendingHighlight.scheduled_start_at
          ? new Date(pendingHighlight.scheduled_start_at).getTime()
          : NaN;
        const startMs = Number.isFinite(parsedStartMs) && parsedStartMs > Date.now() ? parsedStartMs : Date.now();
        const serverExpiresAt = new Date(startMs + days * 86400 * 1000).toISOString();

        const baseHlRow = {
          ...publishHlPayload,
          campaign_days: days,
          expires_at: serverExpiresAt,
          admin_statement: parentActiveHl ? null : approvedStatement,
          is_paused: false,
        };
        const writeHlRow = parentActiveHl
          ? mergeActiveHighlightEditCounters(baseHlRow, parentActiveHl, {
              targetId: targetActiveHlId,
              isFreeAdmin: Boolean(pendingHighlight.is_admin_post),
            })
          : baseHlRow;

        const { error: pubHlErr } = parentActiveHl
          ? await supabaseAdmin
              .from("newsactive")
              .update(writeHlRow)
              .eq("id", targetActiveHlId)
          : await supabaseAdmin
              .from("newsactive")
              .upsert([writeHlRow], { onConflict: "id" });
        if (pubHlErr) throw pubHlErr;

        const { error: delPendingErr } = await supabaseAdmin.from("news").delete().eq("id", id);
        if (delPendingErr) {
          // Roll back newsactive write so the highlight is never left duplicated across both tables
          console.error("❌ Failed to delete paid highlight from pending queue after publish:", delPendingErr);
          if (parentActiveHl) {
            await supabaseAdmin
              .from("newsactive")
              .upsert([parentActiveHl], { onConflict: "id" })
              .then(() => {}, () => {});
          } else {
            await supabaseAdmin
              .from("newsactive")
              .delete()
              .eq("id", targetActiveHlId)
              .then(() => {}, () => {});
          }
          return NextResponse.json(
            { error: "Failed to finalize paid highlight approval; publish was rolled back." },
            { status: 500 }
          );
        }

        const notifRow = {
          user_email: String(pendingHighlight.user_email || "").toLowerCase().trim(),
          title: "Highlight Approved & Live",
          message: "Your paid highlight was approved and is now live!",
        };
        await supabaseAdmin.from("notifications").insert([notifRow]);
        await invalidateUserNotificationCaches(notifRow.user_email);
        dispatchNotificationWebhook(notifRow).catch(() => {});

        await invalidateAdminCampaignCache(adminEmail, action, targetActiveHlId, payload?.statement || payload?.reason, payload, pendingHighlight.user_email);
        return NextResponse.json({
          success: true,
          message: "Paid highlight approved and published live immediately!",
        });
      }

      const prevAdminStatement = pendingHighlight.admin_statement ?? null;
      const prevStatus = pendingHighlight.status ?? null;
      const prevApprovedAt = pendingHighlight.approved_at ?? null;
      const prevIsPaused = pendingHighlight.is_paused ?? false;

      let { error: approveHlErr } = await supabaseAdmin
        .from("news")
        .update({
          admin_statement: approvedStatement,
          status: "approved_pending_publish",
          approved_at: now,
          is_paused: false,
        })
        .eq("id", id);

      if (
        approveHlErr &&
        (approveHlErr.code === "42703" ||
          String(approveHlErr.message || "").includes("approved_at") ||
          String(approveHlErr.message || "").includes("status"))
      ) {
        const fb = await supabaseAdmin
          .from("news")
          .update({
            admin_statement: approvedStatement,
            is_paused: false,
          })
          .eq("id", id);
        approveHlErr = fb.error;
      }

      if (approveHlErr) {
        throw approveHlErr;
      }

      // Post-write guard against cross-instance races when Redis lock is unavailable
      if (advertiserEmail) {
        const { data: postQueue, error: postQueueErr } = await supabaseAdmin
          .from("news")
          .select("id, admin_statement")
          .eq("user_email", advertiserEmail);
        if (postQueueErr) {
          console.error("❌ Failed to verify post-write highlight queue limit:", postQueueErr);
          await supabaseAdmin
            .from("news")
            .update({
              admin_statement: prevAdminStatement,
              status: prevStatus,
              approved_at: prevApprovedAt,
              is_paused: prevIsPaused,
            })
            .eq("id", id)
            .then(
              async (res) => {
                if (res?.error && isUndefinedColumnError(res.error)) {
                  await supabaseAdmin
                    .from("news")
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
            { error: "Failed to verify highlight approval limit; approval was rolled back." },
            { status: 500 }
          );
        }
        const { isApprovedQueueRowUnexpired } = await import("@/lib/ads/queueLimits");
        const approvedUnpaidCount = (Array.isArray(postQueue) ? postQueue : []).filter((row: any) =>
          isApprovedQueueRowUnexpired(row)
        ).length;
        if (approvedUnpaidCount > 2) {
          await supabaseAdmin
            .from("news")
            .update({
              admin_statement: prevAdminStatement,
              status: prevStatus,
              approved_at: prevApprovedAt,
              is_paused: prevIsPaused,
            })
            .eq("id", id)
            .then(
              async (res) => {
                if (res?.error && isUndefinedColumnError(res.error)) {
                  await supabaseAdmin
                    .from("news")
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
                "Advertiser already has 2 approved unpaid highlights awaiting payment. Concurrent approval was rolled back.",
            },
            { status: 409 }
          );
        }
      }

      const notifRow = {
        user_email: String(pendingHighlight.user_email || "").toLowerCase().trim(),
        title: "Highlight Approved",
        message: "Your highlight is approved! Complete payment in My Highlights to go live.",
      };
      await supabaseAdmin.from("notifications").insert([notifRow]);
      await invalidateUserNotificationCaches(notifRow.user_email);
      dispatchNotificationWebhook(notifRow).catch(() => {});

      await invalidateAdminCampaignCache(adminEmail, action, id, payload?.statement || payload?.reason, payload, pendingHighlight.user_email);
      return NextResponse.json({ success: true, message: "Highlight approved! Advertiser has 3 days to publish and pay." });
    };

    return advertiserEmail ? withHighlightApproveLock(advertiserEmail, runApprove) : runApprove();
  }

  if (action === "reject_highlight") {
    if (!id) return NextResponse.json({ error: "Highlight ID is required" }, { status: 400 });

    const [{ data: hlToReject, error: fetchRejectErr }, { data: liveHlRow, error: liveHlErr }] =
      await Promise.all([
        supabaseAdmin
          .from("news")
          .select("user_email, image_url, payment_status")
          .eq("id", id)
          .maybeSingle(),
        supabaseAdmin
          .from("newsactive")
          .select("id")
          .eq("id", id)
          .maybeSingle(),
      ]);

    if (fetchRejectErr || liveHlErr) {
      console.error("❌ Error checking highlight before rejection:", fetchRejectErr, liveHlErr);
      return NextResponse.json({ error: "Failed to verify highlight status" }, { status: 500 });
    }

    if (!hlToReject) {
      if (liveHlRow) {
        return NextResponse.json(
          { error: "Cannot reject a highlight that is already live." },
          { status: 409 }
        );
      }
      return NextResponse.json({ error: "Highlight not found" }, { status: 404 });
    }

    if (
      String(hlToReject.payment_status || "").toLowerCase().trim() === "paid" ||
      Boolean(liveHlRow)
    ) {
      return NextResponse.json(
        { error: "Cannot reject a highlight that is already paid or live." },
        { status: 409 }
      );
    }

    const stmtCheck = validateAdminModerationStatement(payload?.statement, "Rejection statement");
    if (!stmtCheck.ok) return NextResponse.json({ error: stmtCheck.error }, { status: 400 });
    const reasonCheck = validateAdminModerationStatement(payload?.reason, "Rejection reason");
    if (!reasonCheck.ok) return NextResponse.json({ error: reasonCheck.error }, { status: 400 });

    const feedbackReason = stmtCheck.value || reasonCheck.value || "Did not meet highlight guidelines.";
    const rejectStatement = `REJECTED:${feedbackReason}`;

    const { error: rejectErr } = await supabaseAdmin
      .from("news")
      .update({
        admin_statement: rejectStatement,
        is_paused: true,
      })
      .eq("id", id);

    if (rejectErr) {
      console.error("❌ Error rejecting highlight:", rejectErr);
      return NextResponse.json({ error: "Failed to reject highlight" }, { status: 500 });
    }

    const rejectNotif = {
      user_email: String(hlToReject.user_email || "").toLowerCase().trim(),
      title: "Highlight Revision Requested",
      message: `Admin feedback: "${feedbackReason}". Please visit My Highlights to adjust.`,
    };
    await supabaseAdmin.from("notifications").insert([rejectNotif]);
    await invalidateUserNotificationCaches(rejectNotif.user_email);
    dispatchNotificationWebhook(rejectNotif).catch(() => {});

    await invalidateAdminCampaignCache(adminEmail, action, id, feedbackReason, payload, hlToReject.user_email);
    return NextResponse.json({ success: true, message: "Feedback dropped. User can now review and adjust the highlight." });
  }

  if (action === "pause_highlight" || action === "resume_highlight") {
    if (!id) return NextResponse.json({ error: "Highlight ID is required" }, { status: 400 });

    const stmtCheck = validateAdminModerationStatement(payload?.statement, "Admin statement");
    if (!stmtCheck.ok) return NextResponse.json({ error: stmtCheck.error }, { status: 400 });

    const isPaused = action === "pause_highlight";
    const activeHlUpdate: Record<string, any> = { is_paused: isPaused };
    const pendingHlUpdate: Record<string, any> = { is_paused: isPaused };

    if (isPaused) {
      if (stmtCheck.value !== undefined) {
        const cleanStmt = stmtCheck.value || null;
        activeHlUpdate.admin_statement = cleanStmt;
        pendingHlUpdate.admin_statement = cleanStmt;
      }
    } else {
      activeHlUpdate.admin_statement = null;

      const { data: existingPendingHl } = await supabaseAdmin
        .from("news")
        .select("admin_statement")
        .eq("id", id)
        .maybeSingle();

      const pendingStmt = String(existingPendingHl?.admin_statement || "").trim();
      if (
        pendingStmt &&
        !pendingStmt.startsWith("APPROVED:") &&
        !pendingStmt.startsWith("REJECTED:") &&
        !pendingStmt.toLowerCase().startsWith("status:")
      ) {
        pendingHlUpdate.admin_statement = null;
      }
    }

    const [activeHlRes, pendingHlRes] = await Promise.all([
      supabaseAdmin.from("newsactive").update(activeHlUpdate).eq("id", id).select("*").maybeSingle(),
      supabaseAdmin.from("news").update(pendingHlUpdate).eq("id", id).select("id, user_email").maybeSingle(),
    ]);

    if (activeHlRes.error || pendingHlRes.error) {
      console.error(`❌ Error in ${action}:`, activeHlRes.error, pendingHlRes.error);
      return NextResponse.json(
        { error: `Failed to ${isPaused ? "pause" : "resume"} highlight` },
        { status: 500 }
      );
    }

    if (!activeHlRes?.data && !pendingHlRes?.data) {
      return NextResponse.json({ error: "Highlight not found" }, { status: 404 });
    }

    const targetEmail = activeHlRes?.data?.user_email || pendingHlRes?.data?.user_email;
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
      highlight: activeHlRes?.data || null,
      message: `Highlight ${isPaused ? "paused" : "resumed"} successfully.`,
    });
  }

  if (action === "delete_highlight") {
    if (!id) return NextResponse.json({ error: "Highlight ID is required" }, { status: 400 });

    const [{ data: activeHl, error: fetchActiveErr }, { data: pendingHl, error: fetchPendingErr }] =
      await Promise.all([
        supabaseAdmin.from("newsactive").select("*").eq("id", id).maybeSingle(),
        supabaseAdmin.from("news").select("*").eq("id", id).maybeSingle(),
      ]);

    if (fetchActiveErr || fetchPendingErr) {
      console.error("❌ Error fetching highlight before delete:", fetchActiveErr, fetchPendingErr);
      return NextResponse.json({ error: "Failed to load highlight for deletion" }, { status: 500 });
    }
    if (!activeHl && !pendingHl) {
      return NextResponse.json({ error: "Highlight not found" }, { status: 404 });
    }

    const batchId = crypto.randomUUID();
    const deleteReason = payload?.statement || payload?.reason || "Highlight deleted permanently by admin";
    const archiveJobs: Promise<unknown>[] = [];
    if (activeHl) {
      archiveJobs.push(
        archiveRowsToRecoveryTrash({
          actionType: "admin_delete_highlight",
          sourceTable: "newsactive",
          rows: [activeHl],
          batchId,
          deletedBy: `admin:${adminEmail}`,
          reason: deleteReason,
        })
      );
    }
    if (pendingHl) {
      archiveJobs.push(
        archiveRowsToRecoveryTrash({
          actionType: "admin_delete_highlight",
          sourceTable: "news",
          rows: [pendingHl],
          batchId,
          deletedBy: `admin:${adminEmail}`,
          reason: deleteReason,
        })
      );
    }
    if (archiveJobs.length > 0) {
      const archiveResults = await Promise.allSettled(archiveJobs);
      const archiveFailed = archiveResults.some(
        (r) =>
          r.status === "rejected" ||
          r.value === null ||
          (typeof r.value === "object" &&
            r.value !== null &&
            ((r.value as any).error || (r.value as any).success === false))
      );
      if (archiveFailed) {
        console.error("❌ Aborting delete_highlight because recovery archive failed:", archiveResults);
        return NextResponse.json(
          { error: "Failed to archive highlight before deletion; delete aborted." },
          { status: 500 }
        );
      }
    }

    const targetEmail = activeHl?.user_email || pendingHl?.user_email;
    const imgUrl = activeHl?.image_url || pendingHl?.image_url;

    const [delActive, delPending] = await Promise.all([
      supabaseAdmin.from("newsactive").delete().eq("id", id).select("id"),
      supabaseAdmin.from("news").delete().eq("id", id).select("id"),
    ]);

    if (delActive.error || delPending.error) {
      console.error("❌ Error deleting highlight:", delActive.error, delPending.error);
      return NextResponse.json({ error: "Failed to delete highlight" }, { status: 500 });
    }

    const deletedCount =
      (Array.isArray(delActive.data) ? delActive.data.length : 0) +
      (Array.isArray(delPending.data) ? delPending.data.length : 0);
    if (deletedCount === 0) {
      return NextResponse.json({ error: "Highlight not found" }, { status: 404 });
    }

    if (imgUrl) {
      await purgeStorageMedia(imgUrl, "news").catch(() => {});
    }

    await invalidateAdminCampaignCache(adminEmail, action, id, payload?.statement || payload?.reason, payload, targetEmail);
    return NextResponse.json({ success: true, message: "Highlight deleted permanently." });
  }

  if (action === "save_highlight_edit") {
    if (!id || !payload) return NextResponse.json({ error: "Highlight ID and payload are required" }, { status: 400 });

    const normalizedEdit: Record<string, any> = { ...payload };
    for (const [val, label] of [
      [normalizedEdit.title, "Highlight title"],
      [normalizedEdit.content, "Highlight content"],
      [normalizedEdit.custom_brand_name, "Custom brand name"],
      [normalizedEdit.admin_statement, "Admin statement"],
    ] as const) {
      if (typeof val === "string" && hasAdminScriptInjection(val)) {
        return NextResponse.json(
          { error: `${label} contains disallowed script tags.` },
          { status: 400 }
        );
      }
    }
    if (normalizedEdit.post_style !== undefined) {
      normalizedEdit.post_style = normalizeAdminPostStyle(normalizedEdit.post_style, "standard");
    }
    if (normalizedEdit.custom_brand_name !== undefined) {
      normalizedEdit.custom_brand_name = sanitizeAdminBrandName(normalizedEdit.custom_brand_name);
    }
    if (normalizedEdit.custom_logo_url !== undefined) {
      const logoRes = sanitizeAdminExternalUrl(normalizedEdit.custom_logo_url, "Custom Logo URL");
      if (!logoRes.ok) return NextResponse.json({ error: logoRes.error }, { status: 400 });
      normalizedEdit.custom_logo_url = logoRes.url;
    }
    if (normalizedEdit.image_url !== undefined) {
      const imgRes = sanitizeAdminExternalUrl(normalizedEdit.image_url, "Cover Image URL");
      if (!imgRes.ok) return NextResponse.json({ error: imgRes.error }, { status: 400 });
      normalizedEdit.image_url = imgRes.url;
    }
    if (normalizedEdit.post_style === "plain") {
      normalizedEdit.custom_brand_name = null;
      normalizedEdit.custom_logo_url = null;
    }
    if (normalizedEdit.target_behavior_segments !== undefined) {
      const segs = sanitizeBehavioralSegments(normalizedEdit.target_behavior_segments);
      normalizedEdit.target_behavior_segments = segs.length > 0 ? segs : null;
    }
    if (normalizedEdit.target_user_emails !== undefined) {
      const emails = parseTargetEmailsInput(normalizedEdit.target_user_emails);
      normalizedEdit.target_user_emails = emails.length > 0 ? emails : null;
    }

    const fieldsToUpdate = pickAllowedFields(normalizedEdit, ALLOWED_HIGHLIGHT_EDIT_FIELDS);
    if (Object.keys(fieldsToUpdate).length === 0) {
      return NextResponse.json({ error: "No valid editable highlight fields provided" }, { status: 400 });
    }

    let [activeRes, pendingRes] = await Promise.all([
      supabaseAdmin.from("newsactive").update(fieldsToUpdate).eq("id", id).select("id, user_email").maybeSingle(),
      supabaseAdmin.from("news").update(fieldsToUpdate).eq("id", id).select("id, user_email").maybeSingle(),
    ]);

    if (
      (activeRes.error && isUndefinedColumnError(activeRes.error)) ||
      (pendingRes.error && isUndefinedColumnError(pendingRes.error))
    ) {
      const fallbackFields = { ...fieldsToUpdate };
      for (const col of MIGRATION_NEW_HIGHLIGHT_COLUMNS) delete fallbackFields[col];
      if (Object.keys(fallbackFields).length > 0) {
        [activeRes, pendingRes] = await Promise.all([
          supabaseAdmin.from("newsactive").update(fallbackFields).eq("id", id).select("id, user_email").maybeSingle(),
          supabaseAdmin.from("news").update(fallbackFields).eq("id", id).select("id, user_email").maybeSingle(),
        ]);
      }
    }

    if (activeRes.error || pendingRes.error) {
      console.error("❌ Error updating highlight:", activeRes.error, pendingRes.error);
      return NextResponse.json(
        { error: "Failed to update highlight" },
        { status: 500 }
      );
    }

    if (!activeRes?.data && !pendingRes?.data) {
      return NextResponse.json({ error: "Highlight not found" }, { status: 404 });
    }

    const targetEmail = activeRes?.data?.user_email || pendingRes?.data?.user_email;
    await invalidateAdminCampaignCache(
      adminEmail,
      action,
      id,
      payload?.statement || payload?.reason,
      fieldsToUpdate,
      targetEmail
    );
    return NextResponse.json({ success: true, message: "Highlight details updated successfully." });
  }

  if (action === "direct_post_highlight") {
    if (!payload) return NextResponse.json({ error: "Payload is required" }, { status: 400 });

    const title = String(payload.title || "").trim();
    const content = String(payload.content || "").trim();
    if (title.length < 3 || title.length > 150) {
      return NextResponse.json(
        { error: "Highlight title must be between 3 and 150 characters." },
        { status: 400 }
      );
    }
    if (content.length < 5 || content.length > 4000) {
      return NextResponse.json(
        { error: "Highlight content must be between 5 and 4,000 characters." },
        { status: 400 }
      );
    }
    if (hasAdminScriptInjection(title) || hasAdminScriptInjection(content)) {
      return NextResponse.json(
        { error: "Highlight title or content contains disallowed script tags." },
        { status: 400 }
      );
    }

    const imgRes = sanitizeAdminExternalUrl(payload.image_url, "Highlight Cover Image URL");
    if (!imgRes.ok) return NextResponse.json({ error: imgRes.error }, { status: 400 });

    const postStyle = normalizeAdminPostStyle(
      payload.post_style ?? payload.postStyle,
      "branded"
    );

    let customBrandName: string | null = null;
    let customLogoUrl: string | null = null;
    if (postStyle !== "plain") {
      customBrandName = sanitizeAdminBrandName(
        payload.custom_brand_name ?? payload.customBrandName
      );
      const logoRes = sanitizeAdminExternalUrl(
        payload.custom_logo_url ?? payload.customLogoUrl ?? null,
        "Highlight Custom Logo URL"
      );
      if (!logoRes.ok) return NextResponse.json({ error: logoRes.error }, { status: 400 });
      customLogoUrl = logoRes.url;
    }

    const safeDays = Math.min(
      90,
      Math.max(1, Math.floor(Number(payload.campaign_days ?? payload.campaignDays ?? 3) || 3))
    );
    const nowMs = new Date(now).getTime() || Date.now();
    const expiresAt =
      payload.expires_at ||
      new Date(nowMs + safeDays * 24 * 60 * 60 * 1000).toISOString();

    const cleanCountryRaw = String(payload.country || "").trim();
    const cleanCountry =
      !cleanCountryRaw || cleanCountryRaw.toLowerCase() === "global" || cleanCountryRaw.toLowerCase() === "all"
        ? null
        : cleanCountryRaw;

    const normalizedHighlight = {
      ...payload,
      title,
      content,
      image_url: imgRes.url,
      interest: String(payload.interest || "Business").trim() || "Business",
      country: cleanCountry,
      campaign_days: safeDays,
      scheduled_start_at: payload.scheduled_start_at || now,
      scheduled_end_at: payload.scheduled_end_at || expiresAt,
      expires_at: expiresAt,
      post_style: postStyle,
      custom_brand_name: customBrandName,
      custom_logo_url: customLogoUrl,
      // Security: always bind direct admin highlight attribution to the authenticated admin
      user_email: adminEmail.toLowerCase().trim(),
      target_behavior_segments: (() => {
        const segs = sanitizeBehavioralSegments(
          payload.target_behavior_segments ?? payload.targetBehaviorSegments
        );
        return segs.length > 0 ? segs : null;
      })(),
      target_user_emails: (() => {
        const emails = parseTargetEmailsInput(
          payload.target_user_emails ?? payload.targetUserEmails
        );
        return emails.length > 0 ? emails : null;
      })(),
    };

    const cleanHighlight = pickAllowedFields(normalizedHighlight, ALLOWED_DIRECT_HIGHLIGHT_FIELDS);

    const highlightRecord: Record<string, any> = {
      ...cleanHighlight,
      is_paused: false,
      is_admin_post: true,
      is_bidded: false,
      bid_price: 0,
      created_at: now,
    };

    let { data: insertedRows, error: directHlErr } = await supabaseAdmin
      .from("newsactive")
      .insert([highlightRecord])
      .select("*");

    if (directHlErr && isUndefinedColumnError(directHlErr)) {
      const legacyRecord = { ...highlightRecord };
      for (const col of MIGRATION_NEW_HIGHLIGHT_COLUMNS) delete legacyRecord[col];
      const retryRes = await supabaseAdmin
        .from("newsactive")
        .insert([legacyRecord])
        .select("*");
      insertedRows = retryRes.data;
      directHlErr = retryRes.error;
    }

    if (directHlErr) throw directHlErr;

    const publishedHighlight = {
      ...highlightRecord,
      ...(insertedRows?.[0] || {}),
    };

    await invalidateAdminCampaignCache(
      adminEmail,
      action,
      publishedHighlight.id || cleanHighlight.id || id,
      payload?.statement || payload?.reason,
      cleanHighlight,
      cleanHighlight.user_email
    );
    return NextResponse.json({
      success: true,
      highlight: publishedHighlight,
      message: "Highlight published directly to active feed!",
    });
  }

  return NextResponse.json({ error: "Unhandled highlight action" }, { status: 400 });
}

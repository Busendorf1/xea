import crypto from "crypto";
import { NextResponse } from "next/server";
import supabaseAdmin from "../utils/dbAdmin";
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
} from "./adminCampaignShared";
import {
  parseTargetEmailsInput,
  sanitizeBehavioralSegments,
} from "../targeting/behavioralSegments";
import { getCanonicalHighlightFloorRateNgn } from "../utils/currency";

const MIGRATION_NEW_HIGHLIGHT_COLUMNS = [
  "post_style",
  "custom_brand_name",
  "custom_logo_url",
  "target_behavior_segments",
  "target_user_emails",
] as const;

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

      await supabaseAdmin.from("news").delete().eq("id", id);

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
    if (advertiserEmail) {
      const { data: existingHlQueue } = await supabaseAdmin
        .from("news")
        .select("id, admin_statement")
        .eq("user_email", advertiserEmail);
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

      const { error: pubHlErr } = await supabaseAdmin
        .from("newsactive")
        .upsert(
          [
            {
              ...publishHlPayload,
              campaign_days: days,
              expires_at: serverExpiresAt,
              admin_statement: approvedStatement,
              is_paused: false,
            },
          ],
          { onConflict: "id" }
        );
      if (pubHlErr) throw pubHlErr;

      await supabaseAdmin.from("news").delete().eq("id", id);

      const notifRow = {
        user_email: String(pendingHighlight.user_email || "").toLowerCase().trim(),
        title: "Highlight Approved & Live",
        message: "Your paid highlight was approved and is now live!",
      };
      await supabaseAdmin.from("notifications").insert([notifRow]);
      await invalidateUserNotificationCaches(notifRow.user_email);
      dispatchNotificationWebhook(notifRow).catch(() => {});

      await invalidateAdminCampaignCache(adminEmail, action, id, payload?.statement || payload?.reason, payload, pendingHighlight.user_email);
      return NextResponse.json({
        success: true,
        message: "Paid highlight approved and published live immediately!",
      });
    }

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
  }

  if (action === "reject_highlight") {
    if (!id) return NextResponse.json({ error: "Highlight ID is required" }, { status: 400 });

    const { data: hlToReject } = await supabaseAdmin
      .from("news")
      .select("user_email, image_url")
      .eq("id", id)
      .maybeSingle();

    if (!hlToReject) {
      return NextResponse.json({ error: "Highlight not found" }, { status: 404 });
    }

    const feedbackReason = payload?.statement || payload?.reason || "Did not meet highlight guidelines.";
    const rejectStatement = `REJECTED:${feedbackReason}`;

    await supabaseAdmin
      .from("news")
      .update({
        admin_statement: rejectStatement,
        is_paused: true,
      })
      .eq("id", id);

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

    const isPaused = action === "pause_highlight";
    const activeHlUpdate: Record<string, any> = { is_paused: isPaused };
    const pendingHlUpdate: Record<string, any> = { is_paused: isPaused };

    if (isPaused) {
      if (payload?.statement !== undefined && payload?.statement !== null) {
        const cleanStmt = String(payload.statement).trim() || null;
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
      supabaseAdmin.from("news").update(pendingHlUpdate).eq("id", id).select("user_email").maybeSingle(),
    ]);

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

    const [{ data: activeHl }, { data: pendingHl }] = await Promise.all([
      supabaseAdmin.from("newsactive").select("*").eq("id", id).maybeSingle(),
      supabaseAdmin.from("news").select("*").eq("id", id).maybeSingle(),
    ]);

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
      await Promise.allSettled(archiveJobs);
    }

    const targetEmail = activeHl?.user_email || pendingHl?.user_email;
    const imgUrl = activeHl?.image_url || pendingHl?.image_url;
    if (imgUrl) {
      await purgeStorageMedia(imgUrl, "news").catch(() => {});
    }

    const [delActive, delPending] = await Promise.all([
      supabaseAdmin.from("newsactive").delete().eq("id", id),
      supabaseAdmin.from("news").delete().eq("id", id),
    ]);

    if (delActive.error && delPending.error) {
      console.error("❌ Error deleting highlight:", delActive.error, delPending.error);
      return NextResponse.json({ error: "Failed to delete highlight" }, { status: 500 });
    }

    await invalidateAdminCampaignCache(adminEmail, action, id, payload?.statement || payload?.reason, payload, targetEmail);
    return NextResponse.json({ success: true, message: "Highlight deleted permanently." });
  }

  if (action === "save_highlight_edit") {
    if (!id || !payload) return NextResponse.json({ error: "Highlight ID and payload are required" }, { status: 400 });

    const normalizedEdit: Record<string, any> = { ...payload };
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

    const fieldsToUpdate = pickAllowedFields(normalizedEdit, ALLOWED_HIGHLIGHT_EDIT_FIELDS);
    if (Object.keys(fieldsToUpdate).length === 0) {
      return NextResponse.json({ error: "No valid editable highlight fields provided" }, { status: 400 });
    }

    let [activeRes, pendingRes] = await Promise.all([
      supabaseAdmin.from("newsactive").update(fieldsToUpdate).eq("id", id).select("user_email").maybeSingle(),
      supabaseAdmin.from("news").update(fieldsToUpdate).eq("id", id).select("user_email").maybeSingle(),
    ]);

    if (activeRes.error && isUndefinedColumnError(activeRes.error)) {
      const fallbackFields = { ...fieldsToUpdate };
      for (const col of MIGRATION_NEW_HIGHLIGHT_COLUMNS) delete fallbackFields[col];
      if (Object.keys(fallbackFields).length > 0) {
        [activeRes, pendingRes] = await Promise.all([
          supabaseAdmin.from("newsactive").update(fallbackFields).eq("id", id).select("user_email").maybeSingle(),
          supabaseAdmin.from("news").update(fallbackFields).eq("id", id).select("user_email").maybeSingle(),
        ]);
      }
    }

    if (activeRes.error && pendingRes.error) {
      console.error("❌ Error updating highlight:", activeRes.error, pendingRes.error);
      return NextResponse.json(
        { error: "Failed to update highlight" },
        { status: 500 }
      );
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
      user_email: String(payload.user_email || adminEmail).toLowerCase().trim(),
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

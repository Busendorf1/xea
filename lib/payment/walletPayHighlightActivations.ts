import { NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady, scanDeletePattern } from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "@/lib/redis/clusterKeys";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import {
  ACTIVE_HIGHLIGHT_PRESERVED_SELECT_COLS,
  isMissingColumnSelectError,
  mergeActiveHighlightEditCounters,
} from "@/lib/ads/activeEditMerge";

export function isApprovalValidWithin72Hours(adminStatement: string | null | undefined): {
  valid: boolean;
  reason?: string;
} {
  if (!adminStatement || !adminStatement.startsWith("APPROVED:")) {
    return { valid: false, reason: "Campaign has not been approved for publishing." };
  }
  const approvedTimestamp = adminStatement.replace("APPROVED:", "").trim();
  const approvedDate = new Date(approvedTimestamp);
  if (!approvedTimestamp || isNaN(approvedDate.getTime())) {
    return { valid: false, reason: "Approval timestamp is invalid." };
  }
  if (approvedDate.getTime() < Date.now() - 72 * 60 * 60 * 1000) {
    return { valid: false, reason: "Approval expired (exceeded 3 days)." };
  }
  return { valid: true };
}

export interface WalletActivationParams {
  type: "ad" | "highlight" | "publish_ad" | "publish_highlight" | "continue_campaign";
  email: string;
  emailLower: string;
  isAdmin: boolean;
  amountNum: number;
  reference: string;
  body: Record<string, any>;
  metadata: Record<string, any>;
  prevalidatedAd: Record<string, any> | null;
  prevalidatedHl: Record<string, any> | null;
  rollbackWallet: (reason: string) => Promise<void>;
  markDeductionCompleted: () => void;
}

export async function executeWalletPublishHighlight(
  params: WalletActivationParams
): Promise<NextResponse> {
  const {
    emailLower,
    isAdmin,
    amountNum,
    body,
    metadata,
    prevalidatedHl,
    rollbackWallet,
    markDeductionCompleted,
  } = params;

  const highlightId = metadata?.highlightId || body.highlightId;
  const hlToPublish = prevalidatedHl;
  if (!highlightId || !hlToPublish) {
    await rollbackWallet("publish_highlight_missing");
    return NextResponse.json({ error: "Highlight not found in review queue" }, { status: 404 });
  }

  const recheckHlApproval = isApprovalValidWithin72Hours(hlToPublish.admin_statement);
  if (!recheckHlApproval.valid) {
    await rollbackWallet("publish_highlight_approval_invalid");
    return NextResponse.json({ error: recheckHlApproval.reason }, { status: 400 });
  }

  const {
    status: _status,
    approved_at: _appAt,
    payment_status: _payStatus,
    editing_id: _editingId,
    ...cleanHl
  } = hlToPublish;

  const isFreeAdminHl = Boolean(cleanHl.is_admin_post) || (isAdmin && amountNum <= 0);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const days = Math.max(1, Math.min(90, Math.floor(Number(cleanHl.campaign_days || 1))));
  const scheduledStartMs = cleanHl.scheduled_start_at
    ? new Date(cleanHl.scheduled_start_at).getTime()
    : NaN;
  const startMs =
    !Number.isNaN(scheduledStartMs) && scheduledStartMs > nowMs ? scheduledStartMs : nowMs;
  const existingEndMs = cleanHl.expires_at ? new Date(cleanHl.expires_at).getTime() : NaN;
  const computedEndIso =
    !Number.isNaN(existingEndMs) && existingEndMs > startMs
      ? new Date(existingEndMs).toISOString()
      : new Date(startMs + days * 86_400_000).toISOString();

  const targetActiveHlId = hlToPublish.editing_id
    ? String(hlToPublish.editing_id).trim()
    : String(highlightId);
  let existingActiveHl: Record<string, any> | null = null;
  if (targetActiveHlId) {
    let { data: activeHlLookup, error: activeHlLookupErr } = await supabaseAdmin
      .from("newsactive")
      .select(ACTIVE_HIGHLIGHT_PRESERVED_SELECT_COLS)
      .eq("id", targetActiveHlId)
      .maybeSingle();
    if (activeHlLookupErr && isMissingColumnSelectError(activeHlLookupErr)) {
      const fbHlLookup = await supabaseAdmin
        .from("newsactive")
        .select("*")
        .eq("id", targetActiveHlId)
        .maybeSingle();
      activeHlLookup = fbHlLookup.data;
      activeHlLookupErr = fbHlLookup.error;
    }
    if (activeHlLookupErr) {
      console.error("❌ Error checking existing active highlight before publish:", activeHlLookupErr);
      await rollbackWallet("publish_highlight_active_lookup_failed");
      return NextResponse.json(
        { error: "Failed to verify existing live highlight. Balance has been restored." },
        { status: 500 }
      );
    }
    if (activeHlLookup && (activeHlLookup as any).id) {
      const existingOwner = String((activeHlLookup as any).user_email || "").toLowerCase().trim();
      if (existingOwner && existingOwner !== emailLower && !isAdmin) {
        await rollbackWallet("publish_highlight_owner_mismatch");
        return NextResponse.json(
          { error: "Cannot edit another user's active highlight." },
          { status: 403 }
        );
      }
      existingActiveHl = activeHlLookup as Record<string, any>;
    }
  }

  const baseActiveHl = {
    ...cleanHl,
    admin_statement: null,
    is_paused: false,
    created_at: nowIso,
    campaign_days: days,
    expires_at: computedEndIso,
    impression_count: Number(cleanHl.impression_count || 0),
    ...(isFreeAdminHl
      ? {
          is_admin_post: true,
          total_cost: 0,
          boosted_amount: 0,
          bid_price: 0,
          is_bidded: false,
        }
      : {}),
  };

  const activeHl = existingActiveHl
    ? mergeActiveHighlightEditCounters(baseActiveHl, existingActiveHl, {
        targetId: targetActiveHlId,
        isFreeAdmin: isFreeAdminHl,
      })
    : baseActiveHl;

  const { data: insertedHlRows, error: insertErr } = existingActiveHl
    ? await supabaseAdmin
        .from("newsactive")
        .update(activeHl)
        .eq("id", targetActiveHlId)
        .select("*")
    : await supabaseAdmin
        .from("newsactive")
        .upsert([activeHl])
        .select("*");

  if (insertErr) {
    console.error("❌ Error activating highlight in newsactive:", insertErr);
    await rollbackWallet("publish_highlight_insert_failed");
    return NextResponse.json(
      { error: "Failed to publish highlight. Balance has been restored." },
      { status: 500 }
    );
  }

  try {
    const { error: delNewsErr } = await supabaseAdmin
      .from("news")
      .delete()
      .eq("id", highlightId)
      .eq("user_email", emailLower);
    if (delNewsErr) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "wallet_publish_highlight_draft_delete_failed",
          highlightId,
          table: "news",
          error: delNewsErr?.message || String(delNewsErr),
          timestamp: new Date().toISOString(),
        })
      );
    }
  } catch (delNewsThrow: any) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "wallet_publish_highlight_draft_delete_failed",
        highlightId,
        table: "news",
        error: delNewsThrow?.message || String(delNewsThrow),
        timestamp: new Date().toISOString(),
      })
    );
  }
  markDeductionCompleted();

  const publishedHl = insertedHlRows?.[0] || activeHl;

  const ownerUserId = await resolveUserIdByEmail(emailLower);
  const notifRow = {
    user_email: emailLower,
    ...(ownerUserId ? { user_id: ownerUserId } : {}),
    title: "Highlight Live",
    message: "Payment confirmed! Your highlight is now live in the feed.",
  };
  await supabaseAdmin.from("notifications").insert([notifRow]);
  const { dispatchNotificationWebhook } = await import("@/lib/webhookDispatcher");
  dispatchNotificationWebhook(notifRow).catch(() => {});

  const cacheMod = await import("@/lib/utils/cache");
  await Promise.all([
    typeof cacheMod.invalidateCachedUserCampaigns === "function"
      ? cacheMod.invalidateCachedUserCampaigns(emailLower)
      : Promise.resolve(),
    typeof cacheMod.invalidateCachedProfile === "function"
      ? cacheMod.invalidateCachedProfile(emailLower)
      : Promise.resolve(),
    typeof cacheMod.invalidateAllHighlights === "function"
      ? cacheMod.invalidateAllHighlights().catch(() => {})
      : typeof cacheMod.invalidateSharedHighlightsPool === "function"
      ? Promise.resolve(cacheMod.invalidateSharedHighlightsPool())
      : Promise.resolve(),
    redisConnection.incr(`statement:ver:${emailLower}`).catch(() => {}),
    deleteRedisKeysClusterSafe(redisConnection, [
      `statement:payments:${emailLower}`,
      `statement:all:${emailLower}`,
      `hl:meta:${targetActiveHlId}`,
      `hl:meta:${highlightId}`,
    ]),
    typeof isRedisReady === "function" && isRedisReady() && typeof scanDeletePattern === "function"
      ? scanDeletePattern("hl:highest_bid:*").catch(() => 0)
      : Promise.resolve(),
    typeof isRedisReady === "function" && isRedisReady() && typeof (redisConnection as any).incr === "function"
      ? redisConnection.incr("admin:campaigns:version").catch(() => {})
      : Promise.resolve(),
  ]);

  return NextResponse.json({
    success: true,
    message: "Highlight published and live in feed!",
    highlight: publishedHl,
  });
}

export async function executeWalletHighlightSubmission(
  params: WalletActivationParams
): Promise<NextResponse | null> {
  const { emailLower, amountNum, metadata, rollbackWallet, markDeductionCompleted } = params;
  const {
    title,
    content,
    image_url,
    interest,
    country,
    state,
    province,
    campaign_days,
    is_bidded,
    bid_price,
    custom_sponsor_name,
    custom_sponsor_handle,
    is_ai_content: rawAiContent,
    isAiContent: rawAiContentAlt,
    editingId,
    highlight_type: rawHlType,
    highlightType: rawHlTypeAlt,
    daily_retarget_cap: rawRetargetCap,
    dailyRetargetCap: rawRetargetCapAlt,
  } = metadata;

  const isAiContent = !!(rawAiContent ?? rawAiContentAlt);
  const hlType =
    String(rawHlType ?? rawHlTypeAlt ?? "").trim().toLowerCase() === "feed" ? "feed" : "status";
  const retargetCap =
    hlType === "feed"
      ? Math.max(1, Math.min(3, Math.floor(Number(rawRetargetCap ?? rawRetargetCapAlt ?? 1))))
      : 1;

  if (typeof image_url === "string" && image_url.trim()) {
    const cleanImg = image_url.trim();
    const isSafeHighlightImage =
      cleanImg.startsWith("/cdn/storage/") ||
      cleanImg.startsWith("/api/media/") ||
      /^https:\/\/[a-z0-9.-]+\//i.test(cleanImg);
    if (!isSafeHighlightImage) {
      await rollbackWallet("highlight_invalid_image_url");
      return NextResponse.json({ error: "Invalid highlight image URL." }, { status: 400 });
    }
  }

  if (editingId) {
    const editLimitKey = `ratelimit:edit_highlight:${editingId}`;
    await redisConnection.set(editLimitKey, "1", "EX", 86400).catch(() => {});

    // Security (H-8): Never overwrite live `newsactive` content directly without admin review.
    // Route edits into `news` pending moderation (`status: "pending_review"`, `admin_statement: null`).
    const [{ data: existingDraft }, { data: existingActive }] = await Promise.all([
      supabaseAdmin.from("news").select("id, user_email").eq("id", editingId).eq("user_email", emailLower).maybeSingle(),
      supabaseAdmin.from("newsactive").select("*").eq("id", editingId).eq("user_email", emailLower).maybeSingle(),
    ]);

    if (!existingDraft && !existingActive) {
      await rollbackWallet("highlight_edit_failed");
      return NextResponse.json({ error: "Highlight not found or unauthorized for editing" }, { status: 404 });
    }

    const moderatedEditPayload = {
      title,
      content,
      image_url,
      interest,
      country: country || null,
      state: state || null,
      province: province || null,
      campaign_days: campaign_days || 1,
      highlight_type: hlType,
      daily_retarget_cap: retargetCap,
      broadening_stage: 0,
      is_bidded: !!is_bidded,
      bid_price: bid_price ? parseFloat(bid_price) : null,
      custom_sponsor_name: custom_sponsor_name || null,
      custom_sponsor_handle: custom_sponsor_handle || null,
      is_ai_content: isAiContent,
      status: "pending_review",
      admin_statement: null,
      payment_status: existingActive ? "active_edit" : "paid",
    };

    const writeRes = existingDraft
      ? await supabaseAdmin
          .from("news")
          .update(moderatedEditPayload)
          .eq("id", editingId)
          .eq("user_email", emailLower)
          .select("id")
      : await supabaseAdmin
          .from("news")
          .upsert(
            [
              {
                id: editingId,
                user_email: emailLower,
                total_cost: Number(existingActive?.total_cost || amountNum || 0),
                ...moderatedEditPayload,
              },
            ],
            { onConflict: "id" }
          )
          .select("id");

    const updatedCount = writeRes.data?.length || 0;
    if (updatedCount === 0 || writeRes.error) {
      await rollbackWallet("highlight_edit_failed");
      return NextResponse.json(
        { error: "Failed to update highlight. Wallet balance has been restored." },
        { status: 500 }
      );
    }
  } else {
    const { error: insertHighlightError } = await supabaseAdmin.from("news").insert([
      {
        title,
        content,
        image_url,
        interest,
        country: country || null,
        state: state || null,
        province: province || null,
        campaign_days: campaign_days || 1,
        highlight_type: hlType,
        daily_retarget_cap: retargetCap,
        broadening_stage: 0,
        is_bidded: !!is_bidded,
        bid_price: bid_price ? parseFloat(bid_price) : null,
        custom_sponsor_name: custom_sponsor_name || null,
        custom_sponsor_handle: custom_sponsor_handle || null,
        user_email: emailLower,
        is_ai_content: isAiContent,
      },
    ]);

    if (insertHighlightError) {
      console.error("❌ Wallet pay: Error inserting news highlight:", insertHighlightError);
      await rollbackWallet("highlight_insert_failed");
      return NextResponse.json(
        { error: "Failed to post highlight. Wallet balance has been restored." },
        { status: 500 }
      );
    }
  }
  markDeductionCompleted();

  const ownerUserId = await resolveUserIdByEmail(emailLower);
  await supabaseAdmin.from("notifications").insert({
    user_email: emailLower,
    ...(ownerUserId ? { user_id: ownerUserId } : {}),
    title: editingId ? "Highlight Updated" : "Highlight Posted",
    message: `Your highlight "${title}" has been ${editingId ? "updated" : "paid using your wallet balance"} and submitted for review. It will be published shortly!`,
  });
  return null;
}

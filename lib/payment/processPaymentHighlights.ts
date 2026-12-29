// lib/payment/processPaymentHighlights.ts
import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady, scanDeletePattern } from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "../redis/clusterKeys";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import {
  ACTIVE_HIGHLIGHT_PRESERVED_SELECT_COLS,
  isMissingColumnSelectError,
  isMissingRpcFunctionError,
  mergeActiveHighlightEditCounters,
} from "../ads/activeEditMerge";
import { validateTrustedMediaUrl } from "@/lib/security/mediaUrlValidation";

function parseOptionalIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "immediate") return null;
  const dt = new Date(trimmed);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

function deriveDeterministicHighlightId(userEmail: string, reference: string): string {
  const hex = crypto
    .createHash("sha256")
    .update(`highlight:${userEmail.toLowerCase().trim()}:${reference.trim()}`)
    .digest("hex");
  const versionNibble = "4";
  const variantNibble = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${versionNibble}${hex.slice(13, 16)}-${variantNibble}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function sendIdempotentNotification(
  userEmail: string,
  title: string,
  message: string
) {
  try {
    const cleanEmail = userEmail.toLowerCase().trim();
    const userId = await resolveUserIdByEmail(cleanEmail);
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const recentQuery = supabaseAdmin
      .from("notifications")
      .select("id");
    const { data: recent } = await (
      userId ? recentQuery.eq("user_id", userId) : recentQuery.eq("user_email", cleanEmail)
    )
      .eq("title", title)
      .gte("created_at", fiveMinutesAgo)
      .limit(1);

    if (!recent || recent.length === 0) {
      const notifRow = {
        user_email: cleanEmail,
        ...(userId ? { user_id: userId } : {}),
        title,
        message,
        created_at: new Date().toISOString(),
      };
      await supabaseAdmin.from("notifications").insert(notifRow);
      const { dispatchNotificationWebhook } = await import("@/lib/webhookDispatcher");
      dispatchNotificationWebhook(notifRow).catch(() => {});
    }
  } catch (err) {
    console.warn("⚠️ Notification insert notice:", err);
  }
}

export async function processPublishHighlightPayment(
  mergedMetadata: Record<string, unknown>,
  user_email: string,
  existingPaymentAmount: number
) {
  const highlightId = (mergedMetadata.highlightId ||
    mergedMetadata.highlight_id ||
    mergedMetadata.id) as string;
  if (!highlightId) {
    throw new Error("Missing highlightId in publish_highlight payment metadata");
  }

  const { data: hlToPublish, error: fetchErr } = await supabaseAdmin
    .from("news")
    .select("*")
    .eq("id", highlightId)
    .eq("user_email", user_email)
    .maybeSingle();

  if (fetchErr) {
    throw fetchErr;
  }

  let targetActiveHlId = String(highlightId);
  if (!hlToPublish) {
    // Retry-safe check: if already moved to newsactive by an earlier partial attempt, continue cleanly
    const retryTargetId = String(
      mergedMetadata.editing_id || mergedMetadata.editingId || highlightId
    ).trim();
    let { data: alreadyActiveHl } = await supabaseAdmin
      .from("newsactive")
      .select("id")
      .eq("id", retryTargetId)
      .eq("user_email", user_email)
      .maybeSingle();
    if (!alreadyActiveHl && retryTargetId !== String(highlightId)) {
      const fallbackHl = await supabaseAdmin
        .from("newsactive")
        .select("id")
        .eq("id", highlightId)
        .eq("user_email", user_email)
        .maybeSingle();
      alreadyActiveHl = fallbackHl.data;
    }

    if (!alreadyActiveHl) {
      throw new Error("Highlight not found in review queue for publishing");
    }
    targetActiveHlId = String(alreadyActiveHl.id || retryTargetId);
  } else {
    // Security (C-07): Re-verify moderation approval & 72h window before publishing
    const hlStmt = String(hlToPublish.admin_statement || "");
    if (!hlStmt.startsWith("APPROVED:")) {
      throw new Error("Highlight is not approved for publishing.");
    }
    const hlApprovedTs = hlStmt.replace("APPROVED:", "").trim();
    const hlApprovedDate = new Date(hlApprovedTs);
    if (
      hlApprovedTs &&
      !isNaN(hlApprovedDate.getTime()) &&
      hlApprovedDate.getTime() < Date.now() - 72 * 60 * 60 * 1000
    ) {
      throw new Error("Highlight approval has expired (exceeded 72 hours).");
    }

    // Strip review/approval queue specific fields that don't exist on newsactive
    const {
      status: _status,
      approved_at: _appAt,
      payment_status: _payStatus,
      editing_id: _editingId,
      ...cleanHl
    } = hlToPublish;

    const hlNowMs = Date.now();
    const hlNowIso = new Date(hlNowMs).toISOString();
    const hlDays = Math.max(1, Math.min(90, Math.floor(Number(cleanHl.campaign_days || 1))));
    const hlSchedStartMs = cleanHl.scheduled_start_at
      ? new Date(cleanHl.scheduled_start_at).getTime()
      : NaN;
    const hlStartMs =
      !Number.isNaN(hlSchedStartMs) && hlSchedStartMs > hlNowMs ? hlSchedStartMs : hlNowMs;
    const hlExistingEndMs = cleanHl.expires_at ? new Date(cleanHl.expires_at).getTime() : NaN;
    const hlExpiresIso =
      !Number.isNaN(hlExistingEndMs) && hlExistingEndMs > hlStartMs
        ? new Date(hlExistingEndMs).toISOString()
        : new Date(hlStartMs + hlDays * 86_400_000).toISOString();

    const isFreeAdminHl =
      Boolean(cleanHl.is_admin_post) ||
      (Number(existingPaymentAmount || 0) <= 0 &&
        (await import("@/lib/authHelper")).isAdminEmail(user_email));
    targetActiveHlId = hlToPublish.editing_id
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
        throw activeHlLookupErr;
      }
      if (activeHlLookup && (activeHlLookup as any).id) {
        const existingOwner = String((activeHlLookup as any).user_email || "")
          .toLowerCase()
          .trim();
        if (existingOwner && existingOwner !== user_email.toLowerCase().trim()) {
          throw new Error("Cannot edit another user's active highlight.");
        }
        existingActiveHl = activeHlLookup as Record<string, any>;
      }
    }

    const baseActiveHl = {
      ...cleanHl,
      admin_statement: null,
      is_paused: false,
      created_at: hlNowIso,
      campaign_days: hlDays,
      expires_at: hlExpiresIso,
      impression_count: Number(cleanHl.impression_count || 0),
      ...(isFreeAdminHl
        ? { is_admin_post: true, total_cost: 0, boosted_amount: 0, bid_price: 0, is_bidded: false }
        : {}),
    };

    const activeHl = existingActiveHl
      ? mergeActiveHighlightEditCounters(baseActiveHl, existingActiveHl, {
          targetId: targetActiveHlId,
          isFreeAdmin: isFreeAdminHl,
        })
      : baseActiveHl;

    const { error: insertErr } = existingActiveHl
      ? await supabaseAdmin
          .from("newsactive")
          .update(activeHl)
          .eq("id", targetActiveHlId)
      : await supabaseAdmin.from("newsactive").upsert([activeHl]);

    if (insertErr) {
      console.error("❌ Error activating highlight in newsactive via gateway:", insertErr);
      throw insertErr;
    }

    try {
      const { error: delNewsErr } = await supabaseAdmin
        .from("news")
        .delete()
        .eq("id", highlightId)
        .eq("user_email", user_email);
      if (delNewsErr) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "publish_highlight_draft_delete_failed",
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
          event: "publish_highlight_draft_delete_failed",
          highlightId,
          table: "news",
          error: delNewsThrow?.message || String(delNewsThrow),
          timestamp: new Date().toISOString(),
        })
      );
    }
  }

  let usedInvalidateAll = false;
  try {
    const cacheMod = await import("@/lib/utils/cache");
    if (typeof cacheMod.invalidateAllHighlights === "function") {
      await cacheMod.invalidateAllHighlights().catch(() => {});
      usedInvalidateAll = true;
    } else {
      await cacheMod.invalidateSharedHighlightsPool?.();
    }
  } catch {}
  if (isRedisReady()) {
    const metaKeys = Array.from(
      new Set([`hl:meta:${targetActiveHlId}`, `hl:meta:${highlightId}`])
    );
    await Promise.allSettled([
      redisConnection.incr("highlights:v4:ver"),
      deleteRedisKeysClusterSafe(redisConnection, ["highlights:active_pool:v3", ...metaKeys]),
      !usedInvalidateAll && typeof scanDeletePattern === "function"
        ? scanDeletePattern("hl:highest_bid:*").catch(() => 0)
        : Promise.resolve(),
    ]);
  }

  await sendIdempotentNotification(
    user_email,
    "Highlight Published & Live!",
    "Your approved highlight is now live in the active feed!"
  );
}

export async function processHighlightSubmissionPayment(
  mergedMetadata: Record<string, unknown>,
  user_email: string,
  paymentReference?: string
) {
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
  } = mergedMetadata as any;

  const isAiContent = !!(rawAiContent ?? rawAiContentAlt);
  const hlType =
    String(rawHlType ?? rawHlTypeAlt ?? "").trim().toLowerCase() === "feed" ? "feed" : "status";
  const retargetCap =
    hlType === "feed"
      ? Math.max(1, Math.min(3, Math.floor(Number(rawRetargetCap ?? rawRetargetCapAlt ?? 1))))
      : 1;

  const imgCheck = validateTrustedMediaUrl(image_url);
  if (!imgCheck.valid) {
    throw new Error(imgCheck.error || "Invalid highlight image URL.");
  }
  const sanitizedImageUrl = imgCheck.sanitized;

  const safeDays = Math.max(1, Math.min(90, Math.floor(Number(campaign_days || 1) || 1)));
  const scheduledStartIso = parseOptionalIsoTimestamp(
    (mergedMetadata as any).scheduled_start_at ?? (mergedMetadata as any).scheduledStartAt
  );
  const rawScheduledEndIso = parseOptionalIsoTimestamp(
    (mergedMetadata as any).scheduled_end_at ?? (mergedMetadata as any).scheduledEndAt
  );
  const rawExplicitExpiresIso = parseOptionalIsoTimestamp(
    (mergedMetadata as any).expires_at ?? (mergedMetadata as any).expiresAt
  );
  const schedStartMs = scheduledStartIso ? new Date(scheduledStartIso).getTime() : NaN;
  const baseStartMs =
    Number.isFinite(schedStartMs) && schedStartMs > Date.now() ? schedStartMs : Date.now();
  const scheduledEndIso =
    rawScheduledEndIso && new Date(rawScheduledEndIso).getTime() > baseStartMs
      ? rawScheduledEndIso
      : null;
  const explicitExpiresIso =
    rawExplicitExpiresIso && new Date(rawExplicitExpiresIso).getTime() > baseStartMs
      ? rawExplicitExpiresIso
      : null;
  const computedExpiresIso =
    explicitExpiresIso ||
    scheduledEndIso ||
    new Date(baseStartMs + safeDays * 86_400_000).toISOString();

  if (editingId) {
    // Security (H-8): Never overwrite live `newsactive` directly with unreviewed edited content.
    // Route edits into `news` pending admin moderation while keeping the approved live row intact.
    const [{ data: existingDraft }, { data: existingActive }] = await Promise.all([
      supabaseAdmin.from("news").select("id, user_email").eq("id", editingId).eq("user_email", user_email).maybeSingle(),
      supabaseAdmin.from("newsactive").select("*").eq("id", editingId).eq("user_email", user_email).maybeSingle(),
    ]);
    if (!existingDraft && !existingActive) {
      throw new Error("Highlight not found or unauthorized for editing");
    }

    const moderatedEditPayload = {
      title,
      content,
      image_url: sanitizedImageUrl,
      interest,
      country: country || null,
      state: state || null,
      province: province || null,
      campaign_days: safeDays,
      highlight_type: hlType,
      daily_retarget_cap: retargetCap,
      broadening_stage: 0,
      is_bidded: !!is_bidded,
      bid_price: bid_price ? parseFloat(bid_price) : null,
      custom_sponsor_name: custom_sponsor_name || null,
      custom_sponsor_handle: custom_sponsor_handle || null,
      is_ai_content: isAiContent,
      ...(scheduledStartIso ? { scheduled_start_at: scheduledStartIso } : {}),
      ...(scheduledEndIso ? { scheduled_end_at: scheduledEndIso } : {}),
      expires_at: computedExpiresIso,
      status: "pending_review",
      admin_statement: null,
      payment_status: existingActive ? "active_edit" : "paid",
    };

    const writeRes = existingDraft
      ? await supabaseAdmin
          .from("news")
          .update(moderatedEditPayload)
          .eq("id", editingId)
          .eq("user_email", user_email)
          .select("id")
      : await supabaseAdmin
          .from("news")
          .upsert(
            [
              {
                id: editingId,
                user_email,
                total_cost: Number(existingActive?.total_cost || 0),
                ...moderatedEditPayload,
              },
            ],
            { onConflict: "id" }
          )
          .select("id");

    const updatedRows = writeRes.data?.length || 0;
    if (updatedRows === 0 || writeRes.error) {
      throw new Error("Highlight not found or unauthorized for editing");
    }
  } else {
    const targetTable = "news";
    const idempotencyRef = String(
      paymentReference ||
        (mergedMetadata as any).reference ||
        (mergedMetadata as any).idempotency_key ||
        ""
    ).trim();
    const deterministicId = idempotencyRef
      ? deriveDeterministicHighlightId(user_email, idempotencyRef)
      : undefined;

    if (deterministicId) {
      const { data: existingHl } = await supabaseAdmin
        .from(targetTable)
        .select("id")
        .eq("id", deterministicId)
        .maybeSingle();
      if (existingHl?.id) {
        return;
      }
      const { data: existingActiveHl } = await supabaseAdmin
        .from("newsactive")
        .select("id")
        .eq("id", deterministicId)
        .maybeSingle();
      if (existingActiveHl?.id) {
        return;
      }
    }

    const { error: insertError } = await supabaseAdmin.from(targetTable).insert([
      {
        ...(deterministicId ? { id: deterministicId } : {}),
        title,
        content,
        image_url: sanitizedImageUrl,
        interest,
        country: country || null,
        state: state || null,
        province: province || null,
        campaign_days: safeDays,
        highlight_type: hlType,
        daily_retarget_cap: retargetCap,
        broadening_stage: 0,
        is_bidded: !!is_bidded,
        bid_price: bid_price ? parseFloat(bid_price) : null,
        custom_sponsor_name: custom_sponsor_name || null,
        custom_sponsor_handle: custom_sponsor_handle || null,
        user_email,
        is_ai_content: isAiContent,
        scheduled_start_at: scheduledStartIso,
        scheduled_end_at: scheduledEndIso,
        expires_at: computedExpiresIso,
      },
    ]);

    if (insertError) {
      const code = String((insertError as any)?.code || "");
      const msg = String((insertError as any)?.message || "").toLowerCase();
      if (deterministicId && (code === "23505" || msg.includes("duplicate"))) {
        return;
      }
      console.error(`❌ Error inserting highlight to ${targetTable} table:`, insertError);
      throw insertError;
    }
  }

  await sendIdempotentNotification(
    user_email,
    editingId ? "Highlight In Review" : "Highlight Submitted",
    `"${title}" is in review. Pay in My Highlights once approved.`
  );
}

export async function applyHighlightBoostUpdate(params: {
  ad_id: string;
  user_email: string;
  hl: Record<string, any>;
  nextRetargetCap: number;
  hlFloorNgn: number;
  effectiveRate: number;
  additional_days: unknown;
  hlBoostPaid: number;
  country: unknown;
  state: unknown;
  province: unknown;
  interest: unknown;
  sourceTable?: "newsactive" | "news";
  reference?: string;
}) {
  const {
    ad_id,
    user_email,
    hl,
    nextRetargetCap,
    hlFloorNgn,
    effectiveRate,
    additional_days,
    hlBoostPaid,
    country,
    state,
    province,
    interest,
    sourceTable,
    reference,
  } = params;

  const addedDays = Math.max(0, Math.floor(Number(additional_days || 0)));
  const patch: Record<string, any> = {};
  if (country !== undefined) patch.country = country;
  if (state !== undefined) patch.state = state;
  if (province !== undefined) patch.province = province;
  if (interest) patch.interest = Array.isArray(interest) ? interest[0] : interest;

  let usedAtomicRpc = false;
  if (typeof (supabaseAdmin as any)?.rpc === "function") {
    const rpcRes = await supabaseAdmin.rpc("apply_highlight_boost_atomic", {
      p_highlight_id: ad_id,
      p_user_email: user_email,
      p_source_table: sourceTable === "news" ? "news" : "newsactive",
      p_add_days: addedDays,
      p_boost_amount: Math.max(0, Number(hlBoostPaid || 0)),
      p_new_bid_price: Math.max(0, Number(effectiveRate || 0)),
      p_floor_ngn: Math.max(0, Number(hlFloorNgn || 0)),
      p_is_bidded: effectiveRate > hlFloorNgn || Boolean(hl.is_bidded),
      p_daily_retarget_cap: nextRetargetCap,
      p_is_admin_post: Boolean(hl.is_admin_post),
      p_patch: patch,
      p_reference: reference || null,
    });
    if (!rpcRes?.error) {
      if (rpcRes?.data && rpcRes.data.success === false) {
        throw new Error(rpcRes.data.error || "Atomic highlight boost failed");
      }
      usedAtomicRpc = true;
    } else if (!isMissingRpcFunctionError(rpcRes.error, "apply_highlight_boost_atomic")) {
      throw rpcRes.error;
    }
  }

  if (!usedAtomicRpc) {
    const currentDays = Math.max(1, Math.min(90, Number(hl.campaign_days || 1)));
    const createdMs = hl.created_at ? new Date(hl.created_at).getTime() : Date.now();
    const schedStartMs = hl.scheduled_start_at ? new Date(hl.scheduled_start_at).getTime() : NaN;
    const startMs =
      !Number.isNaN(schedStartMs) && schedStartMs > 0
        ? Math.max(createdMs, schedStartMs)
        : Number.isNaN(createdMs)
        ? Date.now()
        : createdMs;
    const explicitEndRaw = hl.expires_at || hl.scheduled_end_at;
    const explicitEndMs = explicitEndRaw ? new Date(explicitEndRaw).getTime() : NaN;
    const baseExpiryMs = Math.max(
      Date.now(),
      !Number.isNaN(explicitEndMs) ? explicitEndMs : 0,
      startMs + currentDays * 86_400_000
    );

    const hlUpdate: Record<string, any> = {
      is_paused: false,
      daily_retarget_cap: nextRetargetCap,
      ...(hl.is_admin_post
        ? { total_cost: 0, boosted_amount: 0 }
        : hlBoostPaid > 0
        ? {
            is_boosted: true,
            boosted_amount: Number((Number(hl.boosted_amount || 0) + hlBoostPaid).toFixed(2)),
            boosted_at: new Date().toISOString(),
          }
        : {}),
    };
    if (addedDays > 0) {
      const nextDays = Math.min(90, currentDays + addedDays);
      hlUpdate.campaign_days = nextDays;
      const nextEndIso = new Date(baseExpiryMs + addedDays * 86_400_000).toISOString();
      hlUpdate.expires_at = nextEndIso;
      hlUpdate.scheduled_end_at = nextEndIso;
    } else if (!hl.expires_at) {
      hlUpdate.expires_at = new Date(baseExpiryMs).toISOString();
    }
    if (effectiveRate > hlFloorNgn || hl.is_bidded) {
      hlUpdate.bid_price = Math.max(Number(hl.bid_price || 0), effectiveRate);
      hlUpdate.is_bidded = effectiveRate > hlFloorNgn || Boolean(hl.is_bidded);
    }
    Object.assign(hlUpdate, patch);

    const primaryTable = sourceTable === "news" ? "news" : "newsactive";
    const peerTable = primaryTable === "newsactive" ? "news" : "newsactive";
    const { error: primaryErr } = await supabaseAdmin
      .from(primaryTable)
      .update(hlUpdate)
      .eq("id", ad_id)
      .eq("user_email", user_email);
    if (primaryErr) {
      throw primaryErr;
    }
    try {
      const { error: peerErr } = await supabaseAdmin
        .from(peerTable)
        .update(hlUpdate)
        .eq("id", ad_id)
        .eq("user_email", user_email);
      if (peerErr) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "payment_boost_highlight_peer_update_failed",
            adId: ad_id,
            sourceTable: primaryTable,
            peerTable,
            error: peerErr?.message || String(peerErr),
            timestamp: new Date().toISOString(),
          })
        );
      }
    } catch (peerThrow: any) {
      console.error(
        JSON.stringify({
          level: "error",
          event: "payment_boost_highlight_peer_update_failed",
          adId: ad_id,
          sourceTable: primaryTable,
          peerTable,
          error: peerThrow?.message || String(peerThrow),
          timestamp: new Date().toISOString(),
        })
      );
    }
  }

  let usedInvalidateAll = false;
  try {
    const cacheMod = await import("@/lib/utils/cache");
    if (typeof cacheMod.invalidateAllHighlights === "function") {
      await cacheMod.invalidateAllHighlights().catch(() => {});
      usedInvalidateAll = true;
    }
  } catch {}
  if (isRedisReady()) {
    await Promise.allSettled([
      redisConnection.del(`hl:meta:${ad_id}`),
      !usedInvalidateAll ? redisConnection.incr("highlights:v4:ver") : Promise.resolve(),
      !usedInvalidateAll && typeof scanDeletePattern === "function"
        ? scanDeletePattern("hl:highest_bid:*").catch(() => 0)
        : Promise.resolve(),
    ]);
  }
}

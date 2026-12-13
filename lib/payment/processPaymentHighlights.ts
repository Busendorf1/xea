// lib/payment/processPaymentHighlights.ts
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";

export async function sendIdempotentNotification(
  userEmail: string,
  title: string,
  message: string
) {
  try {
    const cleanEmail = userEmail.toLowerCase().trim();
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const { data: recent } = await supabaseAdmin
      .from("notifications")
      .select("id")
      .eq("user_email", cleanEmail)
      .eq("title", title)
      .gte("created_at", fiveMinutesAgo)
      .limit(1);

    if (!recent || recent.length === 0) {
      const notifRow = {
        user_email: cleanEmail,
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

  if (!hlToPublish) {
    // Retry-safe check: if already moved to newsactive by an earlier partial attempt, continue cleanly
    const { data: alreadyActiveHl } = await supabaseAdmin
      .from("newsactive")
      .select("id")
      .eq("id", highlightId)
      .eq("user_email", user_email)
      .maybeSingle();

    if (!alreadyActiveHl) {
      throw new Error("Highlight not found in review queue for publishing");
    }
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

    const activeHl = {
      ...cleanHl,
      admin_statement: null,
      is_paused: false,
      created_at: hlNowIso,
      campaign_days: hlDays,
      expires_at: hlExpiresIso,
      impression_count: Number(cleanHl.impression_count || 0),
      ...(Boolean(cleanHl.is_admin_post) || Number(existingPaymentAmount || 0) <= 0
        ? { is_admin_post: true, bid_price: 0, is_bidded: false }
        : {}),
    };

    const { error: insertErr } = await supabaseAdmin.from("newsactive").upsert([activeHl]);

    if (insertErr) {
      console.error("❌ Error activating highlight in newsactive via gateway:", insertErr);
      throw insertErr;
    }

    await supabaseAdmin.from("news").delete().eq("id", highlightId).eq("user_email", user_email);
  }

  try {
    const cacheMod = await import("@/lib/utils/cache");
    if (typeof cacheMod.invalidateAllHighlights === "function") {
      await cacheMod.invalidateAllHighlights().catch(() => {});
    } else {
      await cacheMod.invalidateSharedHighlightsPool?.();
    }
  } catch {}
  if (isRedisReady()) {
    await redisConnection.del("highlights:active_pool:v3").catch(() => {});
  }

  await sendIdempotentNotification(
    user_email,
    "Highlight Published & Live!",
    "Your approved highlight is now live in the active feed!"
  );
}

export async function processHighlightSubmissionPayment(
  mergedMetadata: Record<string, unknown>,
  user_email: string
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

  if (typeof image_url === "string" && image_url.trim()) {
    const cleanImg = image_url.trim();
    const isSafeHighlightImage =
      cleanImg.startsWith("/cdn/storage/") ||
      cleanImg.startsWith("/api/media/") ||
      /^https:\/\/[a-z0-9.-]+\//i.test(cleanImg);
    if (!isSafeHighlightImage) {
      throw new Error("Invalid highlight image URL.");
    }
  }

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
    const { error: insertError } = await supabaseAdmin.from(targetTable).insert([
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
        user_email,
        is_ai_content: isAiContent,
      },
    ]);

    if (insertError) {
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
  } = params;

  const currentDays = Math.max(1, Math.min(90, Number(hl.campaign_days || 1)));
  const addedDays = Math.max(0, Math.floor(Number(additional_days || 0)));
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
    total_cost: Number((Number(hl.total_cost || 0) + hlBoostPaid).toFixed(2)),
    is_boosted: true,
    boosted_amount: Number((Number(hl.boosted_amount || 0) + hlBoostPaid).toFixed(2)),
    boosted_at: new Date().toISOString(),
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
  if (country !== undefined) hlUpdate.country = country;
  if (state !== undefined) hlUpdate.state = state;
  if (province !== undefined) hlUpdate.province = province;
  if (interest) hlUpdate.interest = Array.isArray(interest) ? interest[0] : interest;

  await Promise.all([
    supabaseAdmin.from("news").update(hlUpdate).eq("id", ad_id).eq("user_email", user_email),
    supabaseAdmin.from("newsactive").update(hlUpdate).eq("id", ad_id).eq("user_email", user_email),
  ]);
  const { invalidateAllHighlights } = await import("@/lib/utils/cache");
  await invalidateAllHighlights().catch(() => {});
}

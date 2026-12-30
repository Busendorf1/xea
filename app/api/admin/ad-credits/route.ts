import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { requireAdminAccess } from "@/lib/security/adminRbac";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import { invalidateGlobalAnnouncementsCaches, invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import { parseTargetEmailsInput } from "@/lib/targeting/behavioralSegments";
import {
  AD_CREDIT_AD_CATEGORIES,
  VALID_AD_CREDIT_CATEGORIES,
  buildAdCreditAchievementSummary,
  clampAdCreditParams,
  computeAdCreditReachSummary,
} from "@/lib/ads/adCredits";
import {
  bumpAdCreditEpoch,
  bumpAdCreditProgramEpoch,
  invalidateCachedUserAdCredit,
} from "@/lib/ads/adCreditCache";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const MAX_SPECIFIC_USERS_PER_BATCH = 500;
const VALID_AD_CAT_SET = new Set<string>(AD_CREDIT_AD_CATEGORIES.map((c) => c.value));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveSingleTargetEmail(rawInput: unknown): Promise<string | null> {
  const cleaned = String(rawInput ?? "").trim();
  if (!cleaned) return null;
  if (cleaned.startsWith("@")) {
    const rawHandle = cleaned.slice(1).trim();
    if (!rawHandle || rawHandle.length > 64) return null;
    const lowerHandle = rawHandle.toLowerCase();
    const { data: rpcHandles, error: rpcErr } = await supabaseAdmin.rpc(
      "resolve_user_emails_by_usernames",
      { p_handles: [lowerHandle] }
    );
    if (!rpcErr && Array.isArray(rpcHandles?.emails) && rpcHandles.emails.length > 0) {
      const em = String(rpcHandles.emails[0] || "").trim().toLowerCase();
      return em.includes("@") ? em : null;
    }
    const titleHandle = lowerHandle.charAt(0).toUpperCase() + lowerHandle.slice(1);
    const variants = Array.from(new Set([rawHandle, lowerHandle, titleHandle, rawHandle.toUpperCase()]));
    const { data: rows } = await supabaseAdmin
      .from("users")
      .select("email")
      .in("username", variants)
      .limit(1);
    const found = Array.isArray(rows) ? String((rows[0] as any)?.email || "").trim().toLowerCase() : "";
    return found.includes("@") ? found : null;
  }
  const emails = parseTargetEmailsInput(cleaned);
  return emails[0] || null;
}

function parseOptionalExpiresAt(rawDays: unknown): string | null {
  if (rawDays === undefined || rawDays === null || rawDays === "") return null;
  const days = Math.floor(Number(rawDays));
  if (!Number.isFinite(days) || days <= 0 || days > 365) return null;
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

async function countActiveAdCreditPrograms(): Promise<number | null> {
  try {
    const settingsRes = await supabaseAdmin
      .from("ad_credit_settings")
      .select("global_reset_epoch")
      .eq("id", 1)
      .maybeSingle();
    if (settingsRes?.error) return null;
    const currentEpoch = Number(settingsRes?.data?.global_reset_epoch ?? 0);
    const nowIso = new Date().toISOString();
    const cntRes = await supabaseAdmin
      .from("ad_credit_programs")
      .select("id", { count: "exact", head: true })
      .eq("is_active", true)
      .eq("reset_epoch", Number.isFinite(currentEpoch) ? currentEpoch : 0)
      .or(`expires_at.is.null,expires_at.gt."${nowIso}"`);
    if (!cntRes.error && typeof cntRes.count === "number") {
      return cntRes.count;
    }
  } catch {}
  return null;
}

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(req, {
    limit: 60,
    windowSeconds: 60,
    identifierPrefix: "admin_ad_credits_get",
  });
  if (!rl.allowed && rl.response) return rl.response;

  const gate = await requireAdminAccess(req, "users:manage");
  if (gate.response) return gate.response;

  try {
    const lookupRaw = req.nextUrl.searchParams.get("lookup")?.trim() || "";
    if (lookupRaw) {
      const resolvedEmail = await resolveSingleTargetEmail(lookupRaw);
      if (!resolvedEmail) {
        return NextResponse.json(
          { error: "No matching user found for that email or @username.", lookupEmail: null, unusedCredits: [] },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }
      const [settingsLookup, availRes] = await Promise.all([
        supabaseAdmin.from("ad_credit_settings").select("global_reset_epoch").eq("id", 1).maybeSingle(),
        supabaseAdmin
          .from("user_ad_credits")
          .select("id, user_email, source, total_attentions, remaining_attentions, frequency_cap, campaign_days, status, consumed_ad_id, expires_at, reset_epoch, created_at")
          .eq("user_email", resolvedEmail)
          .eq("status", "available")
          .is("consumed_ad_id", null)
          .order("created_at", { ascending: false })
          .limit(20),
      ]);
      if (availRes.error) {
        return NextResponse.json(
          { error: "Unable to look up unused ad credits right now." },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }
      const currentEpoch = Number(settingsLookup.data?.global_reset_epoch ?? 0);
      const nowMs = Date.now();
      const unusedCredits = (Array.isArray(availRes.data) ? availRes.data : []).filter((c: any) => {
        if (Number(c?.reset_epoch ?? 0) < (Number.isFinite(currentEpoch) ? currentEpoch : 0)) {
          return false;
        }
        if (c?.expires_at) {
          const expMs = Date.parse(String(c.expires_at));
          if (Number.isFinite(expMs) && expMs <= nowMs) return false;
        }
        return true;
      });
      return NextResponse.json(
        { lookupEmail: resolvedEmail, unusedCredits },
        { headers: NO_STORE_HEADERS }
      );
    }

    const [settingsRes, programsRes, issuedRes, consumedRes, activeCreditAdsRes, completedCreditAdsRes, legacyCompletedCreditAdsRes] = await Promise.all([
      supabaseAdmin.from("ad_credit_settings").select("*").eq("id", 1).maybeSingle(),
      supabaseAdmin
        .from("ad_credit_programs")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(50),
      supabaseAdmin
        .from("user_ad_credits")
        .select("id", { count: "exact", head: true }),
      supabaseAdmin
        .from("user_ad_credits")
        .select("id", { count: "exact", head: true })
        .eq("status", "consumed"),
      supabaseAdmin
        .from("addsactive")
        .select(
          "id, user_email, ad_content, impressions, impression_count, unique_viewers, user_frequency_cap, campaign_days, approved_at, created_at, completed_at, clicks_phone, clicks_whatsapp, clicks_website, clicks_share, clicks_email, clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more, clicks_poll, poll_total_votes, bookmark_count, pin_count, pitch_request_count, fraud_intercepted_count, action_phone, action_whatsapp, action_website, action_email, action_ios, action_android, action_watch_now, product_cta_type, product_cta_link, poll_options, ad_credit_summary"
        )
        .eq("is_ad_credit_campaign", true)
        .order("created_at", { ascending: false })
        .limit(25),
      supabaseAdmin
        .from("completed_ads")
        .select(
          "id, user_email, ad_content, impressions, impression_count, unique_viewers, user_frequency_cap, campaign_days, approved_at, created_at, completed_at, clicks_phone, clicks_whatsapp, clicks_website, clicks_share, clicks_email, clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more, clicks_poll, poll_total_votes, bookmark_count, pin_count, pitch_request_count, fraud_intercepted_count, action_phone, action_whatsapp, action_website, action_email, action_ios, action_android, action_watch_now, product_cta_type, product_cta_link, poll_options, ad_credit_summary"
        )
        .eq("is_ad_credit_campaign", true)
        .order("completed_at", { ascending: false })
        .limit(25),
      supabaseAdmin
        .from("addscompleted")
        .select(
          "id, user_email, ad_content, impressions, impression_count, unique_viewers, user_frequency_cap, campaign_days, approved_at, created_at, completed_at, clicks_phone, clicks_whatsapp, clicks_website, clicks_share, clicks_email, clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more, clicks_poll, poll_total_votes, bookmark_count, pin_count, pitch_request_count, fraud_intercepted_count, action_phone, action_whatsapp, action_website, action_email, action_ios, action_android, action_watch_now, product_cta_type, product_cta_link, poll_options, ad_credit_summary"
        )
        .eq("is_ad_credit_campaign", true)
        .order("completed_at", { ascending: false })
        .limit(25),
    ]);

    const activeCreditAds = Array.isArray(activeCreditAdsRes.data) ? activeCreditAdsRes.data : [];
    const completedCreditAds = Array.isArray(completedCreditAdsRes.data) ? completedCreditAdsRes.data : [];
    const legacyCompletedCreditAds = Array.isArray(legacyCompletedCreditAdsRes.data)
      ? legacyCompletedCreditAdsRes.data
      : [];
    const seenIds = new Set<string>();
    const recentCreditCampaigns: Array<{
      id: string;
      userEmail: string;
      adLabel: string;
      status: "active" | "completed";
      summary: ReturnType<typeof buildAdCreditAchievementSummary>;
    }> = [];
    for (const row of [...activeCreditAds, ...completedCreditAds, ...legacyCompletedCreditAds]) {
      const id = String(row?.id || "");
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      const isDone = Boolean(
        row.completed_at ||
          (Number(row.impressions || 0) > 0 && Number(row.impression_count || 0) >= Number(row.impressions || 0))
      );
      recentCreditCampaigns.push({
        id,
        userEmail: String(row.user_email || "").trim().toLowerCase(),
        adLabel: String(row.ad_content || "").trim().slice(0, 48) || id.slice(0, 8),
        status: isDone ? "completed" : "active",
        summary: buildAdCreditAchievementSummary(row),
      });
    }
    const completedSummaries = recentCreditCampaigns
      .filter((c) => c.status === "completed")
      .map((c) => c.summary);
    const avgDeliveryPercent =
      completedSummaries.length > 0
        ? Math.round(
            completedSummaries.reduce((acc, s) => acc + s.deliveryPercent, 0) /
              completedSummaries.length
          )
        : 0;
    const totalUniqueReach = recentCreditCampaigns.reduce(
      (acc, c) => acc + c.summary.uniquePeopleReached,
      0
    );

    const settings = settingsRes.data || {
      id: 1,
      new_signup_enabled: false,
      new_signup_total_attentions: 100,
      new_signup_frequency_cap: 1,
      new_signup_campaign_days: 3,
      new_signup_expires_in_days: null,
      global_reset_epoch: 0,
      global_reset_at: null,
    };

    return NextResponse.json(
      {
        settings,
        newSignupReach: computeAdCreditReachSummary({
          totalAttentions: Number(settings.new_signup_total_attentions || 100),
          frequencyCap: Number(settings.new_signup_frequency_cap || 1),
          campaignDays: Number(settings.new_signup_campaign_days || 3),
        }),
        programs: Array.isArray(programsRes.data) ? programsRes.data : [],
        recentCreditCampaigns: recentCreditCampaigns.slice(0, 20),
        stats: {
          totalCreditsIssued: Number(issuedRes.count || 0),
          totalCreditsConsumed: Number(consumedRes.count || 0),
          activeCreditCampaigns: recentCreditCampaigns.filter((c) => c.status === "active").length,
          completedCreditCampaigns: completedSummaries.length,
          avgDeliveryPercent,
          totalUniqueReach,
        },
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: any) {
    console.error("Error loading admin ad credits:", err?.message || err);
    return NextResponse.json(
      { error: "Unable to load ad credit settings. Ensure the latest migration is applied." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(req: NextRequest) {
  const rl = await checkRateLimit(req, {
    limit: 30,
    windowSeconds: 60,
    identifierPrefix: "admin_ad_credits_post",
  });
  if (!rl.allowed && rl.response) return rl.response;

  const gate = await requireAdminAccess(req, "users:manage");
  if (gate.response) return gate.response;
  const adminEmail = gate.admin.email.toLowerCase().trim();

  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json(
        { error: "Invalid request payload." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const action = String(body.action || "").trim().toLowerCase();

    if (action === "update_new_signup_settings") {
      const enabled = Boolean(body.enabled);
      const checked = clampAdCreditParams({
        totalAttentions: body.totalAttentions,
        frequencyCap: body.frequencyCap,
        campaignDays: body.campaignDays,
      });
      if (!checked.valid) {
        return NextResponse.json(
          { error: checked.error },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const rawExp =
        body.expiresInDays === undefined || body.expiresInDays === null || body.expiresInDays === ""
          ? null
          : Math.max(1, Math.min(365, Math.floor(Number(body.expiresInDays))));

      const { data: updated, error } = await supabaseAdmin
        .from("ad_credit_settings")
        .upsert(
          {
            id: 1,
            new_signup_enabled: enabled,
            new_signup_total_attentions: checked.totalAttentions,
            new_signup_frequency_cap: checked.frequencyCap,
            new_signup_campaign_days: checked.campaignDays,
            new_signup_expires_in_days: Number.isFinite(rawExp as number) ? rawExp : null,
            updated_by: adminEmail,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "id" }
        )
        .select("*")
        .single();

      if (error) {
        return NextResponse.json(
          { error: error.message || "Failed to update new sign-up settings." },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "update_new_signup_ad_credit_settings",
        targetId: "ad_credit_settings:1",
        targetType: "ad_credit",
        reason: enabled ? "Enabled new sign-up ad credits" : "Disabled new sign-up ad credits",
        newState: updated,
        req,
      });

      return NextResponse.json(
        {
          success: true,
          settings: updated,
          newSignupReach: computeAdCreditReachSummary(checked),
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "revoke_user_credit") {
      const targetEmail = await resolveSingleTargetEmail(body.targetUser ?? body.userEmail ?? body.email);
      if (!targetEmail) {
        return NextResponse.json(
          { error: "Provide a valid user email or @username." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const rawCreditId = String(body.creditId || "").trim();
      if (rawCreditId && !UUID_RE.test(rawCreditId)) {
        return NextResponse.json(
          { error: "Invalid ad credit ID." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const reason =
        typeof body.reason === "string" ? body.reason.replace(/[\r\n]+/g, " ").trim().slice(0, 180) : "";

      const settingsLookup = await supabaseAdmin
        .from("ad_credit_settings")
        .select("global_reset_epoch")
        .eq("id", 1)
        .maybeSingle();
      const currentEpoch = Number(settingsLookup.data?.global_reset_epoch ?? 0);
      const safeEpoch = Number.isFinite(currentEpoch) ? currentEpoch : 0;
      const nowIso = new Date().toISOString();

      let updateQuery = supabaseAdmin
        .from("user_ad_credits")
        .update({ status: "reset", updated_at: nowIso })
        .eq("user_email", targetEmail)
        .eq("status", "available")
        .is("consumed_ad_id", null)
        .gte("reset_epoch", safeEpoch)
        .or(`expires_at.is.null,expires_at.gt."${nowIso}"`);
      if (rawCreditId) {
        updateQuery = updateQuery.eq("id", rawCreditId);
      }

      const { data: revokedRows, error: revokeErr } = await updateQuery.select(
        "id, user_email, source, total_attentions, frequency_cap, campaign_days, status"
      );
      if (revokeErr) {
        return NextResponse.json(
          { error: revokeErr.message || "Failed to revoke ad credit." },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }
      const revokedList = Array.isArray(revokedRows) ? revokedRows : [];
      if (revokedList.length === 0) {
        if (rawCreditId) {
          const { data: existingRow } = await supabaseAdmin
            .from("user_ad_credits")
            .select("status, consumed_ad_id, expires_at, reset_epoch")
            .eq("id", rawCreditId)
            .eq("user_email", targetEmail)
            .maybeSingle();
          if (existingRow) {
            if (existingRow.status === "consumed" || existingRow.consumed_ad_id) {
              return NextResponse.json(
                { error: "This ad credit has already been used and cannot be revoked." },
                { status: 409, headers: NO_STORE_HEADERS }
              );
            }
            if (
              existingRow.status === "reset" ||
              Number((existingRow as any).reset_epoch ?? 0) < safeEpoch
            ) {
              return NextResponse.json(
                { error: "This ad credit has already been revoked or reset." },
                { status: 409, headers: NO_STORE_HEADERS }
              );
            }
            if (
              existingRow.status === "expired" ||
              (existingRow.expires_at && Date.parse(String(existingRow.expires_at)) <= Date.now())
            ) {
              return NextResponse.json(
                { error: "This ad credit has already expired." },
                { status: 409, headers: NO_STORE_HEADERS }
              );
            }
          }
        }
        return NextResponse.json(
          { error: "No unused ad credit found for this user." },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }

      const primary = revokedList[0] as any;
      const totalRevokedAttentions = revokedList.reduce(
        (sum: number, row: any) => sum + Number(row?.total_attentions || 0),
        0
      );
      const baseNotifText =
        revokedList.length === 1
          ? `An unused ad credit (${totalRevokedAttentions.toLocaleString()} attentions) on your account was revoked by an administrator.`
          : `${revokedList.length} unused ad credits (${totalRevokedAttentions.toLocaleString()} attentions total) on your account were revoked by an administrator.`;
      const notifMsg = reason ? `${baseNotifText} Reason: ${reason}` : baseNotifText;

      await Promise.allSettled([
        invalidateCachedUserAdCredit(targetEmail),
        (async () => {
          const insRes = await supabaseAdmin.from("notifications").insert({
            user_email: targetEmail,
            title: "Ad Credit Revoked",
            message: notifMsg,
          });
          if (!insRes?.error) {
            await invalidateUserNotificationCaches(targetEmail);
          }
        })(),
      ]);

      await recordAdminAuditTrail({
        adminEmail,
        action: "revoke_user_ad_credit",
        targetId: String(primary.id || targetEmail),
        targetType: "ad_credit",
        reason: reason || `Revoked ${revokedList.length} unused ad credit(s) for ${targetEmail}`,
        previousState: { status: "available" },
        newState: {
          userEmail: targetEmail,
          revokedIds: revokedList.map((r: any) => String(r.id)),
          revokedCount: revokedList.length,
          status: "reset",
        },
        req,
      });

      return NextResponse.json(
        {
          success: true,
          revokedCount: revokedList.length,
          revokedIds: revokedList.map((r: any) => String(r.id)),
          message:
            revokedList.length === 1
              ? `Revoked unused ad credit for ${targetEmail}.`
              : `Revoked ${revokedList.length} unused ad credits for ${targetEmail}.`,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "reset_all") {
      const { data, error } = await supabaseAdmin.rpc("reset_all_ad_credits_atomic", {
        p_admin_email: adminEmail,
      });
      if (error || data?.success === false) {
        return NextResponse.json(
          { error: error?.message || data?.error || "Failed to reset ad credits." },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }

      await Promise.allSettled([
        invalidateGlobalAnnouncementsCaches(),
        bumpAdCreditEpoch(),
      ]);

      await recordAdminAuditTrail({
        adminEmail,
        action: "reset_all_ad_credits",
        targetId: "ad_credit_settings:1",
        targetType: "ad_credit",
        reason: "Admin reset all unused ad credits globally",
        newState: data,
        req,
      });

      return NextResponse.json(
        {
          success: true,
          globalResetEpoch: data.global_reset_epoch,
          globalResetAt: data.global_reset_at,
          message:
            "All unused ad credits have been reset globally. Already-published ads continue delivering.",
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "deactivate_program") {
      const programId = String(body.programId || "").trim();
      if (!/^[0-9a-f-]{36}$/i.test(programId)) {
        return NextResponse.json(
          { error: "Invalid program ID." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const { data: updatedProg, error } = await supabaseAdmin
        .from("ad_credit_programs")
        .update({ is_active: false })
        .eq("id", programId)
        .select("id, announcement_id, target_type")
        .maybeSingle();
      if (error) {
        return NextResponse.json(
          { error: error.message || "Failed to deactivate program." },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }
      if (updatedProg?.announcement_id) {
        const annId = String(updatedProg.announcement_id).trim();
        if (annId && annId.toLowerCase() !== "null") {
          try {
            const delRes = await supabaseAdmin
              .from("global_announcements")
              .delete()
              .eq("id", annId);
            if (delRes?.error) {
              console.warn(
                "⚠️ Failed to delete announcement for deactivated ad credit program:",
                delRes.error.message || delRes.error
              );
            }
          } catch (delErr: any) {
            console.warn(
              "⚠️ Error deleting announcement for deactivated ad credit program:",
              delErr?.message || delErr
            );
          }
        }
        await invalidateGlobalAnnouncementsCaches().catch(() => {});
      }
      if (updatedProg) {
        const activeCount = await countActiveAdCreditPrograms();
        await bumpAdCreditProgramEpoch(activeCount).catch(() => {});
      }
      await recordAdminAuditTrail({
        adminEmail,
        action: "deactivate_ad_credit_program",
        targetId: programId,
        targetType: "ad_credit",
        reason: `Deactivated ad credit program (${updatedProg?.target_type || "unknown"})`,
        newState: { is_active: false, clearedAnnouncementId: updatedProg?.announcement_id || null },
        req,
      });
      return NextResponse.json({ success: true }, { headers: NO_STORE_HEADERS });
    }

    if (action === "issue_specific") {
      const checked = clampAdCreditParams({
        totalAttentions: body.totalAttentions,
        frequencyCap: body.frequencyCap,
        campaignDays: body.campaignDays,
      });
      if (!checked.valid) {
        return NextResponse.json(
          { error: checked.error },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const expiresAt = parseOptionalExpiresAt(body.expiresInDays);
      const rawInputStr = String(body.targetEmails ?? "");
      const directEmails = parseTargetEmailsInput(rawInputStr);
      const rawHandleTokens = Array.from(
        new Set(
          rawInputStr
            .split(/[\s,;]+/)
            .map((t) => t.trim())
            .filter((t) => t.startsWith("@") && t.length >= 2 && t.length <= 65)
            .map((t) => t.slice(1))
        )
      ).slice(0, MAX_SPECIFIC_USERS_PER_BATCH);
      const handleTokens = Array.from(new Set(rawHandleTokens.map((t) => t.toLowerCase())));

      let resolvedHandleEmails: string[] = [];
      if (handleTokens.length > 0) {
        const { data: rpcHandles, error: rpcHandlesErr } = await supabaseAdmin.rpc(
          "resolve_user_emails_by_usernames",
          { p_handles: handleTokens }
        );
        if (!rpcHandlesErr && Array.isArray(rpcHandles?.emails)) {
          resolvedHandleEmails = rpcHandles.emails
            .map((e: unknown) => String(e || "").trim().toLowerCase())
            .filter((e: string) => e.includes("@"));
        } else {
          // Exact .in() fallback (zero .ilike per CI policy): include original, lower, title, and upper casing variants
          const handleVariants = Array.from(
            new Set(
              rawHandleTokens.flatMap((raw) => {
                const lower = raw.toLowerCase();
                const upper = raw.toUpperCase();
                const title = lower.charAt(0).toUpperCase() + lower.slice(1);
                return [raw, lower, title, upper];
              })
            )
          );
          const CHUNK_SIZE = 150;
          const found: string[] = [];
          for (let i = 0; i < handleVariants.length; i += CHUNK_SIZE) {
            const slice = handleVariants.slice(i, i + CHUNK_SIZE);
            const { data: handleRows } = await supabaseAdmin
              .from("users")
              .select("email, username")
              .in("username", slice)
              .limit(MAX_SPECIFIC_USERS_PER_BATCH);
            if (Array.isArray(handleRows)) {
              for (const r of handleRows as any[]) {
                const em = String(r?.email || "").trim().toLowerCase();
                if (em.includes("@")) found.push(em);
              }
            }
          }
          resolvedHandleEmails = Array.from(new Set(found)).slice(0, MAX_SPECIFIC_USERS_PER_BATCH);
        }
      }

      const recipients = Array.from(new Set([...directEmails, ...resolvedHandleEmails])).slice(
        0,
        MAX_SPECIFIC_USERS_PER_BATCH
      );
      if (recipients.length === 0) {
        return NextResponse.json(
          { error: "Provide at least one valid user email or @username." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const batchId =
        typeof body.idempotencyKey === "string" && body.idempotencyKey.trim().length >= 8
          ? body.idempotencyKey.trim().slice(0, 64)
          : crypto.randomUUID();

      let issuedCount = 0;
      let skippedCount = 0;
      const errors: string[] = [];

      // Single set-based bulk SQL roundtrip (with graceful fallback to chunked per-user RPCs)
      const { data: bulkRes, error: bulkErr } = await supabaseAdmin.rpc(
        "issue_specific_user_ad_credits_bulk_atomic",
        {
          p_user_emails: recipients,
          p_total_attentions: checked.totalAttentions,
          p_frequency_cap: checked.frequencyCap,
          p_campaign_days: checked.campaignDays,
          p_issued_by: adminEmail,
          p_batch_id: batchId,
          p_expires_at: expiresAt,
        }
      );

      if (!bulkErr && bulkRes?.success === true) {
        issuedCount = Number(bulkRes.issuedCount || 0);
        skippedCount = Number(bulkRes.skippedCount || 0);
        const issuedEmails: string[] = Array.isArray(bulkRes.issuedEmails)
          ? bulkRes.issuedEmails.map((e: unknown) => String(e).toLowerCase().trim()).filter(Boolean)
          : [];
        const CHUNK_INV = 25;
        for (let i = 0; i < issuedEmails.length; i += CHUNK_INV) {
          const slice = issuedEmails.slice(i, i + CHUNK_INV);
          await Promise.allSettled([
            ...slice.map((em) => invalidateUserNotificationCaches(em)),
            ...slice.map((em) => invalidateCachedUserAdCredit(em)),
          ]);
        }
      } else {
        const CHUNK = 20;
        for (let i = 0; i < recipients.length; i += CHUNK) {
          const slice = recipients.slice(i, i + CHUNK);
          const results = await Promise.all(
            slice.map(async (recipientEmail) => {
              const { data, error } = await supabaseAdmin.rpc(
                "issue_specific_user_ad_credit_atomic",
                {
                  p_user_email: recipientEmail,
                  p_total_attentions: checked.totalAttentions,
                  p_frequency_cap: checked.frequencyCap,
                  p_campaign_days: checked.campaignDays,
                  p_issued_by: adminEmail,
                  p_expires_at: expiresAt,
                  p_idempotency_key: `admin_direct:${batchId}:${recipientEmail}`,
                }
              );
              if (error || data?.success === false) {
                return { ok: false, email: recipientEmail, err: error?.message || data?.error || "failed" };
              }
              if (data?.deduplicated) {
                return { ok: true, dedup: true, email: recipientEmail };
              }
              await Promise.allSettled([
                invalidateUserNotificationCaches(recipientEmail),
                invalidateCachedUserAdCredit(recipientEmail),
              ]);
              return { ok: true, dedup: false, email: recipientEmail };
            })
          );
          for (const r of results) {
            if (r.ok && !r.dedup) issuedCount += 1;
            else if (r.ok && r.dedup) skippedCount += 1;
            else {
              skippedCount += 1;
              if (errors.length < 10) errors.push(`${r.email}: ${r.err}`);
            }
          }
        }
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "issue_specific_ad_credits",
        targetId: batchId,
        targetType: "ad_credit",
        reason: `Issued ad credit to ${issuedCount} specific user(s)`,
        newState: {
          issuedCount,
          skippedCount,
          totalAttentions: checked.totalAttentions,
          frequencyCap: checked.frequencyCap,
          campaignDays: checked.campaignDays,
          expiresAt,
        },
        req,
      });

      return NextResponse.json(
        {
          success: true,
          issuedCount,
          skippedCount,
          errors,
          reachSummary: computeAdCreditReachSummary(checked),
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "issue_program") {
      const targetType = String(body.targetType || "").trim().toLowerCase();
      if (
        !VALID_AD_CREDIT_CATEGORIES.has(targetType) ||
        targetType === "specific_users" ||
        targetType === "new_signups"
      ) {
        return NextResponse.json(
          { error: "Invalid recipient category." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const checked = clampAdCreditParams({
        totalAttentions: body.totalAttentions,
        frequencyCap: body.frequencyCap,
        campaignDays: body.campaignDays,
      });
      if (!checked.valid) {
        return NextResponse.json(
          { error: checked.error },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const filterParams: Record<string, unknown> = {};
      if (
        targetType === "advertised_past_x_days" ||
        targetType === "dormant_advertisers" ||
        targetType === "returning_inactive"
      ) {
        const days = Math.floor(Number(body.daysWindow));
        if (!Number.isFinite(days) || days < 1 || days > 3650) {
          return NextResponse.json(
            { error: "Custom days must be between 1 and 3,650." },
            { status: 400, headers: NO_STORE_HEADERS }
          );
        }
        filterParams.daysWindow = days;
      }
      if (targetType === "ad_category") {
        const adCategory = String(body.adCategory || "").trim().toLowerCase();
        if (!VALID_AD_CAT_SET.has(adCategory)) {
          return NextResponse.json(
            { error: "Select a valid ad category." },
            { status: 400, headers: NO_STORE_HEADERS }
          );
        }
        filterParams.adCategory = adCategory;
      }
      if (targetType === "high_spend_advertisers") {
        const minSpend = Number(body.minSpendNgn);
        if (!Number.isFinite(minSpend) || minSpend < 100 || minSpend > 1_000_000_000) {
          return NextResponse.json(
            { error: "Minimum spend must be at least 100 NGN." },
            { status: 400, headers: NO_STORE_HEADERS }
          );
        }
        filterParams.minSpendNgn = Math.round(minSpend);
      }
      if (targetType === "active_affiliates_agents") {
        const minReferrals = Math.max(1, Math.min(100_000, Math.floor(Number(body.minReferrals) || 1)));
        filterParams.minReferrals = minReferrals;
      }
      if (targetType === "geo_cohort") {
        const country = String(body.country || "").trim().slice(0, 80);
        const state = String(body.state || "").trim().slice(0, 80);
        if (!country) {
          return NextResponse.json(
            { error: "Select a target country for geo cohort." },
            { status: 400, headers: NO_STORE_HEADERS }
          );
        }
        filterParams.country = country;
        if (state) filterParams.state = state;
      }

      const expiresAt = parseOptionalExpiresAt(body.expiresInDays);
      const note = typeof body.note === "string" ? body.note.trim().slice(0, 240) : "";

      const { data, error } = await supabaseAdmin.rpc("create_ad_credit_program_atomic", {
        p_target_type: targetType,
        p_filter_params: filterParams,
        p_total_attentions: checked.totalAttentions,
        p_frequency_cap: checked.frequencyCap,
        p_campaign_days: checked.campaignDays,
        p_expires_at: expiresAt,
        p_note: note,
        p_issued_by: adminEmail,
      });

      if (error || data?.success === false) {
        return NextResponse.json(
          { error: error?.message || data?.error || "Failed to create ad credit program." },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }

      const activeProgCount = await countActiveAdCreditPrograms();

      await Promise.allSettled([
        ...(data?.announcementId ? [invalidateGlobalAnnouncementsCaches()] : []),
        bumpAdCreditProgramEpoch(activeProgCount),
      ]);

      await recordAdminAuditTrail({
        adminEmail,
        action: "create_ad_credit_program",
        targetId: String(data?.program?.id || targetType),
        targetType: "ad_credit",
        reason: `Created ad credit program for ${targetType}`,
        newState: {
          targetType,
          filterParams,
          totalAttentions: checked.totalAttentions,
          frequencyCap: checked.frequencyCap,
          campaignDays: checked.campaignDays,
          expiresAt,
        },
        req,
      });

      return NextResponse.json(
        {
          success: true,
          program: data.program,
          reachSummary: computeAdCreditReachSummary(checked),
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { error: "Unknown action." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  } catch (err: any) {
    console.error("Error in POST /api/admin/ad-credits:", err?.message || err);
    return NextResponse.json(
      { error: "Unexpected error managing ad credits." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

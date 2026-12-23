import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import * as authHelper from "@/lib/authHelper";
import { isAdminEmail } from "@/lib/adminHelper";
import redisConnection, { isRedisReady, scanDeletePattern } from "@/lib/redis";
import { evictAdFromL1FeedCaches, invalidateCachedProfile } from "@/lib/utils/cache";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import { requireAdminAccess } from "@/lib/security/adminRbac";

export const dynamic = "force-dynamic";

function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

function sanitizePostgrestSearch(raw: string): string {
  return raw.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();
}

// GET /api/admin/reports?page=0
export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

    const { searchParams } = new URL(req.url);
    const page = Math.max(0, parseSafeInt(searchParams.get("page"), 0));
    const search = sanitizePostgrestSearch(searchParams.get("search")?.trim() || "");
    const fresh = searchParams.get("fresh") === "true";
    const pageSize = 15;

    const cacheKey = `admin:reports:page:${page}:${search.toLowerCase()}`;

    if (!fresh && isRedisReady()) {
      try {
        const cached = await redisConnection.get(cacheKey);
        if (cached) {
          return NextResponse.json({ ...JSON.parse(cached), cached: true }, {
            headers: {
              "Cache-Control": "no-store, no-cache, must-revalidate",
              "X-Cache": "HIT",
            },
          });
        }
      } catch (err) {
        console.warn("⚠️ Redis read error in /api/admin/reports:", err);
      }
    }

    const dbClient = fresh ? supabaseAdmin : (supabaseReadOnly || supabaseAdmin);
    const buildReportsQuery = (cols: string) => {
      let q = dbClient.from("ad_reports").select(cols, { count: "estimated" });

      if (search) {
        const lower = search.toLowerCase();
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search);
        const isStatusKeyword =
          lower === "pending" ||
          lower === "action_taken" ||
          lower === "dismissed" ||
          lower === "reviewed" ||
          lower === "resolved";
        if (isUuid) {
          q = q.eq("ad_id", search);
        } else if (lower.includes("@") && !lower.includes(" ")) {
          q = q.or(`reporter_email.eq.${lower},advertiser_email.eq.${lower}`);
        } else if (isStatusKeyword) {
          q = q.eq("status", lower);
        } else {
          q = q.or(`reporter_email.eq.${lower},advertiser_email.eq.${lower}`);
        }
      }

      return q
        .order("created_at", { ascending: false })
        .range(page * pageSize, (page + 1) * pageSize - 1);
    };

    const PRIMARY_REPORT_COLS =
      "id, ad_id, reporter_email, advertiser_email, report_type, reason, status, created_at";
    const FALLBACK_REPORT_COLS =
      "id, ad_id, reporter_email, advertiser_email, reason, status, created_at";

    let { data, count, error } = await buildReportsQuery(PRIMARY_REPORT_COLS);
    if (
      error &&
      (error.code === "42703" || String(error.message || "").toLowerCase().includes("does not exist"))
    ) {
      const fbRes = await buildReportsQuery(FALLBACK_REPORT_COLS);
      data = fbRes.data;
      count = fbRes.count;
      error = fbRes.error;
    }

    if (error) {
      console.error("❌ Error fetching ad_reports:", error);
      return NextResponse.json({ error: "Failed to fetch ad reports" }, { status: 500 });
    }

    const SLA_MS = 24 * 60 * 60 * 1000;
    const nowMs = Date.now();
    const enrichedReports = (data || []).map((row: any) => {
      const createdMs = row?.created_at ? Date.parse(String(row.created_at)) : NaN;
      const slaDueIso =
        row?.sla_due_at ||
        (Number.isFinite(createdMs) ? new Date(createdMs + SLA_MS).toISOString() : null);
      const isPending = String(row?.status || "pending").toLowerCase() === "pending";
      const slaBreached = Boolean(isPending && slaDueIso && Date.parse(slaDueIso) < nowMs);
      return {
        ...row,
        sla_due_at: slaDueIso,
        sla_breached: slaBreached,
      };
    });

    const payload = { reports: enrichedReports, count: count ?? enrichedReports.length };

    if (isRedisReady()) {
      try {
        await redisConnection.set(cacheKey, JSON.stringify(payload), "EX", 30);
      } catch {}
    }

    return NextResponse.json(payload, {
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate",
      },
    });
  } catch (e) {
    console.error("❌ Exception in GET /api/admin/reports:", e);
    return NextResponse.json({ error: "Failed to fetch ad reports" }, { status: 500 });
  }
}

// POST /api/admin/reports
export async function POST(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "reports:manage");
    if (gate.response) return gate.response;
    const admin = gate.admin;

    const body = await req.json();
    const { action, reportId, adId, advertiserEmail, statement } = body;
    const adminEmail = admin.email.toLowerCase();

    const now = new Date().toISOString();
    const adminStatement = statement || "Deactivated by Admin due to Ad Guard content safety reports.";

    if (action === "deactivate_ad") {
      if (!adId) return NextResponse.json({ error: "Missing adId" }, { status: 400 });

      try {
        const { archiveRowsToRecoveryTrash } = await import("@/lib/services/recoveryService");
        const { data: preBids } = await supabaseAdmin
          .from("bidded_ads")
          .select("*")
          .eq("ad_id", adId)
          .limit(500);
        if (Array.isArray(preBids) && preBids.length > 0) {
          await archiveRowsToRecoveryTrash({
            actionType: "report_deactivate_ad",
            sourceTable: "bidded_ads",
            rows: preBids,
            deletedBy: `admin:${adminEmail}`,
            reason: adminStatement,
          });
        }
      } catch {}

      const updateData = {
        completed_at: now,
        is_paused: true,
        admin_statement: adminStatement,
      };

      await Promise.all([
        supabaseAdmin.from("addsactive").update(updateData).eq("id", adId),
        supabaseAdmin.from("adds").update(updateData).eq("id", adId),
        supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId),
      ]);

      if (reportId) {
        await supabaseAdmin.from("ad_reports").update({ status: "action_taken" }).eq("id", reportId);
      }

      evictAdFromL1FeedCaches(adId);
      try {
        await Promise.allSettled([
          redisConnection.del(`ad:detail:${adId}`),
          redisConnection.del("attention:market_rates"),
          redisConnection.del("admin:overview:stats"),
          redisConnection.del("admin:overview:stats:v2"),
          scanDeletePattern("admin:campaigns:*"),
          scanDeletePattern("admin:reports:*"),
          redisConnection.incr("admin:lists:version"),
        ]);
      } catch {}

      await recordAdminAuditTrail({
        adminEmail,
        action: "deactivate_reported_ad",
        targetId: String(adId),
        targetType: "ad_campaign",
        reason: adminStatement,
        req,
      });

      return NextResponse.json({ success: true, message: "Ad campaign deactivated successfully for all users." });
    }

    if (action === "block_advertiser") {
      if (!advertiserEmail) return NextResponse.json({ error: "Missing advertiserEmail" }, { status: 400 });

      const targetEmail = String(advertiserEmail).toLowerCase().trim();
      if (isAdminEmail(targetEmail)) {
        return NextResponse.json(
          { error: "Cannot ban or block an administrator account." },
          { status: 403 }
        );
      }

      const updateData = {
        completed_at: now,
        is_paused: true,
        admin_statement: adminStatement,
      };

      const { data: userAds } = await supabaseAdmin
        .from("addsactive")
        .select("id")
        .eq("user_email", targetEmail)
        .limit(500);

      try {
        const { data: preUserBids } = await supabaseAdmin
          .from("bidded_ads")
          .select("id, ad_id, user_email, bid_amount, created_at")
          .eq("user_email", targetEmail)
          .limit(500);
        if (Array.isArray(preUserBids) && preUserBids.length > 0) {
          const { archiveRowsToRecoveryTrash } = await import("@/lib/services/recoveryService");
          await archiveRowsToRecoveryTrash({
            actionType: "report_deactivate_ad",
            sourceTable: "bidded_ads",
            rows: preUserBids,
            deletedBy: `admin:${adminEmail}`,
            reason: adminStatement,
          });
        }
      } catch {}

      await Promise.all([
        supabaseAdmin.from("addsactive").update(updateData).eq("user_email", targetEmail),
        supabaseAdmin.from("adds").update(updateData).eq("user_email", targetEmail),
        supabaseAdmin.from("newsactive").update({ is_paused: true }).eq("user_email", targetEmail),
        supabaseAdmin.from("news").update({ is_paused: true }).eq("user_email", targetEmail),
        supabaseAdmin.from("bidded_ads").delete().eq("user_email", targetEmail),
        supabaseAdmin.from("users").update({
          ad_account_status: "perm_banned",
          ad_ban_until: "2099-12-31T23:59:59Z",
          ad_ban_reason: adminStatement,
        }).eq("email", targetEmail),
        supabaseAdmin.from("deactivated_users").upsert({
          email: targetEmail,
          deactivated_at: new Date().toISOString(),
          reason: "admin_perm_banned",
        }, { onConflict: "email" }),
      ]);

      if (reportId) {
        await supabaseAdmin.from("ad_reports").update({ status: "action_taken" }).eq("id", reportId);
      }

      evictAdFromL1FeedCaches();
      await Promise.allSettled([
        invalidateCachedProfile(targetEmail),
        (async () => {
          try {
            const fn = authHelper.invalidateAuthStatusCache;
            if (typeof fn === "function") await fn(targetEmail);
          } catch {}
        })(),
      ]);

      try {
        if (userAds && userAds.length > 0) {
          const detailKeys = userAds.map((a: any) => `ad:detail:${a.id}`);
          await redisConnection.del(...detailKeys);
        }
        await Promise.allSettled([
          redisConnection.set(`perm_banned:${targetEmail}`, "1", "EX", 315360000),
          redisConnection.set(`deactivated:${targetEmail}`, "1", "EX", 315360000),
          redisConnection.set(`revoked_before:${targetEmail}`, String(Date.now()), "EX", 315360000),
          redisConnection.del("attention:market_rates"),
          redisConnection.del("admin:overview:stats"),
          redisConnection.del("admin:overview:stats:v2"),
          scanDeletePattern("admin:campaigns:*"),
          scanDeletePattern("admin:reports:*"),
          redisConnection.incr("admin:lists:version"),
        ]);
      } catch {}

      await recordAdminAuditTrail({
        adminEmail,
        action: "block_reported_advertiser",
        targetId: targetEmail,
        targetType: "advertiser_account",
        reason: adminStatement,
        req,
      });

      return NextResponse.json({
        success: true,
        message: `Advertiser ${targetEmail} banned and all active campaigns deactivated.`,
      });
    }

    if (action === "dismiss_report") {
      if (!reportId) return NextResponse.json({ error: "Missing reportId" }, { status: 400 });

      await supabaseAdmin.from("ad_reports").update({ status: "dismissed" }).eq("id", reportId);

      try {
        await Promise.allSettled([
          scanDeletePattern("admin:reports:*"),
          redisConnection.del("admin:overview:stats"),
          redisConnection.del("admin:overview:stats:v2"),
        ]);
      } catch {}

      await recordAdminAuditTrail({
        adminEmail,
        action: "dismiss_ad_report",
        targetId: String(reportId),
        targetType: "ad_report",
        reason: "Report dismissed by admin",
        req,
      });

      return NextResponse.json({ success: true, message: "Report dismissed." });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (e) {
    console.error("❌ Exception in POST /api/admin/reports:", e);
    return NextResponse.json({ error: "Failed to process report action" }, { status: 500 });
  }
}

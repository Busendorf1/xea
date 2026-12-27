import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import * as authHelper from "@/lib/authHelper";
import { isAdminEmail } from "@/lib/adminHelper";
import redisConnection, { isRedisReady, scanDeletePattern } from "@/lib/redis";
import {
  evictAdFromL1FeedCaches,
  invalidateAllHighlights,
  invalidateCachedProfile,
} from "@/lib/utils/cache";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import {
  hasAdminPermission,
  invalidateAdminRbacCache,
  isProtectedAdminAccount,
  requireAdminAccess,
} from "@/lib/security/adminRbac";
import { executeAtomicPermBan } from "@/lib/admin/adminUserBanActions";

export const dynamic = "force-dynamic";

function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

function sanitizePostgrestSearch(raw: string): string {
  return raw.replace(/[,()*%\\"]/g, " ").replace(/\s+/g, " ").trim();
}

// GET /api/admin/reports?page=0
export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

    const { searchParams } = new URL(req.url);
    const page = Math.max(0, Math.min(200, parseSafeInt(searchParams.get("page"), 0)));
    const search = sanitizePostgrestSearch(searchParams.get("search")?.trim() || "");
    const fresh = searchParams.get("fresh") === "true";
    const pageSize = 15;

    const searchLower = search.toLowerCase();
    const isStatusKeywordSearch =
      searchLower === "pending" ||
      searchLower === "action_taken" ||
      searchLower === "dismissed" ||
      searchLower === "reviewed" ||
      searchLower === "resolved";
    // Bound Redis key cardinality strictly to unsearched pages (<=20) and fixed status keywords.
    const cacheable = page <= 20 && (!searchLower || isStatusKeywordSearch);
    const cacheKey = `admin:reports:page:${page}:${isStatusKeywordSearch ? searchLower : "all"}`;

    if (!fresh && cacheable && isRedisReady()) {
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
          const filterVal = lower.includes(" ") ? `"${lower}"` : lower;
          q = q.or(`reporter_email.eq.${filterVal},advertiser_email.eq.${filterVal}`);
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

    if (cacheable && isRedisReady()) {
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

    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request payload" }, { status: 400 });
    }
    const { action, reportId, adId, advertiserEmail, statement } = body;
    const adminEmail = admin.email.toLowerCase();

    const now = new Date().toISOString();
    const adminStatement =
      typeof statement === "string" && statement.trim()
        ? statement.trim().slice(0, 500)
        : "Deactivated by Admin due to Ad Guard content safety reports.";

    if (action === "deactivate_ad") {
      if (!adId) return NextResponse.json({ error: "Missing adId" }, { status: 400 });

      let adMeta: { ad_type?: string | null; is_admin_post?: boolean | null; country?: string | null } | null = null;
      try {
        const adLookup = await supabaseAdmin
          .from("addsactive")
          .select("id, ad_type, is_admin_post, country")
          .eq("id", adId)
          .maybeSingle();
        if (adLookup?.data) {
          adMeta = adLookup.data as any;
        }
      } catch {}

      const { archiveRowsToRecoveryTrash } = await import("@/lib/services/recoveryService");
      const { data: preBids, error: preBidsErr } = await supabaseAdmin
        .from("bidded_ads")
        .select("*")
        .eq("ad_id", adId)
        .limit(500);
      if (preBidsErr) {
        console.error("❌ Failed to read bidded_ads before report deactivate:", preBidsErr);
        return NextResponse.json(
          { error: "Failed to archive ad bids before deactivation" },
          { status: 500 }
        );
      }
      if (Array.isArray(preBids) && preBids.length > 0) {
        const archivedBatchId = await archiveRowsToRecoveryTrash({
          actionType: "report_deactivate_ad",
          sourceTable: "bidded_ads",
          rows: preBids,
          deletedBy: `admin:${adminEmail}`,
          reason: adminStatement,
        });
        if (!archivedBatchId) {
          console.error("❌ Aborting report deactivate_ad because bidded_ads archival failed:", adId);
          return NextResponse.json(
            { error: "Failed to archive ad bids for recovery. Deactivation aborted." },
            { status: 500 }
          );
        }
      }

      const updateData = {
        completed_at: now,
        is_paused: true,
        admin_statement: adminStatement,
      };
      const highlightPauseData = {
        is_paused: true,
        admin_statement: adminStatement,
      };

      const deactivateResults = await Promise.all([
        supabaseAdmin.from("addsactive").update(updateData).eq("id", adId),
        supabaseAdmin.from("adds").update(updateData).eq("id", adId),
        supabaseAdmin.from("newsactive").update(highlightPauseData).eq("id", adId),
        supabaseAdmin.from("news").update(highlightPauseData).eq("id", adId),
        supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId),
        supabaseAdmin.from("bidded_highlights").delete().eq("highlight_id", adId),
      ]);
      const deactivateErr = deactivateResults.find((r) => r?.error)?.error;
      if (deactivateErr) {
        console.error("❌ Error deactivating reported ad:", deactivateErr);
        return NextResponse.json({ error: "Failed to deactivate ad campaign" }, { status: 500 });
      }

      if (reportId) {
        const { error: repErr } = await supabaseAdmin
          .from("ad_reports")
          .update({ status: "action_taken" })
          .eq("id", reportId);
        if (repErr) {
          console.error("❌ Error updating ad_report status:", repErr);
          return NextResponse.json({ error: "Failed to update report status" }, { status: 500 });
        }
      }

      evictAdFromL1FeedCaches(adId);
      await invalidateAllHighlights().catch(() => {});
      try {
        const { evictAdFromRedisCategoryPools } = await import("@/lib/feed/categoryPoolKeys");
        await Promise.allSettled([
          redisConnection.del(`ad:detail:${adId}`),
          redisConnection.del(`ad:budget_rem:${adId}`),
          redisConnection.del(`ad:public:status:${adId}`),
          redisConnection.del(`hl:meta:${adId}`),
          evictAdFromRedisCategoryPools(redisConnection, String(adId), {
            adType: adMeta?.ad_type,
            isAdminPost: Boolean(adMeta?.is_admin_post),
            country: adMeta?.country ?? null,
          }),
          redisConnection.del("attention:market_rates"),
          redisConnection.del("admin:overview:stats"),
          redisConnection.del("admin:overview:stats:v2"),
          redisConnection.incr("admin:campaigns:version"),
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
      if (!hasAdminPermission(gate.access.role, "users:manage")) {
        return NextResponse.json(
          { error: "Forbidden: Insufficient RBAC permission (users:manage) to permanently ban an advertiser." },
          { status: 403 }
        );
      }
      if (typeof advertiserEmail !== "string" || !advertiserEmail.trim()) {
        return NextResponse.json({ error: "Missing advertiserEmail" }, { status: 400 });
      }

      const targetEmail = advertiserEmail.toLowerCase().trim();
      if (!targetEmail) return NextResponse.json({ error: "Missing advertiserEmail" }, { status: 400 });
      if (isAdminEmail(targetEmail) || (await isProtectedAdminAccount(targetEmail))) {
        return NextResponse.json(
          { error: "Cannot ban or block an administrator account." },
          { status: 403 }
        );
      }

      const { data: targetUser, error: targetUserErr } = await supabaseAdmin
        .from("users")
        .select("id, email, ad_account_status")
        .eq("email", targetEmail)
        .maybeSingle();
      if (targetUserErr) {
        console.error("❌ Error loading advertiser account:", targetUserErr);
        return NextResponse.json({ error: "Failed to load advertiser account" }, { status: 500 });
      }
      if (!targetUser?.id) {
        return NextResponse.json({ error: "Target advertiser account not found" }, { status: 404 });
      }

      const PAGE_BATCH = 500;
      const MAX_PAGES = 20;
      const userAds: any[] = [];
      let userAdsErr: any = null;
      for (let batchIdx = 0; batchIdx < MAX_PAGES; batchIdx++) {
        const q: any = supabaseAdmin
          .from("addsactive")
          .select("id, ad_type, is_admin_post, country")
          .eq("user_email", targetEmail);
        const hasRange = typeof q?.range === "function";
        const res = hasRange
          ? await q.range(batchIdx * PAGE_BATCH, (batchIdx + 1) * PAGE_BATCH - 1)
          : await q.limit(PAGE_BATCH);
        if (res?.error) {
          userAdsErr = res.error;
          break;
        }
        const batch = Array.isArray(res?.data) ? res.data : [];
        userAds.push(...batch);
        if (!hasRange || batch.length < PAGE_BATCH) break;
      }
      if (userAdsErr) {
        console.error("❌ Error fetching advertiser active ads:", userAdsErr);
        return NextResponse.json({ error: "Failed to load advertiser campaigns" }, { status: 500 });
      }

      const userHighlightIds: string[] = [];
      try {
        for (let batchIdx = 0; batchIdx < MAX_PAGES; batchIdx++) {
          const hq: any = supabaseAdmin
            .from("newsactive")
            .select("id")
            .eq("user_email", targetEmail);
          const hasRange = typeof hq?.range === "function";
          const res = hasRange
            ? await hq.range(batchIdx * PAGE_BATCH, (batchIdx + 1) * PAGE_BATCH - 1)
            : await hq.limit(PAGE_BATCH);
          if (res?.error) break;
          const batch = Array.isArray(res?.data) ? res.data : [];
          for (const row of batch) {
            if (row?.id) userHighlightIds.push(String(row.id));
          }
          if (!hasRange || batch.length < PAGE_BATCH) break;
        }
      } catch {}

      const atomicRes = await executeAtomicPermBan({
        adminEmail,
        userId: String(targetUser.id),
        reason: adminStatement,
        idempotencyKey: body?.idempotencyKey,
      });
      if (!atomicRes.ok) {
        return atomicRes.response;
      }
      const permBanResult = atomicRes.data;

      const preUserBids: any[] = [];
      let biddedLookupFailed = false;
      let biddedArchiveFailed = false;
      try {
        for (let batchIdx = 0; batchIdx < MAX_PAGES; batchIdx++) {
          const bq: any = supabaseAdmin
            .from("bidded_ads")
            .select("*")
            .eq("user_email", targetEmail);
          const hasRange = typeof bq?.range === "function";
          const res = hasRange
            ? await bq.range(batchIdx * PAGE_BATCH, (batchIdx + 1) * PAGE_BATCH - 1)
            : await bq.limit(PAGE_BATCH);
          if (res?.error) {
            biddedLookupFailed = true;
            console.error("❌ block_advertiser bidded_ads lookup failed:", res.error);
            break;
          }
          const batch = Array.isArray(res?.data) ? res.data : [];
          preUserBids.push(...batch);
          if (!hasRange || batch.length < PAGE_BATCH) break;
        }
        if (!biddedLookupFailed && preUserBids.length > 0) {
          const { archiveRowsToRecoveryTrash } = await import("@/lib/services/recoveryService");
          const archivedBatchId = await archiveRowsToRecoveryTrash({
            actionType: "report_deactivate_ad",
            sourceTable: "bidded_ads",
            rows: preUserBids,
            deletedBy: `admin:${adminEmail}`,
            reason: adminStatement,
          });
          if (!archivedBatchId) {
            biddedArchiveFailed = true;
            console.error("❌ block_advertiser bidded_ads archival returned null:", targetEmail);
          }
        }
      } catch (archErr) {
        biddedArchiveFailed = true;
        console.error("❌ block_advertiser bidded_ads archival exception:", archErr);
      }

      const updateData = {
        completed_at: now,
        is_paused: true,
        admin_statement: adminStatement,
      };
      const highlightPauseData = {
        is_paused: true,
        admin_statement: adminStatement,
      };

      const skipBidDelete = biddedLookupFailed || biddedArchiveFailed;
      const blockResults = await Promise.all([
        supabaseAdmin.from("addsactive").update(updateData).eq("user_email", targetEmail),
        supabaseAdmin.from("adds").update(updateData).eq("user_email", targetEmail),
        supabaseAdmin.from("newsactive").update(highlightPauseData).eq("user_email", targetEmail),
        supabaseAdmin.from("news").update(highlightPauseData).eq("user_email", targetEmail),
        skipBidDelete
          ? Promise.resolve({ error: { message: "bidded_ads archival failed; delete aborted" } })
          : supabaseAdmin.from("bidded_ads").delete().eq("user_email", targetEmail),
        supabaseAdmin.from("bidded_highlights").delete().eq("user_email", targetEmail),
      ]);

      const blockLabels = [
        "addsactive",
        "adds",
        "newsactive",
        "news",
        "bidded_ads",
        "bidded_highlights",
      ];
      const failedBlockOps: string[] = [];
      blockResults.forEach((res, idx) => {
        if (res?.error) {
          failedBlockOps.push(blockLabels[idx]);
          console.error(`❌ block_advertiser failed on ${blockLabels[idx]}:`, res.error);
        }
      });

      // Best-effort close active user_sessions rows so devices immediately reflect revocation
      try {
        const sessUpd = supabaseAdmin
          .from("user_sessions")
          .update({ revoked_at: now, end_reason: "revoked" })
          .eq("user_email", targetEmail);
        const sessRes = await (typeof (sessUpd as any)?.is === "function"
          ? (sessUpd as any).is("revoked_at", null)
          : sessUpd);
        if (sessRes?.error) {
          const code = String(sessRes.error.code || "");
          if (code !== "42P01" && code !== "PGRST205") {
            console.warn("⚠️ Failed to revoke user_sessions rows:", sessRes.error.message || sessRes.error);
          }
        }
      } catch {
        // Safe before device-sessions migration deploys
      }

      let reportUpdateFailed = false;
      if (reportId && failedBlockOps.length === 0) {
        const { error: repErr } = await supabaseAdmin
          .from("ad_reports")
          .update({ status: "action_taken" })
          .eq("id", reportId)
          .eq("advertiser_email", targetEmail);
        if (repErr) {
          reportUpdateFailed = true;
          console.error("❌ Error updating ad_report status:", repErr);
        }
      }

      // Always invalidate caches, set Redis ban/revocation flags, and record audit trail
      // after perm_ban_user_atomic has already committed in Postgres — even if secondary
      // campaign/report updates fail and trigger a 500 response for retry.
      evictAdFromL1FeedCaches();
      await Promise.allSettled([
        invalidateCachedProfile(targetEmail),
        invalidateAdminRbacCache(targetEmail).catch(() => {}),
        invalidateAllHighlights().catch(() => {}),
        (async () => {
          try {
            const fn = authHelper.invalidateAuthStatusCache;
            if (typeof fn === "function") await fn(targetEmail);
          } catch {}
        })(),
      ]);

      try {
        const { evictAdFromRedisCategoryPools } = await import("@/lib/feed/categoryPoolKeys");
        if (userAds && userAds.length > 0) {
          const REDIS_CHUNK = 100;
          for (let i = 0; i < userAds.length; i += REDIS_CHUNK) {
            const chunk = userAds.slice(i, i + REDIS_CHUNK);
            await Promise.allSettled(
              chunk.flatMap((a: any) => [
                Promise.resolve().then(() => redisConnection.del(`ad:detail:${a.id}`)),
                Promise.resolve().then(() => redisConnection.del(`ad:budget_rem:${a.id}`)),
                Promise.resolve().then(() => redisConnection.del(`ad:public:status:${a.id}`)),
                evictAdFromRedisCategoryPools(redisConnection, String(a.id), {
                  adType: a.ad_type,
                  isAdminPost: Boolean(a.is_admin_post),
                  country: a.country,
                }),
              ])
            );
          }
        }
        if (userHighlightIds.length > 0) {
          const REDIS_CHUNK = 100;
          for (let i = 0; i < userHighlightIds.length; i += REDIS_CHUNK) {
            const chunk = userHighlightIds.slice(i, i + REDIS_CHUNK);
            await Promise.allSettled(
              chunk.map((hlId) =>
                Promise.resolve().then(() => redisConnection.del(`hl:meta:${hlId}`))
              )
            );
          }
        }
        await Promise.allSettled([
          redisConnection.set(`perm_banned:${targetEmail}`, "1", "EX", 315360000),
          redisConnection.set(`deactivated:${targetEmail}`, "1", "EX", 315360000),
          redisConnection.set(`revoked_before:${targetEmail}`, String(Date.now()), "EX", 315360000),
          redisConnection.del("attention:market_rates"),
          redisConnection.del("admin:overview:stats"),
          redisConnection.del("admin:overview:stats:v2"),
          redisConnection.incr("admin:campaigns:version"),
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
        newState: {
          user_id: String(targetUser.id),
          already_perm_banned: Boolean(permBanResult.already_perm_banned),
          forfeited: Boolean(permBanResult.forfeited),
          forfeited_amount: Number(permBanResult.forfeited_amount || 0),
          forfeiture_id: permBanResult.forfeiture_id || null,
          reference: permBanResult.reference || null,
          ...(failedBlockOps.length > 0 ? { failed_campaign_ops: failedBlockOps } : {}),
          ...(reportUpdateFailed ? { report_update_failed: true } : {}),
        },
        req,
      });

      if (failedBlockOps.length > 0) {
        return NextResponse.json(
          { error: "Failed to complete advertiser campaign deactivation" },
          { status: 500 }
        );
      }
      if (reportUpdateFailed) {
        return NextResponse.json(
          { error: "Failed to update report status" },
          { status: 500 }
        );
      }

      return NextResponse.json({
        success: true,
        message: `Advertiser ${targetEmail} banned and all active campaigns deactivated.`,
        alreadyPermBanned: Boolean(permBanResult.already_perm_banned),
        forfeited: Boolean(permBanResult.forfeited),
        forfeitedAmount: Number(permBanResult.forfeited_amount || 0),
        forfeitureId: permBanResult.forfeiture_id || null,
        reference: permBanResult.reference || null,
      });
    }

    if (action === "dismiss_report") {
      if (!reportId) return NextResponse.json({ error: "Missing reportId" }, { status: 400 });

      const { error: dismissErr } = await supabaseAdmin
        .from("ad_reports")
        .update({ status: "dismissed" })
        .eq("id", reportId);
      if (dismissErr) {
        console.error("❌ Error dismissing ad_report:", dismissErr);
        return NextResponse.json({ error: "Failed to dismiss report" }, { status: 500 });
      }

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

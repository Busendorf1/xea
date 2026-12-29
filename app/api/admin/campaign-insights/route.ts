import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { buildInsightArchivalRecord, hydrateInsightRowWithRawFallback } from "@/lib/ads/campaignReport";
import { buildCampaignInsightsRollup } from "@/lib/ads/campaignInsightsRollup";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import { requireAdminAccess } from "@/lib/security/adminRbac";

export const dynamic = "force-dynamic";

type InsightBucket = "successful" | "unsuccessful" | "archived";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSIGHT_ROLLUP_MAX_ROWS = 500;

const LEGACY_INSIGHT_LIST_COLS =
  "id, source_ad_id, user_email, ad_type, ad_content, ad_media_url, ad_media_type, outcome_bucket, archive_reason, success_percentage, performance_rating, report_summary, country, impressions, impression_count, total_cost, product_cta_type, product_cta_link, ad_action_buttons, action_website, action_whatsapp, action_phone, action_email, action_ios, action_android, action_watch_now, action_read_more, clicks_website, clicks_whatsapp, clicks_phone, clicks_email, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more, clicks_product_cta, clicks_poll, poll_question, poll_options, poll_total_votes, archived_at, created_at";

const EXTENDED_INSIGHT_LIST_COLS = `${LEGACY_INSIGHT_LIST_COLS}, boosted_amount, clicks_share, bookmark_count, pin_count, pitch_request_count, fraud_intercepted_count, inquiry_bought_count, inquiry_talking_count, inquiry_not_yet_count`;

const LEGACY_ROLLUP_COLS =
  "ad_type, country, impressions, impression_count, success_percentage, performance_rating, product_cta_type, product_cta_link, ad_action_buttons, action_website, action_whatsapp, action_phone, action_email, action_ios, action_android, action_watch_now, action_read_more, clicks_website, clicks_whatsapp, clicks_phone, clicks_email, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more, clicks_product_cta, clicks_poll, poll_question, poll_options, poll_total_votes";

const EXTENDED_ROLLUP_COLS = `${LEGACY_ROLLUP_COLS}, clicks_share, bookmark_count, pin_count, pitch_request_count, fraud_intercepted_count, inquiry_bought_count, inquiry_talking_count, inquiry_not_yet_count`;

function isMissingColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as any)?.code || "");
  const msg = String((err as any)?.message || "").toLowerCase();
  return (
    code === "42703" ||
    code === "PGRST204" ||
    (msg.includes("column") && msg.includes("does not exist")) ||
    msg.includes("could not find the")
  );
}

function sanitizeExactSearch(raw: string): string {
  return raw.replace(/[,()*%\\"':\r\n]/g, " ").replace(/\s+/g, " ").trim();
}

function formatPostgrestOrValue(val: string): string {
  return /\s/.test(val) ? `"${val}"` : val;
}

function resolveBucketTable(bucket: string): { bucket: InsightBucket; table: string } {
  const b = String(bucket || "").trim().toLowerCase();
  if (b === "unsuccessful") return { bucket: "unsuccessful", table: "unsuccessful_ads" };
  if (b === "archived") return { bucket: "archived", table: "archived_ads" };
  return { bucket: "successful", table: "successful_ads" };
}

export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

    const { searchParams } = new URL(req.url);
    const { table } = resolveBucketTable(searchParams.get("bucket") || "successful");
    const page = Math.max(0, parseInt(searchParams.get("page") || "0", 10) || 0);
    const limit = Math.min(50, Math.max(1, parseInt(searchParams.get("limit") || "12", 10) || 12));
    const searchRaw = sanitizeExactSearch(String(searchParams.get("search") || "").trim());
    const searchLower = searchRaw.toLowerCase();

    const from = page * limit;
    const to = from + limit - 1;

    const applySearch = (q: any) => {
      if (!searchRaw) return q;
      if (UUID_RE.test(searchRaw)) {
        return q.or(`id.eq.${searchRaw},source_ad_id.eq.${searchRaw}`);
      }
      if (searchLower.includes("@") && !searchLower.includes(" ")) {
        return q.eq("user_email", searchLower);
      }
      const pgVal = formatPostgrestOrValue(searchRaw);
      return q.or(`ad_type.eq.${pgVal},country.eq.${pgVal},performance_rating.eq.${pgVal}`);
    };

    const runList = (cols: string) =>
      applySearch(supabaseReadOnly.from(table).select(cols, { count: "estimated" }))
        .order("archived_at", { ascending: false })
        .range(from, to);

    const runRollup = (cols: string) =>
      applySearch(supabaseReadOnly.from(table).select(cols))
        .order("archived_at", { ascending: false })
        .range(0, INSIGHT_ROLLUP_MAX_ROWS - 1);

    const [initialRowsRes, initialRollupRes, sucCountRes, unsucCountRes, archCountRes] = await Promise.all([
      runList(EXTENDED_INSIGHT_LIST_COLS),
      runRollup(EXTENDED_ROLLUP_COLS),
      supabaseReadOnly.from("successful_ads").select("id", { count: "estimated", head: true }),
      supabaseReadOnly.from("unsuccessful_ads").select("id", { count: "estimated", head: true }),
      supabaseReadOnly.from("archived_ads").select("id", { count: "estimated", head: true }),
    ]);
    let rowsRes = initialRowsRes;
    let rollupRes = initialRollupRes;

    if (rowsRes.error && isMissingColumnError(rowsRes.error)) {
      rowsRes = await runList(LEGACY_INSIGHT_LIST_COLS);
    }
    if (rollupRes.error && isMissingColumnError(rollupRes.error)) {
      rollupRes = await runRollup(LEGACY_ROLLUP_COLS);
    }

    if (rowsRes.error) {
      console.error("Error fetching campaign insights:", rowsRes.error);
      return NextResponse.json({ error: "Failed to load campaign insights" }, { status: 500 });
    }

    if (sucCountRes.error || unsucCountRes.error || archCountRes.error) {
      console.error(
        "Error counting campaign insight buckets:",
        sucCountRes.error,
        unsucCountRes.error,
        archCountRes.error
      );
    }

    const rows = (Array.isArray(rowsRes.data) ? rowsRes.data : []).map((row: any) =>
      hydrateInsightRowWithRawFallback(row)
    );
    const rollupRows =
      !rollupRes.error && Array.isArray(rollupRes.data) ? rollupRes.data : rows;
    const summaryRollup = buildCampaignInsightsRollup(rollupRows);
    const totalCount = rowsRes.count ?? rows.length;
    const hasCountError = Boolean(
      sucCountRes.error || unsucCountRes.error || archCountRes.error
    );

    return NextResponse.json(
      {
        data: rows,
        count: totalCount,
        summaryRollup,
        counts: {
          successful: sucCountRes.error ? 0 : (sucCountRes.count ?? 0),
          unsuccessful: unsucCountRes.error ? 0 : (unsucCountRes.count ?? 0),
          archived: archCountRes.error ? 0 : (archCountRes.count ?? 0),
        },
        ...(hasCountError ? { countsError: true } : {}),
      },
      { headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  } catch (err: any) {
    console.error("Error in GET /api/admin/campaign-insights:", err);
    return NextResponse.json({ error: "Failed to load campaign insights" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "campaigns:manage");
    if (gate.response) return gate.response;
    const isAdmin = gate.admin;
    const adminEmail = String((isAdmin as any)?.email || "").toLowerCase().trim();

    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Malformed JSON request body" }, { status: 400 });
    }
    const action = String(body?.action || "").trim().toLowerCase();
    const { bucket, table } = resolveBucketTable(body?.bucket || "successful");
    const id = String(body?.id || "").trim();

    if (!id || (action !== "archive" && action !== "delete")) {
      return NextResponse.json({ error: "Invalid insight action or id" }, { status: 400 });
    }
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: "Invalid campaign insight id format" }, { status: 400 });
    }
    if (action === "archive" && bucket === "archived") {
      return NextResponse.json({ error: "Campaign insight is already archived" }, { status: 400 });
    }

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from(table)
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (fetchErr) {
      console.error("Error fetching campaign insight record:", fetchErr);
      return NextResponse.json({ error: "Failed to load campaign insight record" }, { status: 500 });
    }
    if (!existing) {
      return NextResponse.json({ error: "Campaign insight record not found" }, { status: 404 });
    }

    if (action === "archive") {
      const archiveRow = buildInsightArchivalRecord(
        {
          ...existing,
          id: existing.source_ad_id || existing.id,
        },
        "admin_archived"
      );
      (archiveRow as any).outcome_bucket = bucket;
      (archiveRow as any).archive_reason = "admin_archived";

      const { error: archErr } = await supabaseAdmin
        .from("archived_ads")
        .upsert([archiveRow], { onConflict: "source_ad_id" });
      if (archErr) {
        console.error("Error archiving campaign insight:", archErr);
        return NextResponse.json({ error: "Failed to archive campaign insight" }, { status: 500 });
      }

      const { error: delErr } = await supabaseAdmin.from(table).delete().eq("id", id);
      if (delErr) {
        console.error("Error removing archived campaign insight from source table:", delErr);
        return NextResponse.json({ error: "Failed to remove campaign insight after archiving" }, { status: 500 });
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "archive_campaign_insight",
        targetId: id,
        targetType: "campaign_insight",
        reason: `Archived campaign insight from ${table}`,
        previousState: { bucket, table, source_ad_id: existing.source_ad_id || null },
        newState: { bucket: "archived", table: "archived_ads" },
        req,
      });

      return NextResponse.json({ success: true, action: "archived", id });
    }

    // Archive insight record + media coordinates for 30-day rollback before permanent delete
    const { archiveRowsToRecoveryTrash } = await import("@/lib/services/recoveryService");
    const mediaUrls = [existing.ad_media_url, (existing.raw_payload as any)?.ad_media].filter(Boolean);
    const archivedBatchId = await archiveRowsToRecoveryTrash({
      actionType: "admin_delete_insight",
      sourceTable: table,
      rows: [existing],
      deletedBy: `admin:${adminEmail || "admin"}`,
      reason: "Permanent delete of campaign insight by admin",
    });
    if (!archivedBatchId) {
      console.error("❌ Refusing to delete campaign insight because recovery_trash archival failed:", id);
      return NextResponse.json(
        { error: "Failed to archive campaign insight for recovery. Delete aborted." },
        { status: 500 }
      );
    }

    // Permanent delete from insight/archive table (+ clean orphaned storage media)
    const { error: delErr } = await supabaseAdmin.from(table).delete().eq("id", id);
    if (delErr) {
      console.error("Error deleting campaign insight:", delErr);
      return NextResponse.json({ error: "Failed to delete campaign insight" }, { status: 500 });
    }

    if (mediaUrls.length > 0) {
      const { purgeStorageMedia } = await import("@/lib/utils/storageCleaner");
      purgeStorageMedia(mediaUrls, "ad-media").catch(() => {});
    }

    await recordAdminAuditTrail({
      adminEmail,
      action: "delete_campaign_insight",
      targetId: id,
      targetType: "campaign_insight",
      reason: `Permanently deleted campaign insight from ${table}`,
      previousState: { bucket, table, source_ad_id: existing.source_ad_id || null },
      newState: { deleted: true },
      req,
    });

    return NextResponse.json({ success: true, action: "deleted", id });
  } catch (err: any) {
    console.error("Error in POST /api/admin/campaign-insights:", err);
    return NextResponse.json({ error: "Insight action failed" }, { status: 500 });
  }
}

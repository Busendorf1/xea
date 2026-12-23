import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { buildInsightArchivalRecord, hydrateInsightRowWithRawFallback } from "@/lib/ads/campaignReport";

export const dynamic = "force-dynamic";

type InsightBucket = "successful" | "unsuccessful" | "archived";

function resolveBucketTable(bucket: string): { bucket: InsightBucket; table: string } {
  const b = String(bucket || "").trim().toLowerCase();
  if (b === "unsuccessful") return { bucket: "unsuccessful", table: "unsuccessful_ads" };
  if (b === "archived") return { bucket: "archived", table: "archived_ads" };
  return { bucket: "successful", table: "successful_ads" };
}

import { requireAdminAccess } from "@/lib/security/adminRbac";

export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

    const { searchParams } = new URL(req.url);
    const { table } = resolveBucketTable(searchParams.get("bucket") || "successful");
    const page = Math.max(0, parseInt(searchParams.get("page") || "0", 10) || 0);
    const limit = Math.min(50, Math.max(1, parseInt(searchParams.get("limit") || "12", 10) || 12));
    const searchLower = String(searchParams.get("search") || "").trim().toLowerCase();

    const from = page * limit;
    const to = from + limit - 1;

const INSIGHT_LIST_COLS =
  "id, source_ad_id, user_email, ad_type, ad_content, ad_media_url, ad_media_type, outcome_bucket, archive_reason, performance_rating, report_summary, country, impressions, impression_count, total_cost, boosted_amount, total_clicks, archived_at, created_at";

    const [rowsRes, sucCountRes, unsucCountRes, archCountRes] = await Promise.all([
      searchLower
        ? supabaseReadOnly
            .from(table)
            .select(INSIGHT_LIST_COLS)
            .order("archived_at", { ascending: false })
            .limit(200)
        : supabaseReadOnly
            .from(table)
            .select(INSIGHT_LIST_COLS, { count: "estimated" })
            .order("archived_at", { ascending: false })
            .range(from, to),
      supabaseReadOnly.from("successful_ads").select("id", { count: "estimated", head: true }),
      supabaseReadOnly.from("unsuccessful_ads").select("id", { count: "estimated", head: true }),
      supabaseReadOnly.from("archived_ads").select("id", { count: "estimated", head: true }),
    ]);

    if (rowsRes.error) {
      return NextResponse.json({ error: rowsRes.error.message }, { status: 500 });
    }

    let rows = (Array.isArray(rowsRes.data) ? rowsRes.data : []).map((row: any) =>
      hydrateInsightRowWithRawFallback(row)
    );
    let totalCount = rowsRes.count ?? rows.length;

    if (searchLower) {
      rows = rows.filter((row: any) => {
        const hay = [
          row.user_email,
          row.ad_type,
          row.ad_content,
          row.performance_rating,
          row.report_summary,
          row.country,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(searchLower);
      });
      totalCount = rows.length;
      rows = rows.slice(from, from + limit);
    }

    return NextResponse.json(
      {
        data: rows,
        count: totalCount,
        counts: {
          successful: sucCountRes.count ?? 0,
          unsuccessful: unsucCountRes.count ?? 0,
          archived: archCountRes.count ?? 0,
        },
      },
      { headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  } catch (err: any) {
    console.error("Error in GET /api/admin/campaign-insights:", err);
    return NextResponse.json({ error: err?.message || "Failed to load insights" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "campaigns:manage");
    if (gate.response) return gate.response;
    const isAdmin = gate.admin;

    const body = await req.json();
    const action = String(body?.action || "").trim().toLowerCase();
    const { bucket, table } = resolveBucketTable(body?.bucket || "successful");
    const id = String(body?.id || "").trim();

    if (!id || (action !== "archive" && action !== "delete")) {
      return NextResponse.json({ error: "Invalid insight action or id" }, { status: 400 });
    }
    if (action === "archive" && bucket === "archived") {
      return NextResponse.json({ error: "Campaign insight is already archived" }, { status: 400 });
    }

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from(table)
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (fetchErr || !existing) {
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
        return NextResponse.json({ error: archErr.message }, { status: 500 });
      }

      const { error: delErr } = await supabaseAdmin.from(table).delete().eq("id", id);
      if (delErr) {
        return NextResponse.json({ error: delErr.message }, { status: 500 });
      }

      return NextResponse.json({ success: true, action: "archived", id });
    }

    // Archive insight record + media coordinates for 30-day rollback before permanent delete
    const { archiveRowsToRecoveryTrash } = await import("@/lib/services/recoveryService");
    const mediaUrls = [existing.ad_media_url, (existing.raw_payload as any)?.ad_media].filter(Boolean);
    await archiveRowsToRecoveryTrash({
      actionType: "admin_delete_insight",
      sourceTable: table,
      rows: [existing],
      deletedBy: `admin:${String((isAdmin as any)?.email || "admin").toLowerCase()}`,
      reason: "Permanent delete of campaign insight by admin",
    });

    // Permanent delete from insight/archive table (+ clean orphaned storage media)
    const { error: delErr } = await supabaseAdmin.from(table).delete().eq("id", id);
    if (delErr) {
      return NextResponse.json({ error: delErr.message }, { status: 500 });
    }

    if (mediaUrls.length > 0) {
      const { purgeStorageMedia } = await import("@/lib/utils/storageCleaner");
      purgeStorageMedia(mediaUrls, "ad-media").catch(() => {});
    }

    return NextResponse.json({ success: true, action: "deleted", id });
  } catch (err: any) {
    console.error("Error in POST /api/admin/campaign-insights:", err);
    return NextResponse.json({ error: err?.message || "Insight action failed" }, { status: 500 });
  }
}

import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getCachedUserCampaignAnalytics, setCachedUserCampaignAnalytics } from "@/lib/utils/cache";
import { getPendingFraudInterceptedDeltas } from "@/lib/security/fraudTelemetry";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import { aggregateModerationReportsByAd } from "@/lib/ads/moderationConstants";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, max-age=0",
};

export async function GET(req: NextRequest) {
  const reportsMap: Record<string, number> = {};
  const escalatedReportsMap: Record<string, boolean> = {};
  const dismissalsMap: Record<string, number> = {};
  const fraudInterceptedMap: Record<string, number> = {};
  let advertiserBlockCount = 0;

  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const url = new URL(req.url);
    const forceRefresh = url.searchParams.get("refresh") === "true";

    // 1. Check Redis Cache unless force-refreshed, overlaying live pending fraud deltas
    if (!forceRefresh) {
      const cachedAnalytics: any = await getCachedUserCampaignAnalytics(emailLower);
      if (cachedAnalytics) {
        const cachedIds = Object.keys(cachedAnalytics.fraudInterceptedMap || {});
        if (cachedIds.length > 0) {
          const pendingFraud = await getPendingFraudInterceptedDeltas(cachedIds).catch(
            () => ({} as Record<string, number>)
          );
          const mergedFraud: Record<string, number> = { ...cachedAnalytics.fraudInterceptedMap };
          for (const [id, delta] of Object.entries(pendingFraud)) {
            if (delta > 0) mergedFraud[id] = (mergedFraud[id] || 0) + delta;
          }
          return NextResponse.json(
            { ...cachedAnalytics, fraudInterceptedMap: mergedFraud },
            { headers: { ...NO_STORE_HEADERS, "X-Cache": "HIT" } }
          );
        }
        return NextResponse.json(cachedAnalytics, {
          headers: { ...NO_STORE_HEADERS, "X-Cache": "HIT" },
        });
      }
    }

    const seventyTwoHoursAgo = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();

    // 2. Fetch all user ad IDs across review queue, active, and recently completed campaigns in parallel
    const userId = await resolveUserIdByEmail(emailLower);
    const activeAdsQuery = supabaseAdmin
      .from("addsactive")
      .select("id, fraud_intercepted_count");
    const [pendingAdsRes, activeAdsRes, completedAdsRes] = await Promise.all([
      supabaseAdmin
        .from("adds")
        .select("id, fraud_intercepted_count")
        .eq("user_email", emailLower)
        .order("created_at", { ascending: false })
        .limit(100),
      (userId ? activeAdsQuery.eq("user_id", userId) : activeAdsQuery.eq("user_email", emailLower))
        .order("created_at", { ascending: false })
        .limit(100),
      supabaseAdmin
        .from("completed_ads")
        .select("id, fraud_intercepted_count")
        .eq("user_email", emailLower)
        .gte("completed_at", seventyTwoHoursAgo)
        .order("completed_at", { ascending: false })
        .limit(100),
    ]);

    const adIdSet = new Set<string>();
    for (const row of [
      ...(activeAdsRes.data || []),
      ...(completedAdsRes.data || []),
      ...(pendingAdsRes.data || []),
    ]) {
      if (!row?.id) continue;
      const id = String(row.id);
      adIdSet.add(id);
      fraudInterceptedMap[id] = Math.max(
        fraudInterceptedMap[id] || 0,
        Math.max(0, Number((row as any).fraud_intercepted_count || 0))
      );
    }
    const adIds = Array.from(adIdSet);

    // 3. Query grouped moderation counts (RPC-first for 500M+ scale), advertiser blocks, and pending fraud deltas
    const [modRpcRes, advBlockRes, pendingFraudDeltas] = await Promise.all([
      adIds.length > 0 && typeof supabaseAdmin.rpc === "function"
        ? Promise.resolve(
            supabaseAdmin.rpc("get_campaign_moderation_counts", {
              p_ad_ids: adIds.slice(0, 500),
            })
          ).catch(() => ({ data: null, error: { message: "rpc_failed" } }))
        : Promise.resolve({ data: null, error: null }),
      supabaseAdmin
        .from("blocked_advertisers")
        .select("id", { count: "exact", head: true })
        .eq("advertiser_email", emailLower),
      adIds.length > 0
        ? getPendingFraudInterceptedDeltas(adIds).catch(() => ({} as Record<string, number>))
        : Promise.resolve({} as Record<string, number>),
    ]);

    if (adIds.length > 0 && !modRpcRes?.error && modRpcRes?.data && typeof modRpcRes.data === "object") {
      const rawReports = (modRpcRes.data as any).reportsMap || {};
      const rawDismissals = (modRpcRes.data as any).dismissalsMap || {};
      const rawEscalated = (modRpcRes.data as any).escalatedReportsMap || {};
      for (const [k, v] of Object.entries(rawReports)) {
        const cnt = Math.max(0, Number(v || 0));
        if (k && cnt > 0) reportsMap[k] = cnt;
      }
      for (const [k, v] of Object.entries(rawDismissals)) {
        const cnt = Math.max(0, Number(v || 0));
        if (k && cnt > 0) dismissalsMap[k] = cnt;
      }
      for (const [k, v] of Object.entries(rawEscalated)) {
        if (k && v) escalatedReportsMap[k] = true;
      }
    } else if (adIds.length > 0) {
      const fetchAllModerationRows = async (
        table: "ad_reports" | "blocked_ads",
        selectCols: string
      ): Promise<{ rows: any[]; truncated: boolean }> => {
        const pageSize = 1000;
        const maxPages = 50;
        const rows: any[] = [];
        let truncated = false;
        for (let page = 0; page < maxPages; page++) {
          const from = page * pageSize;
          const to = from + pageSize - 1;
          const q: any = supabaseAdmin.from(table).select(selectCols).in("ad_id", adIds);
          const res =
            typeof q.range === "function"
              ? await q.range(from, to)
              : await q.limit(5000);
          if (res?.error) break;
          const batch = Array.isArray(res?.data) ? res.data : [];
          rows.push(...batch);
          if (typeof q.range !== "function") {
            if (batch.length >= 5000) truncated = true;
            break;
          }
          if (batch.length < pageSize) break;
          if (page === maxPages - 1) truncated = true;
        }
        return { rows, truncated };
      };
      const [reportsRes, blockedAdsRes] = await Promise.all([
        fetchAllModerationRows("ad_reports", "id, ad_id, status, reporter_email"),
        fetchAllModerationRows("blocked_ads", "ad_id"),
      ]);
      if (reportsRes.truncated || blockedAdsRes.truncated) {
        console.warn("[campaigns/analytics] Moderation fallback count hit pagination ceiling", {
          emailLower,
          reportsTruncated: reportsRes.truncated,
          blockedTruncated: blockedAdsRes.truncated,
        });
      }
      if (reportsRes.rows.length > 0) {
        const aggregated = aggregateModerationReportsByAd(reportsRes.rows);
        Object.assign(reportsMap, aggregated.reportsMap);
        Object.assign(escalatedReportsMap, aggregated.escalatedReportsMap);
      }
      if (blockedAdsRes.rows.length > 0) {
        blockedAdsRes.rows.forEach((b: { ad_id?: string }) => {
          if (b.ad_id) dismissalsMap[b.ad_id] = (dismissalsMap[b.ad_id] || 0) + 1;
        });
      }
    }

    if (advBlockRes.count !== null && advBlockRes.count !== undefined) {
      advertiserBlockCount = advBlockRes.count;
    }

    const basePayload = {
      success: true,
      reportsMap,
      escalatedReportsMap,
      dismissalsMap,
      advertiserBlockCount,
      fraudInterceptedMap: { ...fraudInterceptedMap },
    };

    // Overlay live pending fraud deltas for response (cache stores DB-only base)
    for (const [id, delta] of Object.entries(pendingFraudDeltas)) {
      if (delta > 0) {
        fraudInterceptedMap[id] = (fraudInterceptedMap[id] || 0) + delta;
      }
    }

    // 4. Save DB base snapshot to Redis Cache in background (60s TTL)
    setCachedUserCampaignAnalytics(emailLower, basePayload).catch(() => {});

    return NextResponse.json(
      {
        ...basePayload,
        fraudInterceptedMap,
      },
      {
        headers: {
          ...NO_STORE_HEADERS,
          "X-Cache": "MISS",
        },
      }
    );
  } catch (err: any) {
    console.error("❌ Exception in GET /api/campaigns/analytics:", err?.message || err);
    return NextResponse.json(
      {
        success: true,
        reportsMap,
        escalatedReportsMap,
        dismissalsMap,
        advertiserBlockCount,
        fraudInterceptedMap,
        warning: err?.message || "Analytics temporarily unavailable",
      },
      { headers: NO_STORE_HEADERS }
    );
  }
}

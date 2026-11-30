import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getCachedUserCampaignAnalytics, setCachedUserCampaignAnalytics } from "@/lib/utils/cache";
import { getPendingFraudInterceptedDeltas } from "@/lib/security/fraudTelemetry";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, max-age=0",
};

export async function GET(req: NextRequest) {
  const reportsMap: Record<string, number> = {};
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
    const [pendingAdsRes, activeAdsRes, completedAdsRes] = await Promise.all([
      supabaseAdmin.from("adds").select("id, fraud_intercepted_count").eq("user_email", emailLower),
      supabaseAdmin.from("addsactive").select("id, fraud_intercepted_count").eq("user_email", emailLower),
      supabaseAdmin
        .from("completed_ads")
        .select("id, fraud_intercepted_count")
        .eq("user_email", emailLower)
        .gte("completed_at", seventyTwoHoursAgo)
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

    // 3. Query reports, dismissals, advertiser blocks, and pending fraud deltas in parallel
    const [reportsRes, blockedAdsRes, advBlockRes, pendingFraudDeltas] = await Promise.all([
      adIds.length > 0
        ? supabaseAdmin.from("ad_reports").select("ad_id").in("ad_id", adIds).limit(5000)
        : Promise.resolve({ data: null, error: null }),
      adIds.length > 0
        ? supabaseAdmin.from("blocked_ads").select("ad_id").in("ad_id", adIds).limit(5000)
        : Promise.resolve({ data: null, error: null }),
      supabaseAdmin
        .from("blocked_advertisers")
        .select("id", { count: "exact", head: true })
        .eq("advertiser_email", emailLower),
      adIds.length > 0
        ? getPendingFraudInterceptedDeltas(adIds).catch(() => ({} as Record<string, number>))
        : Promise.resolve({} as Record<string, number>),
    ]);

    if (reportsRes.data) {
      reportsRes.data.forEach((r: { ad_id?: string }) => {
        if (r.ad_id) {
          reportsMap[r.ad_id] = (reportsMap[r.ad_id] || 0) + 1;
        }
      });
    }

    if (blockedAdsRes.data) {
      blockedAdsRes.data.forEach((b: { ad_id?: string }) => {
        if (b.ad_id) {
          dismissalsMap[b.ad_id] = (dismissalsMap[b.ad_id] || 0) + 1;
        }
      });
    }

    if (advBlockRes.count !== null && advBlockRes.count !== undefined) {
      advertiserBlockCount = advBlockRes.count;
    }

    const basePayload = {
      success: true,
      reportsMap,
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
        dismissalsMap,
        advertiserBlockCount,
        fraudInterceptedMap,
        warning: err?.message || "Analytics temporarily unavailable",
      },
      { headers: NO_STORE_HEADERS }
    );
  }
}

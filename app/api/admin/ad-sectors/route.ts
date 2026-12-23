import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { requireAdminAccess } from "@/lib/security/adminRbac";
import {
  computeActiveAdSectorFallback,
  hydrateAdSectorAccountProfiles,
  normalizeAdSectorFilter,
  type AdSectorsResponse,
} from "@/lib/admin/adminAdSectors";
import { fetchProfilesMapByEmails } from "@/app/api/admin/market-intelligence/snapshot";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};
const CACHE_TTL_SEC = 60;

export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

    const { searchParams } = new URL(req.url);
    const sector = normalizeAdSectorFilter(searchParams.get("sector"));
    const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "25", 10) || 25));
    const fresh = searchParams.get("fresh") === "true" || searchParams.get("fresh") === "1";

    const cacheKey = `admin:ad_sectors:v1:${sector}:${page}:${limit}`;
    if (!fresh && isRedisReady()) {
      try {
        const raw = await redisConnection.get(cacheKey);
        if (raw) {
          const parsed = JSON.parse(raw) as AdSectorsResponse;
          if (parsed?.success) {
            return NextResponse.json({ ...parsed, cached: true }, { headers: NO_STORE_HEADERS });
          }
        }
      } catch {
        // Cache miss proceeds cleanly
      }
    }

    const dbClient = fresh ? supabaseAdmin : supabaseReadOnly || supabaseAdmin;
    let payload: AdSectorsResponse | null = null;

    // 1. Primary path: service_role-only indexed SQL aggregation RPC
    try {
      if (typeof (dbClient as any)?.rpc === "function") {
        const { data, error } = await (dbClient as any).rpc(
          "get_active_bid_boost_sector_summary_atomic",
          {
            p_sector: sector,
            p_page: page,
            p_limit: limit,
          }
        );
        if (!error && data && typeof data === "object") {
          const rawAccounts = Array.isArray((data as any).accounts) ? (data as any).accounts : [];
          const emails = rawAccounts.map((a: any) => String(a.userEmail || "")).filter(Boolean);
          const profilesMap = await fetchProfilesMapByEmails(dbClient, emails);
          const accounts = hydrateAdSectorAccountProfiles(rawAccounts, profilesMap);
          const total = Math.max(0, Number((data as any).accountsTotal || 0));
          payload = {
            success: true,
            mode: "rpc",
            cached: false,
            migrationPending: false,
            generatedAt: new Date().toISOString(),
            sector,
            page,
            limit,
            hasMore: (page - 1) * limit + accounts.length < total,
            biddedAds: (data as any).biddedAds,
            boostedAds: (data as any).boostedAds,
            highlights: (data as any).highlights,
            combined: (data as any).combined,
            accountsTotal: total,
            accounts,
          };
        }
      }
    } catch {
      // Fall back to bounded indexed query below
    }

    // 2. Fallback path when RPC migration is not yet applied
    if (!payload) {
      const [activeAdsRes, activeHlRes] = await Promise.all([
        Promise.resolve(
          dbClient
            .from("addsactive")
            .select(
              "id, user_email, is_admin_post, completed_at, is_bidded, bid_price, boosted_amount, total_cost, cost_per_impression, impressions, impression_count"
            )
            .is("completed_at", null)
            .eq("is_admin_post", false)
            .or("is_bidded.eq.true,bid_price.gt.0,boosted_amount.gt.0")
            .limit(2000)
        ).catch(() => ({ data: [], error: null })),
        Promise.resolve(
          dbClient
            .from("newsactive")
            .select("id, user_email, is_admin_post, is_bidded, bid_price, boosted_amount, total_cost, campaign_days")
            .eq("is_admin_post", false)
            .or("is_bidded.eq.true,bid_price.gt.0,boosted_amount.gt.0")
            .limit(1000)
        ).catch(() => ({ data: [], error: null })),
      ]);

      const activeAdRows = Array.isArray((activeAdsRes as any)?.data)
        ? (activeAdsRes as any).data
        : [];
      const activeHlRows = Array.isArray((activeHlRes as any)?.data)
        ? (activeHlRes as any).data
        : [];

      const computed = computeActiveAdSectorFallback(
        activeAdRows,
        activeHlRows,
        sector,
        page,
        limit
      );
      const emails = computed.accounts.map((a) => a.userEmail).filter(Boolean);
      const profilesMap = await fetchProfilesMapByEmails(dbClient, emails);
      const accounts = hydrateAdSectorAccountProfiles(computed.accounts, profilesMap);

      payload = {
        success: true,
        mode: "fallback",
        cached: false,
        migrationPending: true,
        generatedAt: new Date().toISOString(),
        sector,
        page,
        limit,
        hasMore: (page - 1) * limit + accounts.length < computed.accountsTotal,
        ...computed,
        accounts,
      };
    }

    if (isRedisReady()) {
      redisConnection
        .set(cacheKey, JSON.stringify(payload), "EX", CACHE_TTL_SEC)
        .catch(() => {});
    }

    return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
  } catch (err) {
    console.error("Error in GET /api/admin/ad-sectors:", err);
    return NextResponse.json(
      { error: "Failed to load active bidded and boosted ad sectors" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

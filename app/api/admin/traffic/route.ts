import { NextRequest, NextResponse } from "next/server";
import { requireAdminAccess } from "@/lib/security/adminRbac";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import {
  flushTrafficRollupsToDB,
  getAdminTrafficAnalytics,
  invalidateAdminTrafficCaches,
} from "@/lib/analytics/trafficRollupService";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

/**
 * GET /api/admin/traffic?days=7|30|90&fresh=1
 * Redis-cached daily & geo traffic distribution + language request counts.
 */
export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

    const sp = req.nextUrl.searchParams;
    const rawDays = Number(sp.get("days") || 30);
    const days = rawDays === 7 ? 7 : rawDays === 90 ? 90 : 30;
    const fresh = sp.get("fresh") === "1";

    const payload = await getAdminTrafficAnalytics(days, { fresh });
    return NextResponse.json(payload, { status: 200, headers: NO_STORE_HEADERS });
  } catch (err) {
    console.error("GET /api/admin/traffic error:", err);
    return NextResponse.json(
      { error: "Unable to load traffic analytics." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * POST /api/admin/traffic — manual flush of Redis hot counters into Postgres rollups.
 */
export async function POST(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:write");
    if (gate.response) return gate.response;

    const sp = req.nextUrl.searchParams;
    const rawDays = Number(sp.get("days") || 30);
    const days = rawDays === 7 ? 7 : rawDays === 90 ? 90 : 30;

    const res = await flushTrafficRollupsToDB(7, { force: true });
    await invalidateAdminTrafficCaches();
    const payload = await getAdminTrafficAnalytics(days, { fresh: true });
    await recordAdminAuditTrail({
      adminEmail: gate.admin.email,
      action: "flush_traffic_rollups",
      targetId: "traffic_rollups",
      targetType: "system_rollup",
      reason: "Manual flush of Redis hot traffic counters to Postgres rollups",
      newState: {
        flushedDays: res.flushedDays,
        flushedGeoRows: res.flushedGeoRows,
        windowDays: days,
      },
      req,
    });
    return NextResponse.json(
      { ...payload, flushed: res },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("POST /api/admin/traffic error:", err);
    return NextResponse.json(
      { error: "Unable to flush traffic counters." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

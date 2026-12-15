import { NextRequest, NextResponse } from "next/server";
import { verifyAdminUser } from "@/lib/authHelper";
import {
  getOnlineUserCounts,
  getSecuritySignalsSnapshot,
  markUserOnline,
} from "@/lib/security/securitySignals";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

/**
 * GET /api/admin/security-signals
 * Live security telemetry for the admin overview: currently-online users, rolling counts of
 * suspicious events (1h / 24h) with thresholds + recommended actions, top offending IPs,
 * and the most recent security events.
 */
export async function GET(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json(
        { error: "Forbidden: Admin access required" },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    // Ensure the active admin session itself is reflected on the very first dashboard poll.
    markUserOnline(admin.email);

    const [online, security] = await Promise.all([
      getOnlineUserCounts(),
      getSecuritySignalsSnapshot(),
    ]);

    return NextResponse.json({ online, ...security }, { headers: NO_STORE_HEADERS });
  } catch (err) {
    console.error("❌ Error in GET /api/admin/security-signals:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

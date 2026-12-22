import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { getCachedProfile } from "@/lib/utils/cache";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { checkRateLimit } from "@/lib/edgeRateLimit";

export const dynamic = "force-dynamic";

/**
 * GET /api/user/live-balance
 *
 * Lightweight immediate JSON snapshot (retired infinite SSE stream + leaked ioredis
 * psubscribe connection that caused 10s Vercel timeouts and Redis connection exhaustion).
 */
export async function GET(req: NextRequest) {
  const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
  if (!email) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const emailLower = email.toLowerCase().trim();
  const rl = await checkRateLimit(req, {
    limit: 60,
    windowSeconds: 60,
    identifier: emailLower,
    identifierPrefix: "live_balance",
  });
  if (!rl.allowed && rl.response) {
    return rl.response;
  }
  const [cachedProfile, liveClicksRaw] = await Promise.all([
    getCachedProfile<any>(emailLower).catch(() => null),
    isRedisReady()
      ? redisConnection.get(`user:live_clicks:v2:${emailLower}`).catch(() => null)
      : Promise.resolve(null),
  ]);

  let profileSource: any = cachedProfile;
  if (!profileSource) {
    const { data: dbRow } = await supabaseReadOnly
      .from("users")
      .select("balance, monetized, has_cancelled_monetization, monetization_clicks")
      .eq("email", emailLower)
      .maybeSingle();
    if (dbRow) profileSource = dbRow;
  }

  const balance = Number(profileSource?.balance ?? 0);
  const clicks = Math.max(
    Number(profileSource?.monetization_clicks ?? 0),
    liveClicksRaw ? Number(liveClicksRaw) || 0 : 0
  );

  return NextResponse.json(
    {
      status: "polling",
      mode: "poll",
      balance,
      clicks,
      monetized: Boolean(
        !profileSource?.has_cancelled_monetization &&
          (profileSource?.monetized === true ||
            profileSource?.monetized === "true" ||
            profileSource?.monetized === "yes" ||
            clicks >= 500)
      ),
      timestamp: Date.now(),
    },
    {
      status: 200,
      headers: {
        "Cache-Control": "private, no-store, max-age=0",
      },
    }
  );
}

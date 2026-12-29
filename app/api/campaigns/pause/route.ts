import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";

const RELEASE_IDEM_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

function isAdminPauseStatement(stmt?: string | null): boolean {
  if (!stmt || typeof stmt !== "string") return false;
  const trimmed = stmt.trim();
  if (!trimmed) return false;
  const upper = trimmed.toUpperCase();
  if (
    upper.startsWith("APPROVED:") ||
    upper.startsWith("REJECTED:") ||
    upper.startsWith("STATUS:") ||
    trimmed === "pending_review"
  ) {
    return false;
  }
  return true;
}

export async function POST(req: NextRequest) {
  let idemLockKey = "";
  let idemLockToken = "";
  let idemLockAcquired = false;
  let pauseSucceeded = false;
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { adId, isPaused } = await req.json();
    if (!adId || typeof adId !== "string" || typeof isPaused !== "boolean") {
      return NextResponse.json({ error: "Invalid parameters" }, { status: 400 });
    }
    const cleanAdId = adId.trim();
    if (!cleanAdId || cleanAdId.length > 128 || /[\s:]/.test(cleanAdId)) {
      return NextResponse.json({ error: "Invalid campaign ID" }, { status: 400 });
    }

    const emailLower = email.toLowerCase().trim();
    const rawIdemKey = String(req.headers.get("x-idempotency-key") || "").trim();
    if (rawIdemKey.length >= 8 && isRedisReady()) {
      idemLockKey = `idempotency:campaign_pause:${emailLower}:${rawIdemKey}`;
      idemLockToken = crypto.randomUUID();
      const acquired = await redisConnection
        .set(idemLockKey, idemLockToken, "EX", 60, "NX")
        .catch(() => "OUTAGE");
      if (!acquired && isRedisReady()) {
        return NextResponse.json(
          { error: "Duplicate pause request detected." },
          { status: 409 }
        );
      }
      if (acquired === "OK") {
        idemLockAcquired = true;
      }
    }
    const isAdmin = isAdminEmail(emailLower);

    // Check active table first, then review queue table
    let { data: ad } = await supabaseAdmin
      .from("addsactive")
      .select("id, user_email, admin_statement, ad_type, is_admin_post, country, industry, cost_per_impression, bid_price, is_bidded")
      .eq("id", cleanAdId)
      .maybeSingle();

    if (!ad) {
      const { data: pendingAd } = await supabaseAdmin
        .from("adds")
        .select("id, user_email, admin_statement, ad_type, is_admin_post, country, industry, cost_per_impression, bid_price, is_bidded")
        .eq("id", cleanAdId)
        .maybeSingle();
      ad = pendingAd;
    }

    if (!ad) {
      return NextResponse.json({ error: "Campaign not found" }, { status: 404 });
    }

    if (!isAdmin && ad.user_email?.toLowerCase().trim() !== emailLower) {
      return NextResponse.json({ error: "Access denied. You do not own this campaign." }, { status: 403 });
    }

    // Block regular advertiser from resuming an ad paused by Admin with an actual admin pause statement
    if (!isPaused && !isAdmin && isAdminPauseStatement(ad.admin_statement)) {
      return NextResponse.json({ error: "Ad Paused, follow instruction provided" }, { status: 400 });
    }

    if (!isAdmin) {
      // Atomic Rate Limit Check: 5 pause/resume actions per 12 hours (43200 seconds) per advertiser
      const rl = await checkRateLimit(req, {
        limit: 5,
        windowSeconds: 43200,
        identifierPrefix: "pause_ad",
        identifier: emailLower,
      });
      if (!rl.allowed) {
        if (rl.response?.status === 403) {
          return rl.response;
        }
        return NextResponse.json(
          { error: "Limit reached, try again later." },
          { status: 429, headers: rl.response?.headers }
        );
      }
    }

    const activeUpdatePayload: Record<string, any> = { is_paused: isPaused };
    const addsUpdatePayload: Record<string, any> = { is_paused: isPaused };
    if (!isPaused && isAdmin) {
      activeUpdatePayload.admin_statement = null;
      if (isAdminPauseStatement(ad.admin_statement)) {
        addsUpdatePayload.admin_statement = null;
      }
    }

    // Update is_paused on adds and addsactive tables
    const [addsUpdate, activeUpdate] = await Promise.all([
      supabaseAdmin
        .from("adds")
        .update(addsUpdatePayload)
        .eq("id", cleanAdId),
      supabaseAdmin
        .from("addsactive")
        .update(activeUpdatePayload)
        .eq("id", cleanAdId),
    ]);

    if (addsUpdate.error && activeUpdate.error) {
      console.error("❌ Error updating is_paused:", addsUpdate.error || activeUpdate.error);
      return NextResponse.json({ error: addsUpdate.error?.message || activeUpdate.error?.message }, { status: 500 });
    }

    const { evictAdFromL1FeedCaches, invalidateCachedUserCampaigns } = await import("@/lib/utils/cache");
    const ownerEmail = ad.user_email?.toLowerCase().trim() || emailLower;
    if (typeof evictAdFromL1FeedCaches === "function") {
      evictAdFromL1FeedCaches(cleanAdId);
    }
    await invalidateCachedUserCampaigns(ownerEmail);
    if (isRedisReady()) {
      const [{ evictAdFromRedisCategoryPools }, { invalidateAdBudgetCache }, { deleteRedisKeysClusterSafe }] =
        await Promise.all([
          import("@/lib/feed/categoryPoolKeys"),
          import("@/lib/impressions/budgetReservation"),
          import("@/lib/redis/clusterKeys"),
        ]);
      await Promise.allSettled([
        deleteRedisKeysClusterSafe(redisConnection, [
          `ad:detail:${cleanAdId}`,
          `ad:public:status:${cleanAdId}`,
        ]),
        !isPaused ? invalidateAdBudgetCache(cleanAdId) : Promise.resolve(),
        isPaused
          ? evictAdFromRedisCategoryPools(redisConnection, cleanAdId, {
              adType: (ad as any).ad_type,
              isAdminPost: Boolean((ad as any).is_admin_post),
              country:
                typeof (ad as any).country === "string" || Array.isArray((ad as any).country)
                  ? (ad as any).country
                  : null,
            })
          : Boolean((ad as any).is_bidded) && !Boolean((ad as any).is_admin_post)
          ? import("@/lib/ads/biddedAdsSync").then(({ syncBiddedAdActivation }) =>
              syncBiddedAdActivation(
                supabaseAdmin,
                {
                  adId: cleanAdId,
                  userEmail: ownerEmail,
                  adType: (ad as any).ad_type,
                  industry: (ad as any).industry,
                  costPerImpression: (ad as any).cost_per_impression,
                  bidPrice: (ad as any).bid_price,
                  isBidded: Boolean((ad as any).is_bidded),
                  isAdminPost: Boolean((ad as any).is_admin_post),
                },
                { redis: redisConnection, isRedisReady }
              )
            )
          : Promise.resolve(),
        typeof (redisConnection as any).incr === "function"
          ? redisConnection.incr("admin:campaigns:version").catch(() => {})
          : Promise.resolve(),
      ]);
    } else if (!isPaused && Boolean((ad as any).is_bidded) && !Boolean((ad as any).is_admin_post)) {
      await import("@/lib/ads/biddedAdsSync")
        .then(({ syncBiddedAdActivation }) =>
          syncBiddedAdActivation(
            supabaseAdmin,
            {
              adId: cleanAdId,
              userEmail: ownerEmail,
              adType: (ad as any).ad_type,
              industry: (ad as any).industry,
              costPerImpression: (ad as any).cost_per_impression,
              bidPrice: (ad as any).bid_price,
              isBidded: Boolean((ad as any).is_bidded),
              isAdminPost: Boolean((ad as any).is_admin_post),
            },
            { redis: redisConnection, isRedisReady }
          )
        )
        .catch(() => {});
    }

    pauseSucceeded = true;
    return NextResponse.json({
      success: true,
      adId: cleanAdId,
      isPaused,
      message: isPaused ? "Campaign paused successfully." : "Campaign resumed successfully."
    });
  } catch (err: any) {
    console.error("❌ Error in /api/campaigns/pause:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  } finally {
    if (idemLockAcquired && !pauseSucceeded && idemLockKey && idemLockToken && isRedisReady()) {
      if (typeof (redisConnection as any).eval === "function") {
        await (redisConnection as any)
          .eval(RELEASE_IDEM_LOCK_LUA, 1, idemLockKey, idemLockToken)
          .catch(() => {});
      } else if (typeof (redisConnection as any).get === "function") {
        const cur = await redisConnection.get(idemLockKey).catch(() => null);
        if (cur === idemLockToken && typeof (redisConnection as any).del === "function") {
          await redisConnection.del(idemLockKey).catch(() => {});
        }
      }
    }
  }
}

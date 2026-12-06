import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { purgeStorageMedia } from "@/lib/utils/storageCleaner";

export async function POST(request: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(request, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const body = await request.json();
    const adIdInput = body.adId || body.id;
    if (!adIdInput) {
      return NextResponse.json({ error: "Missing adId" }, { status: 400 });
    }

    const adId = String(adIdInput).replace(/^["']|["']$/g, "").trim();

    // 1. Check in 'adds' master queue (review / draft / pending publish)
    const { data: draftAd } = await supabaseAdmin
      .from("adds")
      .select("*")
      .eq("id", adId)
      .maybeSingle();

    if (draftAd) {
      if (draftAd.user_email?.toLowerCase() !== emailLower) {
        return NextResponse.json({ error: "Forbidden: You do not own this campaign" }, { status: 403 });
      }

      // Purge storage media if any
      if (draftAd.ad_media) {
        await purgeStorageMedia(draftAd.ad_media, "adds").catch(() => {});
      }

      // Permanently remove the draft from adds
      const { error: deleteErr } = await supabaseAdmin
        .from("adds")
        .delete()
        .eq("id", adId);

      if (deleteErr) {
        console.error("Error deleting campaign from adds:", deleteErr);
        return NextResponse.json({ error: "Failed to delete campaign" }, { status: 500 });
      }

      const { clearAdBookmarks } = await import("@/lib/bookmarks/bookmarkService");
      await clearAdBookmarks(adId);
      const { invalidateCachedUserCampaigns } = await import("@/lib/utils/cache");
      await invalidateCachedUserCampaigns(emailLower);

      return NextResponse.json({ success: true, message: "Campaign draft deleted successfully." });
    }

    // 2. Check in 'addsactive' table (live running campaign)
    const { data: activeAd } = await supabaseAdmin
      .from("addsactive")
      .select("*")
      .eq("id", adId)
      .maybeSingle();

    if (activeAd) {
      if (activeAd.user_email?.toLowerCase() !== emailLower) {
        return NextResponse.json({ error: "Forbidden: You do not own this campaign" }, { status: 403 });
      }

      const isAlreadyCompleted =
        Boolean(activeAd.completed_at) ||
        (Number(activeAd.impressions || 0) > 0 &&
          Number(activeAd.impression_count || 0) >= Number(activeAd.impressions || 0)) ||
        body?.permanent === true;

      if (isAlreadyCompleted) {
        if (activeAd.ad_media) {
          await purgeStorageMedia(activeAd.ad_media, "adds").catch(() => {});
        }
        await Promise.allSettled([
          supabaseAdmin.from("addsactive").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("adds").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("completed_ads").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("addscompleted").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId),
        ]);
        const { clearAdBookmarks } = await import("@/lib/bookmarks/bookmarkService");
        await clearAdBookmarks(adId);
      } else {
        const nowTimestamp = new Date().toISOString();

        // Archive to completed_ads (preserving bookmarks for 72h reporting & Continue & Pay)
        try {
          await supabaseAdmin.from("completed_ads").insert([{
            ...activeAd,
            completed_at: nowTimestamp,
          }]);
        } catch {}

        // Delete from active delivery
        await Promise.allSettled([
          supabaseAdmin.from("addsactive").delete().eq("id", adId),
          supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId),
        ]);
      }

      const { evictAdFromL1FeedCaches, invalidateCachedUserCampaigns } = await import("@/lib/utils/cache");
      evictAdFromL1FeedCaches(adId);
      try {
        const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
        if (isRedisReady()) {
          await redisConnection
            .del(`ad:detail:${adId}`, `ad:public:status:${adId}`, "campaigns:shared_pool:v1", "bids:zset:global")
            .catch(() => {});
        }
      } catch {}
      await invalidateCachedUserCampaigns(emailLower);

      return NextResponse.json({
        success: true,
        message: isAlreadyCompleted ? "Campaign removed." : "Campaign stopped successfully.",
      });
    }

    // 3. Check in 'completed_ads' or 'addscompleted' tables
    const [{ data: completedAd }, { data: addsCompletedAd }] = await Promise.all([
      supabaseAdmin.from("completed_ads").select("id, user_email").eq("id", adId).maybeSingle(),
      supabaseAdmin.from("addscompleted").select("id, user_email").eq("id", adId).maybeSingle(),
    ]);

    const ownedCompleted = completedAd || addsCompletedAd;
    if (ownedCompleted) {
      if (ownedCompleted.user_email?.toLowerCase() === emailLower) {
        await Promise.allSettled([
          supabaseAdmin.from("adds").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("completed_ads").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("addscompleted").delete().eq("id", adId).eq("user_email", emailLower),
          supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId),
        ]);
        const { clearAdBookmarks } = await import("@/lib/bookmarks/bookmarkService");
        await clearAdBookmarks(adId);
        const { evictAdFromL1FeedCaches, invalidateCachedUserCampaigns } = await import("@/lib/utils/cache");
        evictAdFromL1FeedCaches(adId);
        try {
          const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
          if (isRedisReady()) {
            await redisConnection
              .del(`ad:detail:${adId}`, `ad:public:status:${adId}`, "campaigns:shared_pool:v1", "bids:zset:global")
              .catch(() => {});
          }
        } catch {}
        await invalidateCachedUserCampaigns(emailLower);
        return NextResponse.json({ success: true, message: "Campaign removed." });
      }
    }

    return NextResponse.json({ error: "Campaign not found" }, { status: 404 });
  } catch (err: any) {
    console.error("Unexpected error in POST /api/campaigns/cancel:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

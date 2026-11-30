import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { adRatingQueue } from "@/lib/queue";
import { computeAtwTierDetails, getScoreIncrementForStars } from "@/lib/attentionTierEngine";
import { invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import {
  snapshotUserLevelsByEmails,
  notifyUpgradedUsersFromLevelMap,
} from "@/lib/notifications/milestoneNotifications";

async function findCampaignOwnerEmail(adId: string): Promise<string | null> {
  const tables = ["completed_ads", "addscompleted", "addsactive", "adds"] as const;
  for (const table of tables) {
    try {
      const { data, error } = await supabaseAdmin
        .from(table)
        .select("user_email")
        .eq("id", adId)
        .maybeSingle();
      if (!error && data?.user_email) {
        return String(data.user_email).toLowerCase().trim();
      }
    } catch {}
  }
  return null;
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json();
    const { ad_id, star_rating } = body;

    if (!ad_id) {
      return NextResponse.json({ error: "Missing required field: ad_id" }, { status: 400 });
    }

    const stars = parseInt(star_rating, 10);
    if (isNaN(stars) || stars < 1 || stars > 5) {
      return NextResponse.json(
        { error: "Star rating must be an integer between 1 and 5" },
        { status: 400 }
      );
    }

    const emailLower = email.toLowerCase().trim();

    // Verify campaign ownership before allowing advertiser rating
    const campaignOwnerEmail = await findCampaignOwnerEmail(String(ad_id));
    if (!campaignOwnerEmail) {
      return NextResponse.json({ error: "Campaign not found." }, { status: 404 });
    }
    if (campaignOwnerEmail !== emailLower && !isAdminEmail(emailLower)) {
      return NextResponse.json(
        { error: "Forbidden: You can only rate listeners for your own campaigns." },
        { status: 403 }
      );
    }

    // 1. Check if advertiser has already rated this ad (uses B-tree UNIQUE (ad_id, advertiser_email))
    const { data: existingRating } = await supabaseAdmin
      .from("completed_ads_ratings")
      .select("id, star_rating")
      .eq("ad_id", ad_id)
      .eq("advertiser_email", emailLower)
      .maybeSingle();

    if (existingRating) {
      return NextResponse.json(
        { error: `You have already rated this campaign (${existingRating.star_rating} Stars).` },
        { status: 409 }
      );
    }

    const scoreIncrement = getScoreIncrementForStars(stars);

    // 2. Enqueue BullMQ chunked ATW update if Redis/BullMQ is live; if queue returns null or throws,
    // immediately run the direct RPC + DB fallback so ratings are never silently dropped.
    let queued = false;
    try {
      const job = await adRatingQueue.add(
        "rate-listeners-job",
        {
          adId: ad_id,
          advertiserEmail: emailLower,
          starRating: stars,
        },
        {
          jobId: `rate_${ad_id}_${emailLower}`,
          removeOnComplete: true,
        }
      );
      if (job) {
        queued = true;
      }
    } catch (queueErr) {
      console.warn("⚠️ BullMQ unavailable, executing direct RPC fallback:", queueErr);
    }

    if (!queued) {
      const { data: impRows } = await supabaseAdmin
        .from("ad_impressions")
        .select("user_email")
        .eq("ad_id", ad_id)
        .limit(500);
      const listenerEmails = Array.from(
        new Set(
          (impRows || [])
            .map((r: any) => String(r?.user_email || "").toLowerCase().trim())
            .filter(Boolean)
        )
      );
      const beforeSnapshot =
        listenerEmails.length > 0 && listenerEmails.length <= 500
          ? await snapshotUserLevelsByEmails(listenerEmails)
          : new Map<string, number>();

      const { error: rpcErr } = await supabaseAdmin.rpc("apply_ad_rating_to_listeners", {
        p_ad_id: ad_id,
        p_advertiser_email: emailLower,
        p_star_rating: stars,
      });

      if (rpcErr) {
        const errMsg = String(rpcErr.message || "").toLowerCase();
        if (errMsg.includes("already been rated") || errMsg.includes("duplicate")) {
          return NextResponse.json(
            { error: "You have already rated this campaign." },
            { status: 409 }
          );
        }

        // Resilient direct DB fallback if the RPC function is unavailable
        console.warn("⚠️ apply_ad_rating_to_listeners RPC unavailable, applying direct DB fallback:", rpcErr.message || rpcErr);
        const { error: insErr } = await supabaseAdmin.from("completed_ads_ratings").insert([
          {
            ad_id: ad_id,
            advertiser_email: emailLower,
            star_rating: stars,
            score_increment: scoreIncrement,
          },
        ]);
        if (insErr && !String(insErr.message || "").toLowerCase().includes("duplicate")) {
          console.error("❌ Direct rating insert failed:", insErr.message || insErr);
          return NextResponse.json(
            { error: insErr.message || "Failed to apply listener ratings." },
            { status: 500 }
          );
        }

        if (listenerEmails.length > 0) {
          const { data: listeners } = await supabaseAdmin
            .from("users")
            .select("id, email, monetization_clicks, attention_worth_score, atw_tier, is_affiliate, is_career")
            .in("email", listenerEmails);

          for (const l of listeners || []) {
            const nextScore = Math.min(
              1000000,
              Math.round((Number(l.attention_worth_score ?? 0.1) + scoreIncrement) * 10000) / 10000
            );
            const isExemptListener = Boolean(l.is_affiliate || l.is_career || isAdminEmail(l.email));
            const atw = computeAtwTierDetails(
              Number(l.monetization_clicks || 0),
              l.atw_tier,
              isExemptListener,
              nextScore
            );
            await supabaseAdmin
              .from("users")
              .update({ attention_worth_score: nextScore, atw_tier: atw.tierCode })
              .eq("id", l.id);
          }
        }
      }

      if (beforeSnapshot.size > 0) {
        await notifyUpgradedUsersFromLevelMap(beforeSnapshot).catch(() => {});
      }
    }

    await invalidateCachedUserCampaigns(emailLower).catch(() => {});

    return NextResponse.json({
      success: true,
      message: `Thank you for rating! +${scoreIncrement.toFixed(2)} Attention Score applied to all participating ad listeners.`,
      star_rating: stars,
      score_increment: scoreIncrement,
      queued,
    });
  } catch (err: any) {
    console.error("❌ Error in POST /api/campaigns/rate-listeners:", err);
    return NextResponse.json({ error: err.message || "Internal server error" }, { status: 500 });
  }
}

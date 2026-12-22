import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { adRatingQueue } from "@/lib/queue";
import { getScoreIncrementForStars } from "@/lib/attentionTierEngine";
import { invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import { checkRateLimit } from "@/lib/edgeRateLimit";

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

    const emailLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 15,
      windowSeconds: 60,
      identifier: emailLower,
      identifierPrefix: "rate_listeners",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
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

    // 2. Always enqueue BullMQ adRatingQueue job (never run unbounded synchronous while-hasMore loop in HTTP handler)
    let job: unknown = null;
    try {
      job = await adRatingQueue.add(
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
    } catch (queueErr) {
      console.error("❌ Failed enqueuing adRatingQueue job:", queueErr);
    }

    if (!job) {
      return NextResponse.json(
        {
          error: "Rating processor is temporarily busy. Please try again shortly.",
          code: "QUEUE_UNAVAILABLE",
        },
        { status: 503 }
      );
    }

    await invalidateCachedUserCampaigns(emailLower).catch(() => {});

    return NextResponse.json(
      {
        success: true,
        message: `Rating accepted! +${scoreIncrement.toFixed(2)} Attention Score is being applied to participating ad listeners.`,
        star_rating: stars,
        score_increment: scoreIncrement,
        queued: true,
      },
      { status: 202 }
    );
  } catch (err: any) {
    console.error("❌ Error in POST /api/campaigns/rate-listeners:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}

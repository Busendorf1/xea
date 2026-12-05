import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { adRatingQueue } from "@/lib/queue";
import { computeAtwTierDetails, getScoreIncrementForStars } from "@/lib/attentionTierEngine";
import { invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import {
  snapshotUserLevelsByEmails,
  notifyUpgradedUsersFromLevelMap,
  syncSqlAtwUpgradeNotifications,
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
      let hasMore = true;
      let lastEmail: string | null = null;
      let totalUpdated = 0;
      let usedChunked = false;
      let sqlReturnedUpgradedList = false;
      let resolvedIncrement = scoreIncrement;
      const CHUNK_SIZE = 5000;

      while (hasMore) {
        const { data: chunkRes, error: chunkErr } = await supabaseAdmin.rpc("apply_ad_rating_chunk", {
          p_ad_id: ad_id,
          p_star_rating: stars,
          p_batch_size: CHUNK_SIZE,
          p_last_email: lastEmail,
        });

        if (chunkErr) {
          const chunkMsg = String(chunkErr.message || "").toLowerCase();
          if (chunkMsg.includes("already been rated") || chunkMsg.includes("duplicate")) {
            return NextResponse.json(
              { error: "You have already rated this campaign." },
              { status: 409 }
            );
          }
          break;
        }

        usedChunked = true;
        const res = (Array.isArray(chunkRes) ? chunkRes[0] : chunkRes) as {
          updated_count?: number;
          last_email?: string | null;
          has_more?: boolean;
          increment?: number;
          upgraded_users?: Array<{ email: string; atw_tier: string; level?: number; new_level?: number }>;
        } | null;

        totalUpdated += Number(res?.updated_count || 0);
        if (typeof res?.increment === "number" && res.increment > 0) {
          resolvedIncrement = res.increment;
        }
        hasMore = Boolean(res?.has_more && res?.last_email);
        lastEmail = res?.last_email || null;

        if (Array.isArray(res?.upgraded_users)) {
          sqlReturnedUpgradedList = true;
          if (res.upgraded_users.length > 0) {
            const normalizedUpgraded = res.upgraded_users.map((u) => ({
              email: u.email,
              atw_tier: u.atw_tier,
              level: Number(u.new_level ?? u.level ?? 2),
            }));
            await syncSqlAtwUpgradeNotifications(normalizedUpgraded).catch(() => {});
          }
        }
      }

      if (usedChunked) {
        await supabaseAdmin
          .from("completed_ads_ratings")
          .upsert(
            {
              ad_id: ad_id,
              advertiser_email: emailLower,
              star_rating: stars,
              score_increment: resolvedIncrement,
              listeners_count: totalUpdated,
            },
            { onConflict: "ad_id,advertiser_email" }
          )
          .then(() => {}, () => {});

        if (!sqlReturnedUpgradedList && totalUpdated > 0 && totalUpdated <= 500) {
          const { data: impRows } = await supabaseAdmin
            .from("ad_impressions")
            .select("user_email")
            .eq("ad_id", ad_id)
            .limit(500);
          const emails = (impRows || [])
            .map((r: any) => String(r?.user_email || "").toLowerCase().trim())
            .filter(Boolean);
          if (emails.length > 0) {
            const snap = await snapshotUserLevelsByEmails(emails).catch(() => new Map<string, number>());
            if (snap.size > 0) {
              await notifyUpgradedUsersFromLevelMap(snap).catch(() => {});
            }
          }
        }
      } else {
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
              { error: "Something went wrong, please try again." },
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
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}

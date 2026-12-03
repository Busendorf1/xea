import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";

type NormalizedReportType = "ad" | "advertiser" | "dont_show";

function normalizeReportType(raw: unknown): NormalizedReportType | null {
  const val = String(raw || "").trim().toLowerCase();
  if (val === "ad" || val === "block_ad") return "ad";
  if (val === "advertiser" || val === "block_advertiser") return "advertiser";
  if (val === "dont_show") return "dont_show";
  return null;
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json();
    const { adId, advertiserEmail, reportType: rawReportType, reason } = body;
    const reportType = normalizeReportType(rawReportType);

    if (!adId || !reportType) {
      return NextResponse.json({ error: "Invalid parameters" }, { status: 400 });
    }

    const reporterEmail = email.toLowerCase().trim();
    const cleanAdId = String(adId).trim();
    let targetAdvertiser = "";

    // Security (H-08): Always derive advertiser_email strictly from DB campaign row, never trusting client body
    try {
      const [{ data: adRow }, { data: newsRow }] = await Promise.all([
        supabaseAdmin.from("addsactive").select("user_email").eq("id", cleanAdId).maybeSingle(),
        supabaseAdmin.from("newsactive").select("user_email").eq("id", cleanAdId).maybeSingle(),
      ]);
      if (adRow?.user_email) {
        targetAdvertiser = String(adRow.user_email).toLowerCase().trim();
      } else if (newsRow?.user_email) {
        targetAdvertiser = String(newsRow.user_email).toLowerCase().trim();
      } else {
        const [{ data: fallbackAd }, { data: fallbackCompleted }, { data: fallbackNews }] = await Promise.all([
          supabaseAdmin.from("adds").select("user_email").eq("id", cleanAdId).maybeSingle(),
          supabaseAdmin.from("completed_ads").select("user_email").eq("id", cleanAdId).maybeSingle(),
          supabaseAdmin.from("news").select("user_email").eq("id", cleanAdId).maybeSingle(),
        ]);
        const resolvedEmail =
          fallbackAd?.user_email || fallbackCompleted?.user_email || fallbackNews?.user_email;
        if (resolvedEmail) {
          targetAdvertiser = String(resolvedEmail).toLowerCase().trim();
        }
      }
    } catch {}

    if (reportType === "advertiser" && !targetAdvertiser) {
      return NextResponse.json(
        { error: "Advertiser not found for this campaign." },
        { status: 404 }
      );
    }

    // 1. Escalate report to admin review queue only when user explicitly reports ad or advertiser
    let alreadyReported = false;
    if (reportType === "ad" || reportType === "advertiser") {
      const { data: existingReport } = await supabaseAdmin
        .from("ad_reports")
        .select("id")
        .eq("reporter_email", reporterEmail)
        .eq("ad_id", cleanAdId)
        .eq("report_type", reportType)
        .maybeSingle();

      if (existingReport?.id) {
        alreadyReported = true;
      } else {
        const rateLimitKey = `ratelimit:report:${reporterEmail}`;
        let currentCount = 0;
        let checkedRedis = false;
        if (isRedisReady()) {
          try {
            const cnt = await redisConnection.get(rateLimitKey);
            currentCount = cnt ? parseInt(cnt, 10) : 0;
            checkedRedis = true;
          } catch {
            checkedRedis = false;
          }
        }

        if (!checkedRedis) {
          // Redis-down fallback: bounded 24h DB check prevents rate-limit bypass
          try {
            const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
            const rlQuery: any = supabaseAdmin
              .from("ad_reports")
              .select("id")
              .eq("reporter_email", reporterEmail);
            if (typeof rlQuery?.gte === "function") {
              const gteRes = rlQuery.gte("created_at", sinceIso);
              const { data: recentReports } =
                typeof gteRes?.limit === "function" ? await gteRes.limit(4) : await gteRes;
              currentCount = Array.isArray(recentReports) ? recentReports.length : 0;
            }
          } catch {}
        }

        if (currentCount >= 4) {
          return NextResponse.json(
            { error: "Limit reached, try again later." },
            { status: 429 }
          );
        }

        const { error: reportErr } = await supabaseAdmin.from("ad_reports").insert({
          reporter_email: reporterEmail,
          ad_id: cleanAdId,
          advertiser_email: targetAdvertiser || null,
          report_type: reportType,
          reason: reason ? String(reason).slice(0, 500) : null,
          status: "pending",
        });

        if (reportErr) {
          if (reportErr.code === "23505") {
            alreadyReported = true;
          } else {
            console.error("❌ Failed to insert ad_report:", reportErr);
            return NextResponse.json(
              { error: "Unable to submit report right now. Please try again." },
              { status: 500 }
            );
          }
        } else if (isRedisReady()) {
          try {
            const newCount = await redisConnection.incr(rateLimitKey);
            if (newCount === 1) {
              await redisConnection.expire(rateLimitKey, 86400);
            }
          } catch {}
        }
      }
    }

    // 2. Persist per-user block rules & update Redis sets + invalidate viewer feed caches
    if (reportType === "ad" || reportType === "dont_show") {
      const blockAdRes = await supabaseAdmin
        .from("blocked_ads")
        .upsert(
          {
            reporter_email: reporterEmail,
            ad_id: cleanAdId,
          },
          { onConflict: "reporter_email,ad_id" }
        );
      const blockAdErr = blockAdRes?.error;
      if (blockAdErr) {
        console.error("❌ Failed to persist blocked_ads:", blockAdErr);
        return NextResponse.json(
          { error: "Failed to save ad block preference." },
          { status: 500 }
        );
      }

      try {
        const { evictUserFromL1FeedCache } = await import("@/lib/feed/feedCaches");
        evictUserFromL1FeedCache(reporterEmail);
      } catch {}
      if (isRedisReady()) {
        await Promise.all([
          redisConnection.sadd(`blocked:ads:${reporterEmail}`, cleanAdId).catch(() => {}),
          redisConnection.expire(`blocked:ads:${reporterEmail}`, 86400 * 90).catch(() => {}),
          redisConnection.del(`feed:ad_ids:${reporterEmail}`, `feed:profiles:${reporterEmail}`).catch(() => {}),
        ]);
      }
    } else if (reportType === "advertiser" && targetAdvertiser) {
      const blockAdvRes = await supabaseAdmin
        .from("blocked_advertisers")
        .upsert(
          {
            reporter_email: reporterEmail,
            advertiser_email: targetAdvertiser,
          },
          { onConflict: "reporter_email,advertiser_email" }
        );
      const blockAdvErr = blockAdvRes?.error;
      if (blockAdvErr) {
        console.error("❌ Failed to persist blocked_advertisers:", blockAdvErr);
        return NextResponse.json(
          { error: "Failed to save advertiser block preference." },
          { status: 500 }
        );
      }

      try {
        const { evictUserFromL1FeedCache } = await import("@/lib/feed/feedCaches");
        evictUserFromL1FeedCache(reporterEmail);
      } catch {}
      if (isRedisReady()) {
        await Promise.all([
          redisConnection.sadd(`blocked:advertisers:${reporterEmail}`, targetAdvertiser).catch(() => {}),
          redisConnection.expire(`blocked:advertisers:${reporterEmail}`, 86400 * 90).catch(() => {}),
          redisConnection.del(`feed:ad_ids:${reporterEmail}`, `feed:profiles:${reporterEmail}`).catch(() => {}),
        ]);
      }
    }

    if (alreadyReported) {
      return NextResponse.json({
        success: true,
        alreadyReported: true,
        reportType,
        message: "This report was already submitted and the campaign remains hidden from your feed.",
      });
    }

    // Per-user block rules in DB + Redis + viewer feed cache invalidation above hide the ad
    // immediately for this reporter without globally evicting the campaign for all other users.

    return NextResponse.json({
      success: true,
      reportType,
      message: "Report submitted successfully.",
    });
  } catch (err: any) {
    console.error("❌ Error in /api/campaigns/report:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}

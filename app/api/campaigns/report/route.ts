import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import {
  isBookmarkDbCircuitOpen,
  recordBookmarkDbFailure,
  recordBookmarkDbSuccess,
  tryAcquireBookmarkDbSlot,
} from "@/lib/bookmarks/bookmarkCostGuard";

type NormalizedReportType = "ad" | "advertiser" | "dont_show";

function normalizeReportType(raw: unknown): NormalizedReportType | null {
  const val = String(raw || "").trim().toLowerCase();
  if (val === "ad" || val === "block_ad") return "ad";
  if (val === "advertiser" || val === "block_advertiser") return "advertiser";
  if (val === "dont_show") return "dont_show";
  return null;
}

function isMissingReportRpcError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as any)?.code || "");
  const msg = String((err as any)?.message || "").toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    code === "22P02" ||
    msg.includes("could not find the function") ||
    msg.includes("does not exist") ||
    msg.includes("submit_ad_report_atomic")
  );
}

export async function POST(req: NextRequest) {
  let releaseDbSlot: (() => void) | null = null;
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const reporterEmail = email.toLowerCase().trim();
    const burstRl = await checkRateLimit(req, {
      limit: 15,
      windowSeconds: 60,
      identifierPrefix: "campaign_report",
      identifier: reporterEmail,
    });
    if (!burstRl.allowed) {
      return (
        burstRl.response ||
        NextResponse.json({ error: "Too many requests. Please try again shortly." }, { status: 429 })
      );
    }

    const body = await req.json();
    const { adId, reportType: rawReportType, reason } = body;
    const reportType = normalizeReportType(rawReportType);

    if (!adId || !reportType) {
      return NextResponse.json({ error: "Invalid parameters" }, { status: 400 });
    }

    const cleanAdId = String(adId).trim();
    const cleanReason = reason ? String(reason).slice(0, 500) : null;
    const redisAvailable = isRedisReady();
    let targetAdvertiser = "";

    // Security (H-08): Derive advertiser_email from Redis ad:detail cache or Read Replica campaign row
    if (redisAvailable) {
      try {
        const cachedDetail = await redisConnection.get(`ad:detail:${cleanAdId}`);
        if (cachedDetail) {
          const parsed = JSON.parse(cachedDetail);
          if (parsed?.user_email) {
            targetAdvertiser = String(parsed.user_email).toLowerCase().trim();
          }
        }
      } catch {}
    }

    if (!redisAvailable) {
      if (isBookmarkDbCircuitOpen()) {
        return NextResponse.json(
          { error: "Service temporarily busy. Please try again shortly." },
          { status: 503, headers: { "Retry-After": "30" } }
        );
      }
      releaseDbSlot = tryAcquireBookmarkDbSlot("write");
      if (!releaseDbSlot) {
        return NextResponse.json(
          { error: "Service temporarily busy. Please try again shortly." },
          { status: 503, headers: { "Retry-After": "10" } }
        );
      }
    }

    if (!targetAdvertiser) {
      const readDb = supabaseReadOnly || supabaseAdmin;
      try {
        const [{ data: adRow }, { data: newsRow }] = await Promise.all([
          readDb.from("addsactive").select("user_email").eq("id", cleanAdId).maybeSingle(),
          readDb.from("newsactive").select("user_email").eq("id", cleanAdId).maybeSingle(),
        ]);
        if (adRow?.user_email) {
          targetAdvertiser = String(adRow.user_email).toLowerCase().trim();
        } else if (newsRow?.user_email) {
          targetAdvertiser = String(newsRow.user_email).toLowerCase().trim();
        } else {
          const [{ data: fallbackAd }, { data: fallbackCompleted }, { data: fallbackNews }] = await Promise.all([
            readDb.from("adds").select("user_email").eq("id", cleanAdId).maybeSingle(),
            readDb.from("completed_ads").select("user_email").eq("id", cleanAdId).maybeSingle(),
            readDb.from("news").select("user_email").eq("id", cleanAdId).maybeSingle(),
          ]);
          const resolvedEmail =
            fallbackAd?.user_email || fallbackCompleted?.user_email || fallbackNews?.user_email;
          if (resolvedEmail) {
            targetAdvertiser = String(resolvedEmail).toLowerCase().trim();
          }
        }
      } catch {}
    }

    if (reportType === "advertiser" && !targetAdvertiser) {
      return NextResponse.json(
        { error: "Advertiser not found for this campaign." },
        { status: 404 }
      );
    }

    const rateLimitKey = `ratelimit:report:${reporterEmail}`;
    let redisCounterIncremented = false;
    const rollbackRedisCounter = async () => {
      if (redisCounterIncremented && redisAvailable) {
        redisCounterIncremented = false;
        await redisConnection.decr(rateLimitKey).catch(() => {});
      }
    };

    if ((reportType === "ad" || reportType === "advertiser") && redisAvailable) {
      try {
        const newCount = await redisConnection.incr(rateLimitKey);
        if (newCount === 1) {
          await redisConnection.expire(rateLimitKey, 86400);
        }
        if (newCount > 4) {
          await redisConnection.decr(rateLimitKey).catch(() => {});
          return NextResponse.json(
            { error: "Limit reached, try again later." },
            { status: 429 }
          );
        }
        redisCounterIncremented = true;
      } catch {
        redisCounterIncremented = false;
      }
    }

    // 1. Atomic RPC submit_ad_report_atomic with clean fallback to direct queries when unapplied/mocked
    let alreadyReported = false;
    let handledByRpc = false;

    if (typeof supabaseAdmin.rpc === "function") {
      try {
        const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc("submit_ad_report_atomic", {
          p_reporter_email: reporterEmail,
          p_ad_id: cleanAdId,
          p_advertiser_email: targetAdvertiser || null,
          p_report_type: reportType,
          p_reason: cleanReason,
          p_daily_limit: 4,
        });

        if (!rpcErr && rpcData && typeof rpcData === "object") {
          handledByRpc = true;
          if (!redisAvailable) recordBookmarkDbSuccess();
          const resObj = rpcData as Record<string, any>;
          if (resObj.rateLimited) {
            await rollbackRedisCounter();
            return NextResponse.json(
              { error: "Limit reached, try again later." },
              { status: 429 }
            );
          }
          if (resObj.success === false && !resObj.alreadyReported) {
            await rollbackRedisCounter();
            return NextResponse.json(
              { error: resObj.error || "Unable to submit report right now. Please try again." },
              { status: 500 }
            );
          }
          alreadyReported = Boolean(resObj.alreadyReported);
          if (alreadyReported) {
            await rollbackRedisCounter();
          }
        } else if (rpcErr && !isMissingReportRpcError(rpcErr)) {
          if (!redisAvailable) recordBookmarkDbFailure(rpcErr);
          await rollbackRedisCounter();
          console.error("❌ submit_ad_report_atomic failed:", rpcErr);
          return NextResponse.json(
            { error: "Unable to submit report right now. Please try again." },
            { status: 500 }
          );
        }
      } catch {
        // Fall through to direct queries when RPC is mocked or unapplied
      }
    }

    if (!handledByRpc) {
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
          await rollbackRedisCounter();
        } else {
          if (!redisCounterIncremented) {
            // Redis-down fallback: bounded 24h DB check prevents rate-limit bypass
            let currentCount = 0;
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
            if (currentCount >= 4) {
              return NextResponse.json(
                { error: "Limit reached, try again later." },
                { status: 429 }
              );
            }
          }

          const { error: reportErr } = await supabaseAdmin.from("ad_reports").insert({
            reporter_email: reporterEmail,
            ad_id: cleanAdId,
            advertiser_email: targetAdvertiser || null,
            report_type: reportType,
            reason: cleanReason,
            status: "pending",
          });

          if (reportErr) {
            if (reportErr.code === "23505") {
              alreadyReported = true;
              await rollbackRedisCounter();
            } else {
              if (!redisAvailable) recordBookmarkDbFailure(reportErr);
              await rollbackRedisCounter();
              console.error("❌ Failed to insert ad_report:", reportErr);
              return NextResponse.json(
                { error: "Unable to submit report right now. Please try again." },
                { status: 500 }
              );
            }
          }
        }
      }

      // 2. Persist per-user block rules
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
          if (!redisAvailable) recordBookmarkDbFailure(blockAdErr);
          console.error("❌ Failed to persist blocked_ads:", blockAdErr);
          return NextResponse.json(
            { error: "Failed to save ad block preference." },
            { status: 500 }
          );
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
          if (!redisAvailable) recordBookmarkDbFailure(blockAdvErr);
          console.error("❌ Failed to persist blocked_advertisers:", blockAdvErr);
          return NextResponse.json(
            { error: "Failed to save advertiser block preference." },
            { status: 500 }
          );
        }
      }

      if (!redisAvailable) recordBookmarkDbSuccess();
    }

    // 3. Evict L1 & update Redis block sets + invalidate viewer feed caches
    try {
      const { evictUserFromL1FeedCache } = await import("@/lib/feed/feedCaches");
      evictUserFromL1FeedCache(reporterEmail);
    } catch {}

    if (redisAvailable) {
      if (reportType === "ad" || reportType === "dont_show") {
        await Promise.all([
          redisConnection.sadd(`blocked:ads:${reporterEmail}`, cleanAdId).catch(() => {}),
          redisConnection.expire(`blocked:ads:${reporterEmail}`, 86400 * 90).catch(() => {}),
          redisConnection.del(`feed:ad_ids:${reporterEmail}`, `feed:profiles:${reporterEmail}`).catch(() => {}),
        ]);
      } else if (reportType === "advertiser" && targetAdvertiser) {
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

    return NextResponse.json({
      success: true,
      reportType,
      message: "Report submitted successfully.",
    });
  } catch (err: any) {
    console.error("❌ Error in /api/campaigns/report:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  } finally {
    releaseDbSlot?.();
  }
}

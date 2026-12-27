import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { evictAdFromL1FeedCaches, invalidateCachedUserCampaigns } from "@/lib/utils/cache";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_CHANNELS = new Set([
  "whatsapp",
  "email",
  "phone",
  "website",
  "product_cta",
  "other",
]);
const ALLOWED_OUTCOMES = new Set(["bought_booked", "talking", "not_yet"]);

function normalizeChannel(raw: unknown): string {
  const cleaned = String(raw || "other")
    .trim()
    .toLowerCase()
    .replace(/^action_/, "");
  return ALLOWED_CHANNELS.has(cleaned) ? cleaned : "other";
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const userEmail = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 20,
      windowSeconds: 60,
      identifierPrefix: "campaign_inquiry_outcome",
      identifier: userEmail,
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Malformed JSON request body" }, { status: 400 });
    }

    const adId = String(body?.adId || body?.ad_id || "").trim();
    const outcome = String(body?.outcome || "").trim().toLowerCase();
    const channel = normalizeChannel(body?.channel);

    if (!UUID_RE.test(adId)) {
      return NextResponse.json({ error: "Invalid ad id" }, { status: 400 });
    }
    if (!ALLOWED_OUTCOMES.has(outcome)) {
      return NextResponse.json({ error: "Invalid inquiry outcome" }, { status: 400 });
    }

    const { data, error } = await supabaseAdmin.rpc("record_ad_inquiry_outcome_atomic", {
      p_user_email: userEmail,
      p_ad_id: adId,
      p_channel: channel,
      p_outcome: outcome,
    });

    if (error) {
      const code = String((error as any)?.code || "");
      const msg = String(error.message || "").toLowerCase();
      if (
        code === "42883" ||
        code === "PGRST202" ||
        msg.includes("could not find the function") ||
        msg.includes("does not exist")
      ) {
        return NextResponse.json(
          { error: "Inquiry feedback is temporarily unavailable" },
          { status: 503 }
        );
      }
      if (code === "55P03" || msg.includes("lock_not_available")) {
        return NextResponse.json(
          { error: "Campaign is busy, please try again shortly." },
          { status: 503 }
        );
      }
      console.error("[inquiry-outcome] RPC error:", error);
      return NextResponse.json({ error: "Could not save response" }, { status: 500 });
    }

    const result = data as Record<string, any> | null;
    if (!result?.success) {
      const errCode = String(result?.code || "");
      const status =
        errCode === "AD_NOT_FOUND"
          ? 404
          : errCode === "SELF_RESPONSE" || errCode === "NO_INTERACTION" || errCode === "FORBIDDEN"
          ? 403
          : errCode === "BUSY"
          ? 503
          : 400;
      return NextResponse.json(
        { error: String(result?.error || "Could not save response"), code: errCode || undefined },
        { status }
      );
    }

    // Invalidate cached ad detail and advertiser campaign caches so updated inquiry_*_count
    // appears immediately (strip advertiser_email before responding to client).
    let advertiserEmail =
      typeof result.advertiser_email === "string"
        ? result.advertiser_email.toLowerCase().trim()
        : "";
    if (!advertiserEmail) {
      try {
        const readDb = supabaseReadOnly || supabaseAdmin;
        const [{ data: activeRow }, { data: compRow }] = await Promise.all([
          readDb.from("addsactive").select("user_email").eq("id", adId).maybeSingle(),
          readDb.from("completed_ads").select("user_email").eq("id", adId).maybeSingle(),
        ]);
        advertiserEmail = String(activeRow?.user_email || compRow?.user_email || "")
          .toLowerCase()
          .trim();
      } catch {}
    }

    evictAdFromL1FeedCaches(adId);
    await Promise.allSettled([
      isRedisReady() && typeof (redisConnection as any).del === "function"
        ? redisConnection.del(`ad:detail:${adId}`).catch(() => {})
        : Promise.resolve(),
      advertiserEmail
        ? invalidateCachedUserCampaigns(advertiserEmail).catch(() => {})
        : Promise.resolve(),
    ]);

    return NextResponse.json(
      {
        success: true,
        outcome: String(result.outcome || outcome),
        changed: Boolean(result.changed),
      },
      { headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  } catch (err) {
    console.error("[inquiry-outcome] Unexpected error:", err);
    return NextResponse.json({ error: "Could not save response" }, { status: 500 });
  }
}

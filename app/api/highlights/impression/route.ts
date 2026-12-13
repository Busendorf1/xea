import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { bufferHighlightImpression, getPendingHighlightImpressionDeltas } from "@/lib/impressionBuffer";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";

export const dynamic = "force-dynamic";

const l1HighlightImpLocks = new Map<string, number>();

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { highlightId } = await req.json();
    const cleanHighlightId = String(highlightId || "").trim();
    if (!cleanHighlightId) {
      return NextResponse.json({ error: "Missing highlightId" }, { status: 400 });
    }

    const now = Date.now();
    const dateStr = new Date(now).toISOString().split("T")[0];
    const emailKey = email.toLowerCase().trim();

    const rl = await checkRateLimit(req, {
      limit: 60,
      windowSeconds: 60,
      identifier: emailKey,
      identifierPrefix: "highlight_impression",
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many highlight impression requests. Please try again shortly." },
        { status: 429 }
      );
    }

    // Verify highlight exists in `newsactive` and check ownership so arbitrary IDs never pollute Redis
    // and advertiser self-views never inflate highlight view counts
    let initialBaseCount = 0;
    const { data: ownerCheckRow, error: lookupErr } = await supabaseReadOnly
      .from("newsactive")
      .select("id, user_email, impression_count")
      .eq("id", cleanHighlightId)
      .maybeSingle();

    if (lookupErr) {
      return NextResponse.json({ error: "Unable to verify highlight right now." }, { status: 503 });
    }
    if (!ownerCheckRow) {
      return NextResponse.json({ error: "Active highlight not found." }, { status: 404 });
    }

    initialBaseCount = Math.max(0, Number((ownerCheckRow as any).impression_count || 0));
    if (
      ownerCheckRow.user_email &&
      String(ownerCheckRow.user_email).toLowerCase().trim() === emailKey
    ) {
      const pendingMap = await getPendingHighlightImpressionDeltas([cleanHighlightId]).catch(
        () => ({} as Record<string, number>)
      );
      const ownerViews = initialBaseCount + Math.max(0, Number(pendingMap[cleanHighlightId] || 0));
      return NextResponse.json(
        {
          success: true,
          isOwner: true,
          highlightId: cleanHighlightId,
          impressionCount: ownerViews,
          views: ownerViews,
        },
        { headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }

    const redisKey = `hl:views:${emailKey}:${dateStr}`;
    const dedupKey = `lock:hl:imp:${emailKey}:${cleanHighlightId}`;

    // 15s deduplication lock per (user, highlightId) so strict-mode double renders never double-count
    let isDuplicate = false;
    const l1Expiry = l1HighlightImpLocks.get(dedupKey);
    if (l1Expiry && l1Expiry > now) {
      isDuplicate = true;
    } else {
      l1HighlightImpLocks.set(dedupKey, now + 15_000);
      if (l1HighlightImpLocks.size > 5000) {
        for (const [k, exp] of l1HighlightImpLocks) {
          if (exp <= now) l1HighlightImpLocks.delete(k);
        }
      }
      if (isRedisReady()) {
        try {
          const acquired = await redisConnection.set(dedupKey, "1", "EX", 15, "NX");
          if (!acquired) isDuplicate = true;
        } catch {}
      }
    }

    let newCount = 1;
    let impressionCount: number | undefined;

    if (!isDuplicate) {
      await Promise.all([
        (async () => {
          try {
            if (isRedisReady()) {
              newCount = (await redisConnection.hincrby(redisKey, cleanHighlightId, 1)) || 1;
              await redisConnection.expire(redisKey, 86400).catch(() => {});
            }
          } catch (redisErr: any) {
            console.warn("⚠️ Redis highlight view tracking bypassed:", redisErr?.message || redisErr);
          }
        })(),
        bufferHighlightImpression(cleanHighlightId, 1).catch(() => {}),
      ]);
    } else if (isRedisReady()) {
      const existing = await redisConnection.hget(redisKey, cleanHighlightId).catch(() => null);
      if (existing) newCount = Math.max(1, parseInt(existing, 10) || 1);
    }

    try {
      const pendingMap = await getPendingHighlightImpressionDeltas([cleanHighlightId]).catch(
        () => ({} as Record<string, number>)
      );
      const pending = Math.max(0, Number(pendingMap[cleanHighlightId] || 0));
      if (initialBaseCount > 0 || pending > 0) {
        impressionCount = initialBaseCount + pending;
      }
    } catch {}

    return NextResponse.json(
      {
        success: true,
        duplicate: isDuplicate || undefined,
        highlightId: cleanHighlightId,
        count: newCount,
        impressionCount,
        views: impressionCount,
      },
      {
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  } catch (err: any) {
    console.error("❌ Error in POST /api/highlights/impression:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}

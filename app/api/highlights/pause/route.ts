import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";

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
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { highlightId, isPaused } = await req.json();
    if (!highlightId || typeof highlightId !== "string" || typeof isPaused !== "boolean") {
      return NextResponse.json({ error: "Invalid parameters" }, { status: 400 });
    }
    const cleanHighlightId = highlightId.trim();
    if (!cleanHighlightId || cleanHighlightId.length > 128 || /[\s:]/.test(cleanHighlightId)) {
      return NextResponse.json({ error: "Invalid highlight ID" }, { status: 400 });
    }

    const emailLower = email.toLowerCase().trim();
    const isAdmin = isAdminEmail(emailLower);

    // Check both active and review queue tables so we know exact row existence and ownership
    const [activeRes, newsRes] = await Promise.all([
      supabaseAdmin
        .from("newsactive")
        .select("id, user_email, admin_statement")
        .eq("id", cleanHighlightId)
        .maybeSingle(),
      supabaseAdmin
        .from("news")
        .select("id, user_email, admin_statement")
        .eq("id", cleanHighlightId)
        .maybeSingle(),
    ]);

    const activeResError = activeRes?.error;
    const newsResError = newsRes?.error;
    if (activeResError || newsResError) {
      console.error("❌ Error verifying highlight before pause/resume:", {
        highlightId: cleanHighlightId,
        activeError: activeResError ?? null,
        newsError: newsResError ?? null,
      });
      return NextResponse.json(
        { error: "Unable to verify highlight status right now." },
        { status: 500 }
      );
    }

    const activeRow = activeRes.data;
    const newsRow = newsRes.data;
    const highlight = activeRow || newsRow;

    if (!highlight) {
      return NextResponse.json({ error: "Highlight not found" }, { status: 404 });
    }

    if (
      !isAdmin &&
      ((activeRow && activeRow.user_email?.toLowerCase().trim() !== emailLower) ||
        (newsRow && newsRow.user_email?.toLowerCase().trim() !== emailLower))
    ) {
      return NextResponse.json({ error: "Access denied. You do not own this highlight." }, { status: 403 });
    }

    // Block regular advertiser from resuming a highlight paused by Admin with an actual admin pause statement
    if (
      !isPaused &&
      !isAdmin &&
      (isAdminPauseStatement(activeRow?.admin_statement) ||
        isAdminPauseStatement(newsRow?.admin_statement))
    ) {
      return NextResponse.json({ error: "Highlight Paused, follow instruction provided" }, { status: 400 });
    }

    if (!isAdmin) {
      // Atomic Rate Limit Check: 5 pause/resume actions per 12 hours (43200 seconds) per advertiser
      const rl = await checkRateLimit(req, {
        limit: 5,
        windowSeconds: 43200,
        identifierPrefix: "pause_highlight",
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

    const ownerEmail = highlight.user_email?.toLowerCase().trim() || emailLower;
    const activeUpdatePayload: Record<string, any> = { is_paused: isPaused };
    const newsUpdatePayload: Record<string, any> = { is_paused: isPaused };
    if (!isPaused && isAdmin) {
      activeUpdatePayload.admin_statement = null;
      if (isAdminPauseStatement(highlight.admin_statement) || isAdminPauseStatement(newsRow?.admin_statement)) {
        newsUpdatePayload.admin_statement = null;
      }
    }

    // Update is_paused only on existing table(s), scoping non-admin writes to owner email
    const updateNews = () => {
      let q = supabaseAdmin.from("news").update(newsUpdatePayload).eq("id", cleanHighlightId);
      if (!isAdmin) q = q.eq("user_email", ownerEmail);
      return q;
    };
    const updateActive = () => {
      let q = supabaseAdmin.from("newsactive").update(activeUpdatePayload).eq("id", cleanHighlightId);
      if (!isAdmin) q = q.eq("user_email", ownerEmail);
      return q;
    };

    const [newsUpdate, activeUpdate] = await Promise.all([
      newsRow ? updateNews() : Promise.resolve({ error: null }),
      activeRow ? updateActive() : Promise.resolve({ error: null }),
    ]);

    const hasNewsErr = Boolean(newsUpdate?.error);
    const hasActiveErr = Boolean(activeUpdate?.error);
    const partialFailure = hasNewsErr !== hasActiveErr;

    if (hasNewsErr || hasActiveErr) {
      console.error("❌ Error updating is_paused for highlight:", {
        highlightId: cleanHighlightId,
        ownerEmail,
        newsError: newsUpdate?.error ?? null,
        activeError: activeUpdate?.error ?? null,
        partialFailure,
      });
      if (partialFailure) {
        const { invalidateAllHighlights, invalidateCachedUserCampaigns } = await import("@/lib/utils/cache");
        await Promise.all([
          invalidateCachedUserCampaigns(ownerEmail),
          invalidateAllHighlights().catch(() => {}),
          isRedisReady()
            ? redisConnection.del(`hl:meta:${cleanHighlightId}`).catch(() => {})
            : Promise.resolve(),
          isRedisReady() && typeof (redisConnection as any).incr === "function"
            ? redisConnection.incr("admin:campaigns:version").catch(() => {})
            : Promise.resolve(),
        ]);
      }
      return NextResponse.json(
        {
          error:
            newsUpdate?.error?.message ||
            activeUpdate?.error?.message ||
            "Failed to update highlight status across all tables.",
          ...(partialFailure ? { partialFailure: true } : {}),
        },
        { status: 500 }
      );
    }

    const { invalidateAllHighlights, invalidateCachedUserCampaigns } = await import("@/lib/utils/cache");
    await Promise.all([
      invalidateCachedUserCampaigns(ownerEmail),
      invalidateAllHighlights().catch(() => {}),
      isRedisReady()
        ? redisConnection.del(`hl:meta:${cleanHighlightId}`).catch(() => {})
        : Promise.resolve(),
      isRedisReady() && typeof (redisConnection as any).incr === "function"
        ? redisConnection.incr("admin:campaigns:version").catch(() => {})
        : Promise.resolve(),
    ]);

    return NextResponse.json({
      success: true,
      highlightId: cleanHighlightId,
      isPaused,
      message: isPaused ? "Highlight paused successfully." : "Highlight resumed successfully."
    });
  } catch (err: any) {
    console.error("❌ Error in /api/highlights/pause:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}

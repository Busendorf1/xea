import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { scanDeletePattern } from "@/lib/redis";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import { dispatchNotificationWebhook } from "@/lib/webhookDispatcher";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";

export const dynamic = "force-dynamic";

function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

function sanitizePostgrestSearch(raw: string): string {
  return raw.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();
}

async function invalidateTicketCaches() {
  try {
    await Promise.allSettled([
      scanDeletePattern("admin:tickets:*"),
      redisConnection.del("admin:overview:stats"),
      redisConnection.del("admin:overview:stats:v2"),
    ]);
  } catch {}
}

import { requireAdminAccess } from "@/lib/security/adminRbac";

export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

    const { searchParams } = new URL(req.url);
    const page = Math.max(0, parseSafeInt(searchParams.get("page"), 0));
    const limit = Math.min(Math.max(parseSafeInt(searchParams.get("limit"), 10), 1), 100);
    const search = sanitizePostgrestSearch(searchParams.get("search")?.trim() || "");
    const fresh = searchParams.get("fresh") === "true";

    const cacheKey = `admin:tickets:page:${page}:${limit}:${search.toLowerCase()}`;

    if (!fresh) {
      try {
        const cached = await redisConnection.get(cacheKey);
        if (cached) {
          return NextResponse.json({ ...JSON.parse(cached), cached: true }, {
            headers: {
              "Cache-Control": "private, max-age=15, stale-while-revalidate=30",
              "X-Cache": "HIT",
            },
          });
        }
      } catch (err) {
        console.warn("⚠️ Redis read error in /api/admin/help-tickets:", err);
      }
    }

    const dbClient = fresh ? supabaseAdmin : (supabaseReadOnly || supabaseAdmin);
    let query = dbClient
      .from("help_tickets")
      .select(
        "id, user_email, username, category, subject, message, status, admin_reply, replied_at, resolved_at, created_at",
        { count: "estimated" }
      );

    if (search) {
      const lower = search.toLowerCase();
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search);
      if (isUuid) {
        query = query.eq("id", search);
      } else if (lower.includes("@") && !lower.includes(" ")) {
        query = query.eq("user_email", lower);
      } else if (
        lower === "open" ||
        lower === "closed" ||
        lower === "replied" ||
        lower === "pending" ||
        lower === "resolved"
      ) {
        query = query.eq("status", lower);
      } else {
        query = query.or(`user_email.eq.${lower},category.eq.${lower}`);
      }
    }

    const { data, count, error } = await query
      .order("created_at", { ascending: false })
      .range(page * limit, (page + 1) * limit - 1);

    if (error) {
      console.error("❌ Error fetching help tickets:", error);
      return NextResponse.json({ error: "Failed to fetch help tickets" }, { status: 500 });
    }

    const payload = {
      tickets: data || [],
      count: count || 0,
      page,
      limit,
    };

    try {
      await redisConnection.set(cacheKey, JSON.stringify(payload), "EX", 30);
    } catch {}

    return NextResponse.json(payload);
  } catch (err) {
    console.error("❌ Unexpected error in GET /api/admin/help-tickets:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "tickets:manage");
    if (gate.response) return gate.response;
    const admin = gate.admin;

    const adminEmail = admin.email.toLowerCase();
    const body = await req.json();
    const { action, ticketId, replyText } = body;

    if (!ticketId) {
      return NextResponse.json({ error: "Missing ticketId" }, { status: 400 });
    }

    if (action === "close" || action === "resolve") {
      const now = new Date().toISOString();
      const { data: ticket, error: fetchErr } = await supabaseAdmin
        .from("help_tickets")
        .select("id, user_email, subject")
        .eq("id", ticketId)
        .single();

      if (fetchErr || !ticket) {
        return NextResponse.json({ error: "Ticket not found" }, { status: 404 });
      }

      const { error: updateErr } = await supabaseAdmin
        .from("help_tickets")
        .update({
          status: "closed",
          resolved_at: now,
        })
        .eq("id", ticketId);

      if (updateErr) {
        console.error("❌ Error updating ticket to closed:", updateErr);
        return NextResponse.json({ error: "Failed to close help ticket" }, { status: 500 });
      }

      if (ticket.user_email) {
        try {
          const notifRow = {
            user_email: ticket.user_email.toLowerCase().trim(),
            title: "Support Ticket Closed",
            message: `Your help request ("${ticket.subject || "Support Request"}") has been marked as CLOSED by our Help Center team and will be automatically deleted in 24 hours.`,
          };
          await supabaseAdmin.from("notifications").insert(notifRow);
          await invalidateUserNotificationCaches(notifRow.user_email);
          dispatchNotificationWebhook(notifRow).catch(() => {});
        } catch {}
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "close_help_ticket",
        targetId: String(ticketId),
        targetType: "help_ticket",
        reason: "Support ticket closed by admin",
        req,
      });
      await invalidateTicketCaches();

      return NextResponse.json({ success: true, status: "closed", resolved_at: now });
    }

    if (action === "delete") {
      const { data: ticketSnapshot } = await supabaseAdmin
        .from("help_tickets")
        .select("*")
        .eq("id", ticketId)
        .maybeSingle();

      if (ticketSnapshot) {
        const { archiveRowsToRecoveryTrash } = await import("@/lib/services/recoveryService");
        await archiveRowsToRecoveryTrash({
          actionType: "admin_delete_ticket",
          sourceTable: "help_tickets",
          rows: [ticketSnapshot],
          deletedBy: `admin:${adminEmail}`,
          reason: "Support ticket deleted by admin",
        });
      }

      const { error: deleteErr } = await supabaseAdmin
        .from("help_tickets")
        .delete()
        .eq("id", ticketId);

      if (deleteErr) {
        console.error("❌ Error deleting help ticket:", deleteErr);
        return NextResponse.json({ error: "Failed to delete help ticket" }, { status: 500 });
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "delete_help_ticket",
        targetId: String(ticketId),
        targetType: "help_ticket",
        reason: "Support ticket deleted by admin",
        req,
      });
      await invalidateTicketCaches();

      return NextResponse.json({ success: true });
    }

    if (action === "reply") {
      if (!replyText || !replyText.trim()) {
        return NextResponse.json({ error: "Reply text is required" }, { status: 400 });
      }

      const { error: replyErr } = await supabaseAdmin
        .from("help_tickets")
        .update({
          admin_reply: replyText.trim(),
          status: "replied",
          replied_at: new Date().toISOString(),
        })
        .eq("id", ticketId);

      if (replyErr) {
        console.error("❌ Error replying to help ticket:", replyErr);
        return NextResponse.json({ error: "Failed to save help ticket reply" }, { status: 500 });
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "reply_help_ticket",
        targetId: String(ticketId),
        targetType: "help_ticket",
        reason: replyText.trim().slice(0, 200),
        req,
      });
      await invalidateTicketCaches();

      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err) {
    console.error("❌ Unexpected error in POST /api/admin/help-tickets:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

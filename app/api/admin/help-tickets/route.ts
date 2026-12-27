import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { scanDeletePattern } from "@/lib/redis";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import { dispatchNotificationWebhook } from "@/lib/webhookDispatcher";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const ALLOWED_TICKET_STATUSES = new Set([
  "open",
  "closed",
  "replied",
  "pending",
  "resolved",
]);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TICKETS_PAGE = 1000;
const MAX_REPLY_TEXT_LENGTH = 2000;

function buildTicketSearchCacheToken(search: string): string | null {
  const lower = search.toLowerCase();
  if (!lower) return "all";
  if (ALLOWED_TICKET_STATUSES.has(lower)) return `st:${lower}`;
  if (lower.length > 256) return null;
  return `q:${crypto.createHash("sha256").update(lower).digest("hex").slice(0, 32)}`;
}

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
    const page = Math.min(MAX_TICKETS_PAGE, Math.max(0, parseSafeInt(searchParams.get("page"), 0)));
    const limit = Math.min(Math.max(parseSafeInt(searchParams.get("limit"), 10), 1), 100);
    const search = sanitizePostgrestSearch(searchParams.get("search")?.trim() || "");
    const fresh = searchParams.get("fresh") === "true";

    const searchToken = page <= 10 ? buildTicketSearchCacheToken(search) : null;
    const cacheKey = searchToken ? `admin:tickets:page:${page}:${limit}:${searchToken}` : null;

    if (!fresh && cacheKey) {
      try {
        const cached = await redisConnection.get(cacheKey);
        if (cached) {
          return NextResponse.json({ ...JSON.parse(cached), cached: true }, {
            headers: {
              ...NO_STORE_HEADERS,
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
      return NextResponse.json({ error: "Failed to fetch help tickets" }, { status: 500, headers: NO_STORE_HEADERS });
    }

    const payload = {
      tickets: data || [],
      count: count || 0,
      page,
      limit,
    };

    if (cacheKey) {
      try {
        await redisConnection.set(cacheKey, JSON.stringify(payload), "EX", 30);
      } catch {}
    }

    return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
  } catch (err) {
    console.error("❌ Unexpected error in GET /api/admin/help-tickets:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500, headers: NO_STORE_HEADERS });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "tickets:manage");
    if (gate.response) return gate.response;
    const admin = gate.admin;

    const adminEmail = admin.email.toLowerCase();
    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400, headers: NO_STORE_HEADERS });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request payload" }, { status: 400, headers: NO_STORE_HEADERS });
    }
    const { action, ticketId, replyText } = body;
    const cleanTicketId = typeof ticketId === "string" ? ticketId.trim() : "";

    if (!cleanTicketId || !UUID_REGEX.test(cleanTicketId)) {
      return NextResponse.json(
        { error: "A valid UUID ticketId is required" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (action === "close" || action === "resolve") {
      const now = new Date().toISOString();
      const { data: ticket, error: fetchErr } = await supabaseAdmin
        .from("help_tickets")
        .select("id, user_email, subject")
        .eq("id", cleanTicketId)
        .single();

      if (fetchErr || !ticket) {
        return NextResponse.json({ error: "Ticket not found" }, { status: 404, headers: NO_STORE_HEADERS });
      }

      const { error: updateErr } = await supabaseAdmin
        .from("help_tickets")
        .update({
          status: "closed",
          resolved_at: now,
        })
        .eq("id", cleanTicketId);

      if (updateErr) {
        console.error("❌ Error updating ticket to closed:", updateErr);
        return NextResponse.json({ error: "Failed to close help ticket" }, { status: 500, headers: NO_STORE_HEADERS });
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
        targetId: cleanTicketId,
        targetType: "help_ticket",
        reason: "Support ticket closed by admin",
        req,
      });
      await invalidateTicketCaches();

      return NextResponse.json({ success: true, status: "closed", resolved_at: now }, { headers: NO_STORE_HEADERS });
    }

    if (action === "delete") {
      const { data: ticketSnapshot, error: snapErr } = await supabaseAdmin
        .from("help_tickets")
        .select("*")
        .eq("id", cleanTicketId)
        .maybeSingle();

      if (snapErr) {
        console.error("❌ Error loading help ticket before delete:", snapErr);
        return NextResponse.json({ error: "Failed to load help ticket" }, { status: 500, headers: NO_STORE_HEADERS });
      }
      if (!ticketSnapshot) {
        return NextResponse.json({ error: "Ticket not found" }, { status: 404, headers: NO_STORE_HEADERS });
      }

      const { archiveRowsToRecoveryTrash } = await import("@/lib/services/recoveryService");
      const batchId = await archiveRowsToRecoveryTrash({
        actionType: "admin_delete_ticket",
        sourceTable: "help_tickets",
        rows: [ticketSnapshot],
        deletedBy: `admin:${adminEmail}`,
        reason: "Support ticket deleted by admin",
      });
      if (!batchId) {
        console.error("❌ Aborting help_ticket delete: recovery_trash archival returned null", {
          ticketId: cleanTicketId,
        });
        return NextResponse.json(
          { error: "Failed to archive support ticket before deletion" },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }

      const { data: deletedRow, error: deleteErr } = await supabaseAdmin
        .from("help_tickets")
        .delete()
        .eq("id", cleanTicketId)
        .select("id")
        .maybeSingle();

      if (deleteErr) {
        console.error("❌ Error deleting help ticket:", deleteErr);
        return NextResponse.json({ error: "Failed to delete help ticket" }, { status: 500, headers: NO_STORE_HEADERS });
      }
      if (!deletedRow) {
        return NextResponse.json({ error: "Ticket not found" }, { status: 404, headers: NO_STORE_HEADERS });
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "delete_help_ticket",
        targetId: cleanTicketId,
        targetType: "help_ticket",
        reason: "Support ticket deleted by admin",
        req,
      });
      await invalidateTicketCaches();

      return NextResponse.json({ success: true }, { headers: NO_STORE_HEADERS });
    }

    if (action === "reply") {
      if (typeof replyText !== "string" || !replyText.trim()) {
        return NextResponse.json({ error: "Reply text is required" }, { status: 400, headers: NO_STORE_HEADERS });
      }
      const cleanReply = replyText.trim();
      if (cleanReply.length > MAX_REPLY_TEXT_LENGTH) {
        return NextResponse.json(
          { error: `Reply text cannot exceed ${MAX_REPLY_TEXT_LENGTH} characters` },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const { data: existingTicket, error: existingErr } = await supabaseAdmin
        .from("help_tickets")
        .select("id, status")
        .eq("id", cleanTicketId)
        .maybeSingle();

      if (existingErr) {
        console.error("❌ Error loading help ticket before reply:", existingErr);
        return NextResponse.json({ error: "Failed to load help ticket" }, { status: 500, headers: NO_STORE_HEADERS });
      }
      if (!existingTicket) {
        return NextResponse.json({ error: "Ticket not found" }, { status: 404, headers: NO_STORE_HEADERS });
      }
      if (String(existingTicket.status || "").toLowerCase() === "closed") {
        return NextResponse.json(
          { error: "Cannot reply to a closed support ticket" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const { data: updatedRow, error: replyErr } = await supabaseAdmin
        .from("help_tickets")
        .update({
          admin_reply: cleanReply,
          status: "replied",
          replied_at: new Date().toISOString(),
        })
        .eq("id", cleanTicketId)
        .neq("status", "closed")
        .select("id")
        .maybeSingle();

      if (replyErr) {
        console.error("❌ Error replying to help ticket:", replyErr);
        return NextResponse.json({ error: "Failed to save help ticket reply" }, { status: 500, headers: NO_STORE_HEADERS });
      }
      if (!updatedRow) {
        return NextResponse.json({ error: "Ticket not found or already closed" }, { status: 404, headers: NO_STORE_HEADERS });
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "reply_help_ticket",
        targetId: cleanTicketId,
        targetType: "help_ticket",
        reason: `Admin replied to support ticket (${cleanReply.length} chars)`,
        newState: { replyLength: cleanReply.length, status: "replied" },
        req,
      });
      await invalidateTicketCaches();

      return NextResponse.json({ success: true }, { headers: NO_STORE_HEADERS });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400, headers: NO_STORE_HEADERS });
  } catch (err) {
    console.error("❌ Unexpected error in POST /api/admin/help-tickets:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500, headers: NO_STORE_HEADERS });
  }
}

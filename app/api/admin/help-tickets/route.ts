import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection from "@/lib/redis";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import { dispatchNotificationWebhook } from "@/lib/webhookDispatcher";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import { requireAdminAccess } from "@/lib/security/adminRbac";
import {
  HELP_CATEGORIES,
  HELP_HISTORY_MAX_EVENTS,
  HELP_MAX_MESSAGE_LENGTH,
  HELP_MAX_RESOLUTION_NOTE_LENGTH,
  HELP_PRIORITY_SET,
  HELP_STATUS_SET,
  decodeTicketCursor,
  encodeTicketCursor,
  formatTicketReferenceFallback,
  hasDisallowedHelpMarkup,
  isSchemaCompatibilityError,
  isValidTicketUuid,
  normalizeTicketPriority,
  normalizeTicketStatus,
} from "@/lib/helpcenter/constants";
import {
  ASSIGNABLE_ADMINS_CACHE_KEY,
  getAdminTicketsCacheVersion,
  invalidateAdminHelpTicketCaches,
  invalidateUserHelpTicketCache,
} from "@/lib/helpcenter/cache";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const MAX_TICKETS_PAGE = 1000;
const MAX_REPLY_TEXT_LENGTH = HELP_MAX_MESSAGE_LENGTH;
const STATUS_COUNTS_CACHE_KEY = "admin:tickets:counts:v1";

const ADMIN_TICKET_FULL_COLS =
  "id, reference_code, user_email, name, username, category, priority, subject, message, status, admin_reply, resolution_note, assigned_admin_email, replied_at, resolved_at, status_updated_at, updated_at, last_reply_at, last_reply_by, reply_count, client_type, preferred_language, metadata, created_at";

const ADMIN_TICKET_LEGACY_COLS =
  "id, user_email, username, category, subject, message, status, admin_reply, replied_at, resolved_at, created_at";

const ADMIN_EVENT_COLS =
  "id, ticket_id, actor_type, actor_email, actor_label, event_type, from_status, to_status, message, is_internal, metadata, created_at";

const STATUS_DISPLAY_LABELS: Record<string, string> = {
  open: "Open",
  in_progress: "In Progress",
  pending: "Pending",
  replied: "Replied",
  resolved: "Resolved",
  closed: "Closed",
  reopened: "Reopened",
};

function normalizeStatusSearchToken(raw: string): string {
  return raw.toLowerCase().trim().replace(/[\s-]+/g, "_");
}

function buildTicketSearchCacheToken(search: string): string | null {
  const lower = search.toLowerCase();
  if (!lower) return "all";
  const statusCandidate = normalizeStatusSearchToken(lower);
  if (HELP_STATUS_SET.has(statusCandidate)) return `st:${statusCandidate}`;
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

const CATEGORY_BY_LOWER = new Map<string, string>(
  HELP_CATEGORIES.map((c) => [c.toLowerCase(), c])
);
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function hasDisallowedMarkup(text: string): boolean {
  return hasDisallowedHelpMarkup(text);
}

function decorateAdminTicket(row: Record<string, any>): Record<string, any> {
  return {
    ...row,
    reference_code: row.reference_code || formatTicketReferenceFallback(row.id),
    priority: normalizeTicketPriority(row.priority),
    status: normalizeTicketStatus(row.status),
    reply_count: Number(row.reply_count || (row.admin_reply ? 1 : 0)) || 0,
  };
}

async function notifyTicketUser(params: {
  userEmail?: string | null;
  title: string;
  message: string;
}) {
  const cleanUser = String(params.userEmail || "").toLowerCase().trim();
  if (!cleanUser) return;
  try {
    const notifRow = {
      user_email: cleanUser,
      title: params.title,
      message: params.message,
    };
    await supabaseAdmin.from("notifications").insert(notifRow);
    await invalidateUserNotificationCaches(cleanUser);
    dispatchNotificationWebhook(notifRow).catch(() => {});
  } catch {}
}

async function bestEffortLogTicketEvent(params: {
  ticketId: string;
  actorType: "admin" | "system";
  actorEmail: string;
  actorLabel: string;
  eventType: string;
  fromStatus?: string | null;
  toStatus?: string | null;
  message?: string | null;
  isInternal?: boolean;
  metadata?: Record<string, unknown>;
}) {
  try {
    await supabaseAdmin.from("help_ticket_events").insert([
      {
        ticket_id: params.ticketId,
        actor_type: params.actorType,
        actor_email: params.actorEmail,
        actor_label: params.actorLabel,
        event_type: params.eventType,
        from_status: params.fromStatus ?? null,
        to_status: params.toStatus ?? null,
        message: params.message ?? null,
        is_internal: Boolean(params.isInternal),
        metadata: params.metadata ?? {},
      },
    ]);
  } catch {}
}

function buildFallbackEvents(ticket: Record<string, any>) {
  const events: Array<Record<string, any>> = [
    {
      id: `evt-created-${ticket.id}`,
      ticket_id: ticket.id,
      actor_type: "user",
      actor_email: ticket.user_email,
      actor_label: ticket.username || "User",
      event_type: "created",
      from_status: null,
      to_status: "open",
      message: ticket.message,
      is_internal: false,
      metadata: { category: ticket.category },
      created_at: ticket.created_at,
    },
  ];
  if (ticket.admin_reply) {
    events.push({
      id: `evt-reply-${ticket.id}`,
      ticket_id: ticket.id,
      actor_type: "admin",
      actor_email: ticket.assigned_admin_email || null,
      actor_label: "Support Team",
      event_type: "admin_reply",
      from_status: null,
      to_status: "replied",
      message: ticket.admin_reply,
      is_internal: false,
      metadata: {},
      created_at: ticket.replied_at || ticket.updated_at || ticket.created_at,
    });
  }
  if (ticket.resolved_at && (ticket.status === "resolved" || ticket.status === "closed")) {
    events.push({
      id: `evt-res-${ticket.id}`,
      ticket_id: ticket.id,
      actor_type: "admin",
      actor_email: ticket.assigned_admin_email || null,
      actor_label: "Support Team",
      event_type: ticket.status === "resolved" ? "resolved" : "closed",
      from_status: null,
      to_status: ticket.status,
      message: ticket.resolution_note || null,
      is_internal: false,
      metadata: {},
      created_at: ticket.resolved_at,
    });
  }
  return events;
}

async function fetchAdminStatusCounts(dbClient: any, fresh: boolean) {
  if (!fresh) {
    try {
      const cached = await redisConnection.get(STATUS_COUNTS_CACHE_KEY);
      if (cached) return JSON.parse(cached);
    } catch {}
  }

  let counts: Record<string, any> | null = null;
  if (typeof dbClient.rpc === "function") {
    try {
      const rpcRes = await dbClient.rpc("get_help_ticket_status_counts");
      if (!rpcRes?.error && rpcRes?.data && typeof rpcRes.data === "object") {
        counts = rpcRes.data;
      }
    } catch {}
  }

  if (counts && !counts.degraded) {
    try {
      await redisConnection.set(STATUS_COUNTS_CACHE_KEY, JSON.stringify(counts), "EX", 30);
    } catch {}
  }
  return counts;
}

async function fetchAssignableAdmins(dbClient: any, currentAdminEmail: string): Promise<string[]> {
  const cleanCurrent = currentAdminEmail.toLowerCase().trim();
  const admins = new Set<string>(cleanCurrent ? [cleanCurrent] : []);
  try {
    const cached = await redisConnection.get(ASSIGNABLE_ADMINS_CACHE_KEY);
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          const email = String(entry || "").toLowerCase().trim();
          if (email && SIMPLE_EMAIL_RE.test(email)) admins.add(email);
        }
        return Array.from(admins).sort();
      }
    }
  } catch {}
  try {
    const res = await dbClient
      .from("admin_roles")
      .select("email, role, is_active")
      .eq("is_active", true)
      .in("role", ["L3_FINANCE_RISK", "L4_SUPER_ADMIN"])
      .limit(100);
    if (!res?.error && Array.isArray(res?.data)) {
      const dbAdmins: string[] = [];
      for (const row of res.data) {
        const email = String(row?.email || "").toLowerCase().trim();
        if (email && SIMPLE_EMAIL_RE.test(email)) {
          admins.add(email);
          dbAdmins.push(email);
        }
      }
      try {
        await redisConnection.set(ASSIGNABLE_ADMINS_CACHE_KEY, JSON.stringify(dbAdmins), "EX", 60);
      } catch {}
    }
  } catch {}
  return Array.from(admins).sort();
}

export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;
    const currentAdminEmail = gate.admin.email.toLowerCase().trim();

    const { searchParams } = new URL(req.url);
    const fresh = searchParams.get("fresh") === "true";
    const dbClient = fresh ? supabaseAdmin : supabaseReadOnly || supabaseAdmin;

    // Inline full history fetch for a single ticket (includes internal notes)
    const ticketIdParam = searchParams.get("ticketId")?.trim() || "";
    if (ticketIdParam) {
      if (!isValidTicketUuid(ticketIdParam)) {
        return NextResponse.json(
          { error: "A valid UUID ticketId is required" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      let tRes = await dbClient
        .from("help_tickets")
        .select(ADMIN_TICKET_FULL_COLS)
        .eq("id", ticketIdParam)
        .maybeSingle();

      if (tRes?.error && isSchemaCompatibilityError(tRes.error)) {
        tRes = await dbClient
          .from("help_tickets")
          .select(ADMIN_TICKET_LEGACY_COLS)
          .eq("id", ticketIdParam)
          .maybeSingle();
      }
      if (tRes?.error) {
        console.error("Error loading admin ticket detail:", tRes.error);
        return NextResponse.json(
          { error: "Failed to load ticket history" },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }
      if (!tRes?.data) {
        return NextResponse.json(
          { error: "Ticket not found" },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }

      const decorated = decorateAdminTicket(tRes.data);
      let events: Array<Record<string, any>> = [];
      let historyAvailable = true;
      let historyTruncated = false;
      const evRes = await dbClient
        .from("help_ticket_events")
        .select(ADMIN_EVENT_COLS)
        .eq("ticket_id", ticketIdParam)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(HELP_HISTORY_MAX_EVENTS + 1);

      if (evRes?.error) {
        historyAvailable = false;
        events = buildFallbackEvents(decorated);
      } else if (Array.isArray(evRes?.data) && evRes.data.length > 0) {
        historyTruncated = evRes.data.length > HELP_HISTORY_MAX_EVENTS;
        const newestBounded = historyTruncated
          ? evRes.data.slice(0, HELP_HISTORY_MAX_EVENTS)
          : evRes.data;
        events = newestBounded.slice().reverse();
      } else {
        events = buildFallbackEvents(decorated);
      }

      return NextResponse.json(
        {
          ticket: decorated,
          events,
          historyAvailable,
          historyTruncated,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    const page = Math.min(MAX_TICKETS_PAGE, Math.max(0, parseSafeInt(searchParams.get("page"), 0)));
    const limit = Math.min(Math.max(parseSafeInt(searchParams.get("limit"), 10), 1), 100);
    const search = sanitizePostgrestSearch(searchParams.get("search")?.trim() || "");
    const statusParam = normalizeStatusSearchToken(searchParams.get("status") || "");
    const statusFilter = HELP_STATUS_SET.has(statusParam) ? statusParam : "";
    const priorityParam = (searchParams.get("priority") || "").trim().toLowerCase();
    const priorityFilter = HELP_PRIORITY_SET.has(priorityParam) ? priorityParam : "";
    const categoryFilter = sanitizePostgrestSearch(searchParams.get("category")?.trim() || "").slice(0, 80);
    const rawAssigneeParam = (searchParams.get("assignee") || "").trim().toLowerCase();
    let assigneeMode: "" | "unassigned" | "email" = "";
    let assigneeEmailFilter = "";
    if (rawAssigneeParam === "unassigned") {
      assigneeMode = "unassigned";
    } else if (rawAssigneeParam === "me") {
      assigneeMode = "email";
      assigneeEmailFilter = currentAdminEmail;
    } else if (
      rawAssigneeParam &&
      rawAssigneeParam.length <= 200 &&
      SIMPLE_EMAIL_RE.test(rawAssigneeParam)
    ) {
      assigneeMode = "email";
      assigneeEmailFilter = rawAssigneeParam;
    }
    const cursorRaw = searchParams.get("cursor")?.trim() || "";
    const cursor = cursorRaw ? decodeTicketCursor(cursorRaw) : null;
    if (cursorRaw && !cursor) {
      return NextResponse.json(
        { error: "Invalid cursor" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const includeCounts = searchParams.get("counts") === "true";
    const includeAssignees = searchParams.get("includeAssignees") === "true";

    const searchToken = page <= 10 && !cursor ? buildTicketSearchCacheToken(search) : null;
    const extraSuffixParts: string[] = [];
    if (statusFilter) extraSuffixParts.push(`f:${statusFilter}`);
    if (priorityFilter) extraSuffixParts.push(`p:${priorityFilter}`);
    if (categoryFilter) {
      extraSuffixParts.push(
        `c:${crypto.createHash("sha256").update(categoryFilter.toLowerCase()).digest("hex").slice(0, 12)}`
      );
    }
    if (assigneeMode === "unassigned") {
      extraSuffixParts.push("a:none");
    } else if (assigneeMode === "email" && assigneeEmailFilter) {
      extraSuffixParts.push(
        `a:${crypto.createHash("sha256").update(assigneeEmailFilter).digest("hex").slice(0, 12)}`
      );
    }
    if (includeCounts) extraSuffixParts.push("cnt");
    const extraSuffix = extraSuffixParts.length > 0 ? `:${extraSuffixParts.join(":")}` : "";
    const cacheVersion = searchToken ? await getAdminTicketsCacheVersion() : "0";
    const cacheKey = searchToken
      ? `admin:tickets:page:v${cacheVersion}:${page}:${limit}:${searchToken}${extraSuffix}`
      : null;

    if (!fresh && cacheKey) {
      try {
        const cached = await redisConnection.get(cacheKey);
        if (cached) {
          const assignableAdmins = includeAssignees
            ? await fetchAssignableAdmins(dbClient, currentAdminEmail)
            : undefined;
          return NextResponse.json(
            {
              ...JSON.parse(cached),
              currentAdminEmail,
              ...(assignableAdmins ? { assignableAdmins } : {}),
              cached: true,
            },
            {
              headers: {
                ...NO_STORE_HEADERS,
                "X-Cache": "HIT",
              },
            }
          );
        }
      } catch (err) {
        console.warn("Redis read error in /api/admin/help-tickets:", err);
      }
    }

    const executeQuery = async (cols: string) => {
      const isFullCols = cols === ADMIN_TICKET_FULL_COLS;
      let query = dbClient
        .from("help_tickets")
        .select(cols, { count: "estimated" });

      if (statusFilter) {
        query = query.eq("status", statusFilter);
      }
      if (priorityFilter && isFullCols) {
        query = query.eq("priority", priorityFilter);
      }
      if (categoryFilter) {
        query = query.eq("category", categoryFilter);
      }
      if (isFullCols && assigneeMode === "unassigned") {
        query = query.is("assigned_admin_email", null);
      } else if (isFullCols && assigneeMode === "email" && assigneeEmailFilter) {
        query = query.eq("assigned_admin_email", assigneeEmailFilter);
      }

      if (search) {
        const lower = search.toLowerCase();
        const statusCandidate = normalizeStatusSearchToken(lower);
        const isUuid =
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search);
        const refMatch = search.match(/^sup-([a-z0-9]{6,12})$/i);
        const refHex8 = refMatch && /^[0-9a-f]{8}$/i.test(refMatch[1]) ? refMatch[1].toLowerCase() : null;
        if (isUuid) {
          query = query.eq("id", search);
        } else if (refMatch) {
          const upperRef = search.toUpperCase();
          if (refHex8) {
            const minUuid = `${refHex8}-0000-0000-0000-000000000000`;
            const maxUuid = `${refHex8}-ffff-ffff-ffff-ffffffffffff`;
            if (isFullCols) {
              query = query.or(
                `reference_code.eq.${upperRef},and(reference_code.is.null,id.gte.${minUuid},id.lte.${maxUuid})`
              );
            } else {
              query = query.gte("id", minUuid).lte("id", maxUuid);
            }
          } else if (isFullCols) {
            query = query.eq("reference_code", upperRef);
          } else {
            query = query.eq("id", "00000000-0000-0000-0000-000000000000");
          }
        } else if (lower.includes("@") && !lower.includes(" ")) {
          query = query.eq("user_email", lower);
        } else if (HELP_STATUS_SET.has(statusCandidate)) {
          query = query.eq("status", statusCandidate);
        } else if (CATEGORY_BY_LOWER.has(lower)) {
          query = query.eq("category", CATEGORY_BY_LOWER.get(lower)!);
        } else {
          query = query.or(`user_email.eq.${lower},category.eq.${search}`);
        }
      }

      if (cursor) {
        query = query
          .or(
            `created_at.lt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.lt.${cursor.id})`
          )
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .limit(limit + 1);
        return query;
      }

      // Fetch limit + 1 rows so non-cursor hasMore never relies on stale estimated reltuples count
      return query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(page * limit, page * limit + limit);
    };

    const refMatchCheck = search ? search.match(/^sup-([a-z0-9]{6,12})$/i) : null;
    const refSearchRequiresFullSchema = Boolean(
      refMatchCheck && !/^[0-9a-f]{8}$/i.test(refMatchCheck[1])
    );

    let qRes = await executeQuery(ADMIN_TICKET_FULL_COLS);
    if (qRes?.error && isSchemaCompatibilityError(qRes.error)) {
      if (priorityFilter || assigneeMode || refSearchRequiresFullSchema) {
        return NextResponse.json(
          {
            error: refSearchRequiresFullSchema
              ? "Full reference code search requires the latest help center migration."
              : "Priority and assignee filters require the latest help center migration.",
          },
          { status: 503, headers: NO_STORE_HEADERS }
        );
      }
      qRes = await executeQuery(ADMIN_TICKET_LEGACY_COLS);
    }

    if (qRes?.error) {
      console.error("Error fetching help tickets:", qRes.error);
      return NextResponse.json(
        { error: "Failed to fetch help tickets" },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    const rawRows = Array.isArray(qRes?.data) ? qRes.data : [];
    const hasMore = rawRows.length > limit;
    const slicedRows = hasMore ? rawRows.slice(0, limit) : rawRows;
    const tickets = slicedRows.map((row: Record<string, any>) => decorateAdminTicket(row));
    const last = tickets.at(-1);
    const nextCursor =
      hasMore && last?.created_at && last?.id
        ? encodeTicketCursor(last.created_at, last.id)
        : null;

    const estimatedCount = Math.max(0, Number(qRes?.count || 0) || 0);
    const minKnownCount = cursor
      ? slicedRows.length
      : page * limit + slicedRows.length + (hasMore ? 1 : 0);
    const safeCount = Math.max(estimatedCount, minKnownCount);

    const [statusCounts, assignableAdmins] = await Promise.all([
      includeCounts ? fetchAdminStatusCounts(dbClient, fresh) : Promise.resolve(undefined),
      includeAssignees ? fetchAssignableAdmins(dbClient, currentAdminEmail) : Promise.resolve(undefined),
    ]);

    const cachePayload: Record<string, any> = {
      tickets,
      count: safeCount,
      page,
      limit,
      hasMore,
      nextCursor,
    };
    if (statusCounts !== undefined) {
      cachePayload.statusCounts = statusCounts;
    }

    if (cacheKey && !(includeCounts && (!statusCounts || statusCounts.degraded))) {
      try {
        await redisConnection.set(cacheKey, JSON.stringify(cachePayload), "EX", 30);
      } catch {}
    }

    return NextResponse.json(
      {
        ...cachePayload,
        currentAdminEmail,
        ...(assignableAdmins ? { assignableAdmins } : {}),
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("Unexpected error in GET /api/admin/help-tickets:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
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
      return NextResponse.json(
        { error: "Invalid JSON payload" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json(
        { error: "Invalid request payload" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const { action, ticketId, ticketIds, replyText, status, priority, resolutionNote, noteText, assignedAdminEmail } =
      body;

    if (action === "bulk_update") {
      if (!Array.isArray(ticketIds) || ticketIds.length === 0) {
        return NextResponse.json(
          { error: "Select at least one ticket." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const uniqueIds = Array.from(
        new Set(
          ticketIds
            .map((v: unknown) => (typeof v === "string" ? v.trim() : ""))
            .filter(Boolean)
        )
      );
      if (uniqueIds.length === 0 || uniqueIds.length > 50 || uniqueIds.some((id) => !isValidTicketUuid(id))) {
        return NextResponse.json(
          { error: "Provide 1 to 50 valid ticket UUIDs." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      if (status !== undefined && status !== null && typeof status !== "string") {
        return NextResponse.json(
          { error: "Invalid ticket status" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (priority !== undefined && priority !== null && typeof priority !== "string") {
        return NextResponse.json(
          { error: "Invalid ticket priority" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (
        assignedAdminEmail !== undefined &&
        assignedAdminEmail !== null &&
        typeof assignedAdminEmail !== "string"
      ) {
        return NextResponse.json(
          { error: "Assigned admin email must be a string" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (
        resolutionNote !== undefined &&
        resolutionNote !== null &&
        typeof resolutionNote !== "string"
      ) {
        return NextResponse.json(
          { error: "Resolution note must be a string" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const nextStatus =
        typeof status === "string" && status.trim() ? status.trim().toLowerCase() : "";
      const nextPriority =
        typeof priority === "string" && priority.trim() ? priority.trim().toLowerCase() : "";
      const cleanAssignee =
        typeof assignedAdminEmail === "string"
          ? assignedAdminEmail.toLowerCase().trim()
          : undefined;

      if (nextStatus && !HELP_STATUS_SET.has(nextStatus)) {
        return NextResponse.json(
          { error: "Invalid ticket status" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (nextPriority && !HELP_PRIORITY_SET.has(nextPriority)) {
        return NextResponse.json(
          { error: "Invalid ticket priority" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (cleanAssignee && (cleanAssignee.length > 200 || !SIMPLE_EMAIL_RE.test(cleanAssignee))) {
        return NextResponse.json(
          { error: "Assigned admin email must be valid" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const hasResolutionNote = typeof resolutionNote === "string";
      const trimmedNote = hasResolutionNote ? resolutionNote.trim() : "";
      if (trimmedNote.length > HELP_MAX_RESOLUTION_NOTE_LENGTH) {
        return NextResponse.json(
          {
            error: `Resolution note cannot exceed ${HELP_MAX_RESOLUTION_NOTE_LENGTH} characters`,
          },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const cleanNote = trimmedNote;
      if (cleanNote && hasDisallowedMarkup(cleanNote)) {
        return NextResponse.json(
          { error: "Note contains disallowed content" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (!nextStatus && !nextPriority && cleanAssignee === undefined && !hasResolutionNote) {
        return NextResponse.json(
          { error: "Provide status, priority, assignee, or resolution note to bulk update." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const updatedIds: string[] = [];
      const failedIds: string[] = [];
      let schemaUnavailableCount = 0;
      const affectedEmails = new Set<string>();
      const label = nextStatus ? STATUS_DISPLAY_LABELS[nextStatus] || nextStatus : "";
      const now = new Date().toISOString();

      const BULK_CONCURRENCY = 8;
      const processBulkTicket = async (id: string) => {
        try {
          let handled = false;
          if (typeof (supabaseAdmin as any).rpc === "function") {
            const rpcRes = await (supabaseAdmin as any).rpc("update_help_ticket_status_atomic", {
              p_ticket_id: id,
              p_actor_type: "admin",
              p_actor_email: adminEmail,
              p_new_status: nextStatus || null,
              p_priority: nextPriority || null,
              p_assigned_admin_email: cleanAssignee !== undefined ? cleanAssignee : null,
              p_resolution_note: hasResolutionNote ? cleanNote : null,
            });
            if (!rpcRes?.error && rpcRes?.data && typeof rpcRes.data === "object") {
              const d = rpcRes.data as Record<string, any>;
              if (d.success === false) {
                failedIds.push(id);
              } else {
                updatedIds.push(id);
                const uEmail = String(d.ticket?.user_email || "").toLowerCase().trim();
                if (uEmail) affectedEmails.add(uEmail);
                if (uEmail && d.statusChanged && nextStatus) {
                  await notifyTicketUser({
                    userEmail: uEmail,
                    title: `Support Ticket Updated: ${label}`,
                    message: `Your help request ("${d.ticket?.subject || "Support Request"}") status is now ${label}.${cleanNote ? ` Note: ${cleanNote}` : ""}`,
                  });
                }
              }
              handled = true;
            } else if (rpcRes?.error && !isSchemaCompatibilityError(rpcRes.error)) {
              failedIds.push(id);
              handled = true;
            }
          }

          if (!handled) {
            // Do not silently drop priority, assignee, or resolution note updates on pre-migration schemas
            if (!nextStatus || nextPriority || cleanAssignee !== undefined || hasResolutionNote) {
              schemaUnavailableCount++;
              failedIds.push(id);
              return;
            }
            const { data: existingRow, error: existErr } = await supabaseAdmin
              .from("help_tickets")
              .select("id, status, resolved_at, user_email, subject")
              .eq("id", id)
              .maybeSingle();
            if (existErr || !existingRow) {
              failedIds.push(id);
              return;
            }
            const prevStatusNorm = normalizeTicketStatus(existingRow.status);
            const patch: Record<string, any> = { status: nextStatus };
            if (nextStatus === "resolved" || nextStatus === "closed") {
              if (prevStatusNorm !== nextStatus || !existingRow.resolved_at) {
                patch.resolved_at = now;
              }
            } else {
              patch.resolved_at = null;
            }
            const { data: updRow, error: uErr } = await supabaseAdmin
              .from("help_tickets")
              .update(patch)
              .eq("id", id)
              .select("id, user_email, subject")
              .maybeSingle();
            if (uErr || !updRow) {
              failedIds.push(id);
            } else {
              updatedIds.push(id);
              const uEmail = String(updRow.user_email || "").toLowerCase().trim();
              if (uEmail) {
                affectedEmails.add(uEmail);
                if (prevStatusNorm !== nextStatus) {
                  await notifyTicketUser({
                    userEmail: uEmail,
                    title: `Support Ticket Updated: ${label}`,
                    message: `Your help request ("${updRow.subject || "Support Request"}") status is now ${label}.`,
                  });
                }
              }
            }
          }
        } catch (err) {
          console.error(`Error processing bulk_update ticket ${id}:`, err);
          failedIds.push(id);
        }
      };

      for (let i = 0; i < uniqueIds.length; i += BULK_CONCURRENCY) {
        const chunk = uniqueIds.slice(i, i + BULK_CONCURRENCY);
        await Promise.all(chunk.map((id) => processBulkTicket(id)));
      }

      if (updatedIds.length > 0) {
        await recordAdminAuditTrail({
          adminEmail,
          action: "bulk_update_help_tickets",
          targetId: updatedIds.join(",").slice(0, 200),
          targetType: "help_ticket",
          reason: `Bulk updated ${updatedIds.length}/${uniqueIds.length} tickets (status=${nextStatus || "unchanged"}, priority=${nextPriority || "unchanged"}, assignee=${cleanAssignee !== undefined ? cleanAssignee || "unassigned" : "unchanged"}${hasResolutionNote ? `, note=${cleanNote.length} chars` : ""})`,
          newState: {
            updatedCount: updatedIds.length,
            failedCount: failedIds.length,
            ...(schemaUnavailableCount > 0 ? { schemaUnavailableCount } : {}),
            status: nextStatus || undefined,
            priority: nextPriority || undefined,
            assignedAdminEmail: cleanAssignee !== undefined ? cleanAssignee || null : undefined,
            ...(hasResolutionNote ? { noteLength: cleanNote.length } : {}),
          },
          req,
        });
        await Promise.allSettled([
          invalidateAdminHelpTicketCaches(),
          ...Array.from(affectedEmails).map((email) => invalidateUserHelpTicketCache(email)),
        ]);
      }

      const allSchemaUnavailable =
        updatedIds.length === 0 && schemaUnavailableCount === uniqueIds.length;
      return NextResponse.json(
        {
          success: updatedIds.length > 0,
          updatedCount: updatedIds.length,
          failedCount: failedIds.length,
          updatedIds,
          failedIds,
          ...(schemaUnavailableCount > 0 ? { schemaUnavailableCount } : {}),
          ...(updatedIds.length === 0
            ? {
                error: allSchemaUnavailable
                  ? "Priority, assignee, and resolution note bulk updates require the latest help center migration."
                  : schemaUnavailableCount > 0
                  ? `No tickets could be updated (${schemaUnavailableCount} ${
                      schemaUnavailableCount === 1 ? "requires" : "require"
                    } the latest help center migration).`
                  : "No tickets could be updated.",
              }
            : {}),
        },
        {
          status: updatedIds.length > 0 ? 200 : allSchemaUnavailable ? 503 : 500,
          headers: NO_STORE_HEADERS,
        }
      );
    }

    const cleanTicketId = typeof ticketId === "string" ? ticketId.trim() : "";

    if (!cleanTicketId || !isValidTicketUuid(cleanTicketId)) {
      return NextResponse.json(
        { error: "A valid UUID ticketId is required" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (action === "close" || action === "resolve" || action === "reopen") {
      const targetStatus =
        action === "close" ? "closed" : action === "resolve" ? "resolved" : "reopened";
      if (
        resolutionNote !== undefined &&
        resolutionNote !== null &&
        typeof resolutionNote !== "string"
      ) {
        return NextResponse.json(
          { error: "Resolution note must be a string" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const hasResolutionNote = typeof resolutionNote === "string";
      const trimmedNote = hasResolutionNote ? resolutionNote.trim() : "";
      if (trimmedNote.length > HELP_MAX_RESOLUTION_NOTE_LENGTH) {
        return NextResponse.json(
          {
            error: `Resolution note cannot exceed ${HELP_MAX_RESOLUTION_NOTE_LENGTH} characters`,
          },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const cleanNote = trimmedNote;
      if (cleanNote && hasDisallowedMarkup(cleanNote)) {
        return NextResponse.json(
          { error: "Resolution note contains disallowed content" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const now = new Date().toISOString();
      let updatedTicket: Record<string, any> | null = null;
      let usedRpc = false;
      let statusChanged = true;
      let resolutionNoteSaved = true;
      let effectiveResolvedAt: string | null = targetStatus === "reopened" ? null : now;

      if (typeof (supabaseAdmin as any).rpc === "function") {
        const rpcRes = await (supabaseAdmin as any).rpc("update_help_ticket_status_atomic", {
          p_ticket_id: cleanTicketId,
          p_actor_type: "admin",
          p_actor_email: adminEmail,
          p_new_status: targetStatus,
          p_priority: null,
          p_assigned_admin_email: null,
          p_resolution_note: hasResolutionNote ? cleanNote : null,
        });
        if (!rpcRes?.error && rpcRes?.data && typeof rpcRes.data === "object") {
          const d = rpcRes.data as Record<string, any>;
          if (d.success === false) {
            return NextResponse.json(
              { error: d.error || "Ticket not found" },
              { status: d.code === "NOT_FOUND" ? 404 : 400, headers: NO_STORE_HEADERS }
            );
          }
          updatedTicket = d.ticket ? decorateAdminTicket(d.ticket) : null;
          statusChanged = d.statusChanged !== false;
          usedRpc = true;
        } else if (rpcRes?.error && !isSchemaCompatibilityError(rpcRes.error)) {
          console.error(`Error in update_help_ticket_status_atomic (${targetStatus}):`, rpcRes.error);
          return NextResponse.json(
            { error: `Failed to update help ticket to ${targetStatus}` },
            { status: 500, headers: NO_STORE_HEADERS }
          );
        }
      }

      let targetUserEmail: string | null = updatedTicket?.user_email || null;
      let targetSubject: string = updatedTicket?.subject || "Support Request";

      if (!usedRpc) {
        const { data: ticket, error: fetchErr } = await supabaseAdmin
          .from("help_tickets")
          .select("id, user_email, subject, status, resolved_at")
          .eq("id", cleanTicketId)
          .maybeSingle();

        if (fetchErr) {
          console.error(`Error loading help ticket in ${targetStatus} fallback:`, fetchErr);
          return NextResponse.json(
            { error: "Failed to load help ticket" },
            { status: 500, headers: NO_STORE_HEADERS }
          );
        }
        if (!ticket) {
          return NextResponse.json(
            { error: "Ticket not found" },
            { status: 404, headers: NO_STORE_HEADERS }
          );
        }

        targetUserEmail = ticket.user_email || null;
        targetSubject = ticket.subject || "Support Request";
        statusChanged = normalizeTicketStatus(ticket.status) !== targetStatus;

        const updateFields: Record<string, any> = {
          status: targetStatus,
        };
        if (targetStatus === "reopened") {
          updateFields.resolved_at = null;
          effectiveResolvedAt = null;
        } else if (statusChanged || !ticket.resolved_at) {
          updateFields.resolved_at = now;
          effectiveResolvedAt = now;
        } else {
          effectiveResolvedAt = ticket.resolved_at;
        }
        let { error: updateErr } = await supabaseAdmin
          .from("help_tickets")
          .update({
            ...updateFields,
            ...(statusChanged ? { status_updated_at: now } : {}),
            updated_at: now,
            ...(hasResolutionNote ? { resolution_note: cleanNote || null } : {}),
          })
          .eq("id", cleanTicketId);

        if (updateErr && isSchemaCompatibilityError(updateErr)) {
          if (hasResolutionNote) resolutionNoteSaved = false;
          const retry = await supabaseAdmin
            .from("help_tickets")
            .update(updateFields)
            .eq("id", cleanTicketId);
          updateErr = retry.error;
        }

        if (updateErr) {
          console.error(`Error updating ticket to ${targetStatus}:`, updateErr);
          return NextResponse.json(
            { error: `Failed to update help ticket to ${targetStatus}` },
            { status: 500, headers: NO_STORE_HEADERS }
          );
        }

        await bestEffortLogTicketEvent({
          ticketId: cleanTicketId,
          actorType: "admin",
          actorEmail: adminEmail,
          actorLabel: "Support Team",
          eventType: targetStatus,
          fromStatus: ticket.status || null,
          toStatus: targetStatus,
          message: resolutionNoteSaved ? cleanNote || null : null,
          isInternal: false,
        });
      }

      if (statusChanged) {
        const statusLabel = STATUS_DISPLAY_LABELS[targetStatus] || targetStatus;
        const noteSnippet = resolutionNoteSaved && cleanNote ? ` Note: ${cleanNote}` : "";
        const notifMsg =
          targetStatus === "closed"
            ? `Your help request ("${targetSubject}") has been marked as Closed. Full history remains available in Help Center.`
            : targetStatus === "resolved"
            ? `Your help request ("${targetSubject}") has been marked as Resolved.${noteSnippet} You can view the history or reopen it in Help Center.`
            : `Your help request ("${targetSubject}") has been reopened by our support team.`;

        await notifyTicketUser({
          userEmail: targetUserEmail,
          title: `Support Ticket ${statusLabel}`,
          message: notifMsg,
        });
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: `${targetStatus}_help_ticket`,
        targetId: cleanTicketId,
        targetType: "help_ticket",
        reason: `Support ticket marked ${targetStatus} by admin${hasResolutionNote && resolutionNoteSaved ? ` (note ${cleanNote.length} chars)` : ""}`,
        newState: {
          status: targetStatus,
          noteLength: resolutionNoteSaved ? cleanNote.length : 0,
          ...(hasResolutionNote && !resolutionNoteSaved ? { resolutionNoteSaved: false } : {}),
        },
        req,
      });
      await Promise.allSettled([
        invalidateAdminHelpTicketCaches(),
        invalidateUserHelpTicketCache(targetUserEmail),
      ]);

      return NextResponse.json(
        {
          success: true,
          status: targetStatus,
          resolved_at: updatedTicket?.resolved_at ?? effectiveResolvedAt,
          status_updated_at: updatedTicket?.status_updated_at ?? now,
          ...(hasResolutionNote && !resolutionNoteSaved ? { resolutionNoteSaved: false } : {}),
          ticket: updatedTicket,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "update_status") {
      if (status !== undefined && status !== null && typeof status !== "string") {
        return NextResponse.json(
          { error: "Invalid ticket status" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (priority !== undefined && priority !== null && typeof priority !== "string") {
        return NextResponse.json(
          { error: "Invalid ticket priority" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (
        assignedAdminEmail !== undefined &&
        assignedAdminEmail !== null &&
        typeof assignedAdminEmail !== "string"
      ) {
        return NextResponse.json(
          { error: "Assigned admin email must be a string" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (
        resolutionNote !== undefined &&
        resolutionNote !== null &&
        typeof resolutionNote !== "string"
      ) {
        return NextResponse.json(
          { error: "Resolution note must be a string" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const nextStatus =
        typeof status === "string" && status.trim()
          ? status.trim().toLowerCase()
          : "";
      const nextPriority =
        typeof priority === "string" && priority.trim()
          ? priority.trim().toLowerCase()
          : "";
      const hasResolutionNote = typeof resolutionNote === "string";
      const trimmedNote = hasResolutionNote ? resolutionNote.trim() : "";
      if (trimmedNote.length > HELP_MAX_RESOLUTION_NOTE_LENGTH) {
        return NextResponse.json(
          {
            error: `Resolution note cannot exceed ${HELP_MAX_RESOLUTION_NOTE_LENGTH} characters`,
          },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const cleanNote = trimmedNote;
      const cleanAssignee =
        typeof assignedAdminEmail === "string"
          ? assignedAdminEmail.toLowerCase().trim()
          : undefined;

      if (nextStatus && !HELP_STATUS_SET.has(nextStatus)) {
        return NextResponse.json(
          { error: "Invalid ticket status" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (nextPriority && !HELP_PRIORITY_SET.has(nextPriority)) {
        return NextResponse.json(
          { error: "Invalid ticket priority" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (!nextStatus && !nextPriority && cleanAssignee === undefined && !hasResolutionNote) {
        return NextResponse.json(
          { error: "Provide at least one field to update" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (cleanAssignee && (cleanAssignee.length > 200 || !SIMPLE_EMAIL_RE.test(cleanAssignee))) {
        return NextResponse.json(
          { error: "Assigned admin email must be valid" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (cleanNote && hasDisallowedMarkup(cleanNote)) {
        return NextResponse.json(
          { error: "Note contains disallowed content" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      if (typeof (supabaseAdmin as any).rpc === "function") {
        const rpcRes = await (supabaseAdmin as any).rpc("update_help_ticket_status_atomic", {
          p_ticket_id: cleanTicketId,
          p_actor_type: "admin",
          p_actor_email: adminEmail,
          p_new_status: nextStatus || null,
          p_priority: nextPriority || null,
          p_assigned_admin_email: cleanAssignee !== undefined ? cleanAssignee : null,
          p_resolution_note: hasResolutionNote ? cleanNote : null,
        });

        if (!rpcRes?.error && rpcRes?.data && typeof rpcRes.data === "object") {
          const d = rpcRes.data as Record<string, any>;
          if (d.success === false) {
            const code = d.code === "NOT_FOUND" ? 404 : 400;
            return NextResponse.json(
              { error: d.error || "Failed to update ticket" },
              { status: code, headers: NO_STORE_HEADERS }
            );
          }

          const updatedTicket = d.ticket ? decorateAdminTicket(d.ticket) : null;
          if (updatedTicket?.user_email && d.statusChanged && nextStatus) {
            const label = STATUS_DISPLAY_LABELS[nextStatus] || nextStatus;
            await notifyTicketUser({
              userEmail: updatedTicket.user_email,
              title: `Support Ticket Updated: ${label}`,
              message: `Your help request ("${updatedTicket.subject || "Support Request"}") status is now ${label}.${cleanNote ? ` Note: ${cleanNote}` : ""}`,
            });
          }

          await recordAdminAuditTrail({
            adminEmail,
            action: "update_help_ticket_status",
            targetId: cleanTicketId,
            targetType: "help_ticket",
            reason: `Updated ticket (status=${nextStatus || "unchanged"}, priority=${nextPriority || "unchanged"}, assignee=${cleanAssignee !== undefined ? cleanAssignee || "unassigned" : "unchanged"}, note=${cleanNote.length} chars)`,
            newState: {
              status: nextStatus || undefined,
              priority: nextPriority || undefined,
              assignedAdminEmail: cleanAssignee !== undefined ? cleanAssignee || null : undefined,
              noteLength: cleanNote.length,
            },
            req,
          });
          await Promise.allSettled([
            invalidateAdminHelpTicketCaches(),
            invalidateUserHelpTicketCache(updatedTicket?.user_email),
          ]);

          return NextResponse.json(
            { success: true, ticket: updatedTicket },
            { headers: NO_STORE_HEADERS }
          );
        }

        if (rpcRes?.error && !isSchemaCompatibilityError(rpcRes.error)) {
          console.error("Error in update_help_ticket_status_atomic:", rpcRes.error);
          return NextResponse.json(
            { error: "Failed to update help ticket" },
            { status: 500, headers: NO_STORE_HEADERS }
          );
        }
      }

      // Direct fallback for pre-migration schemas
      const now = new Date().toISOString();
      const { data: existing, error: existErr } = await supabaseAdmin
        .from("help_tickets")
        .select("id, user_email, subject, status, resolved_at")
        .eq("id", cleanTicketId)
        .maybeSingle();
      if (existErr) {
        console.error("Error loading help ticket in update_status fallback:", existErr);
        return NextResponse.json(
          { error: "Failed to load help ticket" },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }
      if (!existing) {
        return NextResponse.json(
          { error: "Ticket not found" },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }

      const prevStatusNorm = normalizeTicketStatus(existing.status);
      const patch: Record<string, any> = {};
      if (nextStatus) {
        patch.status = nextStatus;
        if (nextStatus === "resolved" || nextStatus === "closed") {
          if (prevStatusNorm !== nextStatus || !existing.resolved_at) {
            patch.resolved_at = now;
          }
        } else if (nextStatus === "open" || nextStatus === "in_progress" || nextStatus === "pending" || nextStatus === "replied" || nextStatus === "reopened") {
          patch.resolved_at = null;
        }
      }
      let resolutionNoteSaved = true;
      if (hasResolutionNote) {
        patch.resolution_note = cleanNote || null;
      }
      // Refuse to silently drop priority or assignee updates even when combined with status/note
      if (nextPriority || cleanAssignee !== undefined) {
        return NextResponse.json(
          { error: "Priority and assignment updates require the latest help center migration." },
          { status: 503, headers: NO_STORE_HEADERS }
        );
      }
      if (Object.keys(patch).length > 0) {
        let { error: uErr } = await supabaseAdmin
          .from("help_tickets")
          .update(patch)
          .eq("id", cleanTicketId);
        if (uErr && hasResolutionNote && isSchemaCompatibilityError(uErr)) {
          resolutionNoteSaved = false;
          delete patch.resolution_note;
          if (Object.keys(patch).length === 0) {
            return NextResponse.json(
              {
                error:
                  "Resolution note, priority, and assignment updates require the latest help center migration.",
              },
              { status: 503, headers: NO_STORE_HEADERS }
            );
          }
          const retry = await supabaseAdmin
            .from("help_tickets")
            .update(patch)
            .eq("id", cleanTicketId);
          uErr = retry.error;
        }
        if (uErr) {
          return NextResponse.json(
            { error: "Failed to update help ticket" },
            { status: 500, headers: NO_STORE_HEADERS }
          );
        }
      }

      if (existing.user_email && nextStatus && nextStatus !== prevStatusNorm) {
        const label = STATUS_DISPLAY_LABELS[nextStatus] || nextStatus;
        const noteSnippet = resolutionNoteSaved && cleanNote ? ` Note: ${cleanNote}` : "";
        await notifyTicketUser({
          userEmail: existing.user_email,
          title: `Support Ticket Updated: ${label}`,
          message: `Your help request ("${existing.subject || "Support Request"}") status is now ${label}.${noteSnippet}`,
        });
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "update_help_ticket_status",
        targetId: cleanTicketId,
        targetType: "help_ticket",
        reason: `Updated ticket status=${nextStatus || "unchanged"}${hasResolutionNote && !resolutionNoteSaved ? " (resolution note not saved)" : ""}`,
        ...(hasResolutionNote && !resolutionNoteSaved
          ? { newState: { resolutionNoteSaved: false } }
          : {}),
        req,
      });
      await Promise.allSettled([
        invalidateAdminHelpTicketCaches(),
        invalidateUserHelpTicketCache(existing.user_email),
      ]);
      return NextResponse.json(
        {
          success: true,
          status: nextStatus || existing.status,
          ...(hasResolutionNote && !resolutionNoteSaved ? { resolutionNoteSaved: false } : {}),
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === "note") {
      const cleanNote = typeof noteText === "string" ? noteText.trim() : "";
      if (!cleanNote || cleanNote.length > MAX_REPLY_TEXT_LENGTH) {
        return NextResponse.json(
          { error: `Internal note must be between 1 and ${MAX_REPLY_TEXT_LENGTH} characters` },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (hasDisallowedMarkup(cleanNote)) {
        return NextResponse.json(
          { error: "Note contains disallowed content" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      if (typeof (supabaseAdmin as any).rpc === "function") {
        const rpcRes = await (supabaseAdmin as any).rpc("append_help_ticket_reply_atomic", {
          p_ticket_id: cleanTicketId,
          p_actor_type: "admin",
          p_actor_email: adminEmail,
          p_message: cleanNote,
          p_is_internal: true,
        });
        if (!rpcRes?.error && rpcRes?.data && typeof rpcRes.data === "object") {
          const d = rpcRes.data as Record<string, any>;
          if (d.success === false) {
            return NextResponse.json(
              { error: d.error || "Ticket not found" },
              { status: d.code === "NOT_FOUND" ? 404 : 400, headers: NO_STORE_HEADERS }
            );
          }
          await recordAdminAuditTrail({
            adminEmail,
            action: "note_help_ticket",
            targetId: cleanTicketId,
            targetType: "help_ticket",
            reason: `Internal note added (${cleanNote.length} chars)`,
            req,
          });
          await invalidateAdminHelpTicketCaches();
          return NextResponse.json(
            { success: true, event: d.event || null },
            { headers: NO_STORE_HEADERS }
          );
        }
        if (rpcRes?.error && !isSchemaCompatibilityError(rpcRes.error)) {
          console.error("Error saving internal staff note:", rpcRes.error);
          return NextResponse.json(
            { error: "Failed to save internal note" },
            { status: 500, headers: NO_STORE_HEADERS }
          );
        }
        if (rpcRes?.error && isSchemaCompatibilityError(rpcRes.error)) {
          return NextResponse.json(
            { error: "Internal notes require the latest help center migration." },
            { status: 503, headers: NO_STORE_HEADERS }
          );
        }
      }

      return NextResponse.json(
        { error: "Internal notes require the latest help center migration." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    if (action === "delete") {
      const { data: ticketSnapshot, error: snapErr } = await supabaseAdmin
        .from("help_tickets")
        .select("*")
        .eq("id", cleanTicketId)
        .maybeSingle();

      if (snapErr) {
        console.error("Error loading help ticket before delete:", snapErr);
        return NextResponse.json(
          { error: "Failed to load help ticket" },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }
      if (!ticketSnapshot) {
        return NextResponse.json(
          { error: "Ticket not found" },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }

      // Snapshot append-only help_ticket_events before deleting parent (ON DELETE CASCADE)
      // so restore from recovery_trash preserves the full thread and internal notes.
      const MAX_ARCHIVED_EVENTS = 10000;
      const EVENT_CHUNK_SIZE = 1000;
      const archivedEvents: Record<string, any>[] = [];
      let offset = 0;
      let eventsSchemaMissing = false;
      while (offset < MAX_ARCHIVED_EVENTS) {
        const evRes = await supabaseAdmin
          .from("help_ticket_events")
          .select("*")
          .eq("ticket_id", cleanTicketId)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(offset, offset + EVENT_CHUNK_SIZE - 1);
        if (evRes?.error) {
          if (isSchemaCompatibilityError(evRes.error)) {
            eventsSchemaMissing = true;
            break;
          }
          console.error("Aborting help_ticket delete: failed to archive help_ticket_events", evRes.error);
          return NextResponse.json(
            { error: "Failed to archive ticket history before deletion" },
            { status: 500, headers: NO_STORE_HEADERS }
          );
        }
        const chunk = Array.isArray(evRes?.data) ? evRes.data : [];
        archivedEvents.push(...chunk);
        if (chunk.length < EVENT_CHUNK_SIZE) break;
        offset += EVENT_CHUNK_SIZE;
        if (offset >= MAX_ARCHIVED_EVENTS) {
          console.error("Aborting help_ticket delete: ticket history exceeds archival cap", {
            ticketId: cleanTicketId,
          });
          return NextResponse.json(
            { error: "Ticket has too many history events to delete safely in a single request" },
            { status: 409, headers: NO_STORE_HEADERS }
          );
        }
      }

      const { archiveRowsToRecoveryTrash } = await import("@/lib/services/recoveryService");
      const batchId = await archiveRowsToRecoveryTrash({
        actionType: "admin_delete_ticket",
        sourceTable: "help_tickets",
        rows: [ticketSnapshot],
        deletedBy: `admin:${adminEmail}`,
        reason: "Support ticket deleted by admin",
        relatedRowsBySourceId:
          !eventsSchemaMissing && archivedEvents.length > 0
            ? {
                [cleanTicketId]: [
                  { table: "help_ticket_events", rows: archivedEvents },
                ],
              }
            : undefined,
      });
      if (!batchId) {
        console.error("Aborting help_ticket delete: recovery_trash archival returned null", {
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
        console.error("Error deleting help ticket:", deleteErr);
        return NextResponse.json(
          { error: "Failed to delete help ticket" },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }
      if (!deletedRow) {
        return NextResponse.json(
          { error: "Ticket not found" },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "delete_help_ticket",
        targetId: cleanTicketId,
        targetType: "help_ticket",
        reason: "Support ticket deleted by admin",
        req,
      });
      await Promise.allSettled([
        invalidateAdminHelpTicketCaches(),
        invalidateUserHelpTicketCache(ticketSnapshot.user_email),
      ]);

      return NextResponse.json({ success: true }, { headers: NO_STORE_HEADERS });
    }

    if (action === "reply") {
      if (typeof replyText !== "string" || !replyText.trim()) {
        return NextResponse.json(
          { error: "Reply text is required" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const cleanReply = replyText.trim();
      if (cleanReply.length > MAX_REPLY_TEXT_LENGTH) {
        return NextResponse.json(
          { error: `Reply text cannot exceed ${MAX_REPLY_TEXT_LENGTH} characters` },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (hasDisallowedMarkup(cleanReply)) {
        return NextResponse.json(
          { error: "Reply text contains disallowed content" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const now = new Date().toISOString();
      let repliedTicket: Record<string, any> | null = null;
      let usedRpc = false;

      if (typeof (supabaseAdmin as any).rpc === "function") {
        const rpcRes = await (supabaseAdmin as any).rpc("append_help_ticket_reply_atomic", {
          p_ticket_id: cleanTicketId,
          p_actor_type: "admin",
          p_actor_email: adminEmail,
          p_message: cleanReply,
          p_is_internal: false,
        });
        if (!rpcRes?.error && rpcRes?.data && typeof rpcRes.data === "object") {
          const d = rpcRes.data as Record<string, any>;
          if (d.success === false) {
            const status = d.code === "NOT_FOUND" ? 404 : 400;
            return NextResponse.json(
              { error: d.error || "Unable to save help ticket reply" },
              { status, headers: NO_STORE_HEADERS }
            );
          }
          repliedTicket = d.ticket ? decorateAdminTicket(d.ticket) : null;
          usedRpc = true;
        } else if (rpcRes?.error && !isSchemaCompatibilityError(rpcRes.error)) {
          console.error("Error in append_help_ticket_reply_atomic:", rpcRes.error);
          return NextResponse.json(
            { error: "Failed to save help ticket reply" },
            { status: 500, headers: NO_STORE_HEADERS }
          );
        }
      }

      let notifyEmail: string | null = repliedTicket?.user_email || null;
      let notifySubject = repliedTicket?.subject || "Support Request";

      if (!usedRpc) {
        const { data: existingTicket, error: existingErr } = await supabaseAdmin
          .from("help_tickets")
          .select("id, status, user_email, subject")
          .eq("id", cleanTicketId)
          .maybeSingle();

        if (existingErr) {
          console.error("Error loading help ticket before reply:", existingErr);
          return NextResponse.json(
            { error: "Failed to load help ticket" },
            { status: 500, headers: NO_STORE_HEADERS }
          );
        }
        if (!existingTicket) {
          return NextResponse.json(
            { error: "Ticket not found" },
            { status: 404, headers: NO_STORE_HEADERS }
          );
        }
        if (normalizeTicketStatus(existingTicket.status) === "closed") {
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
            replied_at: now,
            resolved_at: null,
          })
          .eq("id", cleanTicketId)
          .neq("status", "closed")
          .select("id")
          .maybeSingle();

        if (replyErr) {
          console.error("Error replying to help ticket:", replyErr);
          return NextResponse.json(
            { error: "Failed to save help ticket reply" },
            { status: 500, headers: NO_STORE_HEADERS }
          );
        }
        if (!updatedRow) {
          return NextResponse.json(
            { error: "Ticket not found or already closed" },
            { status: 404, headers: NO_STORE_HEADERS }
          );
        }

        notifyEmail = existingTicket.user_email || null;
        notifySubject = existingTicket.subject || "Support Request";

        await bestEffortLogTicketEvent({
          ticketId: cleanTicketId,
          actorType: "admin",
          actorEmail: adminEmail,
          actorLabel: "Support Team",
          eventType: "admin_reply",
          fromStatus: existingTicket.status || null,
          toStatus: "replied",
          message: cleanReply,
          isInternal: false,
        });
      }

      await notifyTicketUser({
        userEmail: notifyEmail,
        title: "Support Team Replied",
        message: `There is a new response on your help request ("${notifySubject}"). Open Help Center to read the full reply.`,
      });

      await recordAdminAuditTrail({
        adminEmail,
        action: "reply_help_ticket",
        targetId: cleanTicketId,
        targetType: "help_ticket",
        reason: `Admin replied to support ticket (${cleanReply.length} chars)`,
        newState: { replyLength: cleanReply.length, status: "replied" },
        req,
      });
      await Promise.allSettled([
        invalidateAdminHelpTicketCaches(),
        invalidateUserHelpTicketCache(notifyEmail),
      ]);

      return NextResponse.json(
        {
          success: true,
          replied_at: repliedTicket?.replied_at ?? now,
          ticket: repliedTicket,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { error: "Invalid action" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("Unexpected error in POST /api/admin/help-tickets:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

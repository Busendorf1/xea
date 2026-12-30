import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection from "@/lib/redis";
import {
  helpSchema,
  helpTicketReplySchema,
  helpTicketReopenSchema,
} from "@/lib/validationSchemas";
import {
  HELP_CATEGORIES,
  HELP_HISTORY_MAX_EVENTS,
  HELP_MAX_NEW_TICKETS_PER_24H,
  HELP_MAX_REPLIES_PER_HOUR,
  HELP_STATUS_SET,
  HELP_USER_LIST_DEFAULT_LIMIT,
  HELP_USER_LIST_MAX_LIMIT,
  decodeTicketCursor,
  detectHelpClientType,
  encodeTicketCursor,
  formatTicketReferenceFallback,
  hasDisallowedHelpMarkup,
  isSchemaCompatibilityError,
  isTicketClosed,
  isValidTicketUuid,
  normalizeTicketPriority,
  normalizeTicketStatus,
  sanitizeHelpMetadata,
  sanitizeIdempotencyKey,
  sanitizePreferredLanguage,
} from "@/lib/helpcenter/constants";
import {
  cacheIdempotentTicket,
  getCachedIdempotentTicket,
  getUserTicketDetailCacheKey,
  getUserTicketsListCacheKey,
  invalidateAdminHelpTicketCaches,
  invalidateUserHelpTicketCache,
} from "@/lib/helpcenter/cache";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private, max-age=0",
  Pragma: "no-cache",
  Expires: "0",
};

const USER_TICKET_FULL_COLS =
  "id, reference_code, user_email, name, username, category, priority, subject, message, status, admin_reply, resolution_note, replied_at, resolved_at, status_updated_at, updated_at, last_reply_at, last_reply_by, reply_count, client_type, preferred_language, metadata, created_at";

const USER_TICKET_LEGACY_COLS =
  "id, user_email, name, category, subject, message, status, admin_reply, replied_at, resolved_at, created_at";

const PUBLIC_EVENT_COLS =
  "id, ticket_id, actor_type, actor_label, event_type, from_status, to_status, message, is_internal, metadata, created_at";

const HELP_CATEGORY_BY_LOWER = new Map<string, string>(
  HELP_CATEGORIES.map((c) => [c.toLowerCase(), c])
);

function normalizeHelpHandle(
  raw: unknown
): { ok: true; handle: string | null } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: true, handle: null };
  const trimmed = raw.trim().slice(0, 64);
  if (!trimmed) return { ok: true, handle: null };
  if (hasDisallowedHelpMarkup(trimmed)) {
    return { ok: false, error: "Input contains disallowed content." };
  }
  // Ignore plain email addresses passed into the handle field; account email is stored in user_email.
  if (trimmed.includes("@") && !trimmed.startsWith("@")) {
    return { ok: true, handle: null };
  }
  const normalized = trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
  return { ok: true, handle: normalized.slice(0, 64) };
}

function parseBoundedLimit(raw: string | null): number {
  const n = parseInt(raw || "", 10);
  if (!Number.isFinite(n)) return HELP_USER_LIST_DEFAULT_LIMIT;
  return Math.min(HELP_USER_LIST_MAX_LIMIT, Math.max(1, n));
}

function normalizeTicketForUser(row: Record<string, any>) {
  return {
    id: row.id,
    reference_code: row.reference_code || formatTicketReferenceFallback(row.id),
    name: row.name || null,
    username: row.username || null,
    category: row.category,
    priority: normalizeTicketPriority(row.priority),
    subject: row.subject,
    message: row.message,
    status: normalizeTicketStatus(row.status),
    admin_reply: row.admin_reply || null,
    resolution_note: row.resolution_note || null,
    replied_at: row.replied_at || null,
    resolved_at: row.resolved_at || null,
    status_updated_at: row.status_updated_at || row.updated_at || row.created_at,
    updated_at: row.updated_at || row.status_updated_at || row.created_at,
    last_reply_at: row.last_reply_at || row.replied_at || null,
    last_reply_by: row.last_reply_by || (row.admin_reply ? "admin" : null),
    reply_count: Number(row.reply_count || (row.admin_reply ? 1 : 0)) || 0,
    client_type: row.client_type || "web",
    preferred_language: row.preferred_language || null,
    metadata: row.metadata && typeof row.metadata === "object" ? row.metadata : {},
    created_at: row.created_at,
  };
}

function sanitizePublicEvent(ev: Record<string, any>) {
  return {
    id: ev.id,
    ticket_id: ev.ticket_id,
    actor_type: ev.actor_type,
    actor_label:
      ev.actor_type === "user"
        ? "You"
        : ev.actor_type === "system"
        ? "System"
        : "Support Team",
    event_type: ev.event_type,
    from_status: ev.from_status || null,
    to_status: ev.to_status || null,
    message: ev.message || null,
    is_internal: false,
    metadata: ev.metadata && typeof ev.metadata === "object" ? ev.metadata : {},
    created_at: ev.created_at,
  };
}

function synthesizeFallbackEvents(ticket: Record<string, any>) {
  const events: Array<Record<string, any>> = [
    {
      id: `evt-created-${ticket.id}`,
      ticket_id: ticket.id,
      actor_type: "user",
      actor_label: "You",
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
      id: `evt-closed-${ticket.id}`,
      ticket_id: ticket.id,
      actor_type: "admin",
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

async function fetchOwnedTicketRow(dbClient: any, cleanEmail: string, ticketId: string) {
  let res = await dbClient
    .from("help_tickets")
    .select(USER_TICKET_FULL_COLS)
    .eq("id", ticketId)
    .eq("user_email", cleanEmail)
    .maybeSingle();

  if (res?.error && isSchemaCompatibilityError(res.error)) {
    res = await dbClient
      .from("help_tickets")
      .select(USER_TICKET_LEGACY_COLS)
      .eq("id", ticketId)
      .eq("user_email", cleanEmail)
      .maybeSingle();
  }
  return res;
}

export async function GET(req: NextRequest) {
  try {
    const authEmail = await getAuthenticatedEmail(req, {
      allowMobileHeader: true,
      allowBlocked: true,
    });
    if (!authEmail) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const cleanEmail = authEmail.toLowerCase().trim();
    try {
      const rl = await checkRateLimit(req, {
        limit: 40,
        windowSeconds: 60,
        identifierPrefix: "helpcenter_get",
        identifier: cleanEmail,
      });
      if (!rl.allowed) {
        return NextResponse.json(
          { error: "Too many requests. Please wait a moment." },
          { status: 429, headers: NO_STORE_HEADERS }
        );
      }
    } catch {}

    const { searchParams } = new URL(req.url);
    const fresh = searchParams.get("fresh") === "1" || searchParams.get("fresh") === "true";
    const ticketIdParam = searchParams.get("ticketId")?.trim() || "";
    const dbClient = fresh ? supabaseAdmin : supabaseReadOnly || supabaseAdmin;

    // Single-ticket detail + public append-only history (strict owner check)
    if (ticketIdParam) {
      if (!isValidTicketUuid(ticketIdParam)) {
        return NextResponse.json(
          { error: "Invalid ticket ID." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const detailCacheKey = await getUserTicketDetailCacheKey(cleanEmail, ticketIdParam);
      if (!fresh) {
        try {
          const cached = await redisConnection.get(detailCacheKey);
          if (cached) {
            return NextResponse.json(JSON.parse(cached), {
              headers: { ...NO_STORE_HEADERS, "X-Cache": "HIT" },
            });
          }
        } catch {}
      }

      const { data: ticketRow, error: ticketErr } = await fetchOwnedTicketRow(
        dbClient,
        cleanEmail,
        ticketIdParam
      );
      if (ticketErr) {
        console.error("Database error fetching help ticket detail:", ticketErr);
        return NextResponse.json(
          { error: "Failed to load ticket details." },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }
      if (!ticketRow) {
        return NextResponse.json(
          { error: "Ticket not found." },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }

      const normalizedTicket = normalizeTicketForUser(ticketRow);
      let events: Array<Record<string, any>> = [];
      let historyAvailable = true;
      let historyTruncated = false;
      const evRes = await dbClient
        .from("help_ticket_events")
        .select(PUBLIC_EVENT_COLS)
        .eq("ticket_id", ticketIdParam)
        .eq("is_internal", false)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(HELP_HISTORY_MAX_EVENTS + 1);

      if (evRes?.error) {
        historyAvailable = false;
        if (!isSchemaCompatibilityError(evRes.error)) {
          console.error("Database error fetching help ticket events:", evRes.error);
        }
        events = synthesizeFallbackEvents(normalizedTicket);
      } else if (Array.isArray(evRes?.data) && evRes.data.length > 0) {
        const publicRows = evRes.data.filter((ev: Record<string, any>) => !ev?.is_internal);
        historyTruncated = publicRows.length > HELP_HISTORY_MAX_EVENTS;
        const newestBounded = historyTruncated
          ? publicRows.slice(0, HELP_HISTORY_MAX_EVENTS)
          : publicRows;
        events = newestBounded
          .slice()
          .reverse()
          .map((ev: Record<string, any>) => sanitizePublicEvent(ev));
      } else {
        events = synthesizeFallbackEvents(normalizedTicket);
      }

      const payload = {
        success: true,
        ticket: normalizedTicket,
        events,
        historyAvailable,
        historyTruncated,
      };
      if (historyAvailable) {
        try {
          await redisConnection.set(detailCacheKey, JSON.stringify(payload), "EX", 20);
        } catch {}
      }
      return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
    }

    // Keyset-paginated list of the user's tickets (full history preserved)
    const limit = parseBoundedLimit(searchParams.get("limit"));
    const statusParam = (searchParams.get("status") || "").trim().toLowerCase();
    const statusFilter = HELP_STATUS_SET.has(statusParam) ? statusParam : "";
    const cursorRaw = searchParams.get("cursor") || "";
    const cursor = cursorRaw ? decodeTicketCursor(cursorRaw) : null;
    if (cursorRaw && !cursor) {
      return NextResponse.json(
        { error: "Invalid pagination cursor." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const listCacheKey = await getUserTicketsListCacheKey({
      email: cleanEmail,
      limit,
      cursor: cursorRaw,
      status: statusFilter,
    });
    if (!fresh) {
      try {
        const cached = await redisConnection.get(listCacheKey);
        if (cached) {
          return NextResponse.json(JSON.parse(cached), {
            headers: { ...NO_STORE_HEADERS, "X-Cache": "HIT" },
          });
        }
      } catch {}
    }

    const runListQuery = async (cols: string) => {
      let query = dbClient
        .from("help_tickets")
        .select(cols)
        .eq("user_email", cleanEmail);

      if (statusFilter) {
        query = query.eq("status", statusFilter);
      }
      if (cursor) {
        query = query.or(
          `created_at.lt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.lt.${cursor.id})`
        );
      }

      return query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(limit + 1);
    };

    let listRes = await runListQuery(USER_TICKET_FULL_COLS);
    if (listRes?.error && isSchemaCompatibilityError(listRes.error)) {
      listRes = await runListQuery(USER_TICKET_LEGACY_COLS);
    }

    if (listRes?.error) {
      console.error("Database error fetching help tickets:", listRes.error);
      return NextResponse.json(
        { error: "Failed to fetch tickets" },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    const rows = Array.isArray(listRes?.data) ? listRes.data : [];
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const tickets = pageRows.map((row: Record<string, any>) => normalizeTicketForUser(row));
    const last = tickets.at(-1);
    const nextCursor =
      hasMore && last?.created_at && last?.id
        ? encodeTicketCursor(last.created_at, last.id)
        : null;

    const payload = {
      success: true,
      tickets,
      hasMore,
      nextCursor,
    };

    try {
      await redisConnection.set(listCacheKey, JSON.stringify(payload), "EX", 20);
    } catch {}

    return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
  } catch (err) {
    console.error("Unexpected error in GET /api/helpcenter:", err);
    return NextResponse.json(
      { error: "Try again later" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    // 1. Require authenticated session (allows suspended/banned users to submit appeals)
    const authEmail = await getAuthenticatedEmail(req, {
      allowMobileHeader: true,
      allowBlocked: true,
    });
    if (!authEmail) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }
    const targetEmail = authEmail.toLowerCase().trim();

    // 2. Enforce burst IP rate limit before parsing payload or hitting Postgres
    try {
      const ipRl = await checkRateLimit(req, {
        limit: 20,
        windowSeconds: 3600,
        identifierPrefix: "helpcenter_post_ip",
      });
      if (!ipRl.allowed) {
        return NextResponse.json(
          { error: "Limit reached, try again later." },
          { status: 429, headers: NO_STORE_HEADERS }
        );
      }
    } catch {}

    // 3. Parse request body
    let body: Record<string, any>;
    try {
      const parsed = await req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return NextResponse.json(
          { error: "Invalid request payload" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      body = parsed;
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON payload" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const {
      name,
      username: submittedUsername,
      email: submittedHandle,
      category,
      priority,
      subject,
      message,
      preferredLanguage,
      metadata,
      idempotencyKey: bodyIdem,
    } = body;

    const idempotencyKey = sanitizeIdempotencyKey(
      req.headers.get("x-idempotency-key") || bodyIdem
    );

    // 4. Short-circuit idempotent retries before consuming or hitting the 24h user rate limit
    if (idempotencyKey) {
      const cachedTicket = await getCachedIdempotentTicket(targetEmail, idempotencyKey);
      if (cachedTicket) {
        return NextResponse.json(
          {
            success: true,
            deduplicated: true,
            ticket: cachedTicket,
          },
          { status: 200, headers: NO_STORE_HEADERS }
        );
      }
    }

    // 5. Distributed Redis 24h rate limit aligned with SQL cap (with indexed idempotency dedup on 429)
    try {
      const userRl = await checkRateLimit(req, {
        limit: HELP_MAX_NEW_TICKETS_PER_24H,
        windowSeconds: 86400,
        identifierPrefix: "helpcenter_post_user",
        identifier: targetEmail,
      });
      if (!userRl.allowed) {
        if (idempotencyKey) {
          try {
            const existingRes = await supabaseAdmin
              .from("help_tickets")
              .select(USER_TICKET_FULL_COLS)
              .eq("user_email", targetEmail)
              .eq("idempotency_key", idempotencyKey)
              .maybeSingle();
            if (!existingRes?.error && existingRes?.data) {
              const normalized = normalizeTicketForUser(existingRes.data);
              await cacheIdempotentTicket(targetEmail, idempotencyKey, normalized);
              return NextResponse.json(
                {
                  success: true,
                  deduplicated: true,
                  ticket: normalized,
                },
                { status: 200, headers: NO_STORE_HEADERS }
              );
            }
          } catch {}
        }
        return NextResponse.json(
          { error: "Limit reached, try again later." },
          { status: 429, headers: NO_STORE_HEADERS }
        );
      }
    } catch {}

    const handleCheck = normalizeHelpHandle(
      typeof submittedUsername === "string" && submittedUsername.trim()
        ? submittedUsername
        : submittedHandle
    );
    if (!handleCheck.ok) {
      return NextResponse.json(
        { error: handleCheck.error },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const cleanHandle = handleCheck.handle;
    const rawCategory = typeof category === "string" ? category.trim() : "";
    const canonicalCategory = HELP_CATEGORY_BY_LOWER.get(rawCategory.toLowerCase()) || "";
    if (!canonicalCategory) {
      return NextResponse.json(
        { error: "Select a valid category." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const cleanPriority = normalizeTicketPriority(priority);
    const clientType = detectHelpClientType(req.headers.get("x-client-platform"));
    const cleanLang = sanitizePreferredLanguage(
      preferredLanguage || req.headers.get("accept-language")?.split(",")[0]
    );
    const cleanMeta = sanitizeHelpMetadata(metadata);

    const validationInput = {
      name: typeof name === "string" ? name.trim() : "",
      email: targetEmail,
      category: canonicalCategory,
      priority: cleanPriority,
      subject: typeof subject === "string" ? subject.trim() : subject,
      message: typeof message === "string" ? message.trim() : message,
    };

    const result = helpSchema.safeParse(validationInput);
    if (!result.success) {
      const firstError = result.error.issues[0]?.message || "Invalid input data";
      return NextResponse.json(
        { error: firstError },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const safeName = (typeof name === "string" ? name : "").trim().slice(0, 100);
    const safeCategory = canonicalCategory;
    const safeSubject = String(subject).trim().slice(0, 150);
    const safeMessage = String(message).trim().slice(0, 2000);

    // 4. Atomic RPC path (idempotent + DB backstop 5/24h + initial history event)
    if (typeof (supabaseAdmin as any).rpc === "function") {
      const rpcRes = await (supabaseAdmin as any).rpc("create_help_ticket_atomic", {
        p_user_email: targetEmail,
        p_name: safeName,
        p_username: cleanHandle,
        p_category: safeCategory,
        p_priority: cleanPriority,
        p_subject: safeSubject,
        p_message: safeMessage,
        p_client_type: clientType,
        p_preferred_language: cleanLang,
        p_idempotency_key: idempotencyKey,
        p_metadata: cleanMeta,
      });

      if (!rpcRes?.error && rpcRes?.data && typeof rpcRes.data === "object") {
        const rpcData = rpcRes.data as Record<string, any>;
        if (rpcData.success === false) {
          const status = rpcData.code === "RATE_LIMIT" ? 429 : 400;
          return NextResponse.json(
            { error: rpcData.error || "Unable to submit request." },
            { status, headers: NO_STORE_HEADERS }
          );
        }
        const normalizedTicket = rpcData.ticket ? normalizeTicketForUser(rpcData.ticket) : null;
        await Promise.allSettled([
          invalidateUserHelpTicketCache(targetEmail),
          invalidateAdminHelpTicketCaches(),
          cacheIdempotentTicket(targetEmail, idempotencyKey, normalizedTicket),
        ]);
        return NextResponse.json(
          {
            success: true,
            deduplicated: Boolean(rpcData.deduplicated),
            ticket: normalizedTicket,
          },
          { status: rpcData.deduplicated ? 200 : 201, headers: NO_STORE_HEADERS }
        );
      }

      if (rpcRes?.error && !isSchemaCompatibilityError(rpcRes.error)) {
        console.error("Database RPC error creating help ticket:", rpcRes.error);
        return NextResponse.json(
          { error: "Failed to submit request. Please try again." },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }
    }

    // 5. Fallback for pre-migration schemas: DB 24h cap (max 5 tickets) + direct insert
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data: recentRows, error: dbError } = await supabaseAdmin
      .from("help_tickets")
      .select("id")
      .eq("user_email", targetEmail)
      .gte("created_at", twentyFourHoursAgo)
      .limit(HELP_MAX_NEW_TICKETS_PER_24H);

    if (dbError) {
      console.error("Database error checking rate limit:", dbError);
      return NextResponse.json(
        { error: "Service temporarily unavailable. Please try again later." },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    if (Array.isArray(recentRows) && recentRows.length >= HELP_MAX_NEW_TICKETS_PER_24H) {
      return NextResponse.json(
        {
          error:
            "Daily ticket limit reached. Please reply to an existing open request or try again later.",
        },
        { status: 429, headers: NO_STORE_HEADERS }
      );
    }

    const { data: inserted, error: insertError } = await supabaseAdmin
      .from("help_tickets")
      .insert([
        {
          user_email: targetEmail,
          name: safeName,
          category: safeCategory,
          subject: safeSubject,
          message: safeMessage,
          status: "open",
        },
      ])
      .select(USER_TICKET_LEGACY_COLS)
      .maybeSingle();

    if (insertError) {
      console.error("Database error inserting help ticket:", insertError);
      return NextResponse.json(
        { error: "Failed to submit request. Please try again." },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    await Promise.allSettled([
      invalidateUserHelpTicketCache(targetEmail),
      invalidateAdminHelpTicketCaches(),
    ]);

    return NextResponse.json(
      {
        success: true,
        deduplicated: false,
        ticket: inserted ? normalizeTicketForUser(inserted) : null,
      },
      { status: 201, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("Unexpected error in POST /api/helpcenter:", err);
    return NextResponse.json(
      { error: "Try again later" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const authEmail = await getAuthenticatedEmail(req, {
      allowMobileHeader: true,
      allowBlocked: true,
    });
    if (!authEmail) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }
    const cleanEmail = authEmail.toLowerCase().trim();

    try {
      const rl = await checkRateLimit(req, {
        limit: HELP_MAX_REPLIES_PER_HOUR,
        windowSeconds: 3600,
        identifierPrefix: "helpcenter_patch_user",
        identifier: cleanEmail,
      });
      if (!rl.allowed) {
        return NextResponse.json(
          { error: "Too many updates. Please wait a moment." },
          { status: 429, headers: NO_STORE_HEADERS }
        );
      }
    } catch {}

    let body: Record<string, any>;
    try {
      const parsed = await req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return NextResponse.json(
          { error: "Invalid request payload" },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      body = parsed;
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON payload" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const action = String(body.action || "").trim().toLowerCase();

    if (action === "reply") {
      const parsed = helpTicketReplySchema.safeParse({
        ticketId: body.ticketId,
        message: body.message,
      });
      if (!parsed.success) {
        return NextResponse.json(
          { error: parsed.error.issues[0]?.message || "Invalid reply payload." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      if (typeof (supabaseAdmin as any).rpc === "function") {
        const rpcRes = await (supabaseAdmin as any).rpc("append_help_ticket_reply_atomic", {
          p_ticket_id: parsed.data.ticketId,
          p_actor_type: "user",
          p_actor_email: cleanEmail,
          p_message: parsed.data.message,
          p_is_internal: false,
        });

        if (!rpcRes?.error && rpcRes?.data && typeof rpcRes.data === "object") {
          const d = rpcRes.data as Record<string, any>;
          if (d.success === false) {
            const isCooldown = d.code === "FOLLOWUP_COOLDOWN";
            const status =
              d.code === "NOT_FOUND"
                ? 404
                : isCooldown
                ? 429
                : d.code === "TICKET_CLOSED"
                ? 400
                : 400;
            const retryAfter = isCooldown
              ? Math.max(1, Math.min(86400, Math.ceil(Number(d.retryAfterSeconds) || 86400)))
              : undefined;
            return NextResponse.json(
              {
                error: d.error || "Unable to send reply.",
                ...(d.code ? { code: d.code } : {}),
                ...(retryAfter !== undefined ? { retryAfter } : {}),
              },
              {
                status,
                headers: {
                  ...NO_STORE_HEADERS,
                  ...(retryAfter !== undefined ? { "Retry-After": String(retryAfter) } : {}),
                },
              }
            );
          }
          await Promise.allSettled([
            invalidateUserHelpTicketCache(cleanEmail),
            invalidateAdminHelpTicketCaches(),
          ]);
          return NextResponse.json(
            {
              success: true,
              ticket: d.ticket ? normalizeTicketForUser(d.ticket) : null,
              event:
                d.event && typeof d.event === "object"
                  ? sanitizePublicEvent(d.event as Record<string, any>)
                  : null,
            },
            { headers: NO_STORE_HEADERS }
          );
        }

        if (rpcRes?.error && !isSchemaCompatibilityError(rpcRes.error)) {
          console.error("Database RPC error replying to ticket:", rpcRes.error);
          return NextResponse.json(
            { error: "Failed to save your reply." },
            { status: 500, headers: NO_STORE_HEADERS }
          );
        }
      }

      // Pre-migration fallback: verify ownership/closed status, then fail loudly with 503
      // rather than mutating status and silently discarding the user's reply text.
      const { data: ticketRow, error: ticketLookupErr } = await fetchOwnedTicketRow(
        supabaseAdmin,
        cleanEmail,
        parsed.data.ticketId
      );
      if (ticketLookupErr) {
        return NextResponse.json(
          { error: "Failed to load ticket." },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }
      if (!ticketRow) {
        return NextResponse.json(
          { error: "Ticket not found." },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }
      if (isTicketClosed(ticketRow.status)) {
        return NextResponse.json(
          { error: "Cannot reply to a closed support ticket." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      return NextResponse.json(
        {
          error:
            "Follow-up replies require the latest help center migration. Your message was not saved.",
        },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    if (action === "reopen") {
      const parsed = helpTicketReopenSchema.safeParse({
        ticketId: body.ticketId,
        reason: body.reason || "",
      });
      if (!parsed.success) {
        return NextResponse.json(
          { error: parsed.error.issues[0]?.message || "Invalid reopen request." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      if (typeof (supabaseAdmin as any).rpc === "function") {
        const rpcRes = await (supabaseAdmin as any).rpc("update_help_ticket_status_atomic", {
          p_ticket_id: parsed.data.ticketId,
          p_actor_type: "user",
          p_actor_email: cleanEmail,
          p_new_status: "reopened",
          p_priority: null,
          p_assigned_admin_email: null,
          p_resolution_note: parsed.data.reason || null,
        });

        if (!rpcRes?.error && rpcRes?.data && typeof rpcRes.data === "object") {
          const d = rpcRes.data as Record<string, any>;
          if (d.success === false) {
            const status = d.code === "NOT_FOUND" ? 404 : d.code === "FORBIDDEN" ? 403 : 400;
            return NextResponse.json(
              { error: d.error || "Unable to reopen ticket." },
              { status, headers: NO_STORE_HEADERS }
            );
          }
          await Promise.allSettled([
            invalidateUserHelpTicketCache(cleanEmail),
            invalidateAdminHelpTicketCaches(),
          ]);
          return NextResponse.json(
            {
              success: true,
              ticket: d.ticket ? normalizeTicketForUser(d.ticket) : null,
            },
            { headers: NO_STORE_HEADERS }
          );
        }

        if (rpcRes?.error && !isSchemaCompatibilityError(rpcRes.error)) {
          console.error("Database RPC error reopening ticket:", rpcRes.error);
          return NextResponse.json(
            { error: "Failed to reopen ticket." },
            { status: 500, headers: NO_STORE_HEADERS }
          );
        }
      }

      // Pre-migration fallback
      const { data: ticketRow, error: ticketLookupErr } = await fetchOwnedTicketRow(
        supabaseAdmin,
        cleanEmail,
        parsed.data.ticketId
      );
      if (ticketLookupErr) {
        console.error("Database error loading help ticket in reopen fallback:", ticketLookupErr);
        return NextResponse.json(
          { error: "Failed to load ticket." },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }
      if (!ticketRow) {
        return NextResponse.json(
          { error: "Ticket not found." },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }
      const cur = normalizeTicketStatus(ticketRow.status);
      if (cur !== "resolved" && cur !== "closed") {
        return NextResponse.json(
          { error: "Only resolved or closed tickets can be reopened." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const { data: updated, error: updErr } = await supabaseAdmin
        .from("help_tickets")
        .update({ status: "open", resolved_at: null })
        .eq("id", parsed.data.ticketId)
        .eq("user_email", cleanEmail)
        .select(USER_TICKET_LEGACY_COLS)
        .maybeSingle();

      if (updErr || !updated) {
        return NextResponse.json(
          { error: "Failed to reopen ticket." },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }
      await Promise.allSettled([
        invalidateUserHelpTicketCache(cleanEmail),
        invalidateAdminHelpTicketCaches(),
      ]);
      return NextResponse.json(
        { success: true, ticket: normalizeTicketForUser(updated) },
        { headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { error: "Invalid action." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("Unexpected error in PATCH /api/helpcenter:", err);
    return NextResponse.json(
      { error: "Try again later" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

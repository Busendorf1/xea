import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";

const HELP_CATEGORIES = [
  "Account Issue",
  "Ad or Highlight Problem",
  "Payment / Earnings",
  "Suspended Account",
  "Bug Report",
  "Collaboration",
  "Information Request",
  "Other",
] as const;
const HELP_CATEGORY_BY_LOWER = new Map<string, string>(
  HELP_CATEGORIES.map((c) => [c.toLowerCase(), c]),
);
const HELP_STATUS_SET = new Set([
  "open",
  "in_progress",
  "pending",
  "replied",
  "resolved",
  "closed",
  "reopened",
]);
const HELP_PRIORITY_SET = new Set(["low", "normal", "high", "urgent"]);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HELP_MAX_NEW_TICKETS_PER_24H = 5;
const HELP_MAX_REPLIES_PER_HOUR = 20;
const HELP_HISTORY_MAX_EVENTS = 200;

const USER_TICKET_FULL_COLS =
  "id, reference_code, user_email, name, username, category, priority, subject, message, status, admin_reply, resolution_note, replied_at, resolved_at, status_updated_at, updated_at, last_reply_at, last_reply_by, reply_count, client_type, preferred_language, metadata, created_at";

const USER_TICKET_LEGACY_COLS =
  "id, user_email, name, category, subject, message, status, admin_reply, replied_at, resolved_at, created_at";

const PUBLIC_EVENT_COLS =
  "id, ticket_id, actor_type, actor_label, event_type, from_status, to_status, message, is_internal, metadata, created_at";

function detectClientTypeEdge(req: Request): "web" | "ios" | "android" {
  const p = (req.headers.get("x-client-platform") || "").toLowerCase().trim();
  if (p === "ios") return "ios";
  if (p === "android") return "android";
  return "web";
}

function hasDisallowedMarkupEdge(v: string): boolean {
  return /<\s*(?:script|iframe|object|embed|svg|body|html|style|link|meta)\b|\b(?:javascript|vbscript)\s*:|\bdata\s*:\s*(?:text\/html|application\/xhtml\+xml)|\bfile\s*:|\bon(?:error|load|click|mouseover|focus|submit|toggle)\s*=|;\s*--|\bUNION\s+(?:ALL\s+)?SELECT\b|\bSELECT\b[\s\S]{1,120}\bFROM\b|\bxp_cmdshell\b/i.test(
    v,
  );
}

function sanitizeHelpClientIp(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!clean) return "unknown";
  if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(clean)) {
    if (clean === "0.0.0.0") return "unknown";
    return clean.split(".").every((o) => Number(o) <= 255) ? clean : "unknown";
  }
  if (!clean.includes(":") || clean.length > 45 || !/^[0-9a-f:.]+$/.test(clean)) {
    return "unknown";
  }
  try {
    const parsed = new URL(`http://[${clean}]/`).hostname;
    if (!parsed.startsWith("[") || !parsed.endsWith("]")) return "unknown";
    const ipv6 = parsed.slice(1, -1);
    if (ipv6 === "::") return "unknown";
    const mapped = ipv6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mapped) {
      const hi = parseInt(mapped[1], 16);
      const lo = parseInt(mapped[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return v4 === "0.0.0.0" ? "unknown" : v4;
    }
    return ipv6;
  } catch {
    return "unknown";
  }
}

function getEdgeClientIp(req: Request): string {
  const cfIp = (req.headers.get("cf-connecting-ip") || "").trim();
  if (cfIp) return sanitizeHelpClientIp(cfIp);
  const realIp = (req.headers.get("x-real-ip") || "").trim();
  if (realIp) return sanitizeHelpClientIp(realIp);
  const xff = (req.headers.get("x-forwarded-for") || "").trim();
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return sanitizeHelpClientIp(parts[parts.length - 1]);
  }
  return "unknown";
}

function isSchemaCompatErrorEdge(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = String(e.code || "").toUpperCase();
  const msg = String(e.message || "").toLowerCase();
  return (
    code === "42703" ||
    code === "42P01" ||
    code === "42883" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    code === "PGRST202" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the") ||
    msg.includes("schema cache")
  );
}

function sanitizeMetadataEdge(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const input = raw as Record<string, unknown>;
  const out: Record<string, string> = {};
  const allowed: ReadonlyArray<{ key: string; max: number }> = [
    { key: "reportAdId", max: 80 },
    { key: "reportType", max: 40 },
    { key: "advertiserEmail", max: 160 },
    { key: "appVersion", max: 40 },
    { key: "pagePath", max: 120 },
  ];
  for (const { key, max } of allowed) {
    const val = input[key];
    if (typeof val !== "string") continue;
    const clean = val.replace(/[\u0000-\u001F\u007F<>]/g, "").trim().slice(0, max);
    if (clean) out[key] = clean;
  }
  return out;
}

function sanitizeIdempotencyKeyEdge(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim();
  if (clean.length < 8 || clean.length > 128) return null;
  if (!/^[a-zA-Z0-9._:-]+$/.test(clean)) return null;
  return clean;
}

function sanitizeLangEdge(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim();
  if (clean.length < 2 || clean.length > 16) return null;
  if (!/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/.test(clean)) return null;
  return clean;
}

function formatRefFallback(id: string): string {
  const clean = String(id || "").replace(/-/g, "").toUpperCase();
  return clean ? `SUP-${clean.slice(0, 8)}` : "SUP";
}

function decodeCursorEdge(raw: string): { createdAt: string; id: string } | null {
  const idx = raw.indexOf("|");
  if (idx <= 0) return null;
  const ts = raw.slice(0, idx).trim();
  const id = raw.slice(idx + 1).trim();
  if (!UUID_REGEX.test(id)) return null;
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return null;
  return { createdAt: new Date(ms).toISOString(), id };
}

function normalizeTicketEdge(row: Record<string, unknown>) {
  const id = String(row.id || "");
  const statusRaw = String(row.status || "open").trim().toLowerCase();
  const priorityRaw = String(row.priority || "normal").trim().toLowerCase();
  return {
    id,
    reference_code: String(row.reference_code || "") || formatRefFallback(id),
    name: row.name || null,
    username: row.username || null,
    category: String(row.category || "Other"),
    priority: HELP_PRIORITY_SET.has(priorityRaw) ? priorityRaw : "normal",
    subject: String(row.subject || ""),
    message: String(row.message || ""),
    status: HELP_STATUS_SET.has(statusRaw) ? statusRaw : "open",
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

async function hashEmailShort(email: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(email.toLowerCase().trim()),
  );
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 24);
}

async function getIdemCacheKeyEdge(email: string, idempotencyKey: string): Promise<string> {
  const [emailHash, idemHash] = await Promise.all([
    hashEmailShort(email),
    hashEmailShort(idempotencyKey),
  ]);
  return `help:u:idem:${emailHash}:${idemHash}`;
}

async function getCachedIdempotentTicketEdge(
  cleanEmail: string,
  idempotencyKey: string | null,
): Promise<Record<string, unknown> | null> {
  if (!idempotencyKey) return null;
  try {
    const key = await getIdemCacheKeyEdge(cleanEmail, idempotencyKey);
    const res = await upstashPipeline([["GET", key]]);
    const raw = res?.[0]?.result;
    if (typeof raw !== "string" || !raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function cacheIdempotentTicketEdge(
  cleanEmail: string,
  idempotencyKey: string | null,
  ticket: Record<string, unknown> | null,
) {
  if (!idempotencyKey || !ticket) return;
  try {
    const key = await getIdemCacheKeyEdge(cleanEmail, idempotencyKey);
    await upstashPipeline([["SET", key, JSON.stringify(ticket), "EX", 86400]]);
  } catch {}
}

async function invalidateCachesEdge(cleanEmail: string) {
  try {
    const emailHash = await hashEmailShort(cleanEmail);
    await upstashPipeline([
      ["INCR", `help:u:ver:${emailHash}`],
      ["EXPIRE", `help:u:ver:${emailHash}`, 3600],
      ["INCR", "admin:tickets:ver"],
      ["EXPIRE", "admin:tickets:ver", 3600],
      ["DEL", "admin:tickets:counts:v1"],
      ["DEL", "admin:overview:stats"],
      ["DEL", "admin:overview:stats:v2"],
    ]);
  } catch {}
}

function sanitizePublicEventEdge(ev: Record<string, unknown>) {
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

function buildFallbackEventsEdge(ticket: Record<string, unknown>) {
  const id = String(ticket.id || "");
  const events: Array<Record<string, unknown>> = [
    {
      id: `evt-created-${id}`,
      ticket_id: id,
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
      id: `evt-reply-${id}`,
      ticket_id: id,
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
      id: `evt-closed-${id}`,
      ticket_id: id,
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

export async function handleGetHelpTicketsEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const rawLimit = Number(body?.limit);
  const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.floor(rawLimit))) : 20;
  const rawStatus = typeof body?.status === "string" ? body.status.trim().toLowerCase() : "";
  const statusFilter = HELP_STATUS_SET.has(rawStatus) ? rawStatus : "";
  const cursorRaw = typeof body?.cursor === "string" ? body.cursor.trim() : "";
  const cursor = cursorRaw ? decodeCursorEdge(cursorRaw) : null;
  if (cursorRaw && !cursor) {
    return errorResponse("Invalid pagination cursor.", 400);
  }

  const runList = async (cols: string) => {
    let q = supabase.from("help_tickets").select(cols).eq("user_email", cleanEmail);
    if (statusFilter) q = q.eq("status", statusFilter);
    if (cursor) {
      q = q.or(
        `created_at.lt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.lt.${cursor.id})`,
      );
    }
    return q.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit + 1);
  };

  let res = await runList(USER_TICKET_FULL_COLS);
  if (res?.error && isSchemaCompatErrorEdge(res.error)) {
    res = await runList(USER_TICKET_LEGACY_COLS);
  }
  if (res?.error) {
    return errorResponse("Failed to load help tickets.", 500);
  }

  const rows = Array.isArray(res?.data) ? res.data : [];
  const hasMore = rows.length > limit;
  const tickets = (hasMore ? rows.slice(0, limit) : rows).map((r: Record<string, unknown>) =>
    normalizeTicketEdge(r),
  );
  const last = tickets[tickets.length - 1];
  const nextCursor = hasMore && last?.created_at && last?.id
    ? `${last.created_at}|${last.id}`
    : null;

  return jsonResponse({ success: true, tickets, hasMore, nextCursor });
}

export async function handleGetHelpTicketDetailEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const ticketId = typeof body?.ticketId === "string" ? body.ticketId.trim() : "";
  if (!UUID_REGEX.test(ticketId)) {
    return errorResponse("Valid ticket ID is required.", 400);
  }

  let tRes = await supabase
    .from("help_tickets")
    .select(USER_TICKET_FULL_COLS)
    .eq("id", ticketId)
    .eq("user_email", cleanEmail)
    .maybeSingle();

  if (tRes?.error && isSchemaCompatErrorEdge(tRes.error)) {
    tRes = await supabase
      .from("help_tickets")
      .select(USER_TICKET_LEGACY_COLS)
      .eq("id", ticketId)
      .eq("user_email", cleanEmail)
      .maybeSingle();
  }
  if (tRes?.error) {
    return errorResponse("Failed to load ticket details.", 500);
  }
  if (!tRes?.data) {
    return errorResponse("Ticket not found.", 404);
  }

  const ticket = normalizeTicketEdge(tRes.data);
  const evRes = await supabase
    .from("help_ticket_events")
    .select(PUBLIC_EVENT_COLS)
    .eq("ticket_id", ticketId)
    .eq("is_internal", false)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(HELP_HISTORY_MAX_EVENTS + 1);

  let historyAvailable = true;
  let historyTruncated = false;
  let events: Array<Record<string, unknown>>;
  if (evRes?.error) {
    historyAvailable = false;
    events = buildFallbackEventsEdge(ticket);
  } else if (Array.isArray(evRes?.data) && evRes.data.length > 0) {
    const publicRows = evRes.data.filter((ev: Record<string, unknown>) => !ev?.is_internal);
    historyTruncated = publicRows.length > HELP_HISTORY_MAX_EVENTS;
    const bounded = historyTruncated ? publicRows.slice(0, HELP_HISTORY_MAX_EVENTS) : publicRows;
    events = bounded
      .slice()
      .reverse()
      .map((ev: Record<string, unknown>) => sanitizePublicEventEdge(ev));
  } else {
    events = buildFallbackEventsEdge(ticket);
  }

  return jsonResponse({ success: true, ticket, events, historyAvailable, historyTruncated });
}

export async function handleCreateHelpTicketEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  req: Request,
  body: Record<string, unknown>,
): Promise<Response> {
  const clientIp = getEdgeClientIp(req);
  const ipRl = await checkEdgeRateLimit(`helpcenter:create_ip:${clientIp}`, 20, 3600, { clientIp });
  if (!ipRl.allowed) {
    return errorResponse("Limit reached, try again later.", 429, {
      retryAfter: ipRl.retryAfter || undefined,
    });
  }

  const idempotencyKey = sanitizeIdempotencyKeyEdge(
    req.headers.get("x-idempotency-key") || body?.idempotencyKey,
  );
  if (idempotencyKey) {
    const cachedTicket = await getCachedIdempotentTicketEdge(cleanEmail, idempotencyKey);
    if (cachedTicket) {
      return jsonResponse({ success: true, deduplicated: true, ticket: cachedTicket }, 200);
    }
  }

  const rl = await checkEdgeRateLimit(`helpcenter:create:${cleanEmail}`, HELP_MAX_NEW_TICKETS_PER_24H, 86400, {
    clientIp,
  });
  if (!rl.allowed) {
    if (idempotencyKey) {
      try {
        const existingRes = await supabase
          .from("help_tickets")
          .select(USER_TICKET_FULL_COLS)
          .eq("user_email", cleanEmail)
          .eq("idempotency_key", idempotencyKey)
          .maybeSingle();
        if (!existingRes?.error && existingRes?.data) {
          const normalized = normalizeTicketEdge(existingRes.data as Record<string, unknown>);
          await cacheIdempotentTicketEdge(cleanEmail, idempotencyKey, normalized);
          return jsonResponse({ success: true, deduplicated: true, ticket: normalized }, 200);
        }
      } catch {}
    }
    return errorResponse("Limit reached, try again later.", 429, {
      retryAfter: rl.retryAfter || undefined,
    });
  }

  const nameRaw = typeof body?.name === "string" ? body.name.trim() : "";
  if (nameRaw.length > 100) {
    return errorResponse("Name must be 100 characters or fewer.", 400);
  }
  const name = nameRaw;
  const rawHandle = typeof body?.username === "string" ? body.username.trim().slice(0, 64) : "";
  const username =
    rawHandle && !(rawHandle.includes("@") && !rawHandle.startsWith("@"))
      ? (rawHandle.startsWith("@") ? rawHandle : `@${rawHandle}`).slice(0, 64)
      : null;
  const rawCategory = typeof body?.category === "string" ? body.category.trim().slice(0, 80) : "";
  const category = HELP_CATEGORY_BY_LOWER.get(rawCategory.toLowerCase()) || "";
  const rawPriority = typeof body?.priority === "string" ? body.priority.trim().toLowerCase() : "normal";
  const priority = HELP_PRIORITY_SET.has(rawPriority) ? rawPriority : "normal";
  const subject = typeof body?.subject === "string" ? body.subject.trim() : "";
  const message = typeof body?.message === "string" ? body.message.trim() : "";

  if (!category) return errorResponse("Select a valid category.", 400);
  if (subject.length < 3 || subject.length > 150) {
    return errorResponse("Subject must be between 3 and 150 characters.", 400);
  }
  if (message.length < 20 || message.length > 2000) {
    return errorResponse("Message must be between 20 and 2000 characters.", 400);
  }
  if (
    hasDisallowedMarkupEdge(name) ||
    (rawHandle && hasDisallowedMarkupEdge(rawHandle)) ||
    hasDisallowedMarkupEdge(category) ||
    hasDisallowedMarkupEdge(subject) ||
    hasDisallowedMarkupEdge(message)
  ) {
    return errorResponse("Input contains disallowed content.", 400);
  }

  const clientType = detectClientTypeEdge(req);
  const preferredLanguage = sanitizeLangEdge(
    body?.preferredLanguage || req.headers.get("accept-language")?.split(",")[0],
  );
  const metadata = sanitizeMetadataEdge(body?.metadata);

  const rpcRes = await supabase.rpc("create_help_ticket_atomic", {
    p_user_email: cleanEmail,
    p_name: name,
    p_username: username,
    p_category: category,
    p_priority: priority,
    p_subject: subject,
    p_message: message,
    p_client_type: clientType,
    p_preferred_language: preferredLanguage,
    p_idempotency_key: idempotencyKey,
    p_metadata: metadata,
  });

  if (!rpcRes?.error && rpcRes?.data && typeof rpcRes.data === "object") {
    const d = rpcRes.data as Record<string, unknown>;
    if (d.success === false) {
      return errorResponse(
        String(d.error || "Unable to submit request."),
        d.code === "RATE_LIMIT" ? 429 : 400,
      );
    }
    const normalized = d.ticket ? normalizeTicketEdge(d.ticket as Record<string, unknown>) : null;
    await Promise.allSettled([
      invalidateCachesEdge(cleanEmail),
      cacheIdempotentTicketEdge(cleanEmail, idempotencyKey, normalized),
    ]);
    return jsonResponse(
      {
        success: true,
        deduplicated: Boolean(d.deduplicated),
        ticket: normalized,
      },
      d.deduplicated ? 200 : 201,
    );
  }

  if (rpcRes?.error && !isSchemaCompatErrorEdge(rpcRes.error)) {
    return errorResponse("Failed to submit request. Please try again.", 500);
  }

  // Fallback for pre-migration schemas (fail closed if rate-limit check errors)
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const recentRes = await supabase
    .from("help_tickets")
    .select("id")
    .eq("user_email", cleanEmail)
    .gte("created_at", since)
    .limit(HELP_MAX_NEW_TICKETS_PER_24H);

  if (recentRes?.error) {
    return errorResponse("Service temporarily unavailable. Please try again later.", 500);
  }

  if (Array.isArray(recentRes?.data) && recentRes.data.length >= HELP_MAX_NEW_TICKETS_PER_24H) {
    return errorResponse(
      "Daily ticket limit reached. Please reply to an existing open request or try again later.",
      429,
    );
  }

  const insRes = await supabase
    .from("help_tickets")
    .insert([
      {
        user_email: cleanEmail,
        name,
        category,
        subject,
        message,
        status: "open",
      },
    ])
    .select(USER_TICKET_LEGACY_COLS)
    .maybeSingle();

  if (insRes?.error) {
    return errorResponse("Failed to submit request. Please try again.", 500);
  }

  await invalidateCachesEdge(cleanEmail);
  return jsonResponse(
    {
      success: true,
      deduplicated: false,
      ticket: insRes?.data ? normalizeTicketEdge(insRes.data) : null,
    },
    201,
  );
}

export async function handleReplyHelpTicketEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const rl = await checkEdgeRateLimit(
    `helpcenter:reply:${cleanEmail}`,
    HELP_MAX_REPLIES_PER_HOUR,
    3600,
  );
  if (!rl.allowed) {
    return errorResponse("Too many replies. Please wait a moment.", 429, {
      retryAfter: rl.retryAfter,
    });
  }

  const ticketId = typeof body?.ticketId === "string" ? body.ticketId.trim() : "";
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!UUID_REGEX.test(ticketId)) return errorResponse("Valid ticket ID is required.", 400);
  if (!message || message.length > 2000) {
    return errorResponse("Reply must be between 1 and 2000 characters.", 400);
  }
  if (hasDisallowedMarkupEdge(message)) {
    return errorResponse("Message contains disallowed content.", 400);
  }

  const rpcRes = await supabase.rpc("append_help_ticket_reply_atomic", {
    p_ticket_id: ticketId,
    p_actor_type: "user",
    p_actor_email: cleanEmail,
    p_message: message,
    p_is_internal: false,
  });

  if (!rpcRes?.error && rpcRes?.data && typeof rpcRes.data === "object") {
    const d = rpcRes.data as Record<string, unknown>;
    if (d.success === false) {
      const isCooldown = d.code === "FOLLOWUP_COOLDOWN";
      const retryAfter = isCooldown
        ? Math.max(1, Math.min(86400, Math.ceil(Number(d.retryAfterSeconds) || 86400)))
        : undefined;
      return jsonResponse(
        {
          error: String(d.error || "Unable to send reply."),
          ...(d.code ? { code: String(d.code) } : {}),
          ...(retryAfter !== undefined ? { retryAfter } : {}),
        },
        d.code === "NOT_FOUND" ? 404 : isCooldown ? 429 : 400,
        retryAfter !== undefined ? { "Retry-After": String(retryAfter) } : {},
      );
    }
    await invalidateCachesEdge(cleanEmail);
    return jsonResponse({
      success: true,
      ticket: d.ticket ? normalizeTicketEdge(d.ticket as Record<string, unknown>) : null,
      event:
        d.event && typeof d.event === "object"
          ? sanitizePublicEventEdge(d.event as Record<string, unknown>)
          : null,
    });
  }

  if (rpcRes?.error && !isSchemaCompatErrorEdge(rpcRes.error)) {
    return errorResponse("Failed to save your reply.", 500);
  }

  // Pre-migration fallback matching Web PATCH /api/helpcenter:
  // Verify ownership/closed state, then return 503 rather than silently dropping the reply message.
  const ownedRes = await supabase
    .from("help_tickets")
    .select(USER_TICKET_LEGACY_COLS)
    .eq("id", ticketId)
    .eq("user_email", cleanEmail)
    .maybeSingle();
  if (ownedRes?.error) {
    return errorResponse("Failed to load ticket.", 500);
  }
  if (!ownedRes?.data) {
    return errorResponse("Ticket not found.", 404);
  }
  const curStatus = String(ownedRes.data.status || "open").trim().toLowerCase();
  if (curStatus === "closed") {
    return errorResponse("Cannot reply to a closed support ticket.", 400);
  }
  return errorResponse(
    "Follow-up replies require the latest help center migration. Your message was not saved.",
    503,
  );
}

export async function handleReopenHelpTicketEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const rl = await checkEdgeRateLimit(
    `helpcenter:reopen:${cleanEmail}`,
    10,
    3600,
  );
  if (!rl.allowed) {
    return errorResponse("Too many requests. Please wait a moment.", 429, {
      retryAfter: rl.retryAfter,
    });
  }

  const ticketId = typeof body?.ticketId === "string" ? body.ticketId.trim() : "";
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  if (!UUID_REGEX.test(ticketId)) return errorResponse("Valid ticket ID is required.", 400);
  if (reason.length > 500) {
    return errorResponse("Reason must be 500 characters or fewer.", 400);
  }
  if (reason && hasDisallowedMarkupEdge(reason)) {
    return errorResponse("Reason contains disallowed content.", 400);
  }

  const rpcRes = await supabase.rpc("update_help_ticket_status_atomic", {
    p_ticket_id: ticketId,
    p_actor_type: "user",
    p_actor_email: cleanEmail,
    p_new_status: "reopened",
    p_priority: null,
    p_assigned_admin_email: null,
    p_resolution_note: reason || null,
  });

  if (!rpcRes?.error && rpcRes?.data && typeof rpcRes.data === "object") {
    const d = rpcRes.data as Record<string, unknown>;
    if (d.success === false) {
      return errorResponse(
        String(d.error || "Unable to reopen ticket."),
        d.code === "NOT_FOUND" ? 404 : d.code === "FORBIDDEN" ? 403 : 400,
      );
    }
    await invalidateCachesEdge(cleanEmail);
    return jsonResponse({
      success: true,
      ticket: d.ticket ? normalizeTicketEdge(d.ticket as Record<string, unknown>) : null,
    });
  }

  if (rpcRes?.error && !isSchemaCompatErrorEdge(rpcRes.error)) {
    return errorResponse("Failed to reopen ticket.", 500);
  }

  // Pre-migration fallback matching Web PATCH /api/helpcenter
  const ownedRes = await supabase
    .from("help_tickets")
    .select(USER_TICKET_LEGACY_COLS)
    .eq("id", ticketId)
    .eq("user_email", cleanEmail)
    .maybeSingle();
  if (ownedRes?.error) {
    return errorResponse("Failed to load ticket.", 500);
  }
  if (!ownedRes?.data) {
    return errorResponse("Ticket not found.", 404);
  }
  const curStatus = String(ownedRes.data.status || "open").trim().toLowerCase();
  if (curStatus !== "resolved" && curStatus !== "closed") {
    return errorResponse("Only resolved or closed tickets can be reopened.", 400);
  }
  const updRes = await supabase
    .from("help_tickets")
    .update({ status: "open", resolved_at: null })
    .eq("id", ticketId)
    .eq("user_email", cleanEmail)
    .select(USER_TICKET_LEGACY_COLS)
    .maybeSingle();
  if (updRes?.error || !updRes?.data) {
    return errorResponse("Failed to reopen ticket.", 500);
  }
  await invalidateCachesEdge(cleanEmail);
  return jsonResponse({
    success: true,
    ticket: normalizeTicketEdge(updRes.data),
  });
}

import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import { getBookmarkRestrictionStatusEdge } from "../_shared/bookmarkRestrictionGuard.ts";
import { resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";
import {
  getOpaquePublisherKeyEdge,
  hydrateEdgePublisherProfiles,
} from "./feedProfiles.ts";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PITCH_LIST_CACHE_TTL_SEC = 20;
const PITCH_CACHE_KEY = (adId: string) => `pitch:list:v1:${adId}`;

function encodeBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(input: string): string {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + "=".repeat(padLen));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function encodePitchCursorEdge(requestedAt: string, id: string): string {
  return encodeBase64Url(JSON.stringify({ requestedAt, id }));
}

export function decodePitchCursorEdge(raw?: string | null): { requestedAt: string; id: string } | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 64 && Number.isFinite(Date.parse(trimmed))) {
    return { requestedAt: new Date(trimmed).toISOString(), id: "" };
  }
  if (trimmed.length > 256) return null;
  try {
    const parsed = JSON.parse(decodeBase64Url(trimmed));
    if (
      parsed &&
      typeof parsed.requestedAt === "string" &&
      Number.isFinite(Date.parse(parsed.requestedAt))
    ) {
      const id = typeof parsed.id === "string" && UUID_REGEX.test(parsed.id) ? parsed.id : "";
      return { requestedAt: new Date(parsed.requestedAt).toISOString(), id };
    }
  } catch {}
  return null;
}

async function invalidateUserNotificationCachesEdge(email: string): Promise<void> {
  const clean = String(email || "").toLowerCase().trim();
  if (!clean) return;
  await upstashPipeline([
    ["DEL", `notifications:user:${clean}`],
    ["DEL", `notifications:${clean}`],
    ["INCR", `notifications:ver:${clean}`],
  ]).catch(() => null);
}

async function hmacSha256HexEdge(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function getUserRealtimeTopicEdge(emailKey: string): Promise<string> {
  const data = new TextEncoder().encode(emailKey);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
  return `realtime:user:${hex}`;
}

async function hashPitchOwnerEdge(emailLower: string): Promise<string> {
  const data = new TextEncoder().encode(emailLower);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 32);
}

async function dispatchNotificationWebhookEdge(notification: {
  id?: string;
  user_email: string;
  title: string;
  message: string;
  created_at?: string;
}): Promise<void> {
  const emailKey = String(notification.user_email || "").toLowerCase().trim();
  if (!emailKey) return;
  const createdAt = notification.created_at || new Date().toISOString();
  const payload = {
    event: "notification.created",
    timestamp: Date.now(),
    data: {
      id: notification.id || crypto.randomUUID(),
      user_email: emailKey,
      title: notification.title,
      message: notification.message,
      created_at: createdAt,
    },
  };
  const payloadString = JSON.stringify(payload);

  await upstashPipeline([
    ["DEL", `notifications:user:${emailKey}`],
    ["DEL", `notifications:${emailKey}`],
    ["INCR", `notifications:ver:${emailKey}`],
    ["PUBLISH", "live:notifications", payloadString],
    ["PUBLISH", `live:notifications:${emailKey}`, payloadString],
  ]).catch(() => null);

  // Optional Supabase Realtime broadcast (gated behind opt-in flag to preserve Realtime quota)
  const realtimeEnabled =
    (Deno.env.get("ENABLE_SUPABASE_REALTIME_BROADCAST") || "").trim() === "true";
  const supabaseUrl = (Deno.env.get("SUPABASE_URL") || Deno.env.get("NEXT_PUBLIC_SUPABASE_URL") || "").trim();
  const serviceKey = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "").trim();
  if (realtimeEnabled && supabaseUrl && serviceKey) {
    try {
      const userTopic = await getUserRealtimeTopicEdge(emailKey);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      await fetch(`${supabaseUrl}/realtime/v1/api/broadcast`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
        body: JSON.stringify({
          messages: [
            {
              topic: userTopic,
              event: "notification",
              payload: { ...payload.data, read: false },
            },
          ],
        }),
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));
    } catch {}
  }

  const webhookUrl = (
    Deno.env.get("NOTIFICATION_WEBHOOK_URL") ||
    Deno.env.get("EARNING_WEBHOOK_URL") ||
    ""
  ).trim();
  const webhookSecret = (Deno.env.get("WEBHOOK_SECRET_KEY") || "").trim();
  if (webhookUrl && webhookSecret) {
    try {
      const timestamp = Date.now().toString();
      const nonce = crypto.randomUUID();
      const signature = await hmacSha256HexEdge(webhookSecret, `${timestamp}.${nonce}.${payloadString}`);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3500);
      await fetch(webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Xea-Signature-256": signature,
          "X-Xea-Timestamp": timestamp,
          "X-Xea-Nonce": nonce,
          "User-Agent": "Xea-Notification-Webhook/2.0",
        },
        body: payloadString,
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));
    } catch {}
  }
}
const MAX_PITCH_LEN = 500;
const INVISIBLE_OR_BIDI_CONTROL_REGEX = /[\u00AD\u034F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;
const SAFE_PITCH_CHAR_REGEX = /^[\p{L}\p{M}0-9\s.,?!'\u2019\-:/()%$\u20A6&+"]+$/u;
const CONFUSABLE_MAP: Record<string, string> = {
  "\u0430": "a", "\u0410": "A", "\u0432": "b", "\u0412": "B", "\u0441": "c", "\u0421": "C",
  "\u0435": "e", "\u0415": "E", "\u0455": "s", "\u0405": "S", "\u0456": "i", "\u0406": "I",
  "\u0458": "j", "\u0408": "J", "\u043A": "k", "\u041A": "K", "\u043C": "m", "\u041C": "M",
  "\u043D": "h", "\u041D": "H", "\u043E": "o", "\u041E": "O", "\u0440": "p", "\u0420": "P",
  "\u0442": "t", "\u0422": "T", "\u0445": "x", "\u0425": "X", "\u0443": "y", "\u0423": "Y",
  "\u03B1": "a", "\u0391": "A", "\u03B2": "b", "\u0392": "B", "\u03B5": "e", "\u0395": "E",
  "\u03B7": "n", "\u0397": "H", "\u03B9": "i", "\u0399": "I", "\u03BA": "k", "\u039A": "K",
  "\u03BC": "m", "\u039C": "M", "\u03BD": "v", "\u039D": "N", "\u03BF": "o", "\u039F": "O",
  "\u03C1": "p", "\u03A1": "P", "\u03C4": "t", "\u03A4": "T", "\u03C5": "u", "\u03A5": "Y",
  "\u03C7": "x", "\u03A7": "X", "\u03B6": "z", "\u0396": "Z",
};
const URL_OR_DOMAIN_REGEX =
  /\/\/|\bxn--|\b(?:https?|ftp|www|wa\.me|t\.me|bit\.ly|tinyurl|goo\.gl|youtu\.be|linktr\.ee)\b|\b[a-z0-9-]{2,}\.(?:com|net|org|ng|io|co|app|me|ly|xyz|info|biz|shop|store|site|online)\b/i;
const EMAIL_ADDRESS_REGEX = /[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/i;
const PHONE_NUMBER_REGEX = /(?:\+?\d[\s\-().]*){10,15}/;
const SCRIPT_OR_SQL_PATTERN_REGEX =
  /(?:<\s*script|<\s*\/?\s*[a-z]|javascript\s*:|vbscript\s*:|data\s*:\s*(?:text|image|application|video|audio|xml|multipart)|onerror\s*=|onload\s*=|onclick\s*=|--|\/\*|\*\/|;\s*(?:drop|delete|insert|update|alter|union|select)|union\s+select|drop\s+table|insert\s+into|delete\s+from|alter\s+table|truncate\s+table|select\s+\*\s+from)/i;

function toHomographSkeletonEdge(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\u0000-\u007F]/g, (ch) => CONFUSABLE_MAP[ch] ?? ch);
}

function sanitizePublicTextEdge(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  const t = raw.trim();
  if (!t || t.includes("@") || /^enc:v[12]:/.test(t)) return "";
  return t.slice(0, maxLen);
}

function validatePitchEdge(raw: unknown): { valid: boolean; sanitized: string; error?: string } {
  if (typeof raw !== "string") {
    return { valid: false, sanitized: "", error: "Please enter a pitch message." };
  }
  if (INVISIBLE_OR_BIDI_CONTROL_REGEX.test(raw)) {
    return {
      valid: false,
      sanitized: "",
      error: "Pitch contains unsupported invisible or direction-override characters.",
    };
  }
  const normalized = raw
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    .replace(/\t+/g, " ")
    .replace(/[ ]{2,}/g, " ")
    .trim();
  if (!normalized) return { valid: false, sanitized: "", error: "Pitch message cannot be empty." };
  if (normalized.length > MAX_PITCH_LEN) {
    return { valid: false, sanitized: normalized.slice(0, MAX_PITCH_LEN), error: "Pitch must be 500 characters or fewer." };
  }
  if (!SAFE_PITCH_CHAR_REGEX.test(normalized)) {
    return {
      valid: false,
      sanitized: normalized,
      error: "Only basic plain text punctuation is allowed. Links, scripts, emails, and emojis are blocked.",
    };
  }
  const skeleton = toHomographSkeletonEdge(normalized);
  if (EMAIL_ADDRESS_REGEX.test(normalized) || EMAIL_ADDRESS_REGEX.test(skeleton)) {
    return { valid: false, sanitized: normalized, error: "Email addresses are not allowed in pitch messages." };
  }
  if (PHONE_NUMBER_REGEX.test(normalized) || PHONE_NUMBER_REGEX.test(skeleton)) {
    return { valid: false, sanitized: normalized, error: "Phone numbers are not allowed in pitch messages." };
  }
  if (URL_OR_DOMAIN_REGEX.test(normalized) || URL_OR_DOMAIN_REGEX.test(skeleton)) {
    return { valid: false, sanitized: normalized, error: "Links are not allowed in pitch messages." };
  }
  if (SCRIPT_OR_SQL_PATTERN_REGEX.test(normalized) || SCRIPT_OR_SQL_PATTERN_REGEX.test(skeleton)) {
    return { valid: false, sanitized: normalized, error: "Pitch contains blocked syntax." };
  }
  return { valid: true, sanitized: normalized };
}

function isMissingErr(err: unknown): boolean {
  const e = err as Record<string, unknown> | null;
  const code = String(e?.code || "");
  const msg = String(e?.message || "").toLowerCase();
  return (
    code === "42P01" ||
    code === "42883" ||
    code === "42703" ||
    code === "PGRST202" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("could not find")
  );
}

function mapBuyerSummary(row: Record<string, unknown>) {
  const status = String(row.status || "pending").toLowerCase() === "pitched" ? "pitched" : "pending";
  return {
    id: String(row.id || ""),
    adId: String(row.ad_id || ""),
    status,
    pitchMessage: status === "pitched" && row.pitch_message ? String(row.pitch_message) : null,
    requestedAt: String(row.requested_at || new Date().toISOString()),
    pitchedAt: row.pitched_at ? String(row.pitched_at) : null,
  };
}

export async function handleRequestPitchEdge(
  supabase: any,
  userEmail: string,
  body: Record<string, unknown>,
) {
  const cleanEmail = userEmail.toLowerCase().trim();
  const rl = await checkEdgeRateLimit(`pitch:req:${cleanEmail}`, 30, 60);
  if (!rl.allowed) return errorResponse("Too many requests. Please wait.", 429);

  const adId = String(body?.adId || "").trim();
  if (!UUID_REGEX.test(adId)) return errorResponse("Invalid adId.", 400);

  const restrict = await getBookmarkRestrictionStatusEdge(supabase, cleanEmail);
  if (restrict.unavailable) {
    return errorResponse(
      restrict.message || "Pitch access temporarily unavailable. Please try again in a moment.",
      503,
      { code: "SERVICE_UNAVAILABLE" },
    );
  }
  if (restrict.restricted) {
    return errorResponse(restrict.message || "Your bookmark and pitch privileges are currently restricted.", 403);
  }

  const { data, error } = await supabase.rpc("request_ad_pitch_atomic", {
    p_buyer_email: cleanEmail,
    p_ad_id: adId,
  });
  if (error) {
    return errorResponse(
      isMissingErr(error) ? "Pitch requests are temporarily unavailable." : "Unable to request pitch.",
      isMissingErr(error) ? 503 : 500,
    );
  }
  const res = (data || {}) as Record<string, unknown>;
  if (res.success === false) {
    const code = String(res.code || "");
    const status =
      code === "BUSY"
        ? 503
        : code === "AD_NOT_FOUND"
        ? 404
        : code === "BOOKMARKS_DISABLED" || code === "SELF_PITCH" || code === "NOT_BOOKMARKED"
        ? 403
        : 400;
    return errorResponse(String(res.error || "Unable to request pitch."), status);
  }
  await upstashPipeline([["DEL", PITCH_CACHE_KEY(adId)]]).catch(() => null);
  return jsonResponse({
    success: true,
    alreadyRequested: Boolean(res.alreadyRequested),
    pitchRequestCount: typeof res.pitchRequestCount === "number" ? res.pitchRequestCount : undefined,
    request: res.request ? mapBuyerSummary(res.request as Record<string, unknown>) : undefined,
  });
}

export async function handleListPitchRequestsEdge(
  supabaseRead: any,
  advertiserEmail: string,
  body: Record<string, unknown>,
) {
  const cleanAdv = advertiserEmail.toLowerCase().trim();
  const rl = await checkEdgeRateLimit(`pitch:list:${cleanAdv}`, 60, 60);
  if (!rl.allowed) return errorResponse("Too many requests. Please wait.", 429);

  const adId = String(body?.adId || "").trim();
  if (!UUID_REGEX.test(adId)) return errorResponse("Valid adId is required.", 400);

  const rawLimit = Number(body?.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.max(1, Math.min(50, Math.floor(rawLimit)))
    : 30;
  const cursorRaw = typeof body?.cursor === "string" ? body.cursor.trim() : "";
  const cursor = decodePitchCursorEdge(cursorRaw);

  const isCacheablePage1 = !cursor && !cursorRaw && limit === 30;
  const cacheKey = PITCH_CACHE_KEY(adId);
  const ownerHash = await hashPitchOwnerEdge(cleanAdv).catch(() => "");
  let legacyCachedBody: Record<string, unknown> | null = null;

  // Check page-1 cache before DB ownership queries; verify opaque owner hash to prevent IDOR.
  if (isCacheablePage1) {
    try {
      const cachedPipe = await upstashPipeline([["GET", cacheKey]], 600).catch(() => null);
      const cachedStr = cachedPipe?.[0]?.result;
      if (typeof cachedStr === "string" && cachedStr) {
        const parsed = JSON.parse(cachedStr);
        if (parsed && parsed.success) {
          const {
            status: _ignoredStatus,
            _ownerHash: cachedOwnerHash,
            ...cachedBody
          } = parsed as Record<string, unknown>;
          if (ownerHash && typeof cachedOwnerHash === "string" && cachedOwnerHash === ownerHash) {
            return jsonResponse(cachedBody);
          }
          if (!cachedOwnerHash) {
            legacyCachedBody = cachedBody;
          }
        }
      }
    } catch {}
  }

  const tables = ["addsactive", "completed_ads", "addscompleted"];
  let adRow: Record<string, unknown> | null = null;
  for (const tbl of tables) {
    const { data } = await supabaseRead
      .from(tbl)
      .select("id, user_email, product_name, ad_content, bookmark_count, pitch_request_count, pending_pitch_count")
      .eq("id", adId)
      .maybeSingle();
    if (data) {
      adRow = data as Record<string, unknown>;
      break;
    }
  }
  if (!adRow) return errorResponse("Ad not found.", 404);
  if (String(adRow.user_email || "").toLowerCase().trim() !== cleanAdv) {
    return errorResponse("Not authorized to view pitch requests for this ad.", 403);
  }
  if (legacyCachedBody) {
    return jsonResponse(legacyCachedBody);
  }

  let query = supabaseRead
    .from("ad_pitch_requests")
    .select("id, ad_id, buyer_email, status, pitch_message, requested_at, pitched_at")
    .eq("ad_id", adId)
    .eq("advertiser_email", cleanAdv);
  if (cursor) {
    query = cursor.id
      ? query.or(
          `requested_at.lt.${cursor.requestedAt},and(requested_at.eq.${cursor.requestedAt},id.lt.${cursor.id})`,
        )
      : query.lt("requested_at", cursor.requestedAt);
  }

  const [{ data: rawRows, error }, shardDeltaRes] = await Promise.all([
    query
      .order("requested_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit + 1),
    typeof supabaseRead?.rpc === "function"
      ? Promise.resolve(
          supabaseRead.rpc("get_ad_pitch_shard_deltas", { p_ad_ids: [adId] }),
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  let reqDelta = 0;
  let pendingDelta = 0;
  if (shardDeltaRes && !shardDeltaRes.error && Array.isArray(shardDeltaRes.data)) {
    const match = (shardDeltaRes.data as Array<Record<string, unknown>>).find(
      (r) => String(r?.ad_id || "").trim() === adId,
    );
    if (match) {
      reqDelta = Number(match.request_delta ?? 0) || 0;
      pendingDelta = Number(match.pending_delta ?? 0) || 0;
    }
  }

  const adTitle = String(adRow.product_name || adRow.ad_content || "Campaign").replace(/\s+/g, " ").trim().slice(0, 80) || "Campaign";
  const bookmarkCount = Math.max(0, Number(adRow.bookmark_count || 0));
  const pitchRequestCount = Math.max(0, Number(adRow.pitch_request_count || 0) + reqDelta);
  const pendingPitchCount = Math.max(0, Number(adRow.pending_pitch_count || 0) + pendingDelta);

  if (error) {
    if (isMissingErr(error)) {
      return jsonResponse({ success: true, adTitle, bookmarkCount, pitchRequestCount, pendingPitchCount, items: [], nextCursor: null, hasMore: false });
    }
    return errorResponse("Unable to load pitch requests.", 500);
  }

  const rows = Array.isArray(rawRows) ? (rawRows as Array<Record<string, unknown>>) : [];
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;

  const emails = Array.from(new Set(pageRows.map((r) => String(r.buyer_email || "").toLowerCase().trim()).filter(Boolean)));
  const profilesMap: Record<string, Record<string, unknown>> =
    emails.length > 0
      ? await hydrateEdgePublisherProfiles(supabaseRead, emails).catch(() => ({}))
      : {};

  const items = await Promise.all(
    pageRows.map(async (row) => {
      const buyerEmail = String(row.buyer_email || "").toLowerCase().trim();
      const pubKey = await getOpaquePublisherKeyEdge(buyerEmail).catch(() => String(row.id || ""));
      const p = (buyerEmail && profilesMap[buyerEmail]) || (pubKey && profilesMap[pubKey]) || {};
      const nameCandidates = [p.business_name, p.firstName, p.username];
      let displayName = "Member";
      for (const c of nameCandidates) {
        if (typeof c !== "string") continue;
        const cleaned = c.replace(/^@+/, "").trim();
        if (cleaned && !cleaned.includes("@") && !/^enc:v[12]:/.test(cleaned)) {
          displayName = cleaned;
          break;
        }
      }
      const rawHandle = typeof p.username === "string" ? p.username.replace(/^@+/, "").trim() : "";
      const handle = rawHandle && !rawHandle.includes("@") && !/^enc:v[12]:/.test(rawHandle) ? rawHandle : "";
      const status = String(row.status || "pending").toLowerCase() === "pitched" ? "pitched" : "pending";
      // Strictly omit buyer_email, phone, and any encrypted PII
      return {
        id: String(row.id || ""),
        adId: String(row.ad_id || ""),
        status,
        pitchMessage: status === "pitched" && row.pitch_message ? String(row.pitch_message) : null,
        requestedAt: String(row.requested_at || new Date().toISOString()),
        pitchedAt: row.pitched_at ? String(row.pitched_at) : null,
        buyer: {
          publicKey: pubKey || String(row.id || ""),
          displayName,
          handle,
          avatarUrl: String(p.profileImage || ""),
          gender: sanitizePublicTextEdge(p.gender, 24),
          bio: sanitizePublicTextEdge(p.bio, 300),
          location: sanitizePublicTextEdge(p.location, 80),
          country: sanitizePublicTextEdge(p.country, 60),
          createdAt: String(p.created_at || ""),
          isMonetized: Boolean(p.monetized),
          isCareer: Boolean(p.is_career),
          isAffiliate: Boolean(p.is_affiliate),
          affiliateRole: p.affiliate_role ? String(p.affiliate_role) : null,
        },
      };
    }),
  );

  const lastRow = pageRows[pageRows.length - 1];
  const responsePayload = {
    success: true,
    adTitle,
    bookmarkCount,
    pitchRequestCount: Math.max(pitchRequestCount, items.length),
    pendingPitchCount,
    items,
    nextCursor:
      hasMore && lastRow?.requested_at
        ? encodePitchCursorEdge(String(lastRow.requested_at), String(lastRow.id || ""))
        : null,
    hasMore,
  };
  if (isCacheablePage1) {
    upstashPipeline(
      [
        [
          "SET",
          cacheKey,
          JSON.stringify(ownerHash ? { ...responsePayload, _ownerHash: ownerHash } : responsePayload),
          "EX",
          PITCH_LIST_CACHE_TTL_SEC,
        ],
      ],
      600,
    ).catch(() => null);
  }
  return jsonResponse(responsePayload);
}

export async function handleSendPitchEdge(
  supabase: any,
  advertiserEmail: string,
  body: Record<string, unknown>,
) {
  const cleanAdv = advertiserEmail.toLowerCase().trim();
  const rl = await checkEdgeRateLimit(`pitch:send:${cleanAdv}`, 30, 60);
  if (!rl.allowed) return errorResponse("Too many requests. Please wait.", 429);

  const requestId = String(body?.requestId || "").trim();
  if (!UUID_REGEX.test(requestId)) return errorResponse("Invalid requestId.", 400);

  const validation = validatePitchEdge(body?.message);
  if (!validation.valid) return errorResponse(validation.error || "Invalid pitch message.", 400);

  const restrict = await getBookmarkRestrictionStatusEdge(supabase, cleanAdv);
  if (restrict.unavailable) {
    return errorResponse(
      restrict.message || "Pitch access temporarily unavailable. Please try again in a moment.",
      503,
      { code: "SERVICE_UNAVAILABLE" },
    );
  }
  if (restrict.restricted) {
    return errorResponse(restrict.message || "Your bookmark and pitch privileges are currently restricted.", 403);
  }

  const { data, error } = await supabase.rpc("send_ad_pitch_atomic", {
    p_advertiser_email: cleanAdv,
    p_request_id: requestId,
    p_pitch_message: validation.sanitized,
  });
  if (error) {
    return errorResponse(
      isMissingErr(error) ? "Pitch messaging is temporarily unavailable." : "Failed to send pitch.",
      isMissingErr(error) ? 503 : 500,
    );
  }
  const res = (data || {}) as Record<string, unknown>;
  if (res.success === false) {
    const code = String(res.code || "");
    const status =
      code === "BUSY"
        ? 503
        : code === "NOT_FOUND"
        ? 404
        : code === "FORBIDDEN"
        ? 403
        : code === "PITCH_LIMIT_REACHED"
        ? 409
        : 400;
    return errorResponse(String(res.error || "Could not send pitch."), status);
  }
  const mappedReq = res.request ? mapBuyerSummary(res.request as Record<string, unknown>) : undefined;
  if (mappedReq?.adId) {
    await upstashPipeline([["DEL", PITCH_CACHE_KEY(mappedReq.adId)]]).catch(() => null);
  }

  // Notify buyer immediately that they have been pitched (non-fatal, zero PII returned to advertiser)
  const buyerEmail = String(res.buyer_email || "").toLowerCase().trim();
  if (buyerEmail) {
    try {
      const [advProfiles, advPubKey] = await Promise.all([
        hydrateEdgePublisherProfiles(supabase, [cleanAdv]).catch(
          () => ({} as Record<string, Record<string, unknown>>),
        ),
        getOpaquePublisherKeyEdge(cleanAdv).catch(() => ""),
      ]);
      const p = (advPubKey && advProfiles[advPubKey]) || advProfiles[cleanAdv] || {};
      let brandLabel = "An advertiser";
      for (const c of [p.business_name, p.firstName, p.username]) {
        if (typeof c !== "string") continue;
        const cleaned = c.replace(/^@+/, "").trim();
        if (cleaned && !cleaned.includes("@") && !/^enc:v[12]:/.test(cleaned)) {
          brandLabel = cleaned;
          break;
        }
      }
      const buyerUserId = await resolveUserIdByEmailEdge(supabase, buyerEmail).catch(() => null);
      const notifRow = {
        user_email: buyerEmail,
        ...(buyerUserId ? { user_id: buyerUserId } : {}),
        title: "You have been pitched",
        message: `${brandLabel} sent you a personal pitch on a bookmarked ad. Open Bookmarks to read it.`,
      };
      const insertRes = await Promise.resolve(
        supabase.from("notifications").insert([notifRow]),
      ).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return { error: { message: msg } };
      }) as { error?: { message?: string } | null } | undefined;
      if (insertRes?.error) {
        console.warn(
          "⚠️ Failed to insert pitch notification:",
          insertRes.error.message || insertRes.error,
        );
      } else {
        await invalidateUserNotificationCachesEdge(buyerEmail).catch(() => {});
        const webhookTask = dispatchNotificationWebhookEdge(notifRow).catch(() => {});
        const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } })
          .EdgeRuntime;
        if (runtime && typeof runtime.waitUntil === "function") {
          runtime.waitUntil(webhookTask);
        } else {
          await webhookTask;
        }
      }
    } catch {}
  }

  return jsonResponse({
    success: true,
    request: mappedReq,
  });
}

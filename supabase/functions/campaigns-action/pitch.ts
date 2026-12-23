import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { checkEdgeRateLimit } from "../_shared/rateLimit.ts";
import { getBookmarkRestrictionStatusEdge } from "../_shared/bookmarkRestrictionGuard.ts";
import {
  getOpaquePublisherKeyEdge,
  hydrateEdgePublisherProfiles,
} from "./feedProfiles.ts";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PITCH_LEN = 500;
const SAFE_PITCH_CHAR_REGEX = /^[A-Za-z0-9\s.,?!'\u2019\-:/()%$\u20A6&+"]+$/;
const URL_OR_DOMAIN_REGEX =
  /\/\/|\b(?:https?|ftp|www|wa\.me|t\.me|bit\.ly|tinyurl|goo\.gl|youtu\.be|linktr\.ee)\b|\b[a-z0-9-]{2,}\.(?:com|net|org|ng|io|co|app|me|ly|xyz|info|biz|shop|store|site|online)\b/i;
const EMAIL_ADDRESS_REGEX = /[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/i;
const PHONE_NUMBER_REGEX = /(?:\+?\d[\s\-().]*){10,15}/;
const SCRIPT_OR_SQL_PATTERN_REGEX =
  /(?:<\s*script|<\s*\/?\s*[a-z]|javascript\s*:|vbscript\s*:|data\s*:\s*(?:text|image|application|video|audio|xml|multipart)|onerror\s*=|onload\s*=|onclick\s*=|--|\/\*|\*\/|;\s*(?:drop|delete|insert|update|alter|union|select)|union\s+select|drop\s+table|insert\s+into|delete\s+from|alter\s+table|truncate\s+table|select\s+\*\s+from)/i;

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
  const normalized = raw.replace(/\r\n?/g, "\n").replace(/\t+/g, " ").replace(/[ ]{2,}/g, " ").trim();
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
  if (EMAIL_ADDRESS_REGEX.test(normalized)) {
    return { valid: false, sanitized: normalized, error: "Email addresses are not allowed in pitch messages." };
  }
  if (PHONE_NUMBER_REGEX.test(normalized)) {
    return { valid: false, sanitized: normalized, error: "Phone numbers are not allowed in pitch messages." };
  }
  if (URL_OR_DOMAIN_REGEX.test(normalized)) {
    return { valid: false, sanitized: normalized, error: "Links are not allowed in pitch messages." };
  }
  if (SCRIPT_OR_SQL_PATTERN_REGEX.test(normalized)) {
    return { valid: false, sanitized: normalized, error: "Pitch contains blocked syntax." };
  }
  return { valid: true, sanitized: normalized };
}

function isMissingErr(err: unknown): boolean {
  const e = err as Record<string, unknown> | null;
  const code = String(e?.code || "");
  const msg = String(e?.message || "").toLowerCase();
  return code === "42P01" || code === "42883" || code === "PGRST202" || msg.includes("does not exist");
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
      code === "AD_NOT_FOUND"
        ? 404
        : code === "BOOKMARKS_DISABLED" || code === "SELF_PITCH" || code === "NOT_BOOKMARKED"
        ? 403
        : 400;
    return errorResponse(String(res.error || "Unable to request pitch."), status);
  }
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

  const limit = Math.max(1, Math.min(50, Math.floor(Number(body?.limit) || 30)));
  const cursorRaw = typeof body?.cursor === "string" ? body.cursor.trim() : "";
  const cursor = cursorRaw && Number.isFinite(Date.parse(cursorRaw)) ? new Date(cursorRaw).toISOString() : null;

  let query = supabaseRead
    .from("ad_pitch_requests")
    .select("id, ad_id, buyer_email, status, pitch_message, requested_at, pitched_at")
    .eq("ad_id", adId)
    .eq("advertiser_email", cleanAdv);
  if (cursor) query = query.lt("requested_at", cursor);

  const { data: rawRows, error } = await query
    .order("requested_at", { ascending: false })
    .limit(limit + 1);

  const adTitle = String(adRow.product_name || adRow.ad_content || "Campaign").replace(/\s+/g, " ").trim().slice(0, 80) || "Campaign";
  const bookmarkCount = Math.max(0, Number(adRow.bookmark_count || 0));
  const pitchRequestCount = Math.max(0, Number(adRow.pitch_request_count || 0));
  const pendingPitchCount = Math.max(0, Number(adRow.pending_pitch_count || 0));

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
  return jsonResponse({
    success: true,
    adTitle,
    bookmarkCount,
    pitchRequestCount: Math.max(pitchRequestCount, items.length),
    pendingPitchCount,
    items,
    nextCursor: hasMore && lastRow?.requested_at ? String(lastRow.requested_at) : null,
    hasMore,
  });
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
    const status = code === "NOT_FOUND" ? 404 : code === "FORBIDDEN" ? 403 : code === "PITCH_LIMIT_REACHED" ? 409 : 400;
    return errorResponse(String(res.error || "Could not send pitch."), status);
  }
  // Notify buyer immediately that they have been pitched (non-fatal, zero PII returned to advertiser)
  const buyerEmail = String(res.buyer_email || "").toLowerCase().trim();
  if (buyerEmail) {
    try {
      const advProfiles = await hydrateEdgePublisherProfiles(supabase, [cleanAdv]).catch(() => ({}));
      const p = (advProfiles && (advProfiles[cleanAdv] as Record<string, unknown>)) || {};
      let brandLabel = "An advertiser";
      for (const c of [p.business_name, p.firstName, p.username]) {
        if (typeof c !== "string") continue;
        const cleaned = c.replace(/^@+/, "").trim();
        if (cleaned && !cleaned.includes("@") && !/^enc:v[12]:/.test(cleaned)) {
          brandLabel = cleaned;
          break;
        }
      }
      await Promise.resolve(
        supabase.from("notifications").insert([
          {
            user_email: buyerEmail,
            title: "You have been pitched",
            message: `${brandLabel} sent you a personal pitch on a bookmarked ad. Open Bookmarks to read it.`,
          },
        ]),
      ).catch(() => {});
    } catch {}
  }

  return jsonResponse({
    success: true,
    request: res.request ? mapBuyerSummary(res.request as Record<string, unknown>) : undefined,
  });
}

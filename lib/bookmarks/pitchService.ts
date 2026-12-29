import crypto from "crypto";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import { hydratePublisherProfiles, sanitizePublicPublisherProfile } from "@/lib/feed/publisherProfiles";
import { isEmailLikeString } from "@/lib/utils/profileDisplay";
import { getBookmarkRestrictionStatus } from "./bookmarkRestrictionGuard";
import { validatePitchMessage } from "./pitchValidation";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import { dispatchNotificationWebhook } from "@/lib/webhookDispatcher";

const PITCH_LIST_CACHE_TTL_SEC = 20;
const PITCH_CACHE_KEY = (adId: string) => `pitch:list:v1:${adId}`;

function hashPitchOwner(emailLower: string): string {
  return crypto.createHash("sha256").update(emailLower).digest("hex").slice(0, 32);
}

function sanitizePublicTextField(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim();
  if (!cleaned || /^enc:v[12]:/.test(cleaned) || isEmailLikeString(cleaned)) return "";
  return cleaned.slice(0, maxLen);
}

function encodePitchCursor(requestedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ requestedAt, id }), "utf8").toString("base64url");
}

function decodePitchCursor(raw?: string | null): { requestedAt: string; id: string } | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Backwards-compatible with plain ISO timestamp cursor
  if (trimmed.length <= 64 && Number.isFinite(Date.parse(trimmed))) {
    return { requestedAt: new Date(trimmed).toISOString(), id: "" };
  }
  if (trimmed.length > 256) return null;
  try {
    const parsed = JSON.parse(Buffer.from(trimmed, "base64url").toString("utf8"));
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

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PitchStatus = "pending" | "pitched";

export interface BuyerPitchSummary {
  id: string;
  adId: string;
  status: PitchStatus;
  pitchMessage: string | null;
  requestedAt: string;
  pitchedAt: string | null;
}

export interface AdvertiserPitchRequestRow {
  id: string;
  adId: string;
  status: PitchStatus;
  pitchMessage: string | null;
  requestedAt: string;
  pitchedAt: string | null;
  buyer: {
    publicKey: string;
    displayName: string;
    handle: string;
    avatarUrl: string;
    gender: string;
    bio: string;
    location: string;
    country: string;
    createdAt: string;
    isMonetized: boolean;
    isCareer: boolean;
    isAffiliate: boolean;
    affiliateRole: string | null;
  };
}

function normalizeEmail(raw: unknown): string {
  return String(raw || "").toLowerCase().trim();
}

export interface PitchShardDelta {
  requestDelta: number;
  pendingDelta: number;
}

const MAX_PITCH_DELTA_BATCH = 200;
const MAX_PITCH_DELTA_TOTAL = 600;

function isMissingRelationOrRpcError(err: any): boolean {
  const code = String(err?.code || "");
  const msg = String(err?.message || "").toLowerCase();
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

/**
 * Reads un-flushed pitch counter deltas from `public.ad_pitch_shards` via the
 * bounded `get_ad_pitch_shard_deltas` RPC (<= 200 unique ad IDs per RPC call,
 * chunked up to 600 total so `?limit=100` campaign pages never drop deltas).
 * Pass `{ usePrimary: true }` when overlaying rows read from `supabaseAdmin`
 * so primary+replica lag cannot double-count freshly flushed deltas.
 * Returns `{}` safely while the migration is pending or on transient errors.
 */
export async function getPendingPitchShardDeltas(
  adIds: string[],
  options?: { usePrimary?: boolean }
): Promise<Record<string, PitchShardDelta>> {
  const out: Record<string, PitchShardDelta> = {};
  const validIds = Array.from(
    new Set(
      adIds
        .map((id) => String(id || "").trim())
        .filter((id) => UUID_REGEX.test(id))
    )
  ).slice(0, MAX_PITCH_DELTA_TOTAL);

  if (validIds.length === 0) return out;

  const db = options?.usePrimary ? supabaseAdmin : supabaseReadOnly || supabaseAdmin;
  if (typeof (db as any)?.rpc !== "function") return out;

  const chunks: string[][] = [];
  for (let i = 0; i < validIds.length; i += MAX_PITCH_DELTA_BATCH) {
    chunks.push(validIds.slice(i, i + MAX_PITCH_DELTA_BATCH));
  }

  try {
    const results = await Promise.all(
      chunks.map((chunk) =>
        Promise.resolve(
          db.rpc("get_ad_pitch_shard_deltas", {
            p_ad_ids: chunk,
          })
        ).catch(() => null)
      )
    );
    for (const res of results) {
      if (!res || res.error || !Array.isArray(res.data)) continue;
      for (const row of res.data as Array<Record<string, any>>) {
        const adId = String(row?.ad_id || "").trim();
        if (!adId) continue;
        const requestDelta = Number(row?.request_delta ?? 0) || 0;
        const pendingDelta = Number(row?.pending_delta ?? 0) || 0;
        if (requestDelta !== 0 || pendingDelta !== 0) {
          out[adId] = { requestDelta, pendingDelta };
        }
      }
    }
  } catch {
    // Non-fatal while migration is pending or RPC is unavailable
  }

  return out;
}

/**
 * Non-mutating read-your-writes overlay of un-flushed `ad_pitch_shards` deltas
 * onto campaign rows returned by read endpoints.
 */
export function applyPitchShardDeltasToRows<T extends Record<string, any>>(
  rows: T[],
  deltas: Record<string, PitchShardDelta>
): T[] {
  if (!Array.isArray(rows) || rows.length === 0 || !deltas || Object.keys(deltas).length === 0) {
    return rows;
  }
  return rows.map((row) => {
    const id = String(row?.id || "").trim();
    const delta = id ? deltas[id] : undefined;
    if (!delta) return row;
    return {
      ...row,
      pitch_request_count: Math.max(0, Number(row?.pitch_request_count ?? 0) + delta.requestDelta),
      pending_pitch_count: Math.max(0, Number(row?.pending_pitch_count ?? 0) + delta.pendingDelta),
    };
  });
}

function resolvePublicDisplayName(profile: Record<string, any> | null): string {
  const candidates = [
    profile?.business_name,
    profile?.firstName,
    profile?.username,
  ];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const cleaned = raw.replace(/^@+/, "").trim();
    if (cleaned && !isEmailLikeString(cleaned) && !/^enc:v[12]:/.test(cleaned)) {
      return cleaned;
    }
  }
  return "Member";
}

function mapPitchRowToBuyerSummary(row: Record<string, any>): BuyerPitchSummary {
  const status: PitchStatus =
    String(row.status || "pending").toLowerCase() === "pitched" ? "pitched" : "pending";
  return {
    id: String(row.id || ""),
    adId: String(row.ad_id || ""),
    status,
    pitchMessage: status === "pitched" && row.pitch_message ? String(row.pitch_message) : null,
    requestedAt: String(row.requested_at || new Date().toISOString()),
    pitchedAt: row.pitched_at ? String(row.pitched_at) : null,
  };
}

export async function getPitchStateMapForBuyer(
  buyerEmail: string,
  adIds: string[]
): Promise<Map<string, BuyerPitchSummary>> {
  const out = new Map<string, BuyerPitchSummary>();
  const cleanEmail = normalizeEmail(buyerEmail);
  const validIds = Array.from(new Set(adIds.map((id) => String(id || "").trim()).filter((id) => UUID_REGEX.test(id))));
  if (!cleanEmail || validIds.length === 0) return out;

  try {
    const db = supabaseReadOnly || supabaseAdmin;
    const { data, error } = await db
      .from("ad_pitch_requests")
      .select("id, ad_id, status, pitch_message, requested_at, pitched_at")
      .eq("buyer_email", cleanEmail)
      .in("ad_id", validIds)
      .limit(Math.min(200, validIds.length));

    if (error || !Array.isArray(data)) return out;
    for (const row of data) {
      const adId = String((row as any)?.ad_id || "");
      if (adId) out.set(adId, mapPitchRowToBuyerSummary(row as any));
    }
  } catch {
    // Non-fatal while migration is pending
  }
  return out;
}

export async function requestPitchForBuyer(
  buyerEmail: string,
  adId: string
): Promise<{
  success: boolean;
  status: number;
  alreadyRequested?: boolean;
  pitchRequestCount?: number;
  request?: BuyerPitchSummary;
  error?: string;
}> {
  const cleanEmail = normalizeEmail(buyerEmail);
  const cleanAdId = String(adId || "").trim();
  if (!cleanEmail || !UUID_REGEX.test(cleanAdId)) {
    return { success: false, status: 400, error: "Invalid ad identifier." };
  }

  const restriction = await getBookmarkRestrictionStatus(cleanEmail);
  if (restriction.unavailable) {
    return {
      success: false,
      status: 503,
      error:
        restriction.message ||
        "Bookmark access temporarily unavailable. Please try again in a moment.",
    };
  }
  if (restriction.restricted) {
    return {
      success: false,
      status: 403,
      error: restriction.message || "Your bookmark and pitch privileges are currently restricted.",
    };
  }

  const { data, error } = await supabaseAdmin.rpc("request_ad_pitch_atomic", {
    p_buyer_email: cleanEmail,
    p_ad_id: cleanAdId,
  });

  if (error) {
    if (isMissingRelationOrRpcError(error)) {
      return {
        success: false,
        status: 503,
        error: "Pitch requests are temporarily unavailable. Please try again shortly.",
      };
    }
    return { success: false, status: 500, error: "Unable to request a pitch right now." };
  }

  const res = (data || {}) as Record<string, any>;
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
    return { success: false, status, error: String(res.error || "Unable to request a pitch.") };
  }

  if (isRedisReady()) {
    await redisConnection.del(PITCH_CACHE_KEY(cleanAdId)).catch(() => {});
  }

  return {
    success: true,
    status: 200,
    alreadyRequested: Boolean(res.alreadyRequested),
    pitchRequestCount:
      typeof res.pitchRequestCount === "number" ? res.pitchRequestCount : undefined,
    request: res.request ? mapPitchRowToBuyerSummary(res.request) : undefined,
  };
}

async function resolveAdvertiserAdMeta(
  advertiserEmail: string,
  adId: string
): Promise<{
  found: boolean;
  authorized: boolean;
  title: string;
  bookmarkCount: number;
  pitchRequestCount: number;
  pendingPitchCount: number;
}> {
  const db = supabaseReadOnly || supabaseAdmin;
  const tables = ["addsactive", "completed_ads", "addscompleted"];
  const results = await Promise.all(
    tables.map((tbl) =>
      Promise.resolve(
        db
          .from(tbl)
          .select("id, user_email, product_name, ad_content, bookmark_count, pitch_request_count, pending_pitch_count")
          .eq("id", adId)
          .maybeSingle()
      ).catch(() => ({ data: null, error: null }))
    )
  );

  for (const res of results) {
    const row = (res as any)?.data;
    if (!row) continue;
    const owner = normalizeEmail(row.user_email);
    if (owner !== advertiserEmail) {
      return {
        found: true,
        authorized: false,
        title: "",
        bookmarkCount: 0,
        pitchRequestCount: 0,
        pendingPitchCount: 0,
      };
    }
    const rawTitle = String(row.product_name || row.ad_content || "Campaign").replace(/\s+/g, " ").trim();
    return {
      found: true,
      authorized: true,
      title: rawTitle.slice(0, 80) || "Campaign",
      bookmarkCount: Math.max(0, Number(row.bookmark_count || 0)),
      pitchRequestCount: Math.max(0, Number(row.pitch_request_count || 0)),
      pendingPitchCount: Math.max(0, Number(row.pending_pitch_count || 0)),
    };
  }

  return {
    found: false,
    authorized: false,
    title: "",
    bookmarkCount: 0,
    pitchRequestCount: 0,
    pendingPitchCount: 0,
  };
}

export async function listPitchRequestsForAdvertiser(
  advertiserEmail: string,
  adId: string,
  options?: { limit?: number; cursor?: string | null }
): Promise<{
  success: boolean;
  status: number;
  adTitle?: string;
  bookmarkCount?: number;
  pitchRequestCount?: number;
  pendingPitchCount?: number;
  items?: AdvertiserPitchRequestRow[];
  nextCursor?: string | null;
  hasMore?: boolean;
  error?: string;
}> {
  const cleanAdv = normalizeEmail(advertiserEmail);
  const cleanAdId = String(adId || "").trim();
  if (!cleanAdv || !UUID_REGEX.test(cleanAdId)) {
    return { success: false, status: 400, error: "Valid adId is required." };
  }

  const limit = Math.max(1, Math.min(50, Math.floor(Number(options?.limit) || 30)));
  const cursorRaw = typeof options?.cursor === "string" ? options.cursor.trim() : "";
  const cursor = decodePitchCursor(cursorRaw);

  const isCacheablePage1 = !cursor && !cursorRaw && limit === 30 && isRedisReady();
  const cacheKey = PITCH_CACHE_KEY(cleanAdId);
  const ownerHash = hashPitchOwner(cleanAdv);
  let legacyCachedPayload: Record<string, any> | null = null;

  // Check page-1 cache before DB ownership/meta lookups; verify opaque owner hash to prevent IDOR.
  if (isCacheablePage1) {
    try {
      const cached = await redisConnection.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && parsed.success) {
          const { _ownerHash, ...safeCached } = parsed as Record<string, any>;
          if (ownerHash && typeof _ownerHash === "string" && _ownerHash === ownerHash) {
            return { ...safeCached, success: true, status: 200 };
          }
          if (!_ownerHash) {
            legacyCachedPayload = safeCached;
          }
        }
      }
    } catch {}
  }

  const adMeta = await resolveAdvertiserAdMeta(cleanAdv, cleanAdId);
  if (!adMeta.found) {
    return { success: false, status: 404, error: "Ad not found." };
  }
  if (!adMeta.authorized) {
    return { success: false, status: 403, error: "Not authorized to view pitch requests for this ad." };
  }
  if (legacyCachedPayload) {
    return { ...legacyCachedPayload, success: true, status: 200 };
  }

  const db = supabaseReadOnly || supabaseAdmin;
  let query = db
    .from("ad_pitch_requests")
    .select("id, ad_id, buyer_email, status, pitch_message, requested_at, pitched_at")
    .eq("ad_id", cleanAdId)
    .eq("advertiser_email", cleanAdv);

  if (cursor) {
    query = cursor.id
      ? query.or(
          `requested_at.lt.${cursor.requestedAt},and(requested_at.eq.${cursor.requestedAt},id.lt.${cursor.id})`
        )
      : query.lt("requested_at", cursor.requestedAt);
  }

  const [{ data: rawRows, error }, shardDeltas] = await Promise.all([
    query
      .order("requested_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit + 1),
    getPendingPitchShardDeltas([cleanAdId]),
  ]);
  const adDelta = shardDeltas[cleanAdId] || { requestDelta: 0, pendingDelta: 0 };
  const livePitchRequestCount = Math.max(0, adMeta.pitchRequestCount + adDelta.requestDelta);
  const livePendingPitchCount = Math.max(0, adMeta.pendingPitchCount + adDelta.pendingDelta);

  if (error) {
    if (isMissingRelationOrRpcError(error)) {
      return {
        success: true,
        status: 200,
        adTitle: adMeta.title,
        bookmarkCount: adMeta.bookmarkCount,
        pitchRequestCount: livePitchRequestCount,
        pendingPitchCount: livePendingPitchCount,
        items: [],
        nextCursor: null,
        hasMore: false,
      };
    }
    return { success: false, status: 500, error: "Unable to load pitch requests." };
  }

  const rows = Array.isArray(rawRows) ? (rawRows as Array<Record<string, any>>) : [];
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;

  const buyerEmails = Array.from(
    new Set(pageRows.map((r) => normalizeEmail(r.buyer_email)).filter(Boolean))
  );
  const rawProfiles: Record<string, any> = {};
  if (buyerEmails.length > 0) {
    await hydratePublisherProfiles(buyerEmails, rawProfiles).catch(() => {});
  }

  const items: AdvertiserPitchRequestRow[] = pageRows.map((row) => {
    const buyerEmail = normalizeEmail(row.buyer_email);
    const sanitized = sanitizePublicPublisherProfile(rawProfiles[buyerEmail] || null);
    const displayName = resolvePublicDisplayName(sanitized);
    const rawHandle = typeof sanitized.username === "string" ? sanitized.username.replace(/^@+/, "").trim() : "";
    const handle = rawHandle && !isEmailLikeString(rawHandle) ? rawHandle : "";
    const status: PitchStatus =
      String(row.status || "pending").toLowerCase() === "pitched" ? "pitched" : "pending";

    // Strictly omit buyer_email, phone, and any encrypted PII
    return {
      id: String(row.id || ""),
      adId: String(row.ad_id || ""),
      status,
      pitchMessage: status === "pitched" && row.pitch_message ? String(row.pitch_message) : null,
      requestedAt: String(row.requested_at || new Date().toISOString()),
      pitchedAt: row.pitched_at ? String(row.pitched_at) : null,
      buyer: {
        publicKey: String(sanitized.publisher_key || row.id || ""),
        displayName,
        handle,
        avatarUrl: String(sanitized.profileImage || ""),
        gender: sanitizePublicTextField(sanitized.gender, 24),
        bio: sanitizePublicTextField(sanitized.bio, 300),
        location: sanitizePublicTextField(sanitized.location, 80),
        country: sanitizePublicTextField(sanitized.country, 60),
        createdAt: String(sanitized.created_at || ""),
        isMonetized: Boolean(sanitized.monetized),
        isCareer: Boolean(sanitized.is_career),
        isAffiliate: Boolean(sanitized.is_affiliate),
        affiliateRole: sanitized.affiliate_role ? String(sanitized.affiliate_role) : null,
      },
    };
  });

  const lastRow = pageRows[pageRows.length - 1];
  const responsePayload = {
    success: true,
    status: 200,
    adTitle: adMeta.title,
    bookmarkCount: adMeta.bookmarkCount,
    pitchRequestCount: Math.max(livePitchRequestCount, items.length),
    pendingPitchCount: livePendingPitchCount,
    items,
    nextCursor:
      hasMore && lastRow?.requested_at
        ? encodePitchCursor(String(lastRow.requested_at), String(lastRow.id || ""))
        : null,
    hasMore,
  };
  if (isCacheablePage1) {
    redisConnection
      .set(
        cacheKey,
        JSON.stringify({ ...responsePayload, _ownerHash: ownerHash }),
        "EX",
        PITCH_LIST_CACHE_TTL_SEC
      )
      .catch(() => {});
  }
  return responsePayload;
}

export async function sendPitchForAdvertiser(
  advertiserEmail: string,
  requestId: string,
  rawMessage: unknown
): Promise<{
  success: boolean;
  status: number;
  request?: BuyerPitchSummary;
  error?: string;
}> {
  const cleanAdv = normalizeEmail(advertiserEmail);
  const cleanId = String(requestId || "").trim();
  if (!cleanAdv || !UUID_REGEX.test(cleanId)) {
    return { success: false, status: 400, error: "Invalid pitch request id." };
  }

  const validation = validatePitchMessage(rawMessage);
  if (!validation.valid) {
    return { success: false, status: 400, error: validation.error || "Invalid pitch message." };
  }

  const restriction = await getBookmarkRestrictionStatus(cleanAdv);
  if (restriction.unavailable) {
    return {
      success: false,
      status: 503,
      error:
        restriction.message ||
        "Bookmark access temporarily unavailable. Please try again in a moment.",
    };
  }
  if (restriction.restricted) {
    return {
      success: false,
      status: 403,
      error: restriction.message || "Your bookmark and pitch privileges are currently restricted.",
    };
  }

  const { data, error } = await supabaseAdmin.rpc("send_ad_pitch_atomic", {
    p_advertiser_email: cleanAdv,
    p_request_id: cleanId,
    p_pitch_message: validation.sanitized,
  });

  if (error) {
    if (isMissingRelationOrRpcError(error)) {
      return { success: false, status: 503, error: "Pitch messaging is temporarily unavailable." };
    }
    return { success: false, status: 500, error: "Failed to send pitch." };
  }

  const res = (data || {}) as Record<string, any>;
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
    return { success: false, status, error: String(res.error || "Could not send pitch.") };
  }

  const mappedReq = res.request ? mapPitchRowToBuyerSummary(res.request) : undefined;
  const buyerEmail = normalizeEmail(res.buyer_email);

  if (mappedReq?.adId && isRedisReady()) {
    await redisConnection.del(PITCH_CACHE_KEY(mappedReq.adId)).catch(() => {});
  }

  // Notify buyer immediately that they have been pitched (non-fatal, zero PII leaked to advertiser)
  if (buyerEmail) {
    try {
      let brandLabel = "An advertiser";
      const advProfiles: Record<string, any> = {};
      await hydratePublisherProfiles([cleanAdv], advProfiles).catch(() => {});
      const advSanitized = sanitizePublicPublisherProfile(advProfiles[cleanAdv] || null);
      const candidateBrand = resolvePublicDisplayName(advSanitized);
      if (candidateBrand && candidateBrand !== "Member") {
        brandLabel = candidateBrand;
      }
      const buyerUserId = await resolveUserIdByEmail(buyerEmail).catch(() => null);
      const notifRow = {
        user_email: buyerEmail,
        ...(buyerUserId ? { user_id: buyerUserId } : {}),
        title: "You have been pitched",
        message: `${brandLabel} sent you a personal pitch on a bookmarked ad. Open Bookmarks to read it.`,
      };
      const insertRes = (await Promise.resolve(
        supabaseAdmin.from("notifications").insert([notifRow])
      )) as { error?: { message?: string } | null } | undefined;
      if (insertRes?.error) {
        console.warn(
          "⚠️ Failed to insert pitch notification:",
          insertRes.error.message || insertRes.error
        );
      } else {
        await invalidateUserNotificationCaches(buyerEmail).catch(() => {});
        dispatchNotificationWebhook(notifRow).catch(() => {});
      }
    } catch (err: any) {
      console.warn("⚠️ Pitch buyer notification warning:", err?.message || err);
    }
  }

  return {
    success: true,
    status: 200,
    request: mappedReq,
  };
}

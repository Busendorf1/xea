import { invalidateEdgeAuthCacheForUser } from "../_shared/auth.ts";
import { invalidateHighlightsPoolCacheEdge } from "../_shared/categoryPool.ts";
import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { verifyTransactionPinEdge } from "../_shared/walletPin.ts";
import {
  evictUserIdCacheEdge,
  primeUserIdCacheEdge,
  resolveUserIdByEmailEdge,
} from "../_shared/userIdResolver.ts";

const SAVED_AUDIENCE_UUID_RE_EDGE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GDPR_SAVED_AUDIENCE_BATCH_LIMIT_EDGE = 5_000;
const GDPR_SAVED_AUDIENCE_MAX_BATCHES_EDGE = 5;

function isMissingSavedAudienceRpcOrTableEdge(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: unknown }).code || "");
  const msg = String((err as { message?: unknown }).message || "").toLowerCase();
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

// Inline helper matches deactivation.ts's self-contained Edge module pattern
// so strict transpiler test harnesses need no extra import stubs.
async function deleteSavedAudienceForUserBoundedEdge(
  userId: string | null | undefined,
  // deno-lint-ignore no-explicit-any
  dbClient: any,
): Promise<{ deletedViewer: number; deletedAdvertiser: number; hasMore: boolean; available: boolean }> {
  const cleanUserId = String(userId || "").trim().toLowerCase();
  if (!SAVED_AUDIENCE_UUID_RE_EDGE.test(cleanUserId) || typeof dbClient?.rpc !== "function") {
    return { deletedViewer: 0, deletedAdvertiser: 0, hasMore: false, available: false };
  }

  let deletedViewer = 0;
  let deletedAdvertiser = 0;
  let hasMore = false;

  for (let i = 0; i < GDPR_SAVED_AUDIENCE_MAX_BATCHES_EDGE; i++) {
    try {
      const { data, error } = await dbClient.rpc("delete_advertiser_audience_for_user", {
        p_user_id: cleanUserId,
        p_batch_limit: GDPR_SAVED_AUDIENCE_BATCH_LIMIT_EDGE,
      });
      if (error) {
        if (isMissingSavedAudienceRpcOrTableEdge(error)) {
          return { deletedViewer, deletedAdvertiser, hasMore: false, available: false };
        }
        console.warn(
          "delete_advertiser_audience_for_user RPC warning:",
          (error as { message?: unknown })?.message || error,
        );
        return { deletedViewer, deletedAdvertiser, hasMore: true, available: true };
      }
      const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      deletedViewer += Math.max(0, Math.floor(Number(obj.deletedViewer ?? obj.deleted_viewer ?? 0) || 0));
      deletedAdvertiser += Math.max(
        0,
        Math.floor(Number(obj.deletedAdvertiser ?? obj.deleted_advertiser ?? 0) || 0),
      );
      hasMore = Boolean(obj.hasMore ?? obj.has_more);
      if (!hasMore) break;
    } catch {
      return { deletedViewer, deletedAdvertiser, hasMore: true, available: false };
    }
  }

  return { deletedViewer, deletedAdvertiser, hasMore, available: true };
}

const CLICKHOUSE_ERASED_USERS_ZSET_KEY = "ch:erased_users";
const CLICKHOUSE_GDPR_ERASURE_PENDING_KEY = "ch:gdpr_erasure:pending";
const CLICKHOUSE_TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export async function hashUserEmailForClickHouseEdge(email: string): Promise<string | null> {
  const normalized = String(email || "").toLowerCase().trim();
  if (!normalized) return null;
  const salt = (
    Deno.env.get("PSEUDONYM_SALT") ||
    Deno.env.get("CLICKHOUSE_EMAIL_SALT") ||
    ""
  ).trim();
  if (!salt) return null;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(salt),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(normalized),
  );
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `u_${hex.slice(0, 32)}`;
}

async function enqueueClickHouseErasureEdge(cleanEmail: string): Promise<void> {
  try {
    const userHash = await hashUserEmailForClickHouseEdge(cleanEmail);
    if (!userHash) {
      console.error(
        JSON.stringify({
          level: "error",
          severity: "HIGH",
          event: "edge_clickhouse_erasure_missing_salt",
          ts: new Date().toISOString(),
        }),
      );
      return;
    }
    const expiresAtMs = Date.now() + CLICKHOUSE_TOMBSTONE_TTL_MS;
    const res = await upstashPipeline(
      [
        ["ZADD", CLICKHOUSE_ERASED_USERS_ZSET_KEY, expiresAtMs, userHash],
        ["SADD", CLICKHOUSE_GDPR_ERASURE_PENDING_KEY, userHash],
      ],
      2500,
    );
    if (!res || res.length < 2 || res.some((entry) => !entry || Boolean(entry.error))) {
      console.error(
        JSON.stringify({
          level: "error",
          severity: "CRITICAL",
          event: "edge_clickhouse_erasure_enqueue_failed",
          ts: new Date().toISOString(),
        }),
      );
    }
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        severity: "CRITICAL",
        event: "edge_clickhouse_erasure_exception",
        error: (err instanceof Error ? err.message : String(err))
          .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[REDACTED_EMAIL]")
          .slice(0, 200),
        ts: new Date().toISOString(),
      }),
    );
  }
}

async function pseudonymiseEmailHmacEdge(email: string): Promise<string | null> {
  const secret = (
    Deno.env.get("PSEUDONYM_SALT") ||
    Deno.env.get("LEDGER_HMAC_SECRET") ||
    ""
  ).trim();
  if (!secret || secret.length < 16) return null;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`aml-pseudonym-v1:${email.toLowerCase().trim()}`),
  );
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `deleted_${hex.slice(0, 32)}@pseudonym.paayh.invalid`;
}

const EXTERNAL_NON_STORAGE_HOSTS_EDGE = new Set([
  "cdn.auth0.com",
  "auth0.com",
  "s.gravatar.com",
  "gravatar.com",
  "ui-avatars.com",
  "lh3.googleusercontent.com",
  "googleusercontent.com",
  "avatars.githubusercontent.com",
  "api.dicebear.com",
  "avatar.vercel.sh",
]);

function isExternalProviderUrlEdge(rawUrl: string): boolean {
  if (!/^https?:\/\//i.test(rawUrl)) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (EXTERNAL_NON_STORAGE_HOSTS_EDGE.has(host)) return true;
    if (host.endsWith(".googleusercontent.com") || host.endsWith(".gravatar.com")) return true;
    return false;
  } catch {
    return true;
  }
}

function expandMediaTokensEdge(raw: unknown, depth = 0): string[] {
  if (!raw || depth > 2) return [];
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string") continue;
      for (const tok of expandMediaTokensEdge(item, depth + 1)) {
        if (!out.includes(tok)) out.push(tok);
      }
    }
    return out;
  }
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean);
      }
    } catch {
      // Fall through to comma-separated parsing if malformed JSON
    }
  }
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildBucketSegmentRegexEdge(bucket: string): RegExp {
  const escaped = escapeRegexEdge(bucket);
  return new RegExp(
    `^(?:https?:\\/\\/[^/]+(?:\\/storage\\/v1\\/(?:object|render\\/image)\\/(?:public|sign|authenticated)|\\/cdn\\/storage|\\/storage|\\/api\\/media)?|\\/(?:storage\\/v1\\/(?:object|render\\/image)\\/(?:public|sign|authenticated)|cdn\\/storage|storage|api\\/media))?\\/${escaped}\\/(.+)$`,
    "i",
  );
}

function extractBucketPathsEdge(rawUrls: Array<unknown>, bucket: string): string[] {
  const bucketRe = buildBucketSegmentRegexEdge(bucket);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawUrls) {
    for (const trimmed of expandMediaTokensEdge(raw)) {
      if (!trimmed || isExternalProviderUrlEdge(trimmed)) continue;
      const withoutQuery = trimmed.split("?")[0].split("#")[0];
      const match = bucketRe.exec(withoutQuery);
      if (!match || !match[1]) continue;
      try {
        const clean = decodeURIComponent(match[1])
          .replace(/^\/+/, "")
          .trim();
        if (
          !clean ||
          clean.includes("\\") ||
          clean.includes("\0") ||
          clean.split("/").some((seg) => seg === ".." || seg === ".")
        ) {
          continue;
        }
        if (!seen.has(clean)) {
          seen.add(clean);
          out.push(clean);
        }
      } catch {
        // Ignore malformed URI segment
      }
    }
  }
  return out;
}

const STORAGE_OWNERSHIP_TABLES_EDGE: ReadonlyArray<{
  table: string;
  column: string;
  emailColumn: string;
  buckets: readonly string[];
}> = [
  { table: "adds", column: "ad_media", emailColumn: "user_email", buckets: ["ad-media"] },
  { table: "addsactive", column: "ad_media", emailColumn: "user_email", buckets: ["ad-media"] },
  { table: "completed_ads", column: "ad_media", emailColumn: "user_email", buckets: ["ad-media"] },
  { table: "addscompleted", column: "ad_media", emailColumn: "user_email", buckets: ["ad-media"] },
  { table: "adds", column: "custom_sponsor_logo", emailColumn: "user_email", buckets: ["ad-media"] },
  { table: "addsactive", column: "custom_sponsor_logo", emailColumn: "user_email", buckets: ["ad-media"] },
  { table: "completed_ads", column: "custom_sponsor_logo", emailColumn: "user_email", buckets: ["ad-media"] },
  { table: "addscompleted", column: "custom_sponsor_logo", emailColumn: "user_email", buckets: ["ad-media"] },
  { table: "news", column: "image_url", emailColumn: "user_email", buckets: ["news"] },
  { table: "newsactive", column: "image_url", emailColumn: "user_email", buckets: ["news"] },
  { table: "users", column: "profileImage", emailColumn: "email", buckets: ["dp", "avatars"] },
];

const UUID_PREFIX_RE_EDGE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/|_)/i;

async function sha256HexEdge(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function escapeRegexEdge(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pathMatchesOwnerPrefixEdge(
  storagePath: string,
  sha256Prefix: string,
  ownerUserId?: string | null,
): boolean {
  const lowerPath = storagePath.toLowerCase();
  const basename = lowerPath.split("/").pop() || lowerPath;
  if (sha256Prefix && sha256Prefix.length === 64) {
    if (
      lowerPath.startsWith(`${sha256Prefix}/`) ||
      lowerPath.startsWith(`${sha256Prefix}_`) ||
      basename.startsWith(`${sha256Prefix}_`) ||
      new RegExp(`^\\d+_${escapeRegexEdge(sha256Prefix)}_`).test(basename)
    ) {
      return true;
    }
  }
  if (ownerUserId && UUID_PREFIX_RE_EDGE.test(lowerPath)) {
    const cleanUid = ownerUserId.toLowerCase().trim();
    if (lowerPath.startsWith(`${cleanUid}/`) || lowerPath.startsWith(`${cleanUid}_`)) {
      return true;
    }
  }
  return false;
}

async function filterOwnedStoragePathsEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  paths: string[],
  bucket: "ad-media" | "news" | "dp" | "avatars",
  ownerEmailLower: string,
  ownerUserId?: string | null,
): Promise<string[]> {
  if (paths.length === 0 || !ownerEmailLower) return [];
  let sha256Prefix = "";
  try {
    sha256Prefix = await sha256HexEdge(ownerEmailLower);
  } catch {
    sha256Prefix = "";
  }
  const relevantTables = STORAGE_OWNERSHIP_TABLES_EDGE.filter((t) => t.buckets.includes(bucket));

  const checked = await Promise.all(
    paths.map(async (storagePath) => {
      if (
        !storagePath ||
        storagePath.startsWith("/") ||
        storagePath.includes("\\") ||
        storagePath.includes("\0") ||
        storagePath.split("/").some((seg) => seg === ".." || seg === ".")
      ) {
        return null;
      }
      if (pathMatchesOwnerPrefixEdge(storagePath, sha256Prefix, ownerUserId)) {
        return storagePath;
      }
      const escaped = storagePath.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const pattern = `%/${escaped}%`;
      const boundaryRe = new RegExp(`/${escapeRegexEdge(storagePath)}(?:$|[?#,'"\\]\\s])`);
      const checks = await Promise.all(
        relevantTables.map(async ({ table, column, emailColumn }) => {
          const selectCol = column === "profileImage" ? '"profileImage"' : column;
          try {
            const query = supabase
              .from(table)
              .select(`id, ${emailColumn}, ${selectCol}`)
              .like(column, pattern)
              .neq(emailColumn, ownerEmailLower);
            const { data, error } = await query.limit(5);
            if (error) {
              console.warn(
                `Edge storage ownership check failed on ${table}.${column} (failing closed):`,
                error.message || error,
              );
              return true;
            }
            if (!Array.isArray(data) || data.length === 0) return false;
            return data.some((row: Record<string, unknown>) => {
              const rowOwner = String(row?.[emailColumn] || "").toLowerCase().trim();
              if (rowOwner === ownerEmailLower) return false;
              const rawMedia = row?.[column];
              if (rawMedia === undefined || rawMedia === null) return true;
              const extracted = extractBucketPathsEdge(
                Array.isArray(rawMedia) ? rawMedia : [rawMedia],
                bucket,
              );
              if (extracted.includes(storagePath)) return true;
              const rawStr = Array.isArray(rawMedia) ? rawMedia.join(",") : String(rawMedia || "");
              return boundaryRe.test(rawStr);
            });
          } catch (err) {
            console.warn(
              `Edge storage ownership check threw on ${table}.${column} (failing closed):`,
              err instanceof Error ? err.message : String(err),
            );
            return true;
          }
        }),
      );
      if (checks.some(Boolean)) {
        console.warn(`Blocked cross-user Edge storage deletion of ${bucket}/${storagePath}`);
        return null;
      }
      return storagePath;
    }),
  );

  return checked.filter((p): p is string => Boolean(p));
}

async function deleteAuth0IdentitiesByEmailEdge(email: string): Promise<void> {
  const domain = (Deno.env.get("AUTH0_DOMAIN") || "")
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  const clientId = (Deno.env.get("AUTH0_MGMT_CLIENT_ID") || "").trim();
  const clientSecret = (Deno.env.get("AUTH0_MGMT_CLIENT_SECRET") || "").trim();
  if (!domain || !clientId || !clientSecret) return;
  try {
    const tokenRes = await fetch(`https://${domain}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        audience: `https://${domain}/api/v2/`,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!tokenRes.ok) return;
    const tokenJson = await tokenRes.json().catch(() => null);
    const accessToken = typeof tokenJson?.access_token === "string" ? tokenJson.access_token : "";
    if (!accessToken) return;

    const searchRes = await fetch(
      `https://${domain}/api/v2/users-by-email?email=${encodeURIComponent(email.toLowerCase().trim())}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!searchRes.ok) return;
    const users = await searchRes.json().catch(() => []);
    if (!Array.isArray(users)) return;
    for (const u of users) {
      const uid = typeof u?.user_id === "string" ? u.user_id.trim() : "";
      if (!uid) continue;
      await fetch(`https://${domain}/api/v2/users/${encodeURIComponent(uid)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
    }
  } catch (err) {
    console.warn("deleteAuth0IdentitiesByEmailEdge warning:", err instanceof Error ? err.message : String(err));
  }
}

const DOWNLINE_CLEANUP_BATCH_SIZE = 1000;
const DOWNLINE_CLEANUP_MAX_BATCHES = 10;

function isMissingTableErrorEdge(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: unknown }).code || "");
  const message = String((err as { message?: unknown }).message || "");
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    /relation .* does not exist|could not find the table/i.test(message)
  );
}

async function isProtectedAdminAccountEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<{ protected: boolean; unavailable?: boolean }> {
  const normalized = cleanEmail.toLowerCase().trim();
  const envAdmins = new Set(
    [Deno.env.get("ADMIN_EMAIL") || "", Deno.env.get("SUPER_ADMIN_EMAIL") || ""]
      .join(",")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
  if (envAdmins.has(normalized)) {
    return { protected: true };
  }

  try {
    const { data, error } = await supabase
      .from("admin_roles")
      .select("email")
      .eq("email", normalized)
      .eq("is_active", true)
      .limit(1);
    if (error) {
      if (isMissingTableErrorEdge(error)) {
        return { protected: false };
      }
      console.error(
        "admin_roles protection lookup failed during deactivation fallback (failing closed):",
        error.message || error,
      );
      return { protected: false, unavailable: true };
    }
    const hasActiveAdmin = Array.isArray(data)
      ? data.length > 0
      : Boolean(data && typeof data === "object" && (data as { email?: unknown }).email);
    return { protected: hasActiveAdmin };
  } catch (err) {
    console.error(
      "admin_roles protection lookup threw during deactivation fallback (failing closed):",
      err instanceof Error ? err.message : String(err),
    );
    return { protected: false, unavailable: true };
  }
}

function isMissingColumnErrorEdge(err: unknown, column: string): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: unknown }).code || "");
  const message = String((err as { message?: unknown }).message || "");
  return (
    code === "42703" ||
    code === "PGRST204" ||
    (message.toLowerCase().includes(column.toLowerCase()) &&
      /does not exist|could not find/i.test(message))
  );
}

const PERM_BAN_TOMBSTONE_REASONS_EDGE = new Set([
  "admin_perm_banned",
  "perm_banned",
  "banned",
]);

async function upsertDeactivatedTombstoneEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  reason: string,
  pseudonym: string | null,
): Promise<void> {
  const deactivatedAt = new Date().toISOString();
  let includePseudonym = Boolean(pseudonym);
  let includeRejoinedAt = true;

  const buildPayload = () => ({
    email: cleanEmail,
    reason,
    deactivated_at: deactivatedAt,
    ...(includePseudonym && pseudonym ? { pseudonym } : {}),
    ...(includeRejoinedAt ? { rejoined_at: null } : {}),
  });

  // Never blindly `.upsert()` (which overwrites `reason` on conflict and can downgrade
  // `admin_perm_banned` to `voluntary_deactivation`). Insert first; on conflict, preserve `reason`.
  for (let attempt = 0; attempt < 3; attempt++) {
    const insRes = await supabase.from("deactivated_users").insert(buildPayload());
    const insErr = insRes?.error ?? null;
    if (!insErr) return;

    if (includePseudonym && isMissingColumnErrorEdge(insErr, "pseudonym")) {
      console.warn("deactivated_users.pseudonym column not yet migrated; retrying tombstone insert without pseudonym.");
      includePseudonym = false;
      continue;
    }
    if (includeRejoinedAt && isMissingColumnErrorEdge(insErr, "rejoined_at")) {
      includeRejoinedAt = false;
      continue;
    }

    const pgCode = String((insErr as { code?: unknown }).code || "");
    const errMsg = String((insErr as { message?: unknown }).message || "").toLowerCase();
    const isConflict =
      pgCode === "23505" || errMsg.includes("duplicate key") || errMsg.includes("already exists");
    if (!isConflict) {
      console.error("deactivated_users tombstone insert failed:", errMsg || insErr);
      return;
    }

    let existingPseudo: string | null = null;
    let existingReason: string | null = null;
    let selCols = "reason, pseudonym";
    for (let s = 0; s < 2; s++) {
      const selRes = await supabase
        .from("deactivated_users")
        .select(selCols)
        .eq("email", cleanEmail)
        .maybeSingle();
      if (!selRes?.error) {
        const rawP = selRes?.data?.pseudonym;
        existingPseudo = typeof rawP === "string" && rawP.trim() ? rawP.trim() : null;
        const rawR = selRes?.data?.reason;
        existingReason = typeof rawR === "string" && rawR.trim() ? rawR.trim() : null;
        break;
      }
      if (selCols.includes("pseudonym") && isMissingColumnErrorEdge(selRes.error, "pseudonym")) {
        selCols = "reason";
        continue;
      }
      console.error("deactivated_users existing tombstone lookup failed:", selRes.error.message || selRes.error);
      return;
    }

    const incomingReasonNorm = String(reason || "").toLowerCase().trim();
    const existingReasonNorm = String(existingReason || "").toLowerCase().trim();
    const shouldUpgradeToPermBan =
      PERM_BAN_TOMBSTONE_REASONS_EDGE.has(incomingReasonNorm) &&
      !PERM_BAN_TOMBSTONE_REASONS_EDGE.has(existingReasonNorm);

    const updatePayload: Record<string, unknown> = {
      deactivated_at: deactivatedAt,
    };
    if (shouldUpgradeToPermBan) {
      updatePayload.reason = reason;
    }
    if (includeRejoinedAt) {
      updatePayload.rejoined_at = null;
    }
    if (includePseudonym && pseudonym && !existingPseudo) {
      updatePayload.pseudonym = pseudonym;
    }

    for (let u = 0; u < 3; u++) {
      const updRes = await supabase
        .from("deactivated_users")
        .update(updatePayload)
        .eq("email", cleanEmail);
      const updErr = updRes?.error ?? null;
      if (!updErr) return;
      if ("pseudonym" in updatePayload && isMissingColumnErrorEdge(updErr, "pseudonym")) {
        delete updatePayload.pseudonym;
        continue;
      }
      if ("rejoined_at" in updatePayload && isMissingColumnErrorEdge(updErr, "rejoined_at")) {
        delete updatePayload.rejoined_at;
        continue;
      }
      console.error("deactivated_users tombstone update failed:", updErr.message || updErr);
      return;
    }
  }
}

async function unlinkFollowersByValueEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  targetRef: string,
  useRpcFirst: boolean,
): Promise<{ unlinked: number; hasMore: boolean; hadError: boolean }> {
  let unlinked = 0;
  let hasMore = false;
  let hadError = false;
  let useRpc = useRpcFirst;

  for (let i = 0; i < DOWNLINE_CLEANUP_MAX_BATCHES; i++) {
    if (useRpc) {
      const { data: clearedCount, error: rpcErr } = await supabase.rpc(
        "remove_agent_followers_batch",
        { p_agent_email: targetRef, p_limit: DOWNLINE_CLEANUP_BATCH_SIZE },
      );
      if (rpcErr) {
        console.warn(
          "remove_agent_followers_batch RPC failed during deactivation fallback; switching to bounded query loop:",
          rpcErr.message || rpcErr,
        );
        useRpc = false;
      } else {
        const count = Number(clearedCount || 0);
        unlinked += count;
        if (count < DOWNLINE_CLEANUP_BATCH_SIZE) break;
        if (i === DOWNLINE_CLEANUP_MAX_BATCHES - 1) hasMore = true;
        continue;
      }
    }

    const { data: followerRows, error: selectErr } = await supabase
      .from("users")
      .select("id")
      .eq("referred_by", targetRef)
      .limit(DOWNLINE_CLEANUP_BATCH_SIZE);
    if (selectErr) {
      console.error("Bounded users.referred_by lookup failed during deactivation:", selectErr.message || selectErr);
      hadError = true;
      break;
    }
    const ids = (Array.isArray(followerRows) ? followerRows : [])
      .map((r: { id?: unknown }) => r?.id)
      .filter((id: unknown): id is string | number => id !== undefined && id !== null && String(id) !== "");
    if (ids.length === 0) break;

    const { error: updErr } = await supabase
      .from("users")
      .update({ referred_by: null })
      .in("id", ids);
    if (updErr) {
      console.error("Bounded users.referred_by update failed during deactivation:", updErr.message || updErr);
      hadError = true;
      break;
    }
    unlinked += ids.length;
    if (ids.length < DOWNLINE_CLEANUP_BATCH_SIZE) break;
    if (i === DOWNLINE_CLEANUP_MAX_BATCHES - 1) hasMore = true;
  }

  return { unlinked, hasMore, hadError };
}

async function cleanupDownlinesBoundedEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  referralCode?: string | null,
): Promise<{ refereesUnlinked: number; referralsDeleted: number; hasMore: boolean; hadError: boolean }> {
  let refereesUnlinked = 0;
  let referralsDeleted = 0;
  let hasMore = false;
  let hadError = false;

  // 1. Unlink users.referred_by in bounded batches via remove_agent_followers_batch RPC (email + legacy referral_code)
  const emailRes = await unlinkFollowersByValueEdge(supabase, cleanEmail, true);
  refereesUnlinked += emailRes.unlinked;
  hasMore = hasMore || emailRes.hasMore;
  hadError = hadError || emailRes.hadError;

  const cleanCode = typeof referralCode === "string" ? referralCode.trim() : "";
  if (cleanCode && cleanCode !== cleanEmail) {
    const codeRes = await unlinkFollowersByValueEdge(supabase, cleanCode, cleanCode === cleanCode.toLowerCase());
    refereesUnlinked += codeRes.unlinked;
    hasMore = hasMore || codeRes.hasMore;
    hadError = hadError || codeRes.hadError;
    const lowerCode = cleanCode.toLowerCase();
    if (lowerCode !== cleanCode) {
      const lowerRes = await unlinkFollowersByValueEdge(supabase, lowerCode, true);
      refereesUnlinked += lowerRes.unlinked;
      hasMore = hasMore || lowerRes.hasMore;
      hadError = hadError || lowerRes.hadError;
    }
  }

  // 2. Delete referrals where deactivated user is referrer in bounded id chunks
  for (let i = 0; i < DOWNLINE_CLEANUP_MAX_BATCHES; i++) {
    const { data: refRows, error: selectErr } = await supabase
      .from("referrals")
      .select("id")
      .eq("referrer_email", cleanEmail)
      .limit(DOWNLINE_CLEANUP_BATCH_SIZE);
    if (selectErr) {
      console.error("Bounded referrals lookup (referrer) failed during deactivation:", selectErr.message || selectErr);
      hadError = true;
      break;
    }
    const ids = (Array.isArray(refRows) ? refRows : [])
      .map((r: { id?: unknown }) => r?.id)
      .filter((id: unknown): id is string | number => id !== undefined && id !== null && String(id) !== "");
    if (ids.length === 0) break;

    const { error: delErr } = await supabase
      .from("referrals")
      .delete()
      .in("id", ids);
    if (delErr) {
      console.error("Bounded referrals delete (referrer) failed during deactivation:", delErr.message || delErr);
      hadError = true;
      break;
    }
    referralsDeleted += ids.length;
    if (ids.length < DOWNLINE_CLEANUP_BATCH_SIZE) break;
    if (i === DOWNLINE_CLEANUP_MAX_BATCHES - 1) hasMore = true;
  }

  // 3. Delete referral row where deactivated user is referee (select id .limit(1) for PostgREST safety)
  const { data: refereeRows, error: refereeSelErr } = await supabase
    .from("referrals")
    .select("id")
    .eq("referee_email", cleanEmail)
    .limit(1);
  if (refereeSelErr) {
    console.error("Referral lookup (referee) failed during deactivation:", refereeSelErr.message || refereeSelErr);
    hadError = true;
  } else {
    const refereeIds = (Array.isArray(refereeRows) ? refereeRows : [])
      .map((r: { id?: unknown }) => r?.id)
      .filter((id: unknown): id is string | number => id !== undefined && id !== null && String(id) !== "");
    if (refereeIds.length > 0) {
      const { error: refereeDelErr } = await supabase
        .from("referrals")
        .delete()
        .in("id", refereeIds);
      if (refereeDelErr) {
        console.error("Referral delete (referee) failed during deactivation:", refereeDelErr.message || refereeDelErr);
        hadError = true;
      } else {
        referralsDeleted += refereeIds.length;
      }
    }
  }

  if (hasMore) {
    console.warn(
      "Deactivation downline cleanup reached bounded batch cap; remaining orphaned records require async drain via remove_agent_followers_batch / cleanup_orphaned_referrals_batch.",
      { refereesUnlinked, referralsDeleted },
    );
  }
  if (hadError) {
    console.error(
      "Deactivation downline cleanup encountered one or more errors and stopped early.",
      { refereesUnlinked, referralsDeleted },
    );
  }

  return { refereesUnlinked, referralsDeleted, hasMore, hadError };
}

const STEP_UP_MAX_AGE_MS = 5 * 60 * 1000;
const STEP_UP_MAX_FUTURE_SKEW_MS = 60 * 1000;
const STEP_UP_REAUTH_URL = "/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in";

function getDeactivationStepUpAuthTimeMsEdge(req?: Request): number | null {
  if (!req) return null;
  const authHeader =
    req.headers.get("x-user-authorization") ||
    req.headers.get("authorization") ||
    req.headers.get("Authorization") ||
    "";
  if (!authHeader.toLowerCase().startsWith("bearer ")) return null;
  const token = authHeader.slice(7).trim();
  const parts = token.split(".");
  if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1]) || parts[1].length % 4 === 1) {
    return null;
  }
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const claims = JSON.parse(new TextDecoder().decode(bytes));
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return null;
    const rawAuthTime = claims.auth_time;
    if (typeof rawAuthTime !== "number" || !Number.isFinite(rawAuthTime) || rawAuthTime <= 0) {
      return null;
    }
    return rawAuthTime * 1000;
  } catch {
    return null;
  }
}

export async function handleDeactivateAccount(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
  req?: Request,
): Promise<Response> {
  const confirmText = String(body?.confirmText || "").trim().toUpperCase();
  const confirmEmail = String(body?.confirmEmail || "").toLowerCase().trim();
  const isConfirmed =
    confirmText === "DEACTIVATE" || (confirmEmail && confirmEmail === cleanEmail);

  if (!isConfirmed) {
    return errorResponse(
      "Confirmation required. Type DEACTIVATE or enter your account email to proceed.",
      400,
    );
  }

  const isMissingCol = (err: unknown, col?: string): boolean => {
    if (!err || typeof err !== "object") return false;
    const e = err as { code?: unknown; message?: unknown };
    const code = String(e.code || "").toUpperCase();
    const msg = String(e.message || "");
    const missing =
      code === "42703" ||
      code === "PGRST204" ||
      /column .* does not exist|could not find the .* column|schema cache/i.test(msg);
    if (!missing) return false;
    return col ? msg.toLowerCase().includes(col.toLowerCase()) : true;
  };

  let hasLockCols = true;
  let { data: user, error: userErr } = await supabase
    .from("users")
    .select(
      'id, email, username, balance, mutuals, referred_by, referral_code, "profileImage", wallet_pin_hash, passphrase, wallet_pin_failed_attempts, wallet_pin_locked_until',
    )
    .eq("email", cleanEmail)
    .maybeSingle();

  if (
    userErr &&
    (isMissingCol(userErr, "wallet_pin_failed_attempts") ||
      isMissingCol(userErr, "wallet_pin_locked_until") ||
      isMissingCol(userErr, "wallet_pin_hash"))
  ) {
    hasLockCols = false;
    if (isMissingCol(userErr, "wallet_pin_hash")) {
      const fbNoPin = await supabase
        .from("users")
        .select('id, email, username, balance, mutuals, referred_by, referral_code, "profileImage", passphrase')
        .eq("email", cleanEmail)
        .maybeSingle();
      user = fbNoPin.data;
      userErr = fbNoPin.error;
    } else {
      const fbNoLock = await supabase
        .from("users")
        .select('id, email, username, balance, mutuals, referred_by, referral_code, "profileImage", wallet_pin_hash, passphrase')
        .eq("email", cleanEmail)
        .maybeSingle();
      user = fbNoLock.data;
      userErr = fbNoLock.error;
      if (userErr && isMissingCol(userErr, "wallet_pin_hash")) {
        const fbNoPin = await supabase
          .from("users")
          .select('id, email, username, balance, mutuals, referred_by, referral_code, "profileImage", passphrase')
          .eq("email", cleanEmail)
          .maybeSingle();
        user = fbNoPin.data;
        userErr = fbNoPin.error;
      }
    }
  }

  // Fail closed on any DB error: NEVER bypass PIN/balance checks or delete auth identities.
  if (userErr) {
    console.error("deactivation users lookup failed (failing closed):", userErr.message || userErr);
    return errorResponse(
      "Account deactivation is temporarily unavailable. Please try again shortly.",
      503,
    );
  }

  if (!user) {
    // Check admin protection & existing permanent-ban tombstone BEFORE writing any tombstone
    // or deleting Auth0 / Supabase Auth identities.
    const adminGuard = await isProtectedAdminAccountEdge(supabase, cleanEmail);
    if (adminGuard.protected) {
      return errorResponse(
        "Cannot permanently delete or deactivate an administrator account.",
        403,
        { code: "ADMIN_PROTECTED" },
      );
    }
    if (adminGuard.unavailable) {
      return errorResponse(
        "Unable to verify account protection status right now. Please try again shortly.",
        503,
      );
    }

    const { data: existingTomb, error: tombErr } = await supabase
      .from("deactivated_users")
      .select("email, reason")
      .eq("email", cleanEmail)
      .maybeSingle();
    if (tombErr && !isMissingTableErrorEdge(tombErr)) {
      console.error("deactivation tombstone check failed (failing closed):", tombErr.message || tombErr);
      return errorResponse(
        "Account deactivation is temporarily unavailable. Please try again shortly.",
        503,
      );
    }
    const existingReason = String(existingTomb?.reason || "").toLowerCase().trim();
    if (PERM_BAN_TOMBSTONE_REASONS_EDGE.has(existingReason)) {
      return errorResponse(
        "This account has been permanently banned and cannot be accessed.",
        403,
        { code: "ACCOUNT_PERM_BANNED" },
      );
    }

    await upsertDeactivatedTombstoneEdge(
      supabase,
      cleanEmail,
      "voluntary_deactivation",
      null,
    );
    const orphanNowMs = Date.now();
    await Promise.allSettled([
      supabase.rpc("delete_auth_user_by_email", { p_email: cleanEmail }),
      deleteAuth0IdentitiesByEmailEdge(cleanEmail),
      evictUserIdCacheEdge(cleanEmail),
      enqueueClickHouseErasureEdge(cleanEmail),
      upstashPipeline(
        [
          ["SET", `revoked_before:${cleanEmail}`, String(orphanNowMs), "EX", 2592000],
          ["SET", `deactivated:${cleanEmail}`, "1", "EX", 2592000],
          ["SADD", "deactivated:users", cleanEmail],
          ["SET", `wallet_unlock_revoked_before:${cleanEmail}`, String(orphanNowMs), "EX", 600],
          ["DEL", `auth:status:${cleanEmail}`],
          ["DEL", `user:profile:${cleanEmail}`],
          ["DEL", `profile:${cleanEmail}`],
        ],
        2000,
      ).catch(() => null),
    ]);
    invalidateEdgeAuthCacheForUser(cleanEmail);
    return jsonResponse({
      success: true,
      message: "Account permanently deactivated.",
    });
  }

  const deactUserId = user.id ? String(user.id) : null;
  if (deactUserId) {
    primeUserIdCacheEdge(cleanEmail, deactUserId);
  }
  const balance = Math.round(Number(user.balance || 0) * 100) / 100;

  // Require raw 4-digit Wallet PIN (never reusable walletUnlockToken) when user has a PIN configured.
  // When no PIN is configured: require setting up a PIN if balance > 0; otherwise require fresh
  // auth_time step-up re-auth (<= 5m, max 60s skew; never JWT `iat`).
  const directPinHash =
    typeof user.wallet_pin_hash === "string" ? user.wallet_pin_hash.trim() : "";
  const fallbackPass =
    typeof user.passphrase === "string" ? user.passphrase.trim() : "";
  const hasConfiguredPin = Boolean(
    directPinHash ||
      fallbackPass.startsWith("pin:v2:") ||
      fallbackPass.startsWith("pin:v1:") ||
      fallbackPass.startsWith("hash:v1:"),
  );
  if (hasConfiguredPin) {
    const rawPin = typeof body?.pin === "string" ? body.pin.trim() : "";
    if (!/^\d{4}$/.test(rawPin)) {
      return errorResponse(
        "Your 4-digit Wallet PIN is required to confirm permanent account deactivation.",
        403,
        { requiresPin: true },
      );
    }
    const pinCheck = await verifyTransactionPinEdge(supabase, cleanEmail, rawPin, null, {
      preFetchedUser: user as Record<string, unknown>,
      hasLockCols,
    });
    if (!pinCheck.valid) {
      return errorResponse(
        pinCheck.error || "Invalid Wallet PIN.",
        pinCheck.statusCode || 401,
        {
          ...(pinCheck.code ? { code: pinCheck.code } : {}),
          ...(pinCheck.attemptsLeft !== undefined ? { attemptsLeft: pinCheck.attemptsLeft } : {}),
          ...(pinCheck.retryAfter !== undefined ? { retryAfter: pinCheck.retryAfter } : {}),
        },
      );
    }
  } else if (balance > 0) {
    return errorResponse(
      "Please set up your 4-digit Wallet PIN before deactivating an account with a remaining wallet balance.",
      403,
      { code: "PIN_NOT_SET" },
    );
  } else {
    const authTimeMs = getDeactivationStepUpAuthTimeMsEdge(req);
    const ageMs = authTimeMs !== null ? Date.now() - authTimeMs : Number.POSITIVE_INFINITY;
    const isFresh =
      authTimeMs !== null &&
      ageMs >= -STEP_UP_MAX_FUTURE_SKEW_MS &&
      ageMs <= STEP_UP_MAX_AGE_MS;
    if (!isFresh) {
      return errorResponse(
        "Recent re-authentication required. Please sign in again (within the last 5 minutes) to deactivate your account.",
        403,
        { code: "STEP_UP_AUTH_REQUIRED", reauthUrl: STEP_UP_REAUTH_URL },
      );
    }
  }

  // Fail closed on pending-withdrawal lookup across all active/held/recon statuses
  const pendingBaseQuery = supabase
    .from("payments")
    .select("id");
  const { data: pendingWithdrawals, error: pendingErr } = await (
    deactUserId ? pendingBaseQuery.eq("user_id", deactUserId) : pendingBaseQuery.eq("user_email", cleanEmail)
  )
    .eq("type", "withdrawal")
    .or(
      "status.in.(pending,processing,queued,hold_review,pending_recon),metadata->>security_status.in.(hold_review,pending_recon)",
    )
    .limit(1);

  if (pendingErr) {
    console.error("deactivation pending withdrawal lookup failed (failing closed):", pendingErr.message || pendingErr);
    return errorResponse(
      "Unable to verify pending withdrawals right now. Please try again shortly.",
      503,
    );
  }

  if (Array.isArray(pendingWithdrawals) && pendingWithdrawals.length > 0) {
    return errorResponse(
      "You have a pending or processing bank withdrawal. Please wait until it settles before deactivating your account.",
      400,
      { pendingWithdrawal: true },
    );
  }

  if (balance >= 10000) {
    return errorResponse(
      `You have ₦${balance.toLocaleString()} in your wallet. Please withdraw funds (balances ≥ ₦10,000 cannot be forfeited) before deactivating your account.`,
      400,
      { balance, withdrawalRequired: true },
    );
  }

  if (balance > 0 && body?.forfeitConfirmed !== true) {
    return errorResponse(
      `Your remaining balance of ₦${balance.toLocaleString()} is below ₦10,000 and will be permanently forfeited upon deactivation. Confirm forfeiture to proceed.`,
      400,
      {
        requiresForfeitConfirmation: true,
        forfeitableAmount: balance,
      },
    );
  }

  // Capture user Storage media paths BEFORE permanent DB deletion removes rows
  const [userAdsRes, userActiveAdsRes, userNewsRes, userActiveNewsRes] = await Promise.all([
    supabase.from("adds").select("ad_media, custom_sponsor_logo").eq("user_email", cleanEmail),
    supabase.from("addsactive").select("ad_media, custom_sponsor_logo").eq("user_email", cleanEmail),
    supabase.from("news").select("image_url").eq("user_email", cleanEmail),
    supabase.from("newsactive").select("image_url").eq("user_email", cleanEmail),
  ]);
  const adMediaPaths = extractBucketPathsEdge(
    [...(userAdsRes.data || []), ...(userActiveAdsRes.data || [])].flatMap(
      (r: Record<string, unknown>) => [r?.ad_media, r?.custom_sponsor_logo],
    ),
    "ad-media",
  );
  const newsMediaPaths = extractBucketPathsEdge(
    [...(userNewsRes.data || []), ...(userActiveNewsRes.data || [])].map(
      (r: Record<string, unknown>) => r?.image_url,
    ),
    "news",
  );
  const dpPaths = extractBucketPathsEdge([user.profileImage], "dp");
  const avatarPaths = extractBucketPathsEdge([user.profileImage], "avatars");

  // Permanent deletion via atomic RPC (NO recovery_trash snapshot anywhere!)
  // Execute BEFORE forfeited_balances / system_reconciliation_logs / admin alert
  // inserts so ADMIN_PROTECTED / LOCK_TIMEOUT / DEACTIVATION_FAILED never leave
  // orphan financial records or fall through to direct deletion.
  const { data: rpcRes, error: rpcErr } = await supabase.rpc(
    "deactivate_user_atomic",
    { p_email: cleanEmail },
  );

  const rpcCode =
    rpcRes && typeof rpcRes === "object" && typeof rpcRes.code === "string"
      ? rpcRes.code.trim()
      : "";

  if (rpcCode === "ADMIN_PROTECTED") {
    return errorResponse(
      "Cannot permanently delete or deactivate an administrator account.",
      403,
      { code: "ADMIN_PROTECTED" },
    );
  }
  if (rpcCode === "LOCK_TIMEOUT") {
    return errorResponse(
      "Account is processing another action. Please retry shortly.",
      409,
      { code: "LOCK_TIMEOUT" },
    );
  }
  if (rpcCode === "DEACTIVATION_FAILED") {
    return errorResponse(
      "Account deactivation could not be completed safely.",
      500,
      { code: "DEACTIVATION_FAILED" },
    );
  }

  if (!rpcErr && rpcRes?.success === true && rpcRes?.has_more_downlines === true) {
    try {
      const { error: enqueueErr } = await supabase.rpc("enqueue_deactivated_downline_job", {
        p_email: cleanEmail,
        p_referral_code: typeof user.referral_code === "string" ? user.referral_code : null,
      });
      if (enqueueErr) {
        console.error(
          "Failed to enqueue deactivated downline job:",
          enqueueErr.message || enqueueErr,
        );
      }
    } catch (enqueueEx) {
      console.error(
        "Exception enqueuing deactivated downline job:",
        enqueueEx instanceof Error ? enqueueEx.message : String(enqueueEx),
      );
    }
  }

  let asReferee: Array<{ referrer_email: string }> | null = null;
  let asReferrer: Array<{ referee_email: string }> | null = null;
  let mutualRows: Array<{ email: string; mutuals?: string[]; mutual_count?: number }> | null = null;
  let fallbackAnonEmail: string | null = null;

  const rpcFailed = Boolean(rpcErr || !rpcRes?.success);
  const needsFallbackLookup =
    rpcFailed ||
    (Number(rpcRes?.notifications_sent || 0) === 0 &&
      !rpcRes?.referrer_email &&
      !Array.isArray(rpcRes?.referee_emails) &&
      !Array.isArray(rpcRes?.mutual_holder_emails));

  if (needsFallbackLookup) {
    const [refereeRes, referrerRes, mutualsRes] = await Promise.all([
      supabase.from("referrals").select("referrer_email").eq("referee_email", cleanEmail).limit(10),
      supabase.from("referrals").select("referee_email").eq("referrer_email", cleanEmail).limit(5000),
      supabase.from("users").select("email, mutuals, mutual_count").contains("mutuals", [cleanEmail]).limit(1000),
    ]);
    asReferee = refereeRes.data || [];
    asReferrer = referrerRes.data || [];
    mutualRows = mutualsRes.data || [];
  }

  if (rpcFailed) {
    // C-2 Edge parity: never allow fallback deletion to bypass admin protection
    // when deactivate_user_atomic is unavailable or returns an unexpected error.
    const adminGuard = await isProtectedAdminAccountEdge(supabase, cleanEmail);
    if (adminGuard.protected) {
      return errorResponse(
        "Cannot permanently delete or deactivate an administrator account.",
        403,
        { code: "ADMIN_PROTECTED" },
      );
    }
    if (adminGuard.unavailable) {
      return errorResponse(
        "Unable to verify account protection status right now. Please try again shortly.",
        503,
      );
    }

    const anonEmail = await pseudonymiseEmailHmacEdge(cleanEmail);
    if (!anonEmail) {
      console.error("CRITICAL: Missing PSEUDONYM_SALT / LEDGER_HMAC_SECRET during fallback deactivation; failing closed.");
      return errorResponse(
        "Account deletion is temporarily unavailable. Please try again shortly.",
        503,
      );
    }
    fallbackAnonEmail = anonEmail;

    await upsertDeactivatedTombstoneEdge(
      supabase,
      cleanEmail,
      "voluntary_deactivation",
      anonEmail,
    );

    // GDPR Art. 17(3)(b) legal/financial recordkeeping obligation:
    //   Append-only immutable tables (`ledger_entries`, `ledger_hmac_seals`,
    //   `wallet_atomic_ops`) and financial/security audit tables
    //   (`platform_fee_ledger`, `withdrawal_security_audits`) are NEVER
    //   mutated or deleted. Mutating `ledger_hmac_seals.user_email` breaks the
    //   chained HMAC-SHA-256 seal (`verifyWithdrawalLedgerSeal`), and mutating
    //   `ledger_entries` violates `trg_ledger_entries_immutable`.
    //   Pseudonymized mapping is stored in RLS-locked `deactivated_users`.
    const mutableCleanupResults = await Promise.allSettled([
      supabase.from("adds").delete().eq("user_email", cleanEmail),
      supabase.from("addsactive").delete().eq("user_email", cleanEmail),
      ...(deactUserId ? [supabase.from("addsactive").delete().eq("user_id", deactUserId)] : []),
      supabase.from("completed_ads").delete().eq("user_email", cleanEmail),
      supabase.from("addscompleted").delete().eq("user_email", cleanEmail),
      supabase.from("news").delete().eq("user_email", cleanEmail),
      supabase.from("newsactive").delete().eq("user_email", cleanEmail),
      supabase.from("notifications").delete().eq("user_email", cleanEmail),
      ...(deactUserId ? [supabase.from("notifications").delete().eq("user_id", deactUserId)] : []),
      supabase.from("ad_impressions").delete().eq("user_email", cleanEmail),
      ...(deactUserId ? [supabase.from("ad_impressions").delete().eq("user_id", deactUserId)] : []),
      supabase.from("read_announcements").delete().eq("user_email", cleanEmail),
      supabase.from("help_tickets").delete().eq("user_email", cleanEmail),
      supabase.from("user_sessions").delete().eq("user_email", cleanEmail),
      supabase.from("user_security_events").delete().eq("user_email", cleanEmail),
      supabase.from("user_monetization_daily").delete().eq("user_email", cleanEmail),
      supabase.from("language_requests").delete().eq("user_email", cleanEmail),
      supabase.from("ad_inquiry_outcomes").delete().eq("user_email", cleanEmail),
      supabase.from("ad_pitch_requests").delete().or(`buyer_email.eq.${cleanEmail},advertiser_email.eq.${cleanEmail}`),
      supabase.from("ad_bookmark_messages").update({ advertiser_email: anonEmail }).eq("advertiser_email", cleanEmail),
      supabase.from("ad_bookmark_latest").update({ advertiser_email: anonEmail }).eq("advertiser_email", cleanEmail),
      supabase.from("ad_bookmarks").update({ user_email: anonEmail, user_id: null }).eq("user_email", cleanEmail),
      ...(deactUserId ? [supabase.from("ad_bookmarks").update({ user_email: anonEmail, user_id: null }).eq("user_id", deactUserId)] : []),
      supabase.from("ad_poll_votes").delete().eq("user_email", cleanEmail),
      supabase.from("ad_8h_engagement_windows").update({ user_email: anonEmail, user_id: null }).eq("user_email", cleanEmail),
      ...(deactUserId ? [supabase.from("ad_8h_engagement_windows").update({ user_email: anonEmail, user_id: null }).eq("user_id", deactUserId)] : []),
      supabase.from("ad_cta_clicks").update({ user_email: anonEmail, user_id: null }).eq("user_email", cleanEmail),
      ...(deactUserId ? [supabase.from("ad_cta_clicks").update({ user_email: anonEmail, user_id: null }).eq("user_id", deactUserId)] : []),
      supabase.from("forfeited_balances").update({ user_email: anonEmail, username: null }).eq("user_email", cleanEmail),
      supabase.from("payments").update({ user_email: anonEmail, user_id: null }).eq("user_email", cleanEmail),
      ...(deactUserId ? [supabase.from("payments").update({ user_email: anonEmail, user_id: null }).eq("user_id", deactUserId)] : []),
    ]);
    for (const r of mutableCleanupResults) {
      if (r.status === "rejected") {
        console.error("Deactivation fallback cleanup rejected:", r.reason instanceof Error ? r.reason.message : String(r.reason));
      } else if (r.value?.error) {
        console.error("Deactivation fallback cleanup DB error:", r.value.error.message || r.value.error);
      }
    }

    await cleanupDownlinesBoundedEdge(supabase, cleanEmail, user.referral_code);

    for (const mRow of mutualRows || []) {
      const mEmail = String(mRow.email || "").toLowerCase().trim();
      if (!mEmail) continue;
      let existingMutuals: string[] | null = Array.isArray(mRow.mutuals) ? mRow.mutuals : null;
      if (!existingMutuals) {
        const { data: holder, error: holderErr } = await supabase
          .from("users")
          .select("mutuals, mutual_count")
          .eq("email", mEmail)
          .maybeSingle();
        if (holderErr) {
          console.error("Deactivation mutual holder lookup error:", holderErr.message || holderErr);
          continue;
        }
        existingMutuals = holder && Array.isArray(holder.mutuals) ? holder.mutuals : null;
      }
      if (existingMutuals) {
        const filtered = existingMutuals.filter(
          (e: string) => String(e).toLowerCase().trim() !== cleanEmail,
        );
        const { error: mutUpdErr } = await supabase
          .from("users")
          .update({ mutuals: filtered, mutual_count: filtered.length })
          .eq("email", mEmail);
        if (mutUpdErr) {
          console.error("Deactivation mutuals update error:", mutUpdErr.message || mutUpdErr);
        }
      }
    }

    const delUserRes = await supabase.from("users").delete().eq("id", user.id);
    if (delUserRes?.error) {
      console.error("Deactivation user row delete error:", delUserRes.error.message || delUserRes.error);
      return errorResponse(
        "Account deletion could not be completed. Please try again shortly.",
        500,
      );
    }
  }

  // Record voluntary balance forfeiture strictly AFTER atomic deletion / fallback
  // succeeds so ADMIN_PROTECTED / LOCK_TIMEOUT / DEACTIVATION_FAILED / 503 / 500
  // never create orphan forfeited_balances, reconciliation, or admin alert rows.
  const lockedPrevBalance =
    rpcRes &&
    typeof rpcRes === "object" &&
    rpcRes.previous_balance !== undefined &&
    rpcRes.previous_balance !== null &&
    Number.isFinite(Number(rpcRes.previous_balance)) &&
    Number(rpcRes.previous_balance) >= 0
      ? Math.round(Number(rpcRes.previous_balance) * 100) / 100
      : balance;
  if (lockedPrevBalance > 0) {
    const amountKobo = Math.round(lockedPrevBalance * 100);
    const computedFallbackPseudo =
      (typeof rpcRes?.ledger_pseudonym === "string" && rpcRes.ledger_pseudonym.trim()) ||
      fallbackAnonEmail ||
      (await pseudonymiseEmailHmacEdge(cleanEmail)) ||
      "";
    const forfeitEmail = computedFallbackPseudo || cleanEmail;
    const isPseudonymized = forfeitEmail !== cleanEmail;
    const { error: forfeitErr } = await supabase.from("forfeited_balances").insert({
      user_email: forfeitEmail,
      username: isPseudonymized ? null : (user.username || null),
      amount: lockedPrevBalance,
      currency: "NGN",
      reason: "Account deactivation forfeiture",
      status: "PENDING",
    });
    if (forfeitErr) {
      console.error(
        "Post-deactivation forfeited_balances insert failed:",
        forfeitErr.message || forfeitErr,
      );
    }

    // FLAGGED (credits=0, debits=amount, variance=-amount) matches Web deactivate/route.ts:
    // user liability is extinguished while the PENDING forfeiture awaits admin resolution.
    const { error: reconErr } = await supabase.from("system_reconciliation_logs").insert({
      status: "FLAGGED",
      total_credits_kobo: 0,
      total_debits_kobo: amountKobo,
      variance_kobo: -amountKobo,
      notes: "Voluntary account deactivation balance forfeiture awaiting admin resolution to platform treasury.",
    });
    if (reconErr) {
      console.error(
        "Post-deactivation system_reconciliation_logs insert failed:",
        reconErr.message || reconErr,
      );
    }

    const configuredAdmins = [
      Deno.env.get("ADMIN_EMAIL") || "",
      Deno.env.get("SUPER_ADMIN_EMAIL") || "",
    ]
      .join(",")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);

    let rbacAdminEmails: string[] = [];
    try {
      const q = supabase.from("admin_roles").select("email");
      if (typeof q?.eq === "function") {
        const rbacRes = await q.eq("is_active", true);
        if (!rbacRes?.error && Array.isArray(rbacRes?.data)) {
          rbacAdminEmails = rbacRes.data
            .map((r: { email?: unknown }) => String(r?.email || "").toLowerCase().trim())
            .filter(Boolean);
        }
      }
    } catch {
      rbacAdminEmails = [];
    }

    const allAdminEmails = Array.from(new Set([...configuredAdmins, ...rbacAdminEmails]));
    if (allAdminEmails.length > 0) {
      const notifRows = await Promise.all(
        allAdminEmails.map(async (adminEmail) => {
          const adminUserId = await resolveUserIdByEmailEdge(supabase, adminEmail).catch(() => null);
          return {
            user_email: adminEmail,
            ...(adminUserId ? { user_id: adminUserId } : {}),
            title: "Account Balance Forfeited",
            message: `₦${lockedPrevBalance.toLocaleString()} was forfeited from a deactivated account and queued in Forfeited Balances.`,
            type: "admin_alert",
            read: false,
          };
        }),
      );
      await Promise.resolve(supabase.from("notifications").insert(notifRows)).catch(() => {});
    }
  }

  // Purge user-owned Storage media permanently (best-effort after DB rows are deleted,
  // with cross-user ownership checks so shared/spoofed object paths are never deleted).
  const [safeAdMediaPaths, safeNewsMediaPaths, safeDpPaths, safeAvatarPaths] = await Promise.all([
    filterOwnedStoragePathsEdge(supabase, adMediaPaths, "ad-media", cleanEmail, deactUserId),
    filterOwnedStoragePathsEdge(supabase, newsMediaPaths, "news", cleanEmail, deactUserId),
    filterOwnedStoragePathsEdge(supabase, dpPaths, "dp", cleanEmail, deactUserId),
    filterOwnedStoragePathsEdge(supabase, avatarPaths, "avatars", cleanEmail, deactUserId),
  ]);
  await Promise.allSettled([
    safeAdMediaPaths.length > 0 ? supabase.storage.from("ad-media").remove(safeAdMediaPaths) : Promise.resolve(),
    safeNewsMediaPaths.length > 0 ? supabase.storage.from("news").remove(safeNewsMediaPaths) : Promise.resolve(),
    safeDpPaths.length > 0 ? supabase.storage.from("dp").remove(safeDpPaths) : Promise.resolve(),
    safeAvatarPaths.length > 0 ? supabase.storage.from("avatars").remove(safeAvatarPaths) : Promise.resolve(),
  ]);

  const alreadyNotifiedCount = Number(rpcRes?.notifications_sent || 0);
  if (alreadyNotifiedCount === 0) {
    const handle = user.username ? `@${String(user.username).replace(/^@/, "")}` : "A connection";
    const notifRows: Array<Record<string, unknown>> = [];
    const recipientSet = new Set<string>();

    const referrerEmails = (rpcRes?.referrer_email
      ? [String(rpcRes.referrer_email)]
      : (asReferee || []).map((r: { referrer_email: string }) => String(r.referrer_email || ""))
    )
      .map((e) => e.toLowerCase().trim())
      .filter((e) => e && e !== cleanEmail);

    for (const rEmail of referrerEmails) {
      if (recipientSet.has(`ref:${rEmail}`)) continue;
      recipientSet.add(`ref:${rEmail}`);
      notifRows.push({
        user_email: rEmail,
        title: "Network Update",
        message: `${handle} deactivated their account and was removed from your referrals.`,
        type: "network",
        read: false,
      });
    }

    const refereeEmails: string[] = Array.isArray(rpcRes?.referee_emails)
      ? rpcRes.referee_emails
      : (asReferrer || []).map((r: { referee_email: string }) => String(r.referee_email || ""));

    for (const fEmailRaw of refereeEmails) {
      const fEmail = String(fEmailRaw || "").toLowerCase().trim();
      if (!fEmail || fEmail === cleanEmail || recipientSet.has(`fol:${fEmail}`)) continue;
      recipientSet.add(`fol:${fEmail}`);
      notifRows.push({
        user_email: fEmail,
        title: "Agent Network Update",
        message: `Your referring user (${handle}) deactivated their account. Your direct link has been removed.`,
        type: "network",
        read: false,
      });
    }

    const mutualHolderEmails: string[] = Array.isArray(rpcRes?.mutual_holder_emails)
      ? rpcRes.mutual_holder_emails
      : (mutualRows || []).map((m: { email: string }) => String(m.email || ""));

    for (const mEmailRaw of mutualHolderEmails) {
      const mEmail = String(mEmailRaw || "").toLowerCase().trim();
      if (!mEmail || mEmail === cleanEmail || recipientSet.has(`mut:${mEmail}`)) continue;
      recipientSet.add(`mut:${mEmail}`);
      notifRows.push({
        user_email: mEmail,
        title: "Mutual Connection Removed",
        message: `${handle} deactivated their account and was removed from your mutuals.`,
        type: "network",
        read: false,
      });
    }

    if (notifRows.length > 0) {
      for (let i = 0; i < notifRows.length; i += 200) {
        await Promise.resolve(
          supabase.from("notifications").insert(notifRows.slice(i, i + 200)),
        ).catch(() => {});
      }
    }
  }

  const rpcSavedAudienceCleaned = Boolean(rpcRes?.saved_audience_cleaned === true);
  const rpcHasMoreSavedAudience = Boolean(rpcRes?.has_more_saved_audience === true);

  const hadActiveAds = Array.isArray(userActiveAdsRes.data) && userActiveAdsRes.data.length > 0;
  await Promise.allSettled([
    supabase.rpc("delete_auth_user_by_email", { p_email: cleanEmail }),
    deleteAuth0IdentitiesByEmailEdge(cleanEmail),
    ...(hadActiveAds
      ? [
          upstashPipeline(
            [
              ["DEL", "retarget:active_advs:meta:v1"],
              ["DEL", "retarget:active_advs:v1"],
              ["DEL", "retarget:active_advs:set:ready:v1"],
              ["INCR", "retarget:active_advs:gen:v1"],
            ],
            500,
          ).catch(() => {}),
        ]
      : []),
    ...(!rpcFailed && rpcSavedAudienceCleaned && !rpcHasMoreSavedAudience
      ? []
      : deactUserId
      ? [deleteSavedAudienceForUserBoundedEdge(deactUserId, supabase)]
      : []),
  ]);

  // Immediately revoke active mobile & web tokens, mark deactivated (30d TTL matching Web),
  // and clear all shared Redis keys + L1 caches.
  const cleanUsername = user?.username
    ? String(user.username).toLowerCase().trim().replace(/^@/, "")
    : "";
  invalidateEdgeAuthCacheForUser(cleanEmail);
  const nowMs = Date.now();
  let versionedFeedCmds: Array<Array<string | number>> = [];
  try {
    const verRes = await upstashPipeline([["GET", "feed:pool:version"]], 400).catch(() => null);
    const rawVer = verRes?.[0]?.result;
    if (rawVer && /^\d+$/.test(String(rawVer)) && String(rawVer) !== "0") {
      const v = String(rawVer);
      versionedFeedCmds = [
        ["DEL", `feed:ad_ids:${cleanEmail}:v${v}`],
        ["DEL", `feed:profiles:${cleanEmail}:v${v}`],
      ];
    }
  } catch {}
  const redisCleanupCmds: Array<Array<string | number>> = [
    ["SET", `revoked_before:${cleanEmail}`, String(nowMs), "EX", 2592000],
    ["SET", `deactivated:${cleanEmail}`, "1", "EX", 2592000],
    ["SADD", "deactivated:users", cleanEmail],
    ["SET", `wallet_unlock_revoked_before:${cleanEmail}`, String(nowMs), "EX", 600],
    ["DEL", `auth:status:${cleanEmail}`],
    ["DEL", `user:profile:${cleanEmail}`],
    ["DEL", `profile:${cleanEmail}`],
    ["DEL", `user:recipient:email:${cleanEmail}`],
    ...(cleanUsername ? [["DEL", `user:recipient:username:${cleanUsername}`]] : []),
    ["DEL", `campaigns:${cleanEmail}`],
    ["DEL", `feed:ad_ids:${cleanEmail}`],
    ["DEL", `feed:ads:${cleanEmail}`],
    ["DEL", `feed:profiles:${cleanEmail}`],
    ...versionedFeedCmds,
    ["DEL", `feed:impressions:${cleanEmail}`],
    ["DEL", `seen:ads:${cleanEmail}`],
    ["DEL", `statement:payments:${cleanEmail}`],
    ["DEL", `statement:withdrawals:${cleanEmail}`],
    ["DEL", `statement:all:${cleanEmail}`],
    ["INCR", `statement:ver:${cleanEmail}`],
    ["DEL", `monetize:${cleanEmail}`],
    ["DEL", `monetize:status:${cleanEmail}`],
    ["DEL", `monetize:status:v2:${cleanEmail}`],
    ["DEL", `user:live_clicks:${cleanEmail}`],
    ["DEL", `user:live_clicks:v2:${cleanEmail}`],
    ["DEL", `user:live_atw_score:v2:${cleanEmail}`],
    ["DEL", `user:cooldown:${cleanEmail}`],
    ["DEL", `agent:net_cache:${cleanEmail}`],
    ["DEL", `active:touch:${cleanEmail}`],
    ["DEL", `wallet_pin_fail:${cleanEmail}`],
    ["DEL", `wallet_pin_reset_fail:${cleanEmail}`],
    ["DEL", `atw:${cleanEmail}`],
    ["DEL", `rate:feed:${cleanEmail}`],
    ["DEL", `user:${cleanEmail}`],
    ["DEL", "public:member_count:v1"],
  ];
  await Promise.allSettled([
    upstashPipeline(redisCleanupCmds, 2500).catch(() => null),
    invalidateHighlightsPoolCacheEdge(),
    evictUserIdCacheEdge(cleanEmail),
    enqueueClickHouseErasureEdge(cleanEmail),
  ]);

  return jsonResponse({
    success: true,
    forfeitedAmount: lockedPrevBalance,
    message: "Your account and personal data have been permanently deleted.",
  });
}

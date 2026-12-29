// supabase/functions/_shared/accountBlock.ts
// Account temporary/permanent block status evaluation & L1/Redis caching for Edge Functions
// Unified onto shared Redis key `auth:status:<email>` with Web `lib/authHelper.ts`.

import {
  isUpstashQuotaCircuitOpen,
  isUpstashQuotaErrorMessage,
  tripUpstashQuotaCircuit,
} from "./rateLimit.ts";

export interface EdgeAccountBlockStatus {
  blocked: boolean;
  accountState?: "active" | "temp_blocked" | "perm_banned" | "deactivated";
  blockType?: "temporary" | "permanent";
  blockedUntil?: string | null;
  reason?: string | null;
  message?: string;
}

interface SharedAccountAccessStatus {
  state: "active" | "temp_blocked" | "perm_banned" | "deactivated";
  blocked: boolean;
  blockType?: "temporary" | "permanent";
  blockedUntil?: string | null;
  reason?: string | null;
  message?: string;
}

const PERM_BAN_REASONS = new Set(["admin_perm_banned", "perm_banned", "banned"]);
const MAX_ACCOUNT_BLOCK_L1 = 5000;
const ACCOUNT_BLOCK_L1_TTL_MS = 30 * 1000;
const ACCOUNT_BLOCK_REDIS_TTL_SEC = 30;
const EDGE_QUOTA_GLOBAL_KEY = "__xeaEdgeRedisQuotaCooldownUntil";
const EDGE_BLOCK_CACHE_GLOBAL_KEY = "__xeaEdgeAccountBlockCache";

type BlockCacheMap = Map<string, { status: EdgeAccountBlockStatus; expiresAt: number }>;

function getAccountBlockCache(): BlockCacheMap {
  const g = globalThis as Record<string, unknown>;
  const existing = g[EDGE_BLOCK_CACHE_GLOBAL_KEY];
  if (existing instanceof Map) return existing as BlockCacheMap;
  const created: BlockCacheMap = new Map();
  g[EDGE_BLOCK_CACHE_GLOBAL_KEY] = created;
  return created;
}

function isQuotaCooldownActive(): boolean {
  try {
    if (typeof isUpstashQuotaCircuitOpen === "function" && isUpstashQuotaCircuitOpen()) {
      return true;
    }
  } catch {
    // Non-blocking
  }
  const g = globalThis as Record<string, unknown>;
  const until = Number(g[EDGE_QUOTA_GLOBAL_KEY] || 0);
  return Number.isFinite(until) && Date.now() < until;
}

function tripSharedQuotaCooldown(reason?: unknown): void {
  const g = globalThis as Record<string, unknown>;
  g[EDGE_QUOTA_GLOBAL_KEY] = Date.now() + 5 * 60 * 1000;
  try {
    if (typeof tripUpstashQuotaCircuit === "function") {
      tripUpstashQuotaCircuit(reason);
    }
  } catch {
    // Non-blocking
  }
}

function isMissingColumnError(err: unknown, column: string): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = String(e.code || "").toUpperCase();
  const msg = String(e.message || "");
  return (
    code === "42703" ||
    code === "PGRST204" ||
    (msg.toLowerCase().includes(column.toLowerCase()) &&
      /does not exist|could not find|schema cache/i.test(msg))
  );
}

function isTombstoneActive(
  deact: Record<string, unknown> | null | undefined,
): boolean {
  if (!deact) return false;
  const deactReason = String(deact.reason || "").toLowerCase().trim();
  if (PERM_BAN_REASONS.has(deactReason)) return true;
  return deact.rejoined_at === null || deact.rejoined_at === undefined || deact.rejoined_at === "";
}

function parseSharedAuthStatus(raw: string): EdgeAccountBlockStatus | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;

    // Web `AccountAccessStatus` shape written by `lib/authHelper.ts`
    if (typeof parsed.state === "string") {
      const state = parsed.state.toLowerCase().trim();
      const reason = typeof parsed.reason === "string" && parsed.reason.trim()
        ? parsed.reason.trim()
        : null;
      const message = typeof parsed.message === "string" && parsed.message.trim()
        ? parsed.message.trim()
        : undefined;
      const blockedUntil =
        typeof parsed.blockedUntil === "string" && parsed.blockedUntil.trim()
          ? parsed.blockedUntil.trim()
          : null;

      if (state === "active") {
        return { blocked: false, accountState: "active" };
      }
      if (state === "perm_banned") {
        return {
          blocked: true,
          accountState: "perm_banned",
          blockType: "permanent",
          blockedUntil: null,
          reason,
          message:
            message ||
            `Your account has been permanently blocked from accessing Paayh.${reason ? ` Reason: ${reason}` : ""}`,
        };
      }
      if (state === "deactivated") {
        // Web stores `{ state: "deactivated", blocked: false }` so Web auth can check
        // fresh-login rejoin; Edge's `checkAccountBlockedEdge` treats deactivated as blocked
        // while `user-action` routes `logout`, `get_profile`, and `boot_bundle` around it.
        return {
          blocked: true,
          accountState: "deactivated",
          blockType: "permanent",
          blockedUntil: null,
          reason: reason || "deactivated",
          message: message || "This account has been deactivated and cannot access Paayh.",
        };
      }
      if (state === "temp_blocked") {
        if (blockedUntil) {
          const untilMs = new Date(blockedUntil).getTime();
          if (Number.isFinite(untilMs) && untilMs <= Date.now()) {
            return null; // Expired temp block: fall through to Postgres to auto-clear
          }
        }
        return {
          blocked: true,
          accountState: "temp_blocked",
          blockType: "temporary",
          blockedUntil,
          reason,
          message:
            message ||
            `Your account has been temporarily blocked and cannot access Paayh right now.${reason ? ` Reason: ${reason}` : ""}`,
        };
      }
      return null;
    }

    // Legacy Edge shape compatibility
    if (typeof parsed.blocked === "boolean") {
      const legacy = parsed as unknown as EdgeAccountBlockStatus;
      if (legacy.blocked && legacy.blockType === "temporary" && legacy.blockedUntil) {
        const untilMs = new Date(legacy.blockedUntil).getTime();
        if (Number.isFinite(untilMs) && untilMs <= Date.now()) {
          return null;
        }
      }
      if (!legacy.accountState) {
        const legacyReason = String(legacy.reason || "").toLowerCase().trim();
        if (!legacy.blocked) {
          return { ...legacy, accountState: "active" };
        }
        if (legacy.blockType === "temporary" && legacyReason !== "account_status_unavailable") {
          return { ...legacy, accountState: "temp_blocked" };
        }
        if (PERM_BAN_REASONS.has(legacyReason)) {
          return { ...legacy, accountState: "perm_banned" };
        }
        if (legacyReason === "deactivated") {
          return { ...legacy, accountState: "deactivated" };
        }
      }
      return legacy;
    }
  } catch {
    return null;
  }
  return null;
}

function toSharedAuthStatus(
  status: EdgeAccountBlockStatus,
  kind: "active" | "perm_banned" | "deactivated" | "temp_blocked",
): SharedAccountAccessStatus {
  if (kind === "active" || !status.blocked) {
    return { state: "active", blocked: false };
  }
  if (kind === "deactivated") {
    return {
      state: "deactivated",
      blocked: false,
      reason: status.reason ?? "deactivated",
    };
  }
  if (kind === "perm_banned") {
    return {
      state: "perm_banned",
      blocked: true,
      blockType: "permanent",
      blockedUntil: null,
      reason: status.reason ?? null,
      message: status.message,
    };
  }
  return {
    state: "temp_blocked",
    blocked: true,
    blockType: "temporary",
    blockedUntil: status.blockedUntil ?? null,
    reason: status.reason ?? null,
    message: status.message,
  };
}

export function invalidateAccountBlockCacheForUser(email: string): void {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) return;
  getAccountBlockCache().delete(cleanEmail);
}

export async function evaluateAccountBlockRows(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  // deno-lint-ignore no-explicit-any
  deact: Record<string, any> | null | undefined,
  // deno-lint-ignore no-explicit-any
  userRow: Record<string, any> | null | undefined,
): Promise<EdgeAccountBlockStatus> {
  try {
    const activeDeact = isTombstoneActive(deact) ? deact : null;
    const deactReason = String(activeDeact?.reason || "").toLowerCase().trim();
    const status = String(userRow?.ad_account_status || "").toLowerCase().trim();
    const banReason = userRow?.ad_ban_reason ? String(userRow.ad_ban_reason).trim() : null;
    const reasonSuffix = banReason ? ` Reason: ${banReason}` : "";

    if (
      PERM_BAN_REASONS.has(deactReason) ||
      status === "perm_banned" ||
      status === "banned"
    ) {
      return {
        blocked: true,
        accountState: "perm_banned",
        blockType: "permanent",
        blockedUntil: null,
        reason: banReason,
        message: `Your account has been permanently blocked from accessing Paayh.${reasonSuffix}`,
      };
    }

    if (Boolean(activeDeact) || status === "deactivated") {
      return {
        blocked: true,
        accountState: "deactivated",
        blockType: "permanent",
        blockedUntil: null,
        reason: banReason || deactReason || "deactivated",
        message: "This account has been deactivated and cannot access Paayh.",
      };
    }

    if (status === "temp_blocked" || status === "temp_banned" || status === "suspended") {
      const rawUntil = userRow?.suspended_until || userRow?.ad_ban_until || null;
      const untilMs = rawUntil ? new Date(rawUntil).getTime() : NaN;
      if (Number.isFinite(untilMs) && untilMs <= Date.now()) {
        if (userRow?.id) {
          await supabase
            .from("users")
            .update({ ad_account_status: "active", suspended_until: null, ad_ban_reason: null })
            .eq("id", userRow.id);
        }
        return { blocked: false, accountState: "active" };
      }
      const untilLabel =
        rawUntil && Number.isFinite(untilMs)
          ? ` until ${new Date(untilMs).toLocaleDateString("en-US", {
              year: "numeric",
              month: "short",
              day: "numeric",
            })}`
          : "";
      return {
        blocked: true,
        accountState: "temp_blocked",
        blockType: "temporary",
        blockedUntil: rawUntil,
        reason: banReason,
        message: `Your account has been temporarily blocked${untilLabel} and cannot access Paayh right now.${reasonSuffix}`,
      };
    }
  } catch {
    // Non-blocking lookup failure falls through
  }

  return { blocked: false, accountState: "active" };
}

function getL1BlockStatus(email: string): EdgeAccountBlockStatus | null {
  const accountBlockCache = getAccountBlockCache();
  const hit = accountBlockCache.get(email);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    accountBlockCache.delete(email);
    return null;
  }
  return hit.status;
}

function setL1BlockStatus(
  email: string,
  status: EdgeAccountBlockStatus,
  ttlMs = ACCOUNT_BLOCK_L1_TTL_MS,
) {
  const accountBlockCache = getAccountBlockCache();
  if (!accountBlockCache.has(email) && accountBlockCache.size >= MAX_ACCOUNT_BLOCK_L1) {
    const oldest = accountBlockCache.keys().next().value;
    if (oldest) accountBlockCache.delete(oldest);
  }
  accountBlockCache.set(email, {
    status,
    expiresAt: Date.now() + Math.max(1000, ttlMs),
  });
}

function computeBlockCacheTtlMs(status: EdgeAccountBlockStatus): number {
  if (status.blocked && status.blockType === "temporary" && status.blockedUntil) {
    const untilMs = new Date(status.blockedUntil).getTime();
    if (Number.isFinite(untilMs)) {
      const rem = untilMs - Date.now();
      return Math.max(1000, Math.min(ACCOUNT_BLOCK_L1_TTL_MS, rem));
    }
  }
  return ACCOUNT_BLOCK_L1_TTL_MS;
}

function classifyBlockKind(
  status: EdgeAccountBlockStatus,
  deact: Record<string, unknown> | null | undefined,
  userRow: Record<string, unknown> | null | undefined,
): "active" | "perm_banned" | "deactivated" | "temp_blocked" {
  if (!status.blocked) return "active";
  if (status.blockType === "temporary") return "temp_blocked";
  const activeDeact = isTombstoneActive(deact) ? deact : null;
  const deactReason = String(activeDeact?.reason || "").toLowerCase().trim();
  const userStatus = String(userRow?.ad_account_status || "").toLowerCase().trim();
  if (PERM_BAN_REASONS.has(deactReason) || userStatus === "perm_banned" || userStatus === "banned") {
    return "perm_banned";
  }
  return "deactivated";
}

/**
 * Checks whether an authenticated user is temporarily or permanently blocked by an admin.
 */
export async function checkAccountBlockedEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  email: string,
): Promise<EdgeAccountBlockStatus> {
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail || cleanEmail === "service_role") return { blocked: false };

  const l1Hit = getL1BlockStatus(cleanEmail);
  if (l1Hit) return l1Hit;

  const redisUrl = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim().replace(/\/+$/, "");
  const redisToken = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  const redisKey = `auth:status:${cleanEmail}`;
  const canUseRedis = Boolean(redisUrl && redisToken && !isQuotaCooldownActive());

  if (canUseRedis) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 1200);
      const res = await fetch(`${redisUrl}/get/${encodeURIComponent(redisKey)}`, {
        headers: { Authorization: `Bearer ${redisToken}` },
        signal: controller.signal,
      }).finally(() => clearTimeout(timeoutId));
      if (!res.ok) {
        if (res.status === 400 || res.status === 402 || res.status === 429) {
          const errBody = await res.text().catch(() => "");
          if (res.status === 402 || isUpstashQuotaErrorMessage(errBody)) {
            tripSharedQuotaCooldown(errBody || `HTTP ${res.status}`);
          }
        }
      } else {
        const data = await res.json().catch(() => null);
        if (typeof data?.result === "string" && data.result.length > 0) {
          const parsed = parseSharedAuthStatus(data.result);
          if (parsed) {
            const ttlMs = computeBlockCacheTtlMs(parsed);
            setL1BlockStatus(cleanEmail, parsed, ttlMs);
            return parsed;
          }
        }
      }
    } catch {
      // Fall through to Postgres lookup
    }
  }

  try {
    const fetchDeact = async () => {
      const res = await supabase
        .from("deactivated_users")
        .select("reason, rejoined_at")
        .eq("email", cleanEmail)
        .maybeSingle();
      if (res?.error && isMissingColumnError(res.error, "rejoined_at")) {
        return await supabase
          .from("deactivated_users")
          .select("reason")
          .eq("email", cleanEmail)
          .maybeSingle();
      }
      return res;
    };

    const [{ data: deact, error: deactErr }, { data: userRow, error: userErr }] = await Promise.all([
      fetchDeact(),
      supabase
        .from("users")
        .select("id, ad_account_status, suspended_until, ad_ban_reason")
        .eq("email", cleanEmail)
        .maybeSingle(),
    ]);

    if (deactErr || userErr) {
      return {
        blocked: true,
        blockType: "temporary",
        blockedUntil: null,
        reason: "account_status_unavailable",
        message: "Unable to verify account status right now. Please try again shortly.",
      };
    }

    const status = await evaluateAccountBlockRows(supabase, deact, userRow);
    const ttlMs = computeBlockCacheTtlMs(status);
    setL1BlockStatus(cleanEmail, status, ttlMs);

    if (redisUrl && redisToken && !isQuotaCooldownActive()) {
      const ttlSec = Math.max(1, Math.min(ACCOUNT_BLOCK_REDIS_TTL_SEC, Math.floor(ttlMs / 1000)));
      const sharedPayload = toSharedAuthStatus(status, classifyBlockKind(status, deact, userRow));
      fetch(
        `${redisUrl}/set/${encodeURIComponent(redisKey)}/${encodeURIComponent(JSON.stringify(sharedPayload))}?EX=${ttlSec}`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${redisToken}` },
        },
      )
        .then(async (r) => {
          if (!r.ok && (r.status === 400 || r.status === 402 || r.status === 429)) {
            const errBody = await r.text().catch(() => "");
            if (r.status === 402 || isUpstashQuotaErrorMessage(errBody)) {
              tripSharedQuotaCooldown(errBody || `HTTP ${r.status}`);
            }
          }
        })
        .catch(() => {});
    }

    return status;
  } catch {
    return {
      blocked: true,
      blockType: "temporary",
      blockedUntil: null,
      reason: "account_status_unavailable",
      message: "Unable to verify account status right now. Please try again shortly.",
    };
  }
}

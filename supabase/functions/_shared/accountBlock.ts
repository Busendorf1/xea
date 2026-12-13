// supabase/functions/_shared/accountBlock.ts
// Account temporary/permanent block status evaluation & L1/Redis caching for Edge Functions

export interface EdgeAccountBlockStatus {
  blocked: boolean;
  blockType?: "temporary" | "permanent";
  blockedUntil?: string | null;
  reason?: string | null;
  message?: string;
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
    const deactReason = String(deact?.reason || "").toLowerCase().trim();
    const status = String(userRow?.ad_account_status || "").toLowerCase().trim();
    const banReason = userRow?.ad_ban_reason ? String(userRow.ad_ban_reason).trim() : null;
    const reasonSuffix = banReason ? ` Reason: ${banReason}` : "";

    if (
      deactReason === "admin_perm_banned" ||
      deactReason === "perm_banned" ||
      status === "perm_banned" ||
      status === "banned"
    ) {
      return {
        blocked: true,
        blockType: "permanent",
        blockedUntil: null,
        reason: banReason,
        message: `Your account has been permanently blocked from accessing Paayh.${reasonSuffix}`,
      };
    }

    if (Boolean(deact) || status === "deactivated") {
      return {
        blocked: true,
        blockType: "permanent",
        blockedUntil: null,
        reason: banReason || deactReason || "deactivated",
        message: "This account has been deactivated and cannot access Paayh.",
      };
    }

    if (status === "temp_blocked" || status === "temp_banned" || status === "suspended") {
      const rawUntil = userRow?.suspended_until || null;
      const untilMs = rawUntil ? new Date(rawUntil).getTime() : NaN;
      if (Number.isFinite(untilMs) && untilMs <= Date.now()) {
        if (userRow?.id) {
          await supabase
            .from("users")
            .update({ ad_account_status: "active", suspended_until: null, ad_ban_reason: null })
            .eq("id", userRow.id);
        }
        return { blocked: false };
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
        blockType: "temporary",
        blockedUntil: rawUntil,
        reason: banReason,
        message: `Your account has been temporarily blocked${untilLabel} and cannot access Paayh right now.${reasonSuffix}`,
      };
    }
  } catch {
    // Non-blocking lookup failure falls through
  }

  return { blocked: false };
}

const MAX_ACCOUNT_BLOCK_L1 = 5000;
const ACCOUNT_BLOCK_L1_TTL_MS = 30 * 1000;
const ACCOUNT_BLOCK_REDIS_TTL_SEC = 30;
const accountBlockCache = new Map<
  string,
  { status: EdgeAccountBlockStatus; expiresAt: number }
>();

function getL1BlockStatus(email: string): EdgeAccountBlockStatus | null {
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
  const redisKey = `acct:block_status:v1:${cleanEmail}`;

  if (redisUrl && redisToken) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 1200);
      const res = await fetch(`${redisUrl}/get/${encodeURIComponent(redisKey)}`, {
        headers: { Authorization: `Bearer ${redisToken}` },
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (typeof data?.result === "string" && data.result.length > 0) {
          const parsed = JSON.parse(data.result) as EdgeAccountBlockStatus;
          if (parsed && typeof parsed.blocked === "boolean") {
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
    const [{ data: deact, error: deactErr }, { data: userRow, error: userErr }] = await Promise.all([
      supabase
        .from("deactivated_users")
        .select("reason")
        .eq("email", cleanEmail)
        .maybeSingle(),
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

    if (redisUrl && redisToken) {
      const ttlSec = Math.max(1, Math.min(ACCOUNT_BLOCK_REDIS_TTL_SEC, Math.floor(ttlMs / 1000)));
      fetch(
        `${redisUrl}/set/${encodeURIComponent(redisKey)}/${encodeURIComponent(JSON.stringify(status))}?EX=${ttlSec}`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${redisToken}` },
        },
      ).catch(() => {});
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

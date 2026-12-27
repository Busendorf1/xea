import { supabaseReadOnly } from "../utils/dbAdmin";

const L1_BLOCKED_CACHE_MAX = 5000;
const L1_BLOCKED_TTL_MS = 60 * 1000;

export const l1BlockedPublisherCache = new Map<
  string,
  { blocked: boolean; expiresAt: number }
>();

function setBoundedBlockedEntry(emailLower: string, blocked: boolean): void {
  if (l1BlockedPublisherCache.has(emailLower)) {
    l1BlockedPublisherCache.delete(emailLower);
  } else if (l1BlockedPublisherCache.size >= L1_BLOCKED_CACHE_MAX) {
    const oldest = l1BlockedPublisherCache.keys().next().value;
    if (oldest !== undefined) l1BlockedPublisherCache.delete(oldest);
  }
  l1BlockedPublisherCache.set(emailLower, {
    blocked,
    expiresAt: Date.now() + L1_BLOCKED_TTL_MS,
  });
}

export function clearBlockedPublisherCache(): void {
  l1BlockedPublisherCache.clear();
}

export function cachePublisherBlockedState(pubEmail: string, blocked: boolean): void {
  const pubLower = String(pubEmail || "").toLowerCase().trim();
  if (!pubLower) return;
  setBoundedBlockedEntry(pubLower, blocked);
}

export function isAdvertiserAccountBlocked(
  row: { ad_account_status?: string | null; ad_ban_until?: string | null } | null | undefined,
  nowMs: number = Date.now()
): boolean {
  if (!row) return false;
  const status = String(row.ad_account_status || "").toLowerCase().trim();
  if (
    status === "deactivated" ||
    status === "perm_banned" ||
    status === "banned" ||
    status === "suspended" ||
    status === "temp_blocked"
  ) {
    return true;
  }
  if (status === "temp_banned") {
    const banUntilMs = row.ad_ban_until ? new Date(row.ad_ban_until).getTime() : NaN;
    if (!Number.isFinite(banUntilMs) || banUntilMs > nowMs) {
      return true;
    }
  }
  return false;
}

export function isMissingColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: unknown }).code || "").toUpperCase().trim();
  if (code === "42703" || code === "PGRST204") return true;
  const msg = String((err as { message?: unknown }).message || "").toLowerCase();
  return (
    (msg.includes("column") && msg.includes("does not exist")) ||
    (msg.includes("could not find") && msg.includes("column"))
  );
}

function isMissingTableError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: unknown }).code || "").toUpperCase().trim();
  if (code === "42P01" || code === "PGRST205") return true;
  const msg = String((err as { message?: unknown }).message || "").toLowerCase();
  return msg.includes("relation") && msg.includes("does not exist");
}

import {
  isMissingTombstoneColumnError,
  isMissingTombstoneTableError,
  isTombstoneRowActive,
} from "@/lib/security/deactivatedTombstone";

export async function checkDeactivatedUserStatus(
  emailLower: string
): Promise<{ blocked: boolean; errored: boolean }> {
  if (!emailLower) return { blocked: false, errored: false };
  try {
    let cols = "email, reason, rejoined_at";
    for (let attempt = 0; attempt < 2; attempt++) {
      const query: any = supabaseReadOnly
        .from("deactivated_users")
        .select(cols)
        .eq("email", emailLower);
      if (typeof query?.maybeSingle !== "function") {
        return { blocked: false, errored: false };
      }
      const res = await query.maybeSingle();
      if (res?.error) {
        if (isMissingTableError(res.error) || isMissingTombstoneTableError(res.error)) {
          return { blocked: false, errored: false };
        }
        if (
          cols.includes("rejoined_at") &&
          isMissingTombstoneColumnError(res.error, "rejoined_at")
        ) {
          cols = "email, reason";
          continue;
        }
        return { blocked: false, errored: true };
      }
      if (!res?.data?.email) return { blocked: false, errored: false };
      return {
        blocked: cols.includes("rejoined_at") ? isTombstoneRowActive(res.data) : true,
        errored: false,
      };
    }
    return { blocked: false, errored: true };
  } catch {
    return { blocked: false, errored: true };
  }
}

export async function isEmailInDeactivatedUsers(emailLower: string): Promise<boolean> {
  const { blocked } = await checkDeactivatedUserStatus(emailLower);
  return blocked;
}

export async function checkPublisherBlockedByEmail(pubEmail: string): Promise<boolean> {
  const pubLower = String(pubEmail || "").toLowerCase().trim();
  if (!pubLower) return false;
  const cached = l1BlockedPublisherCache.get(pubLower);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.blocked;
  }

  const deactivatedRes = await checkDeactivatedUserStatus(pubLower);
  let blocked = deactivatedRes.blocked;
  let hadLookupError = deactivatedRes.errored;

  if (!blocked) {
    try {
      let usersQuery: any = supabaseReadOnly
        .from("users")
        .select("email, ad_account_status, ad_ban_until")
        .in("email", [pubEmail, pubLower]);
      let pubRes =
        typeof usersQuery?.limit === "function"
          ? await usersQuery.limit(1).maybeSingle()
          : await usersQuery;
      if (pubRes?.error && isMissingColumnError(pubRes.error)) {
        usersQuery = supabaseReadOnly
          .from("users")
          .select("email, ad_account_status")
          .in("email", [pubEmail, pubLower]);
        pubRes =
          typeof usersQuery?.limit === "function"
            ? await usersQuery.limit(1).maybeSingle()
            : await usersQuery;
      }
      if (pubRes?.error) {
        if (!isMissingColumnError(pubRes.error)) {
          hadLookupError = true;
        }
      } else {
        const pubRow = Array.isArray(pubRes?.data) ? pubRes.data[0] : pubRes?.data;
        if (pubRow && isAdvertiserAccountBlocked(pubRow)) {
          blocked = true;
        }
      }
    } catch {
      hadLookupError = true;
    }
  }

  // Always cache confirmed blocked state; never cache blocked=false across transient DB errors
  if (blocked || !hadLookupError) {
    setBoundedBlockedEntry(pubLower, blocked);
  }
  return blocked;
}

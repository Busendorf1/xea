import crypto from "crypto";
import redisConnection from "@/lib/redis";

export const ADMIN_TICKETS_VERSION_KEY = "admin:tickets:ver";
export const ASSIGNABLE_ADMINS_CACHE_KEY = "admin:tickets:assignable_admins:v1";

export function hashEmailForCache(email: string): string {
  return crypto
    .createHash("sha256")
    .update(email.toLowerCase().trim())
    .digest("hex")
    .slice(0, 24);
}

export function getUserTicketIdempotencyCacheKey(
  email: string,
  idempotencyKey: string
): string {
  const emailHash = hashEmailForCache(email);
  const idemHash = crypto
    .createHash("sha256")
    .update(idempotencyKey.trim())
    .digest("hex")
    .slice(0, 24);
  return `help:u:idem:${emailHash}:${idemHash}`;
}

export async function getCachedIdempotentTicket(
  email: string,
  idempotencyKey: string | null | undefined
): Promise<Record<string, any> | null> {
  if (!idempotencyKey) return null;
  try {
    const raw = await redisConnection.get(
      getUserTicketIdempotencyCacheKey(email, idempotencyKey)
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, any>) : null;
  } catch {
    return null;
  }
}

export async function cacheIdempotentTicket(
  email: string,
  idempotencyKey: string | null | undefined,
  ticket: Record<string, any> | null | undefined
): Promise<void> {
  if (!idempotencyKey || !ticket) return;
  try {
    await redisConnection.set(
      getUserTicketIdempotencyCacheKey(email, idempotencyKey),
      JSON.stringify(ticket),
      "EX",
      86400
    );
  } catch {}
}

export async function invalidateAssignableAdminsCache(): Promise<void> {
  try {
    await redisConnection.del(ASSIGNABLE_ADMINS_CACHE_KEY);
  } catch {}
}

export function getUserTicketsCacheVersionKey(email: string): string {
  return `help:u:ver:${hashEmailForCache(email)}`;
}

export async function getUserTicketsCacheVersion(email: string): Promise<string> {
  try {
    const val = await redisConnection.get(getUserTicketsCacheVersionKey(email));
    return val !== null && val !== undefined && /^\d+$/.test(String(val))
      ? String(val)
      : "0";
  } catch {
    return "0";
  }
}

export async function getUserTicketsListCacheKey(params: {
  email: string;
  limit: number;
  cursor: string;
  status: string;
}): Promise<string> {
  const emailHash = hashEmailForCache(params.email);
  const ver = await getUserTicketsCacheVersion(params.email);
  const qHash = crypto
    .createHash("sha256")
    .update(`${params.limit}:${params.status || "all"}:${params.cursor || "head"}`)
    .digest("hex")
    .slice(0, 16);
  return `help:u:list:${emailHash}:v${ver}:${qHash}`;
}

export async function getUserTicketDetailCacheKey(email: string, ticketId: string): Promise<string> {
  const emailHash = hashEmailForCache(email);
  const ver = await getUserTicketsCacheVersion(email);
  return `help:u:det:${emailHash}:v${ver}:${ticketId}`;
}

export async function invalidateUserHelpTicketCache(email?: string | null): Promise<void> {
  const clean = String(email || "").toLowerCase().trim();
  if (!clean) return;
  try {
    const verKey = getUserTicketsCacheVersionKey(clean);
    if (typeof (redisConnection as any).incr === "function") {
      await (redisConnection as any).incr(verKey);
      if (typeof (redisConnection as any).expire === "function") {
        await (redisConnection as any).expire(verKey, 3600);
      }
    } else {
      await redisConnection.set(verKey, String(Date.now()), "EX", 3600);
    }
  } catch {}
}

export async function getAdminTicketsCacheVersion(): Promise<string> {
  try {
    const raw = await redisConnection.get(ADMIN_TICKETS_VERSION_KEY);
    if (raw !== null && raw !== undefined && /^\d+$/.test(String(raw))) {
      return String(raw);
    }
  } catch {}
  return "0";
}

export async function invalidateAdminHelpTicketCaches(): Promise<void> {
  try {
    const bumpVersion = async () => {
      if (typeof (redisConnection as any).incr === "function") {
        await (redisConnection as any).incr(ADMIN_TICKETS_VERSION_KEY);
        if (typeof (redisConnection as any).expire === "function") {
          await (redisConnection as any).expire(ADMIN_TICKETS_VERSION_KEY, 3600);
        }
      } else {
        await redisConnection.set(ADMIN_TICKETS_VERSION_KEY, String(Date.now()), "EX", 3600);
      }
    };
    await Promise.allSettled([
      bumpVersion(),
      redisConnection.del("admin:tickets:counts:v1"),
      redisConnection.del("admin:overview:stats"),
      redisConnection.del("admin:overview:stats:v2"),
    ]);
  } catch {}
}

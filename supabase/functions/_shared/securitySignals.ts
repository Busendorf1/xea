// supabase/functions/_shared/securitySignals.ts
// Lightweight Edge writer for Admin Security Watch (`secsig:v1:*`), matching
// lib/security/securitySignals.ts byte-for-byte so mobile/Edge events appear
// alongside Web events in the Admin Dashboard. Never throws.

import { upstashPipeline } from "./rateLimit.ts";

export type EdgeSecuritySignalType =
  | "wallet_pin_failed"
  | "wallet_pin_lockout"
  | "wallet_pin_config_error";

const KEY_PREFIX = "secsig:v1";
const FIVE_MIN_MS = 5 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const FIVE_MIN_BUCKET_TTL_SECONDS = 65 * 60;
const HOUR_BUCKET_TTL_SECONDS = 25 * 60 * 60;
const IP_ZSET_TTL_SECONDS = 2 * 60 * 60;
const IP_ZSET_MAX_MEMBERS = 500;
const RECENT_EVENTS_KEY = `${KEY_PREFIX}:recent`;
const RECENT_EVENTS_MAX = 100;
const RECENT_EVENT_DEDUP_MS = 15_000;

const recentDedup = new Map<string, number>();

function truncate(val: unknown, max: number): string | undefined {
  if (val === null || val === undefined) return undefined;
  const s = String(val).trim();
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function shouldPushRecentEdge(dedupKey: string, now: number): boolean {
  const last = recentDedup.get(dedupKey);
  if (last !== undefined && now >= last && now - last < RECENT_EVENT_DEDUP_MS) {
    return false;
  }
  if (recentDedup.size >= 2_000) {
    for (const [k, ts] of recentDedup) {
      if (now < ts || now - ts >= RECENT_EVENT_DEDUP_MS) {
        recentDedup.delete(k);
      }
    }
    if (recentDedup.size >= 2_000) {
      let removed = 0;
      for (const k of recentDedup.keys()) {
        recentDedup.delete(k);
        removed += 1;
        if (removed >= 500) break;
      }
    }
  }
  recentDedup.set(dedupKey, now);
  return true;
}

export function __resetEdgeSecuritySignalDedupForTests(): void {
  recentDedup.clear();
}

export async function recordSecuritySignalEdge(
  type: EdgeSecuritySignalType,
  ctx: {
    ip?: string | null;
    email?: string | null;
    path?: string | null;
    detail?: string | null;
  } = {},
): Promise<void> {
  try {
    const ip = truncate(ctx.ip, 64);
    const email = truncate(ctx.email ? String(ctx.email).toLowerCase() : undefined, 254);
    const path = truncate(ctx.path, 200);
    const detail = truncate(ctx.detail, 300);
    const now = Date.now();

    try {
      console.warn(
        `[security-signal] ${type} ip=${ip || "-"} email=${email || "-"} path=${path || "-"}${detail ? ` detail=${detail}` : ""}`,
      );
    } catch {
      // Ignore logging errors
    }

    const dedupKey = `${type}|${ip || ""}|${email || ""}|${detail || ""}`;
    const pushRecent = shouldPushRecentEdge(dedupKey, now);

    const fiveIdx = Math.floor(now / FIVE_MIN_MS);
    const hourIdx = Math.floor(now / HOUR_MS);
    const fiveKey = `${KEY_PREFIX}:5m:${type}:${fiveIdx}`;
    const hourKey = `${KEY_PREFIX}:1h:${type}:${hourIdx}`;

    const commands: Array<Array<string | number>> = [
      ["INCR", fiveKey],
      ["EXPIRE", fiveKey, FIVE_MIN_BUCKET_TTL_SECONDS],
      ["INCR", hourKey],
      ["EXPIRE", hourKey, HOUR_BUCKET_TTL_SECONDS],
    ];
    if (ip) {
      const zkey = `${KEY_PREFIX}:ips:${type}:${hourIdx}`;
      commands.push(["ZINCRBY", zkey, 1, ip]);
      commands.push(["ZREMRANGEBYRANK", zkey, 0, -(IP_ZSET_MAX_MEMBERS + 1)]);
      commands.push(["EXPIRE", zkey, IP_ZSET_TTL_SECONDS]);
    }
    if (pushRecent) {
      const entry: Record<string, string> = { type, at: new Date(now).toISOString() };
      if (ip) entry.ip = ip;
      if (email) entry.email = email;
      if (path) entry.path = path;
      if (detail) entry.detail = detail;
      commands.push(["LPUSH", RECENT_EVENTS_KEY, JSON.stringify(entry)]);
      commands.push(["LTRIM", RECENT_EVENTS_KEY, 0, RECENT_EVENTS_MAX - 1]);
    }

    await upstashPipeline(commands, 1000).catch(() => null);
  } catch {
    // Telemetry must never break PIN or auth handling
  }
}

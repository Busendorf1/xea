import crypto from "crypto";
import type { NextRequest } from "next/server";
import * as redisMod from "../redis";
import { getTrustedClientIp } from "../edgeRateLimit";

const redisConnection = redisMod.default ?? redisMod.redisConnection;

/**
 * Security signal telemetry + live presence for the admin overview.
 *
 * - Every suspicious event (forged tokens, admin probing, webhook forgery, PIN brute force, ...)
 *   increments Redis rolling counters (5-minute buckets for the last hour, hourly buckets for 24h),
 *   tracks the top offending IPs, and keeps a short list of the most recent events.
 * - Presence is tracked across 16 sharded hash-tagged Redis sorted sets (`presence:online:v2:{s0}`..`{s15}`)
 *   with keyed HMAC-SHA-256 pseudonym members (no raw emails) and score = last authenticated request ms.
 *
 * All writers are fire-and-forget and NEVER throw: telemetry must not break request handling.
 */

export type SecuritySignalType =
  | "admin_access_denied"
  | "admin_unauthenticated"
  | "admin_origin_rejected"
  | "admin_new_device"
  | "admin_new_network"
  | "admin_velocity_limit"
  | "invalid_bearer_token"
  | "blocked_account_access"
  | "rate_limit_exceeded"
  | "webhook_signature_invalid"
  | "cron_unauthorized_probe"
  | "poh_fraud_spoofing"
  | "transfer_velocity_abuse"
  | "ledger_variance_alert"
  | "wallet_pin_failed"
  | "wallet_pin_lockout"
  | "withdrawal_gate_blocked"
  | "withdrawal_anomaly_review"
  | "withdrawal_global_cap_tripped"
  | "withdrawal_bot_challenge_failed"
  | "withdrawal_cap_updated"
  | "withdrawal_auto_restored"
  | "blocked_ip_hit"
  | "credential_stuffing_burst"
  | "session_geo_jump";

export type SecuritySeverity = "low" | "medium" | "high" | "critical";

export interface SecuritySignalDefinition {
  type: SecuritySignalType;
  label: string;
  severity: SecuritySeverity;
  /** What the signal means in plain language. */
  description: string;
  /** Count in the last hour at/above which the signal turns amber. */
  warnPerHour: number;
  /** Count in the last hour at/above which the signal turns red. */
  criticalPerHour: number;
  /** Recommended response when the signal fires. */
  action: string;
}

export const SECURITY_SIGNAL_DEFINITIONS: Record<SecuritySignalType, SecuritySignalDefinition> = {
  admin_new_device: {
    type: "admin_new_device",
    label: "Admin login from new device",
    severity: "critical",
    description:
      "An admin account made an authenticated /api/admin call from a User-Agent fingerprint not previously seen for that admin.",
    warnPerHour: 1,
    criticalPerHour: 2,
    action:
      "Confirm with that admin immediately. If unauthorized: revoke all Auth0 sessions (Auth0 Dashboard → Users → Sessions), reset their password and enforce MFA, temporarily remove their address from the server ADMIN_EMAIL env var, and inspect Supabase `admin_audit_logs` + Reconciliation for actions around the event timestamp/IP.",
  },
  admin_new_network: {
    type: "admin_new_network",
    label: "Admin session from new network",
    severity: "high",
    description:
      "An admin account called /api/admin from an unseen IP subnet (/24 IPv4 or /64 IPv6). Mobile networks rotate IPs, so confirm before revoking.",
    warnPerHour: 1,
    criticalPerHour: 4,
    action:
      "Check the IP and timestamp in Recent security events. If the admin was not switching Wi-Fi/mobile networks or travelling, treat as account takeover: revoke Auth0 sessions, rotate password + MFA, and audit recent entries in Supabase `admin_audit_logs`.",
  },
  admin_access_denied: {
    type: "admin_access_denied",
    label: "Non-admin or unverified admin probe",
    severity: "high",
    description:
      "A logged-in non-admin user (or an admin session with email_verified=false) called an /api/admin endpoint and was rejected with 403.",
    warnPerHour: 1,
    criticalPerHour: 5,
    action:
      "Check the email and path in Recent security events. Open User Accounts → Security & Bans to suspend or permanently ban repeat offenders, and block persistent offending IPs at your edge/WAF.",
  },
  admin_origin_rejected: {
    type: "admin_origin_rejected",
    label: "Cross-site admin request (CSRF)",
    severity: "high",
    description:
      "An admin mutation (POST/PUT/PATCH/DELETE) arrived without a Bearer token and had a missing or foreign Origin/Referer header, so verifyAdminUser rejected it.",
    warnPerHour: 1,
    criticalPerHour: 3,
    action:
      "Have admins sign out via /auth/logout and sign back in, disable untrusted browser extensions, and avoid opening external links while logged into /admin. Block any external attacking origin/IP at your edge/WAF.",
  },
  admin_velocity_limit: {
    type: "admin_velocity_limit",
    label: "Admin financial velocity cap hit",
    severity: "critical",
    description:
      "An admin hit the per-hour action cap or ₦200,000/24h cumulative balance-adjustment limit enforced by adminGuard.",
    warnPerHour: 1,
    criticalPerHour: 2,
    action:
      "Contact that admin immediately. If unexpected, click Pause P2P Transfers in Reconciliation → Emergency Control Bar (pauses P2P transfers and withdrawals), revoke their Auth0 sessions, remove them from ADMIN_EMAIL, and inspect Master Statement + Supabase `admin_audit_logs`.",
  },
  ledger_variance_alert: {
    type: "ledger_variance_alert",
    label: "Ledger variance / auto circuit breaker",
    severity: "critical",
    description:
      "Automated discrepancy auditing detected non-zero ledger variance and automatically tripped the P2P transfer & withdrawal pause in system_controls.",
    warnPerHour: 1,
    criticalPerHour: 1,
    action:
      "Transfers and withdrawals are already auto-paused. Open Reconciliation to review System Audit and Reconciliation Log History (`FLAGGED` entries), cross-check Master Statement for unexpected credits/reversals, and resolve the variance before submitting a Dual-Auth unpause.",
  },
  admin_unauthenticated: {
    type: "admin_unauthenticated",
    label: "Anonymous admin API hits",
    severity: "medium",
    description:
      "Requests to /api/admin/* arrived with no valid Auth0 session cookie or Bearer token. Low counts can be expired admin tabs; bursts indicate scanning.",
    warnPerHour: 30,
    criticalPerHour: 150,
    action:
      "Inspect the top source IPs and paths below. Block automated scanners at your edge/WAF, or restrict /admin and /api/admin/* behind an IP allow-list or Zero-Trust access policy.",
  },
  cron_unauthorized_probe: {
    type: "cron_unauthorized_probe",
    label: "Unauthorized cron / job trigger",
    severity: "critical",
    description:
      "A request hit an /api/cron/* endpoint (payouts, ledger reconciliation, cleanup, impression flush, or rollover) with a missing or invalid CRON_SECRET.",
    warnPerHour: 1,
    criticalPerHour: 3,
    action:
      "Verify your cron scheduler's Authorization: Bearer CRON_SECRET header wasn't misconfigured. If the request came from an unknown IP, block that IP at your edge/WAF and rotate CRON_SECRET immediately.",
  },
  webhook_signature_invalid: {
    type: "webhook_signature_invalid",
    label: "Forged or invalid webhook call",
    severity: "critical",
    description:
      "A call to Kora payment webhook (/api/payments/kora-webhook) or internal webhooks (/api/webhooks/earn, /api/webhooks/feed-drop) failed HMAC/secret or replay-timestamp verification.",
    warnPerHour: 1,
    criticalPerHour: 3,
    action:
      "Check Master Statement and Payouts Queue to verify no wallet was credited/settled for any `ref=` shown in detail. If failures come from your real provider after a deploy, verify KORA_SECRET_KEY / WEBHOOK_SECRET_KEY; if from unknown IPs, block them and rotate the leaked secret.",
  },
  poh_fraud_spoofing: {
    type: "poh_fraud_spoofing",
    label: "PoH / ad fraud & token spoofing",
    severity: "high",
    description:
      "Ad earn/seen endpoints intercepted a forged HMAC verification token, tampered viewToken, or repeated PoH bot-check failure (incrementing Fraud Shield Intercepts).",
    warnPerHour: 10,
    criticalPerHour: 50,
    action:
      "Inspect the offending email and IP in Recent security events and compare with Overview → Fraud Shield Intercepts. Suspend or permanently ban repeat bot accounts in User Accounts → Security & Bans.",
  },
  transfer_velocity_abuse: {
    type: "transfer_velocity_abuse",
    label: "P2P transfer velocity / recipient cap",
    severity: "high",
    description:
      "A sender hit the P2P transfer velocity limit (>10/min) or daily unique-recipient cap (6 recipients/24h) in rateLimiter.",
    warnPerHour: 3,
    criticalPerHour: 15,
    action:
      "Account may be draining funds via rapid P2P transfers. Inspect the email's transactions in Master Statement, temporarily block the account in User Accounts → Security & Bans, and use Reconciliation → Reverse Transfer if unauthorized.",
  },
  invalid_bearer_token: {
    type: "invalid_bearer_token",
    label: "Invalid / forged bearer tokens",
    severity: "medium",
    description:
      "API calls sent an Authorization: Bearer token that failed Auth0 JWKS (RS256) or /userinfo verification (forged, tampered, unverified email, or expired mobile token).",
    warnPerHour: 50,
    criticalPerHour: 300,
    action:
      "If one IP dominates, block it at your edge/WAF. If spikes follow a mobile app build, check AUTH0_AUDIENCE / AUTH0_MOBILE_CLIENT_ID and token refresh. If credential/key compromise is suspected, revoke Auth0 refresh tokens and rotate Auth0 client secret + AUTH0_SECRET.",
  },
  blocked_account_access: {
    type: "blocked_account_access",
    label: "Banned/suspended accounts retrying",
    severity: "low",
    description:
      "Authenticated requests from accounts marked perm_banned, temp_blocked, or deactivated in Supabase.",
    warnPerHour: 20,
    criticalPerHour: 100,
    action:
      "Review the emails/IPs in Recent security events. Check User Accounts for new sign-ups from the same IP (ban evasion) and block persistent abusive IPs at the edge.",
  },
  rate_limit_exceeded: {
    type: "rate_limit_exceeded",
    label: "API rate limits tripped (429)",
    severity: "medium",
    description:
      "Requests rejected with HTTP 429 by edgeRateLimit (login, feed, highlights, campaigns, etc.). Bursts indicate brute-force, scraping, or flooding.",
    warnPerHour: 50,
    criticalPerHour: 500,
    action:
      "Check which `limiter=` is firing in detail and review top IPs. Block abusive IPs at your edge/WAF; if it is the login limiter (`login`), verify legitimate users aren't locked out.",
  },
  wallet_pin_failed: {
    type: "wallet_pin_failed",
    label: "Failed wallet PIN attempts",
    severity: "medium",
    description:
      "Wrong 4-digit wallet PIN entries across transfers, withdrawals, or PIN updates.",
    warnPerHour: 30,
    criticalPerHour: 120,
    action:
      "Check whether failures cluster on one email (contact user, monitor Payouts Queue) or one IP (block at edge/WAF). If withdrawals spike concurrently, pause transfers via Reconciliation → Emergency Control Bar.",
  },
  wallet_pin_lockout: {
    type: "wallet_pin_lockout",
    label: "Wallet PIN lockouts (5+ failures)",
    severity: "high",
    description:
      "Accounts locked after 5 consecutive wrong wallet PIN entries — a strong indicator of someone attempting to drain a hijacked session.",
    warnPerHour: 3,
    criticalPerHour: 10,
    action:
      "Contact the locked user, temporarily block their account in User Accounts → Security & Bans (blocks API access on next cache-invalidated request), revoke their Auth0 sessions, and hold pending payouts in Payouts Queue until identity is confirmed.",
  },
  withdrawal_gate_blocked: {
    type: "withdrawal_gate_blocked",
    label: "Withdrawal security gate blocks",
    severity: "high",
    description:
      "The withdrawal security gate blocked a payout request due to account restriction, missing ledger debit, velocity limit, security hold, or circuit breaker.",
    warnPerHour: 3,
    criticalPerHour: 15,
    action:
      "Review recent withdrawal_security_audits rows for the offending email/reference. Confirm whether the debit exists in wallet_atomic_ops and inspect the account for unauthorized access.",
  },
  withdrawal_anomaly_review: {
    type: "withdrawal_anomaly_review",
    label: "Withdrawals queued for security review",
    severity: "medium",
    description:
      "A withdrawal exceeded the instant payout threshold or triggered elevated risk scoring (e.g. new bank account, high frequency, or deferred verification) and was held for review.",
    warnPerHour: 5,
    criticalPerHour: 25,
    action:
      "Inspect the queued payout in Admin → Payouts Queue, verify user identity and bank account history, and approve or cancel accordingly.",
  },
  withdrawal_global_cap_tripped: {
    type: "withdrawal_global_cap_tripped",
    label: "Global withdrawal outflow cap tripped",
    severity: "critical",
    description:
      "Cumulative global withdrawal outflow breached the configured 1-hour or 24-hour cap, automatically pausing withdrawals in system_controls.",
    warnPerHour: 1,
    criticalPerHour: 1,
    action:
      "Withdrawals are already auto-paused. Audit recent payouts and ledger reconciliation immediately. Only unpause or raise the cap via /api/admin/payouts/cap after verifying all outflow is legitimate.",
  },
  withdrawal_bot_challenge_failed: {
    type: "withdrawal_bot_challenge_failed",
    label: "Withdrawal bot / automation signals",
    severity: "high",
    description:
      "A web withdrawal request carried suspicious automation headers or failed bot-protection checks.",
    warnPerHour: 3,
    criticalPerHour: 10,
    action:
      "Inspect top offending IPs and accounts. Block persistent bot IPs at your edge/WAF and place compromised accounts on a temporary security hold.",
  },
  withdrawal_cap_updated: {
    type: "withdrawal_cap_updated",
    label: "Withdrawal outflow caps modified",
    severity: "medium",
    description:
      "An admin updated the withdrawal circuit breaker hourly, daily, or instant-max caps in system_controls.",
    warnPerHour: 2,
    criticalPerHour: 5,
    action:
      "Confirm the change matches an authorized operational decision in admin_audit_logs. Investigate immediately if the change was unexpected.",
  },
  withdrawal_auto_restored: {
    type: "withdrawal_auto_restored",
    label: "Expired withdrawals auto-restored",
    severity: "low",
    description:
      "A queued or failed withdrawal exceeded the configured auto-restore window (default 24h from initial failure/queue) and was automatically refunded back to the user wallet.",
    warnPerHour: 10,
    criticalPerHour: 50,
    action:
      "Monitor Payouts Queue for upstream Kora outages or insufficient float if auto-restores spike.",
  },
  blocked_ip_hit: {
    type: "blocked_ip_hit",
    label: "Blocked attacker IP intercepted",
    severity: "medium",
    description:
      "Requests from an IP address on your Admin IP Blocklist were intercepted and dropped with HTTP 403 at the edge or API rate limiter.",
    warnPerHour: 5,
    criticalPerHour: 100,
    action:
      "Containment is actively working. If hits spike past 100/h from a single source or /24 range, consider blocking the subnet or tightening WAF rules in Vercel/Cloudflare.",
  },
  credential_stuffing_burst: {
    type: "credential_stuffing_burst",
    label: "Credential stuffing / brute-force burst",
    severity: "critical",
    description:
      "Elevated repeated failed authentication, Wallet PIN, or invalid token attempts across accounts from a concentrated IP or short window.",
    warnPerHour: 5,
    criticalPerHour: 20,
    action:
      "Block the top source IPs immediately for 7d–30d, inspect affected accounts below, and revoke active sessions / trigger temporary 24h freezes on any account showing unauthorized attempts.",
  },
  session_geo_jump: {
    type: "session_geo_jump",
    label: "Impossible travel / geo jump",
    severity: "high",
    description:
      "An authenticated account abruptly switched countries within 30 minutes of its previous request, suggesting possible session token theft or VPN hijack.",
    warnPerHour: 1,
    criticalPerHour: 5,
    action:
      "Verify whether the user is using a VPN. If unexpected, immediately revoke all sessions + Wallet PIN unlock tokens or place a 24h security freeze on the account.",
  },
};

export const SECURITY_SIGNAL_TYPES = Object.keys(SECURITY_SIGNAL_DEFINITIONS) as SecuritySignalType[];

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

export const PRESENCE_KEY_PREFIX = "presence:online:v2";
export const PRESENCE_SHARD_COUNT = 16;
/** @deprecated Use `PRESENCE_KEY_PREFIX` and `getPresenceShardKey(member)` for sharded v2 presence. */
export const PRESENCE_KEY = PRESENCE_KEY_PREFIX;
export const ONLINE_WINDOW_MS = 5 * 60 * 1000;
export const ACTIVE_WINDOW_MS = 15 * 60 * 1000;
const PRESENCE_WRITE_THROTTLE_MS = 60_000;
const PRESENCE_L1_MAX = 50_000;
const PRESENCE_KEY_TTL_SECONDS = 3600;

const ADMIN_FINGERPRINT_TTL_SECONDS = 90 * 24 * 60 * 60;
const ADMIN_FINGERPRINT_MAX_MEMBERS = 200;
const ADMIN_FINGERPRINT_L1_TTL_MS = 10 * 60 * 1000;

function fiveMinKey(type: string, idx: number) {
  return `${KEY_PREFIX}:5m:${type}:${idx}`;
}
function hourKey(type: string, idx: number) {
  return `${KEY_PREFIX}:1h:${type}:${idx}`;
}
function ipZsetKey(type: string, hourIdx: number) {
  return `${KEY_PREFIX}:ips:${type}:${hourIdx}`;
}

function hasPipeline(): boolean {
  return typeof (redisConnection as any)?.pipeline === "function";
}

function truncate(val: unknown, max: number): string | undefined {
  if (val === null || val === undefined) return undefined;
  const s = String(val).trim();
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export interface SecuritySignalContext {
  req?: NextRequest;
  ip?: string | null;
  email?: string | null;
  path?: string | null;
  detail?: string | null;
}

interface ResolvedContext {
  ip?: string;
  email?: string;
  path?: string;
  detail?: string;
}

function resolveContext(ctx: SecuritySignalContext): ResolvedContext {
  let ip = ctx.ip || undefined;
  let path = ctx.path || undefined;
  if (ctx.req) {
    try {
      if (!ip) ip = getTrustedClientIp(ctx.req);
    } catch {}
    try {
      if (!path) path = ctx.req.nextUrl?.pathname;
    } catch {}
  }
  return {
    ip: truncate(ip, 64),
    email: truncate(ctx.email ? String(ctx.email).toLowerCase() : undefined, 254),
    path: truncate(path, 200),
    detail: truncate(ctx.detail, 300),
  };
}

const recentDedup = new Map<string, number>();
function shouldPushRecent(dedupKey: string, now: number): boolean {
  const last = recentDedup.get(dedupKey);
  if (last && now - last < RECENT_EVENT_DEDUP_MS) return false;
  if (recentDedup.size >= 5_000) {
    for (const [k, ts] of recentDedup) {
      if (now - ts >= RECENT_EVENT_DEDUP_MS) {
        recentDedup.delete(k);
      }
    }
    if (recentDedup.size >= 5_000) {
      const toEvict = recentDedup.size - 4_000;
      let removed = 0;
      for (const k of recentDedup.keys()) {
        recentDedup.delete(k);
        removed++;
        if (removed >= toEvict) break;
      }
    }
  }
  recentDedup.set(dedupKey, now);
  return true;
}

interface MemSecurityStore {
  fiveMin: Map<string, number>;
  hour: Map<string, number>;
  ips: Map<string, Map<string, number>>;
  recent: Array<{
    type: SecuritySignalType;
    at: string;
    ts: number;
    ip?: string;
    email?: string;
    path?: string;
    detail?: string;
  }>;
  presence: Map<string, { lastSeen: number; syncedToRedis: boolean }>;
  adminDevices: Map<string, Set<string>>;
  adminNetworks: Map<string, Set<string>>;
  blockedIps: Map<string, { reason: string; blockedBy: string; blockedAt: string; expiresAt: number }>;
}

const MEM_STORE_SYMBOL = "__xeaSecuritySignalsMemStore";

function getMemStore(): MemSecurityStore {
  const g = globalThis as unknown as Record<string, MemSecurityStore | undefined>;
  if (!g[MEM_STORE_SYMBOL]) {
    g[MEM_STORE_SYMBOL] = {
      fiveMin: new Map(),
      hour: new Map(),
      ips: new Map(),
      recent: [],
      presence: new Map(),
      adminDevices: new Map(),
      adminNetworks: new Map(),
      blockedIps: new Map(),
    };
  }
  if (!g[MEM_STORE_SYMBOL]!.blockedIps) {
    g[MEM_STORE_SYMBOL]!.blockedIps = new Map();
  }
  return g[MEM_STORE_SYMBOL]!;
}

/** Clears process-local fallback telemetry (intended for unit test isolation). */
export function resetInMemorySecurityTelemetryForTests(): void {
  const mem = getMemStore();
  mem.fiveMin.clear();
  mem.hour.clear();
  mem.ips.clear();
  mem.recent = [];
  mem.presence.clear();
  mem.adminDevices.clear();
  mem.adminNetworks.clear();
  mem.blockedIps.clear();
  recentDedup.clear();
  presenceL1.clear();
  adminFingerprintL1.clear();
  blockedIpL1.clear();
  snapshotCache = null;
  onlineCountsCache = null;
  lastPresencePruneMs = 0;
}

function recordSignalInMemory(
  type: SecuritySignalType,
  resolved: ResolvedContext,
  now: number,
  pushRecent: boolean
): void {
  const mem = getMemStore();
  const fiveIdx = Math.floor(now / FIVE_MIN_MS);
  const hourIdx = Math.floor(now / HOUR_MS);

  const fk = fiveMinKey(type, fiveIdx);
  mem.fiveMin.set(fk, (mem.fiveMin.get(fk) || 0) + 1);
  if (mem.fiveMin.size > 2_000) {
    const minFiveIdx = fiveIdx - 14;
    for (const k of mem.fiveMin.keys()) {
      const idx = Number(k.slice(k.lastIndexOf(":") + 1));
      if (Number.isFinite(idx) && idx < minFiveIdx) mem.fiveMin.delete(k);
    }
  }

  const hk = hourKey(type, hourIdx);
  mem.hour.set(hk, (mem.hour.get(hk) || 0) + 1);
  if (mem.hour.size > 1_000) {
    const minHourIdx = hourIdx - 26;
    for (const k of mem.hour.keys()) {
      const idx = Number(k.slice(k.lastIndexOf(":") + 1));
      if (Number.isFinite(idx) && idx < minHourIdx) mem.hour.delete(k);
    }
  }

  if (resolved.ip) {
    const zkey = ipZsetKey(type, hourIdx);
    let ipMap = mem.ips.get(zkey);
    if (!ipMap) {
      ipMap = new Map();
      mem.ips.set(zkey, ipMap);
    }
    if (ipMap.size < IP_ZSET_MAX_MEMBERS || ipMap.has(resolved.ip)) {
      ipMap.set(resolved.ip, (ipMap.get(resolved.ip) || 0) + 1);
    }
    if (mem.ips.size > 200) {
      const minHourIdx = hourIdx - 2;
      for (const k of mem.ips.keys()) {
        const idx = Number(k.slice(k.lastIndexOf(":") + 1));
        if (Number.isFinite(idx) && idx < minHourIdx) mem.ips.delete(k);
      }
    }
  }

  if (pushRecent) {
    mem.recent.unshift({
      type,
      at: new Date(now).toISOString(),
      ts: now,
      ...resolved,
    });
    if (mem.recent.length > RECENT_EVENTS_MAX) {
      mem.recent.length = RECENT_EVENTS_MAX;
    }
  }
}

/**
 * Records a security signal. Never throws, never blocks the caller on failure.
 * Returns a promise that resolves once the write finished (or fell back to memory).
 */
export function recordSecuritySignal(
  type: SecuritySignalType,
  ctx: SecuritySignalContext = {}
): Promise<void> {
  try {
    if (!SECURITY_SIGNAL_DEFINITIONS[type]) return Promise.resolve();
    const resolved = resolveContext(ctx);
    const now = Date.now();

    // Structured log line so signals also show up in hosting logs / Sentry breadcrumbs.
    try {
      console.warn(
        `[security-signal] ${type} ip=${resolved.ip || "-"} email=${resolved.email || "-"} path=${resolved.path || "-"}${resolved.detail ? ` detail=${resolved.detail}` : ""}`
      );
    } catch {}

    const dedupKey = `${type}|${resolved.ip || ""}|${resolved.email || ""}|${resolved.detail || ""}`;
    const pushRecent = shouldPushRecent(dedupKey, now);
    // Invalidate short local snapshot cache so newly recorded signals show immediately on next read
    snapshotCache = null;

    if (!redisReadySafe() || !hasPipeline()) {
      kickoffRedisConnect();
      recordSignalInMemory(type, resolved, now, pushRecent);
      return Promise.resolve();
    }

    const fiveIdx = Math.floor(now / FIVE_MIN_MS);
    const hourIdx = Math.floor(now / HOUR_MS);

    const pipeline = (redisConnection as any).pipeline();
    pipeline.incr(fiveMinKey(type, fiveIdx));
    pipeline.expire(fiveMinKey(type, fiveIdx), FIVE_MIN_BUCKET_TTL_SECONDS);
    pipeline.incr(hourKey(type, hourIdx));
    pipeline.expire(hourKey(type, hourIdx), HOUR_BUCKET_TTL_SECONDS);
    if (resolved.ip) {
      const zkey = ipZsetKey(type, hourIdx);
      pipeline.zincrby(zkey, 1, resolved.ip);
      pipeline.zremrangebyrank(zkey, 0, -(IP_ZSET_MAX_MEMBERS + 1));
      pipeline.expire(zkey, IP_ZSET_TTL_SECONDS);
    }
    if (pushRecent) {
      pipeline.lpush(
        RECENT_EVENTS_KEY,
        JSON.stringify({ type, at: new Date(now).toISOString(), ...resolved })
      );
      pipeline.ltrim(RECENT_EVENTS_KEY, 0, RECENT_EVENTS_MAX - 1);
    }
    return Promise.resolve(pipeline.exec())
      .then((res) => {
        if (!Array.isArray(res) || res.length === 0) {
          recordSignalInMemory(type, resolved, now, pushRecent);
        }
      })
      .catch(() => {
        recordSignalInMemory(type, resolved, now, pushRecent);
      });
  } catch {
    return Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// Admin device / network fingerprinting (account-takeover detection)
// ---------------------------------------------------------------------------

export function networkPrefixForIp(ip: string): string {
  const clean = String(ip || "").trim();
  if (!clean) return "unknown";
  if (clean === "::1" || clean === "127.0.0.1" || clean === "::ffff:127.0.0.1") {
    return "loopback";
  }
  const v4 = clean.match(/^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (clean.includes(":")) {
    const groups = clean.toLowerCase().split(":").filter((g) => g.length > 0);
    return `${groups.slice(0, 4).join(":")}::/64`;
  }
  return clean;
}

function hashFingerprint(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex").slice(0, 24);
}

const adminFingerprintL1 = new Map<string, number>();

/**
 * Called after a successful admin verification. Flags first-seen devices (user-agent) and
 * IP networks for that admin. The very first fingerprint per admin only seeds the baseline.
 */
export async function trackAdminFingerprint(email: string, req: NextRequest): Promise<void> {
  try {
    if (!email) return;
    const cleanEmail = email.toLowerCase().trim();
    let ip = "";
    try {
      ip = getTrustedClientIp(req) || "";
    } catch {}
    const ua = String(req.headers.get("user-agent") || "unknown").slice(0, 400);
    const network = networkPrefixForIp(ip);
    const deviceHash = hashFingerprint(ua);
    const now = Date.now();

    const l1Key = `${cleanEmail}|${network}|${deviceHash}`;
    const seenAt = adminFingerprintL1.get(l1Key);
    if (seenAt && now - seenAt < ADMIN_FINGERPRINT_L1_TTL_MS) return;

    const useRedis = redisReadySafe();
    if (!useRedis) {
      kickoffRedisConnect();
    } else {
      if (adminFingerprintL1.size > 5_000) adminFingerprintL1.clear();
      adminFingerprintL1.set(l1Key, now);
    }

    const checkMem = (map: Map<string, Set<string>>, member: string): "new" | "seed" | "known" => {
      let set = map.get(cleanEmail);
      if (!set) {
        set = new Set<string>();
        map.set(cleanEmail, set);
      }
      if (set.size >= ADMIN_FINGERPRINT_MAX_MEMBERS || set.has(member)) return "known";
      const before = set.size;
      set.add(member);
      return before === 0 ? "seed" : "new";
    };

    let deviceState: "new" | "seed" | "known";
    let networkState: "new" | "seed" | "known";

    if (useRedis) {
      const deviceKey = `${KEY_PREFIX}:admin_devices:${cleanEmail}`;
      const networkKey = `${KEY_PREFIX}:admin_networks:${cleanEmail}`;

      const check = async (setKey: string, member: string): Promise<"new" | "seed" | "known"> => {
        const before = Number(await redisConnection.scard(setKey).catch(() => 0)) || 0;
        if (before >= ADMIN_FINGERPRINT_MAX_MEMBERS) return "known";
        const added = Number(await redisConnection.sadd(setKey, member).catch(() => 0)) || 0;
        await redisConnection.expire(setKey, ADMIN_FINGERPRINT_TTL_SECONDS).catch(() => {});
        if (added !== 1) return "known";
        return before === 0 ? "seed" : "new";
      };

      [deviceState, networkState] = await Promise.all([
        check(deviceKey, deviceHash),
        check(networkKey, network),
      ]);
    } else {
      const mem = getMemStore();
      deviceState = checkMem(mem.adminDevices, deviceHash);
      networkState = checkMem(mem.adminNetworks, network);
    }

    if (deviceState === "new") {
      await recordSecuritySignal("admin_new_device", {
        req,
        email: cleanEmail,
        detail: `UA: ${ua.slice(0, 160)}`,
      });
    }
    if (networkState === "new") {
      await recordSecuritySignal("admin_new_network", {
        req,
        email: cleanEmail,
        detail: `Network: ${network}`,
      });
    }
  } catch {
    // Non-fatal
  }
}

// ---------------------------------------------------------------------------
// Presence (currently online users)
// ---------------------------------------------------------------------------

const presenceL1 = new Map<string, number>();
let ephemeralPresenceHmacKey: string | null = null;

function getPresenceHmacKey(): string {
  const configured = (
    process.env.PRESENCE_HMAC_SECRET ||
    process.env.PII_ENCRYPTION_KEY ||
    process.env.EARN_TOKEN_SECRET ||
    process.env.AUTH0_SECRET ||
    ""
  ).trim();
  if (configured) return configured;
  if (!ephemeralPresenceHmacKey) {
    ephemeralPresenceHmacKey = crypto.randomBytes(32).toString("hex");
  }
  return ephemeralPresenceHmacKey;
}

/** Deterministic keyed HMAC-SHA-256 pseudonym for presence ZSETs and heap maps (zero raw emails). */
export function presenceMemberForEmail(email: string | null | undefined): string {
  const cleanEmail = String(email || "").toLowerCase().trim();
  const atIdx = cleanEmail.indexOf("@");
  if (
    atIdx <= 0 ||
    atIdx === cleanEmail.length - 1 ||
    cleanEmail.indexOf("@", atIdx + 1) !== -1 ||
    /\s/.test(cleanEmail)
  ) {
    return "";
  }
  return crypto
    .createHmac("sha256", getPresenceHmacKey())
    .update(`presence:online:v2:${cleanEmail}`)
    .digest("hex")
    .slice(0, 32);
}

/** Maps a presence member pseudonym deterministically to one of 16 hash-tagged Redis Cluster shards. */
export function getPresenceShardKey(member: string): string {
  const clean = String(member || "").trim();
  const shardIdx = /^[0-9a-f]{2,}/i.test(clean)
    ? parseInt(clean.slice(0, 2), 16) % PRESENCE_SHARD_COUNT
    : crypto.createHash("sha256").update(clean).digest()[0] % PRESENCE_SHARD_COUNT;
  return `${PRESENCE_KEY_PREFIX}:{s${shardIdx}}`;
}

/** Returns all 16 hash-tagged Redis Cluster shard keys (`presence:online:v2:{s0}`..`{s15}`). */
export function getAllPresenceShardKeys(): string[] {
  return Array.from({ length: PRESENCE_SHARD_COUNT }, (_, i) => `${PRESENCE_KEY_PREFIX}:{s${i}}`);
}

function pruneMemPresence(now: number): Map<string, { lastSeen: number; syncedToRedis: boolean }> {
  const mem = getMemStore().presence;
  if (mem.size > PRESENCE_L1_MAX) {
    for (const [k, v] of mem) {
      if (now - v.lastSeen > ACTIVE_WINDOW_MS) mem.delete(k);
    }
  }
  return mem;
}

/** Marks an authenticated user as online using a sharded HMAC pseudonym. Throttled to 1 Redis write / user / minute / process. */
export function markUserOnline(email: string | null | undefined): void {
  try {
    if (!email) return;
    const member = presenceMemberForEmail(email);
    if (!member) return;
    const shardKey = getPresenceShardKey(member);
    const now = Date.now();
    const mem = pruneMemPresence(now);
    const prevMem = mem.get(member);

    const last = presenceL1.get(member);
    if (last && now - last < PRESENCE_WRITE_THROTTLE_MS) {
      if (!prevMem || now - prevMem.lastSeen >= PRESENCE_WRITE_THROTTLE_MS) {
        mem.set(member, { lastSeen: now, syncedToRedis: Boolean(prevMem?.syncedToRedis) });
      }
      return;
    }

    if (!redisReadySafe() || typeof (redisConnection as any)?.zadd !== "function") {
      mem.set(member, { lastSeen: now, syncedToRedis: false });
      kickoffRedisConnect();
      return;
    }

    if (presenceL1.size >= PRESENCE_L1_MAX) {
      for (const [k, v] of presenceL1) {
        if (now - v >= PRESENCE_WRITE_THROTTLE_MS) presenceL1.delete(k);
      }
      if (presenceL1.size >= PRESENCE_L1_MAX) presenceL1.clear();
    }
    presenceL1.set(member, now);
    mem.set(member, { lastSeen: now, syncedToRedis: true });
    Promise.resolve(redisConnection.zadd(shardKey, now, member))
      .then(() => {
        if (typeof (redisConnection as any)?.expire === "function") {
          return redisConnection.expire(shardKey, PRESENCE_KEY_TTL_SECONDS);
        }
      })
      .catch(() => {
        if (presenceL1.get(member) === now) presenceL1.delete(member);
        const cur = mem.get(member);
        if (!cur || cur.lastSeen <= now) {
          mem.set(member, { lastSeen: now, syncedToRedis: false });
        }
      });
  } catch {
    // Non-fatal
  }
}

export interface OnlineUserCounts {
  available: boolean;
  storageMode: "redis" | "memory";
  /** Distinct authenticated users with an API request in the last 5 minutes. */
  onlineNow: number | null;
  /** Distinct authenticated users with an API request in the last 15 minutes. */
  activeLast15m: number | null;
  /** Durable DB count of users with last_active_at within the last 24h (when Supabase is configured). */
  activeLast24hDb: number | null;
  windowMinutes: number;
}

const DB_ACTIVE_24H_CACHE_TTL_MS = 60_000;
const PRESENCE_PRUNE_THROTTLE_MS = 60_000;
const ADMIN_READ_CACHE_TTL_MS = 5_000;
let dbActive24hCache: { count: number | null; expiresAt: number } | null = null;
let lastPresencePruneMs = 0;
let onlineCountsCache: { value: OnlineUserCounts; expiresAt: number } | null = null;
let snapshotCache: { value: SecuritySignalsSnapshot; expiresAt: number } | null = null;

// ---------------------------------------------------------------------------
// IP Blocklist (one-click containment from Admin Security Signals)
// ---------------------------------------------------------------------------

const BLOCKED_IPS_HASH_KEY = `${KEY_PREFIX}:blocked_ips`;
const BLOCKED_IP_KEY_PREFIX = `${KEY_PREFIX}:blocked_ip:`;
const BLOCKED_IP_L1_TTL_MS = 10_000;
const BLOCKED_IP_L1_MAX = 10_000;
const blockedIpL1 = new Map<string, { blocked: boolean; expiresAt: number }>();

export interface BlockedIpEntry {
  ip: string;
  reason: string;
  blockedBy: string;
  blockedAt: string;
  expiresAt: string;
}

export function canonicalizeIp(rawIp: string | null | undefined): string {
  let clean = String(rawIp || "").trim().toLowerCase();
  if (!clean) return "";
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice(7);
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(mapped)) clean = mapped;
  }
  return clean;
}

export function ipv4Subnet24(ip: string): string | null {
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) return null;
  const parts = ip.split(".");
  if (!parts.every((o) => Number(o) <= 255)) return null;
  return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
}

function parseIpv6Groups(ip: string): number[] | null {
  if (!ip.includes(":") || ip.includes("%")) return null;
  const dblIdx = ip.indexOf("::");
  if (dblIdx !== -1 && ip.indexOf("::", dblIdx + 1) !== -1) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (!t) return null;
      if (t.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = t.split(".");
        if (octets.length !== 4 || octets.some((o) => !/^\d{1,3}$/.test(o) || Number(o) > 255)) {
          return null;
        }
        const [a, b, c, d] = octets.map(Number);
        out.push((a << 8) | b, (c << 8) | d);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(t)) return null;
        out.push(parseInt(t, 16));
      }
    }
    return out;
  };

  if (dblIdx === -1) {
    const parsed = parseSide(ip);
    return parsed && parsed.length === 8 ? parsed : null;
  }
  const left = parseSide(ip.slice(0, dblIdx));
  const right = parseSide(ip.slice(dblIdx + 2));
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateOrReservedIpv4Octets(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isLoopbackOrInvalidIp(rawIp: string | null | undefined): boolean {
  const clean = canonicalizeIp(rawIp);
  if (!clean || clean === "-" || clean === "unknown" || clean === "localhost") return true;

  // Allow explicit public IPv4 /24 subnet blocks while rejecting private/loopback/link-local ranges
  if (clean.endsWith("/24")) {
    const base = clean.slice(0, -3);
    if (!/^(\d{1,3}\.){3}0$/.test(base)) return true;
    const octets = base.split(".").map(Number);
    if (octets.some((o) => o > 255)) return true;
    return isPrivateOrReservedIpv4Octets(octets);
  }

  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(clean)) {
    const octets = clean.split(".").map(Number);
    if (octets.some((o) => o > 255)) return true;
    return isPrivateOrReservedIpv4Octets(octets);
  }

  const v6 = parseIpv6Groups(clean);
  if (!v6) return true;

  // Unspecified :: (all zeros)
  const isAllZero = v6.every((g) => g === 0);
  if (isAllZero) return true;

  // Loopback ::1 (expanded 0:0:0:0:0:0:0:1)
  const isLoopback = v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1;
  if (isLoopback) return true;

  // IPv4-mapped IPv6 (e.g. ::ffff:7f00:1 or 0:0:0:0:0:ffff:10.0.0.1)
  const isV4Mapped = v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff;
  if (isV4Mapped) {
    const octets = [
      (v6[6] >>> 8) & 0xff,
      v6[6] & 0xff,
      (v6[7] >>> 8) & 0xff,
      v6[7] & 0xff,
    ];
    return isPrivateOrReservedIpv4Octets(octets);
  }

  // Link-local fe80::/10
  if (v6[0] >= 0xfe80 && v6[0] <= 0xfebf) return true;

  // Unique Local Address (ULA) fc00::/7 (covers fc00::/8 and fd00::/8)
  if (v6[0] >= 0xfc00 && v6[0] <= 0xfdff) return true;

  return false;
}

export async function blockIpAddress(params: {
  ip: string;
  reason: string;
  adminEmail: string;
  durationHours?: number;
}): Promise<{ success: boolean; entry?: BlockedIpEntry; persistedToRedis?: boolean; error?: string }> {
  const cleanIp = canonicalizeIp(params.ip);
  if (isLoopbackOrInvalidIp(cleanIp)) {
    return { success: false, error: "Cannot block loopback or invalid IP address." };
  }
  const hours = Math.max(1, Math.min(24 * 30, Number(params.durationHours) || 24));
  const ttlSeconds = Math.round(hours * 3600);
  const now = Date.now();
  const expiresAtMs = now + ttlSeconds * 1000;
  const record = {
    reason: truncate(params.reason || "Blocked via Admin Security Signals", 240) || "Blocked by admin",
    blockedBy: String(params.adminEmail || "admin").toLowerCase().trim(),
    blockedAt: new Date(now).toISOString(),
    expiresAt: expiresAtMs,
  };

  getMemStore().blockedIps.set(cleanIp, record);
  if (blockedIpL1.size >= BLOCKED_IP_L1_MAX) blockedIpL1.clear();
  blockedIpL1.set(cleanIp, { blocked: true, expiresAt: Math.min(expiresAtMs, now + BLOCKED_IP_L1_TTL_MS) });

  let persistedToRedis = false;
  if (redisReadySafe() && typeof (redisConnection as any)?.set === "function") {
    try {
      await redisConnection.set(`${BLOCKED_IP_KEY_PREFIX}${cleanIp}`, JSON.stringify(record), "EX", ttlSeconds);
      persistedToRedis = true;
      if (typeof (redisConnection as any)?.hset === "function") {
        await (redisConnection as any).hset(BLOCKED_IPS_HASH_KEY, cleanIp, JSON.stringify(record)).catch(() => {});
        await (redisConnection as any).expire?.(BLOCKED_IPS_HASH_KEY, 30 * 24 * 3600)?.catch?.(() => {});
      }
    } catch {
      persistedToRedis = false;
    }
  }

  return {
    success: true,
    persistedToRedis,
    entry: {
      ip: cleanIp,
      reason: record.reason,
      blockedBy: record.blockedBy,
      blockedAt: record.blockedAt,
      expiresAt: new Date(expiresAtMs).toISOString(),
    },
  };
}

export async function unblockIpAddress(ip: string): Promise<{ success: boolean; persistedToRedis?: boolean; error?: string }> {
  const cleanIp = canonicalizeIp(ip);
  if (!cleanIp) return { success: false, error: "IP address is required." };

  getMemStore().blockedIps.delete(cleanIp);
  blockedIpL1.set(cleanIp, { blocked: false, expiresAt: Date.now() + BLOCKED_IP_L1_TTL_MS });

  let persistedToRedis = false;
  if (redisReadySafe()) {
    try {
      if (typeof (redisConnection as any)?.del === "function") {
        await redisConnection.del(`${BLOCKED_IP_KEY_PREFIX}${cleanIp}`);
        persistedToRedis = true;
      }
      if (typeof (redisConnection as any)?.hdel === "function") {
        await (redisConnection as any).hdel(BLOCKED_IPS_HASH_KEY, cleanIp).catch(() => {});
      }
    } catch {
      persistedToRedis = false;
    }
  }
  return { success: true, persistedToRedis };
}

export async function isIpBlocked(ip: string | null | undefined): Promise<boolean> {
  const cleanIp = canonicalizeIp(ip);
  if (isLoopbackOrInvalidIp(cleanIp)) return false;
  const subnet24 = cleanIp.endsWith("/24") ? null : ipv4Subnet24(cleanIp);

  const now = Date.now();
  const cached = blockedIpL1.get(cleanIp);
  if (cached && cached.expiresAt > now) {
    return cached.blocked;
  }

  const mem = getMemStore().blockedIps;
  const memEntry = mem.get(cleanIp) || (subnet24 ? mem.get(subnet24) : undefined);
  if (memEntry) {
    if (memEntry.expiresAt > now) {
      blockedIpL1.set(cleanIp, { blocked: true, expiresAt: Math.min(memEntry.expiresAt, now + BLOCKED_IP_L1_TTL_MS) });
      return true;
    }
    if (mem.get(cleanIp) === memEntry) mem.delete(cleanIp);
    else if (subnet24 && mem.get(subnet24) === memEntry) mem.delete(subnet24);
  }

  if (redisReadySafe() && typeof (redisConnection as any)?.get === "function") {
    try {
      const [exactRaw, subnetRaw] = await Promise.all([
        redisConnection.get(`${BLOCKED_IP_KEY_PREFIX}${cleanIp}`),
        subnet24 ? redisConnection.get(`${BLOCKED_IP_KEY_PREFIX}${subnet24}`) : Promise.resolve(null),
      ]);
      if (exactRaw || subnetRaw) {
        blockedIpL1.set(cleanIp, { blocked: true, expiresAt: now + BLOCKED_IP_L1_TTL_MS });
        return true;
      }
      if (blockedIpL1.size >= BLOCKED_IP_L1_MAX) blockedIpL1.clear();
      blockedIpL1.set(cleanIp, { blocked: false, expiresAt: now + BLOCKED_IP_L1_TTL_MS });
      return false;
    } catch {
      return false;
    }
  }

  return false;
}

const GEO_JUMP_KEY_PREFIX = `${KEY_PREFIX}:last_geo:`;
const GEO_JUMP_WINDOW_MS = 30 * 60 * 1000;

/**
 * Lightweight impossible-travel detector (single Redis hash per active user, 2h TTL).
 * Emits `session_geo_jump` if country changes within 30 minutes of last seen request.
 */
export async function checkAndRecordSessionGeoJump(params: {
  email: string;
  country?: string | null;
  ip?: string | null;
  path?: string | null;
}): Promise<boolean> {
  const cleanEmail = String(params.email || "").toLowerCase().trim();
  const country = String(params.country || "").toUpperCase().trim().slice(0, 8);
  if (!cleanEmail || !country || country === "XX" || country === "UNKNOWN") return false;
  if (!redisReadySafe() || typeof (redisConnection as any)?.get !== "function") return false;

  const key = `${GEO_JUMP_KEY_PREFIX}${cleanEmail}`;
  const now = Date.now();
  try {
    const raw = await redisConnection.get(key);
    let jumped = false;
    if (raw) {
      const prev = JSON.parse(raw) as { c?: string; ts?: number };
      if (prev?.c && prev.c !== country && prev.ts && now - prev.ts <= GEO_JUMP_WINDOW_MS) {
        jumped = true;
        recordSecuritySignal("session_geo_jump", {
          email: cleanEmail,
          ip: params.ip,
          path: params.path,
          detail: `${prev.c} -> ${country} within ${Math.max(1, Math.round((now - prev.ts) / 60_000))}m`,
        });
      }
    }
    await redisConnection.set(key, JSON.stringify({ c: country, ts: now }), "EX", 2 * 3600).catch(() => {});
    return jumped;
  } catch {
    return false;
  }
}

export async function listBlockedIps(): Promise<BlockedIpEntry[]> {
  const now = Date.now();
  const merged = new Map<string, BlockedIpEntry>();

  for (const [ip, entry] of getMemStore().blockedIps) {
    if (entry.expiresAt <= now) {
      getMemStore().blockedIps.delete(ip);
      continue;
    }
    merged.set(ip, {
      ip,
      reason: entry.reason,
      blockedBy: entry.blockedBy,
      blockedAt: entry.blockedAt,
      expiresAt: new Date(entry.expiresAt).toISOString(),
    });
  }

  if (redisReadySafe() && typeof (redisConnection as any)?.hgetall === "function") {
    try {
      const rawHash = await (redisConnection as any).hgetall(BLOCKED_IPS_HASH_KEY);
      if (rawHash && typeof rawHash === "object") {
        const expiredIps: string[] = [];
        for (const [ip, rawVal] of Object.entries(rawHash)) {
          try {
            const parsed = JSON.parse(String(rawVal));
            const expMs = Number(parsed?.expiresAt || 0);
            if (!expMs || expMs <= now) {
              expiredIps.push(ip);
              continue;
            }
            merged.set(ip, {
              ip,
              reason: String(parsed.reason || "Blocked by admin"),
              blockedBy: String(parsed.blockedBy || "admin"),
              blockedAt: String(parsed.blockedAt || new Date(now).toISOString()),
              expiresAt: new Date(expMs).toISOString(),
            });
          } catch {
            expiredIps.push(ip);
          }
        }
        if (expiredIps.length > 0 && typeof (redisConnection as any)?.hdel === "function") {
          await (redisConnection as any).hdel(BLOCKED_IPS_HASH_KEY, ...expiredIps).catch(() => {});
        }
      }
    } catch {}
  }

  return Array.from(merged.values()).sort((a, b) => b.blockedAt.localeCompare(a.blockedAt));
}

/**
 * Resets rolling 5m/1h/IP counters for a single acknowledged security signal
 * so the dashboard returns to clear after incident mitigation.
 */
export async function acknowledgeSecuritySignal(type: SecuritySignalType): Promise<boolean> {
  if (!SECURITY_SIGNAL_DEFINITIONS[type]) return false;
  const now = Date.now();
  const fiveIdx = Math.floor(now / FIVE_MIN_MS);
  const hourIdx = Math.floor(now / HOUR_MS);
  const mem = getMemStore();

  const keysToDelete: string[] = [];
  for (let i = 0; i < 12; i++) {
    const k = fiveMinKey(type, fiveIdx - i);
    mem.fiveMin.delete(k);
    keysToDelete.push(k);
  }
  for (const zk of [ipZsetKey(type, hourIdx), ipZsetKey(type, hourIdx - 1)]) {
    mem.ips.delete(zk);
    keysToDelete.push(zk);
  }

  if (redisReadySafe() && typeof (redisConnection as any)?.del === "function") {
    // Delete keys individually to stay safe across Redis Cluster hash slots (no multi-key CROSSSLOT)
    await Promise.allSettled(
      keysToDelete.map((k) => Promise.resolve().then(() => redisConnection.del(k)))
    );
  }
  snapshotCache = null;
  return true;
}

async function getRedisHllActive24hCount(now: number): Promise<number | null> {
  if (!redisReadySafe() || typeof (redisConnection as any)?.pfcount !== "function") {
    return null;
  }
  try {
    const todayKey = `traffic:uv:${new Date(now).toISOString().slice(0, 10)}`;
    const yesterdayKey = `traffic:uv:${new Date(now - 24 * HOUR_MS).toISOString().slice(0, 10)}`;
    const d = new Date(now);
    const elapsedFraction =
      (d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds()) / 86_400;
    const [todayRaw, yesterdayRaw] = await Promise.all([
      (redisConnection as any).pfcount(todayKey),
      (redisConnection as any).pfcount(yesterdayKey),
    ]);
    const today = Math.max(0, Number(todayRaw));
    const yesterday = Math.max(0, Number(yesterdayRaw));
    if (!Number.isFinite(today) || !Number.isFinite(yesterday)) return null;
    // Cluster-safe rolling 24h approximation using two single-key HyperLogLog PFCOUNT calls
    return Math.round(today + yesterday * Math.max(0, 1 - elapsedFraction));
  } catch {
    return null;
  }
}

async function getDbActive24hCount(now: number): Promise<number | null> {
  if (dbActive24hCache && dbActive24hCache.expiresAt > now) {
    return dbActive24hCache.count;
  }
  // Prefer O(1) Redis HyperLogLog (12 KB/day, zero Postgres round trips) when Redis is ready.
  const hllCount = await getRedisHllActive24hCount(now);
  if (hllCount !== null) {
    dbActive24hCache = { count: hllCount, expiresAt: now + DB_ACTIVE_24H_CACHE_TTL_MS };
    return hllCount;
  }
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return null;
  }
  try {
    const mod = await import("../utils/dbAdmin");
    const db = mod.supabaseReadOnly || mod.default;
    if (!db || typeof db.from !== "function") return null;
    const sinceIso = new Date(now - 24 * HOUR_MS).toISOString();
    const { count, error } = await db
      .from("users")
      .select("id", { count: "exact", head: true })
      .gte("last_active_at", sinceIso);
    const val = !error && typeof count === "number" ? Math.max(0, count) : null;
    dbActive24hCache = { count: val, expiresAt: now + DB_ACTIVE_24H_CACHE_TTL_MS };
    return val;
  } catch {
    return null;
  }
}

function redisReadySafe(): boolean {
  try {
    return typeof redisMod.isRedisReady === "function" ? redisMod.isRedisReady() : false;
  } catch {
    return false;
  }
}

function kickoffRedisConnect(): void {
  try {
    if (typeof redisMod.ensureRedisConnected === "function") {
      void redisMod.ensureRedisConnected(0).catch(() => {});
    }
  } catch {}
}

async function ensureRedisConnectedSafe(timeoutMs = 3000): Promise<boolean> {
  if (redisReadySafe()) return true;
  try {
    if (typeof redisMod.ensureRedisConnected === "function") {
      return await redisMod.ensureRedisConnected(timeoutMs);
    }
  } catch {}
  return redisReadySafe();
}

function getMemOnlineCounts(now: number, activeLast24hDb: number | null): OnlineUserCounts {
  const mem = getMemStore().presence;
  let onlineNow = 0;
  let activeLast15m = 0;
  for (const [member, entry] of mem) {
    const age = now - entry.lastSeen;
    if (age > ACTIVE_WINDOW_MS) {
      mem.delete(member);
      continue;
    }
    activeLast15m++;
    if (age <= ONLINE_WINDOW_MS) onlineNow++;
  }
  return {
    available: true,
    storageMode: "memory",
    onlineNow,
    activeLast15m,
    activeLast24hDb,
    windowMinutes: ONLINE_WINDOW_MS / 60000,
  };
}

export async function getOnlineUserCounts(opts?: { fresh?: boolean }): Promise<OnlineUserCounts> {
  const now = Date.now();
  if (!opts?.fresh && onlineCountsCache && onlineCountsCache.expiresAt > now) {
    return onlineCountsCache.value;
  }
  const [, activeLast24hDb] = await Promise.all([
    ensureRedisConnectedSafe(3000),
    getDbActive24hCount(now),
  ]);
  if (!redisReadySafe()) return getMemOnlineCounts(now, activeLast24hDb);

  try {
    const shardKeys = getAllPresenceShardKeys();
    // Flush any presence heartbeats recorded while Redis was connecting/offline.
    const mem = getMemStore().presence;
    const pending: Array<[string, number]> = [];
    for (const [member, entry] of mem) {
      if (now - entry.lastSeen > ACTIVE_WINDOW_MS) {
        mem.delete(member);
        continue;
      }
      if (!entry.syncedToRedis) {
        pending.push([member, entry.lastSeen]);
      }
    }
    if (pending.length > 0 && typeof (redisConnection as any)?.zadd === "function") {
      const batch = pending.slice(0, 200);
      const touchedShards = new Set<string>();
      if (hasPipeline()) {
        const flushPipe = (redisConnection as any).pipeline();
        const shardList: string[] = [];
        for (const [member, ts] of batch) {
          const shardKey = getPresenceShardKey(member);
          flushPipe.zadd(shardKey, ts, member);
          if (!touchedShards.has(shardKey)) {
            touchedShards.add(shardKey);
            shardList.push(shardKey);
          }
        }
        if (typeof (redisConnection as any)?.expire === "function") {
          for (const shardKey of shardList) {
            flushPipe.expire(shardKey, PRESENCE_KEY_TTL_SECONDS);
          }
        }
        const flushRes = await Promise.resolve(flushPipe.exec()).catch(() => null);
        if (Array.isArray(flushRes)) {
          for (let i = 0; i < batch.length; i++) {
            const entry = flushRes[i];
            if (Array.isArray(entry) && !entry[0]) {
              const [member, ts] = batch[i];
              const cur = mem.get(member);
              if (cur && cur.lastSeen === ts) cur.syncedToRedis = true;
            }
          }
        }
      } else {
        await Promise.all(
          batch.map(async ([member, ts]) => {
            try {
              const shardKey = getPresenceShardKey(member);
              await redisConnection.zadd(shardKey, ts, member);
              touchedShards.add(shardKey);
              const cur = mem.get(member);
              if (cur && cur.lastSeen === ts) cur.syncedToRedis = true;
            } catch {}
          })
        );
        if (typeof (redisConnection as any)?.expire === "function") {
          await Promise.all(
            Array.from(touchedShards).map((shardKey) =>
              redisConnection.expire(shardKey, PRESENCE_KEY_TTL_SECONDS).catch(() => {})
            )
          );
        }
      }
    }

    // Throttle ZREMRANGEBYSCORE across all 16 shards to avoid write churn when many admin tabs poll concurrently
    if (now - lastPresencePruneMs >= PRESENCE_PRUNE_THROTTLE_MS) {
      lastPresencePruneMs = now;
      if (hasPipeline()) {
        const prunePipe = (redisConnection as any).pipeline();
        for (const key of shardKeys) {
          prunePipe.zremrangebyscore(key, "-inf", now - ACTIVE_WINDOW_MS);
        }
        await Promise.resolve(prunePipe.exec()).catch(() => null);
      } else {
        await Promise.all(
          shardKeys.map((key) =>
            redisConnection.zremrangebyscore(key, "-inf", now - ACTIVE_WINDOW_MS).catch(() => 0)
          )
        );
      }
    }

    let onlineNow = 0;
    let active15 = 0;
    if (hasPipeline()) {
      const countPipe = (redisConnection as any).pipeline();
      for (const key of shardKeys) {
        countPipe.zcount(key, now - ONLINE_WINDOW_MS, "+inf");
      }
      for (const key of shardKeys) {
        countPipe.zcount(key, now - ACTIVE_WINDOW_MS, "+inf");
      }
      const res = await countPipe.exec();
      if (!Array.isArray(res) || res.length < shardKeys.length * 2) {
        throw new Error("Presence zcount pipeline returned incomplete response");
      }
      for (let i = 0; i < shardKeys.length; i++) {
        const onlineEntry = res[i];
        const activeEntry = res[shardKeys.length + i];
        if (!Array.isArray(onlineEntry) || onlineEntry[0]) {
          throw onlineEntry?.[0] || new Error("Presence zcount pipeline returned malformed online entry");
        }
        if (!Array.isArray(activeEntry) || activeEntry[0]) {
          throw activeEntry?.[0] || new Error("Presence zcount pipeline returned malformed active entry");
        }
        const oVal = Number(onlineEntry[1]);
        const aVal = Number(activeEntry[1]);
        if (!Number.isFinite(oVal) || !Number.isFinite(aVal)) {
          throw new Error("Presence zcount pipeline returned non-finite count");
        }
        onlineNow += Math.max(0, oVal);
        active15 += Math.max(0, aVal);
      }
    } else {
      const [onlineParts, activeParts] = await Promise.all([
        Promise.all(shardKeys.map((key) => redisConnection.zcount(key, now - ONLINE_WINDOW_MS, "+inf"))),
        Promise.all(shardKeys.map((key) => redisConnection.zcount(key, now - ACTIVE_WINDOW_MS, "+inf"))),
      ]);
      for (const v of onlineParts) {
        const n = Number(v);
        if (!Number.isFinite(n)) throw new Error("Presence zcount returned non-finite online count");
        onlineNow += Math.max(0, n);
      }
      for (const v of activeParts) {
        const n = Number(v);
        if (!Number.isFinite(n)) throw new Error("Presence zcount returned non-finite active count");
        active15 += Math.max(0, n);
      }
    }
    if (active15 < onlineNow) active15 = onlineNow;

    const result: OnlineUserCounts = {
      available: true,
      storageMode: "redis",
      onlineNow,
      activeLast15m: active15,
      activeLast24hDb,
      windowMinutes: ONLINE_WINDOW_MS / 60000,
    };
    onlineCountsCache = { value: result, expiresAt: now + ADMIN_READ_CACHE_TTL_MS };
    return result;
  } catch {
    return getMemOnlineCounts(now, activeLast24hDb);
  }
}

// ---------------------------------------------------------------------------
// Admin read side
// ---------------------------------------------------------------------------

export type SignalStatus = "ok" | "warning" | "critical";

export interface SecuritySignalSummary extends SecuritySignalDefinition {
  lastHour: number;
  last24h: number;
  status: SignalStatus;
  topIps: Array<{ ip: string; count: number }>;
}

export interface SecurityRecentEvent {
  type: SecuritySignalType;
  label: string;
  severity: SecuritySeverity;
  at: string;
  ip?: string;
  email?: string;
  path?: string;
  detail?: string;
}

export interface SecuritySignalsSnapshot {
  available: boolean;
  storageMode: "redis" | "memory";
  generatedAt: string;
  overallStatus: SignalStatus;
  signals: SecuritySignalSummary[];
  recentEvents: SecurityRecentEvent[];
}

export function evaluateSignalStatus(
  def: Pick<SecuritySignalDefinition, "warnPerHour" | "criticalPerHour">,
  lastHour: number
): SignalStatus {
  if (lastHour >= def.criticalPerHour) return "critical";
  if (lastHour >= def.warnPerHour) return "warning";
  return "ok";
}

const SEVERITY_RANK: Record<SecuritySeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const STATUS_RANK: Record<SignalStatus, number> = { critical: 0, warning: 1, ok: 2 };

function parseZsetWithScores(raw: unknown): Array<{ ip: string; count: number }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ ip: string; count: number }> = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    out.push({ ip: String(raw[i]), count: Math.max(0, Number(raw[i + 1]) || 0) });
  }
  return out;
}

export async function getSecuritySignalsSnapshot(opts?: {
  fresh?: boolean;
}): Promise<SecuritySignalsSnapshot> {
  const now = Date.now();
  if (!opts?.fresh && snapshotCache && snapshotCache.expiresAt > now) {
    return snapshotCache.value;
  }
  const fiveIdx = Math.floor(now / FIVE_MIN_MS);
  const hourIdx = Math.floor(now / HOUR_MS);
  const mem = getMemStore();

  const buildCountsFromMemory = () => {
    const counts = new Map<string, { h: number; d: number; ips: Array<{ ip: string; count: number }> }>();
    for (const type of SECURITY_SIGNAL_TYPES) {
      let h = 0;
      let d = 0;
      for (let i = 0; i < 12; i++) h += mem.fiveMin.get(fiveMinKey(type, fiveIdx - i)) || 0;
      for (let i = 0; i < 24; i++) d += mem.hour.get(hourKey(type, hourIdx - i)) || 0;
      const mergedIps = new Map<string, number>();
      for (const zkey of [ipZsetKey(type, hourIdx), ipZsetKey(type, hourIdx - 1)]) {
        const ipMap = mem.ips.get(zkey);
        if (ipMap) {
          for (const [ip, c] of ipMap) mergedIps.set(ip, (mergedIps.get(ip) || 0) + c);
        }
      }
      const ips = Array.from(mergedIps.entries())
        .map(([ip, count]) => ({ ip, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 5);
      counts.set(type, { h, d: Math.max(d, h), ips });
    }
    return counts;
  };

  const formatMemRecent = (): SecurityRecentEvent[] =>
    mem.recent
      .slice(0, 50)
      .map((ev) => {
        const def = SECURITY_SIGNAL_DEFINITIONS[ev.type];
        if (!def) return null;
        return {
          type: def.type,
          label: def.label,
          severity: def.severity,
          at: ev.at,
          ip: ev.ip,
          email: ev.email,
          path: ev.path,
          detail: ev.detail,
        } as SecurityRecentEvent;
      })
      .filter((e): e is SecurityRecentEvent => Boolean(e));

  const baseSignals = (counts?: Map<string, { h: number; d: number; ips: Array<{ ip: string; count: number }> }>) =>
    SECURITY_SIGNAL_TYPES.map((type) => {
      const def = SECURITY_SIGNAL_DEFINITIONS[type];
      const c = counts?.get(type) || { h: 0, d: 0, ips: [] };
      return {
        ...def,
        lastHour: c.h,
        last24h: c.d,
        status: evaluateSignalStatus(def, c.h),
        topIps: c.ips,
      } as SecuritySignalSummary;
    }).sort(
      (a, b) =>
        STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        b.lastHour - a.lastHour
    );

  const buildMemSnapshot = (): SecuritySignalsSnapshot => {
    const signals = baseSignals(buildCountsFromMemory());
    const overallStatus: SignalStatus = signals.some((s) => s.status === "critical")
      ? "critical"
      : signals.some((s) => s.status === "warning")
        ? "warning"
        : "ok";
    return {
      available: true,
      storageMode: "memory",
      generatedAt: new Date(now).toISOString(),
      overallStatus,
      signals,
      recentEvents: formatMemRecent(),
    };
  };

  await ensureRedisConnectedSafe(3000);
  if (!redisReadySafe()) return buildMemSnapshot();

  try {
    const keys: string[] = [];
    for (const type of SECURITY_SIGNAL_TYPES) {
      for (let i = 0; i < 12; i++) keys.push(fiveMinKey(type, fiveIdx - i));
      for (let i = 0; i < 24; i++) keys.push(hourKey(type, hourIdx - i));
    }
    let values: Array<string | null> = [];
    let valuesLoaded = false;
    let recentRawList: string[] | null = null;
    if (hasPipeline()) {
      const pipe = (redisConnection as any).pipeline();
      pipe.mget(...keys);
      pipe.lrange(RECENT_EVENTS_KEY, 0, 49);
      const res = await pipe.exec().catch(() => null);
      if (Array.isArray(res)) {
        const mgetTuple = res[0];
        if (
          Array.isArray(mgetTuple) &&
          !mgetTuple[0] &&
          Array.isArray(mgetTuple[1]) &&
          mgetTuple[1].length >= keys.length
        ) {
          values = mgetTuple[1] as Array<string | null>;
          valuesLoaded = true;
        }
        const lrangeTuple = res[1];
        if (Array.isArray(lrangeTuple) && !lrangeTuple[0] && Array.isArray(lrangeTuple[1])) {
          recentRawList = lrangeTuple[1] as string[];
        }
      }
    } else {
      try {
        const mgetRes = await redisConnection.mget(...keys);
        if (Array.isArray(mgetRes) && mgetRes.length >= keys.length) {
          values = mgetRes;
          valuesLoaded = true;
        }
      } catch {}
    }

    // Redis Cluster CROSSSLOT / mget error fallback: retry with single-key GETs before
    // falling back to in-memory snapshot. Never return/cache storageMode: "redis" zeros.
    if (!valuesLoaded && typeof (redisConnection as any)?.get === "function") {
      try {
        if (hasPipeline()) {
          const getPipe = (redisConnection as any).pipeline();
          for (const key of keys) {
            getPipe.get(key);
          }
          const getRes = await getPipe.exec().catch(() => null);
          if (
            Array.isArray(getRes) &&
            getRes.length === keys.length &&
            getRes.every((entry) => Array.isArray(entry) && !entry[0])
          ) {
            values = getRes.map((entry) => (entry[1] ?? null) as string | null);
            valuesLoaded = true;
          }
        } else {
          const getVals = await Promise.all(keys.map((k) => redisConnection.get(k)));
          if (Array.isArray(getVals) && getVals.length === keys.length) {
            values = getVals;
            valuesLoaded = true;
          }
        }
      } catch {}
    }

    if (!valuesLoaded) {
      return buildMemSnapshot();
    }
    const memCounts = buildCountsFromMemory();

    const counts = new Map<string, { h: number; d: number; ips: Array<{ ip: string; count: number }> }>();
    let cursor = 0;
    for (const type of SECURITY_SIGNAL_TYPES) {
      let h = 0;
      let d = 0;
      for (let i = 0; i < 12; i++) h += Math.max(0, Number(values[cursor++]) || 0);
      for (let i = 0; i < 24; i++) d += Math.max(0, Number(values[cursor++]) || 0);
      const mc = memCounts.get(type);
      h += mc?.h || 0;
      d += mc?.d || 0;
      counts.set(type, { h, d: Math.max(d, h), ips: mc?.ips ? [...mc.ips] : [] });
    }

    // Top IPs (current + previous hour) only for signals that actually fired.
    await Promise.all(
      SECURITY_SIGNAL_TYPES.filter((t) => (counts.get(t)?.h || 0) > 0).map(async (type) => {
        try {
          const [cur, prev] = await Promise.all([
            redisConnection.zrevrange(ipZsetKey(type, hourIdx), 0, 9, "WITHSCORES"),
            redisConnection.zrevrange(ipZsetKey(type, hourIdx - 1), 0, 9, "WITHSCORES"),
          ]);
          const merged = new Map<string, number>();
          const entry = counts.get(type)!;
          for (const { ip, count } of entry.ips) {
            merged.set(ip, (merged.get(ip) || 0) + count);
          }
          for (const { ip, count } of [...parseZsetWithScores(cur), ...parseZsetWithScores(prev)]) {
            merged.set(ip, (merged.get(ip) || 0) + count);
          }
          entry.ips = Array.from(merged.entries())
            .map(([ip, count]) => ({ ip, count }))
            .sort((a, b) => b.count - a.count)
            .slice(0, 5);
        } catch {}
      })
    );

    let recentEvents: SecurityRecentEvent[] = [];
    try {
      const rawList: string[] =
        recentRawList !== null
          ? recentRawList
          : (await redisConnection.lrange(RECENT_EVENTS_KEY, 0, 49)) || [];
      recentEvents = rawList
        .map((raw) => {
          try {
            const parsed = JSON.parse(raw);
            const def = SECURITY_SIGNAL_DEFINITIONS[parsed?.type as SecuritySignalType];
            if (!def) return null;
            return {
              type: def.type,
              label: def.label,
              severity: def.severity,
              at: String(parsed.at || ""),
              ip: parsed.ip,
              email: parsed.email,
              path: parsed.path,
              detail: parsed.detail,
            } as SecurityRecentEvent;
          } catch {
            return null;
          }
        })
        .filter((e): e is SecurityRecentEvent => Boolean(e));
    } catch {}

    const memRecent = formatMemRecent();
    if (memRecent.length > 0) {
      recentEvents = [...memRecent, ...recentEvents]
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, 50);
    }

    const signals = baseSignals(counts);
    const overallStatus: SignalStatus = signals.some((s) => s.status === "critical")
      ? "critical"
      : signals.some((s) => s.status === "warning")
        ? "warning"
        : "ok";

    const snapshot: SecuritySignalsSnapshot = {
      available: true,
      storageMode: "redis",
      generatedAt: new Date(now).toISOString(),
      overallStatus,
      signals,
      recentEvents,
    };
    snapshotCache = { value: snapshot, expiresAt: now + ADMIN_READ_CACHE_TTL_MS };
    return snapshot;
  } catch {
    return buildMemSnapshot();
  }
}

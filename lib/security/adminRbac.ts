import { NextRequest } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { getTrustedClientIp } from "@/lib/edgeRateLimit";
import { isAdminEmail } from "@/lib/adminHelper";
import { recordSecuritySignal } from "./securitySignals";

export type AdminRoleTier =
  | "L1_SUPPORT"
  | "L2_PAYOUT_OFFICER"
  | "L3_FINANCE_RISK"
  | "L4_SUPER_ADMIN";

export type AdminPermission =
  | "admin:read"
  | "admin:write"
  | "users:manage"
  | "campaigns:manage"
  | "reports:manage"
  | "tickets:manage"
  | "recovery:manage"
  | "notifications:send"
  | "queues:manage"
  | "reconciliation:manage"
  | "transfers:reverse"
  | "payouts:read"
  | "payouts:inspect"
  | "payouts:restore_expired"
  | "payouts:approve_l2"
  | "payouts:approve_l3"
  | "payouts:approve_l4"
  | "payouts:process_batch"
  | "payouts:retry"
  | "caps:update"
  | "system:emergency_pause"
  | "rbac:manage";

const ROLE_LEVEL: Record<AdminRoleTier, number> = {
  L1_SUPPORT: 1,
  L2_PAYOUT_OFFICER: 2,
  L3_FINANCE_RISK: 3,
  L4_SUPER_ADMIN: 4,
};

const ROLE_PERMISSIONS: Record<AdminRoleTier, ReadonlySet<AdminPermission>> = {
  L1_SUPPORT: new Set<AdminPermission>(["admin:read", "payouts:read", "payouts:inspect"]),
  L2_PAYOUT_OFFICER: new Set<AdminPermission>([
    "admin:read",
    "payouts:read",
    "payouts:inspect",
    "payouts:restore_expired",
    "payouts:approve_l2",
    "payouts:retry",
  ]),
  L3_FINANCE_RISK: new Set<AdminPermission>([
    "admin:read",
    "admin:write",
    "campaigns:manage",
    "reports:manage",
    "tickets:manage",
    "reconciliation:manage",
    "transfers:reverse",
    "payouts:read",
    "payouts:inspect",
    "payouts:restore_expired",
    "payouts:approve_l2",
    "payouts:approve_l3",
    "payouts:process_batch",
    "payouts:retry",
    "caps:update",
  ]),
  L4_SUPER_ADMIN: new Set<AdminPermission>([
    "admin:read",
    "admin:write",
    "users:manage",
    "campaigns:manage",
    "reports:manage",
    "tickets:manage",
    "recovery:manage",
    "notifications:send",
    "queues:manage",
    "reconciliation:manage",
    "transfers:reverse",
    "payouts:read",
    "payouts:inspect",
    "payouts:restore_expired",
    "payouts:approve_l2",
    "payouts:approve_l3",
    "payouts:approve_l4",
    "payouts:process_batch",
    "payouts:retry",
    "caps:update",
    "system:emergency_pause",
    "rbac:manage",
  ]),
};

export interface ResolvedAdminAccess {
  email: string;
  role: AdminRoleTier;
  isActive: boolean;
  allowedIps: string[];
  maxSingleApprovalNgn: number;
  source: "db" | "owner_bootstrap" | "denied";
}

function getOwnerBootstrapEmails(): Set<string> {
  const out = new Set<string>();
  const raw = [
    process.env.ADMIN_EMAIL,
    process.env.SUPER_ADMIN_EMAIL,
    ...(process.env.NODE_ENV === "test" ? [process.env.ADMIN_EMAILS] : []),
  ]
    .filter(Boolean)
    .join(",");
  for (const part of raw.split(",")) {
    const clean = part.toLowerCase().trim();
    if (clean) out.add(clean);
  }
  return out;
}

export function roleAtLeast(role: AdminRoleTier, minimum: AdminRoleTier): boolean {
  return (ROLE_LEVEL[role] || 0) >= (ROLE_LEVEL[minimum] || 99);
}

export function hasAdminPermission(role: AdminRoleTier, permission: AdminPermission): boolean {
  return ROLE_PERMISSIONS[role]?.has(permission) ?? false;
}

/**
 * Checks whether an email belongs to a protected administrator — either via
 * owner bootstrap env (`ADMIN_EMAIL` / `SUPER_ADMIN_EMAIL` / `isAdminEmail`) OR
 * an active row in `public.admin_roles` (`is_active = TRUE`). Fails closed (`true`)
 * on unexpected DB errors so a transient outage never allows banning, freezing,
 * deleting, or revoking an active admin.
 */
export async function isProtectedAdminAccount(email?: string | null): Promise<boolean> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) return false;
  if (getOwnerBootstrapEmails().has(cleanEmail) || isAdminEmail(cleanEmail)) return true;

  try {
    const { data, error } = await supabaseAdmin
      .from("admin_roles")
      .select("is_active")
      .eq("email", cleanEmail)
      .maybeSingle();

    if (error) {
      const code = String((error as { code?: string }).code || "");
      const msg = String((error as { message?: string }).message || "").toLowerCase();
      const isMissingAdminRolesTable =
        code === "42P01" ||
        (code === "PGRST205" && msg.includes("admin_roles")) ||
        (msg.includes("relation") && msg.includes("admin_roles") && msg.includes("does not exist"));
      if (isMissingAdminRolesTable) {
        return false;
      }
      console.error("[adminRbac] Failed to check admin_roles protection (failing closed):", error.message);
      return true;
    }

    return Boolean((data as { is_active?: boolean } | null)?.is_active);
  } catch (err: any) {
    console.error("[adminRbac] Exception checking admin_roles protection (failing closed):", err?.message || err);
    return true;
  }
}

/**
 * Resolves an admin's RBAC tier from `public.admin_roles` (60s Redis cache).
 * - If the email has an explicit row in `admin_roles`, strictly honors `role` & `is_active`.
 * - If `admin_roles` table is not yet migrated or has no row for the email, ONLY emails
 *   in `ADMIN_EMAIL` / `SUPER_ADMIN_EMAIL` bootstrap as `L4_SUPER_ADMIN` so the owner is
 *   never locked out while unknown emails stay denied.
 */
export async function resolveAdminRole(adminEmail: string): Promise<ResolvedAdminAccess> {
  const cleanEmail = String(adminEmail || "").toLowerCase().trim();
  const denied: ResolvedAdminAccess = {
    email: cleanEmail,
    role: "L1_SUPPORT",
    isActive: false,
    allowedIps: [],
    maxSingleApprovalNgn: 0,
    source: "denied",
  };
  if (!cleanEmail) return denied;

  const cacheKey = `admin:rbac:${cleanEmail}`;
  if (isRedisReady() && typeof (redisConnection as any).get === "function") {
    try {
      const cached = await redisConnection.get(cacheKey);
      if (cached) {
        return JSON.parse(cached) as ResolvedAdminAccess;
      }
    } catch {}
  }

  let dbRowFound = false;
  let dbErrored = false;
  let tableMissing = false;
  let resolved: ResolvedAdminAccess = denied;

  try {
    const { data, error } = await supabaseAdmin
      .from("admin_roles")
      .select("email, role, is_active, allowed_ips, max_single_approval_ngn")
      .eq("email", cleanEmail)
      .maybeSingle();

    if (error) {
      const code = String(error.code || "");
      const msg = String(error.message || "").toLowerCase();
      const isMissingAdminRolesTable =
        code === "42P01" ||
        (code === "PGRST205" && msg.includes("admin_roles")) ||
        (msg.includes("relation") && msg.includes("admin_roles") && msg.includes("does not exist"));
      if (isMissingAdminRolesTable) {
        tableMissing = true;
      } else {
        dbErrored = true;
        console.error("[adminRbac] Failed to read admin_roles (failing closed):", error.message);
      }
    } else if (data) {
      dbRowFound = true;
      const roleVal = String((data as any).role || "L1_SUPPORT") as AdminRoleTier;
      resolved = {
        email: cleanEmail,
        role: roleVal in ROLE_LEVEL ? roleVal : "L1_SUPPORT",
        isActive: Boolean((data as any).is_active),
        allowedIps: Array.isArray((data as any).allowed_ips)
          ? (data as any).allowed_ips.map((ip: unknown) => String(ip || "").trim()).filter(Boolean)
          : [],
        maxSingleApprovalNgn: Number((data as any).max_single_approval_ngn || 50_000),
        source: "db",
      };
    }
  } catch (err: any) {
    dbErrored = true;
    console.error("[adminRbac] Exception reading admin_roles (failing closed):", err?.message || err);
  }

  // NEVER escalate to L4_SUPER_ADMIN on DB transient errors (fail closed!).
  // Allow explicit owner bootstrap ONLY when query succeeded with no row,
  // or when `public.admin_roles` is missing (42P01) with a loud security warning
  // so the owner is never permanently locked out during pre-migration rollout.
  if (!dbRowFound && !dbErrored) {
    const owners = getOwnerBootstrapEmails();
    if (owners.has(cleanEmail)) {
      if (tableMissing) {
        console.error(
          `[adminRbac] SECURITY WARNING: public.admin_roles table is missing (42P01); allowing explicit owner bootstrap for ${cleanEmail}. Run the admin_roles migration immediately.`
        );
      }
      resolved = {
        email: cleanEmail,
        role: "L4_SUPER_ADMIN",
        isActive: true,
        allowedIps: [],
        maxSingleApprovalNgn: 100_000_000,
        source: "owner_bootstrap",
      };
    } else if (tableMissing) {
      console.error(
        `[adminRbac] SECURITY WARNING: public.admin_roles table is missing (42P01); denying non-owner ${cleanEmail}. Run the admin_roles migration immediately.`
      );
    }
  }

  // Do not cache transient DB error denials or missing-table fallbacks in Redis for 60s
  if (!dbErrored && !tableMissing && isRedisReady() && typeof (redisConnection as any).set === "function") {
    try {
      await redisConnection.set(cacheKey, JSON.stringify(resolved), "EX", 60);
    } catch {}
  }

  return resolved;
}

/**
 * Shared RBAC + IP allowlist + permission guard for all `/api/admin/*` routes.
 * Authenticates the caller via the hardened identity verifier (decoupled from `ADMIN_EMAIL`),
 * then resolves RBAC via `resolveAdminRole()` so active `public.admin_roles` accounts work properly.
 * Callers receive either `{ admin, access }` or an immediate `403` `NextResponse`.
 */
export async function requireAdminAccess(
  req: NextRequest,
  permission: AdminPermission
): Promise<
  | { admin: { email: string }; access: ResolvedAdminAccess; response: null }
  | { admin: null; access: null; response: Response }
> {
  const { NextResponse } = await import("next/server");
  const authHelper = await import("@/lib/authHelper");
  const noStore = { "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0" };

  // Prefer decoupled verifyAdminIdentity (CSRF + strict email_verified + revocation + block checks
  // without ADMIN_EMAIL lock-in). Fall back to verifyAdminUser only if a test mocks authHelper without it.
  let verifyIdentityFn: typeof authHelper.verifyAdminIdentity | undefined;
  try {
    verifyIdentityFn = authHelper.verifyAdminIdentity;
  } catch {}
  const admin =
    typeof verifyIdentityFn === "function"
      ? await verifyIdentityFn(req)
      : await authHelper.verifyAdminUser(req);
  if (!admin) {
    return {
      admin: null,
      access: null,
      response: NextResponse.json(
        { error: "Forbidden: Admin access required" },
        { status: 403, headers: noStore }
      ),
    };
  }

  const access = await resolveAdminRole(admin.email);
  if (!access.isActive) {
    void recordSecuritySignal("admin_access_denied", {
      req,
      email: admin.email,
      detail: `Inactive or denied admin role on permission=${permission}`,
    }).catch(() => {});
    return {
      admin: null,
      access: null,
      response: NextResponse.json(
        { error: "Forbidden: Admin role is inactive or denied." },
        { status: 403, headers: noStore }
      ),
    };
  }

  if (!isAdminIpAllowed(access, req)) {
    void recordSecuritySignal("admin_access_denied", {
      req,
      email: admin.email,
      detail: `Admin IP not in allowlist on permission=${permission}`,
    }).catch(() => {});
    return {
      admin: null,
      access: null,
      response: NextResponse.json(
        { error: "Forbidden: Request IP is not in this admin role's allowlist." },
        { status: 403, headers: noStore }
      ),
    };
  }

  if (!hasAdminPermission(access.role, permission)) {
    void recordSecuritySignal("admin_access_denied", {
      req,
      email: admin.email,
      detail: `Insufficient RBAC role=${access.role} for permission=${permission}`,
    }).catch(() => {});
    return {
      admin: null,
      access: null,
      response: NextResponse.json(
        { error: `Forbidden: Insufficient RBAC permission (${permission}).` },
        { status: 403, headers: noStore }
      ),
    };
  }

  void import("./securitySignals")
    .then((mod) => {
      if (typeof mod.trackAdminFingerprint === "function") {
        return mod.trackAdminFingerprint(admin.email, req);
      }
    })
    .catch(() => {});

  return { admin, access, response: null };
}

export async function invalidateAdminRbacCache(
  email: string | null | undefined
): Promise<void> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) return;
  if (isRedisReady() && typeof (redisConnection as any).del === "function") {
    try {
      await Promise.allSettled([
        redisConnection.del(`admin:rbac:${cleanEmail}`),
        redisConnection.del("admin:tickets:assignable_admins:v1"),
      ]);
    } catch {}
  }
}

function canonicalizeIpForAllowlist(rawIp: string | null | undefined): string {
  let clean = String(rawIp || "").trim().toLowerCase();
  if (!clean) return "";
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice(7);
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(mapped)) {
      clean = mapped;
    }
  }
  return clean;
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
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
        const v4 = parseIpv4ToUint32(t);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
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

function matchIpv6Prefix(client: number[], base: number[], prefix: number): boolean {
  let remaining = prefix;
  for (let i = 0; i < 8 && remaining > 0; i++) {
    const bits = Math.min(16, remaining);
    const mask = (0xffff << (16 - bits)) & 0xffff;
    if ((client[i] & mask) !== (base[i] & mask)) return false;
    remaining -= bits;
  }
  return true;
}

function extractIpv4Uint32(ip: string): number | null {
  const v4 = parseIpv4ToUint32(ip);
  if (v4 !== null) return v4;
  const v6 = parseIpv6Groups(ip);
  if (v6 && v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff) {
    return (((v6[6] & 0xffff) << 16) | (v6[7] & 0xffff)) >>> 0;
  }
  return null;
}

function matchIpOrCidr(clientIp: string, allowEntry: string): boolean {
  const client = canonicalizeIpForAllowlist(clientIp);
  const entry = canonicalizeIpForAllowlist(allowEntry);
  if (!client || !entry) return false;

  if (!entry.includes("/")) {
    if (client === entry) return true;
    const cV4 = extractIpv4Uint32(client);
    const eV4 = extractIpv4Uint32(entry);
    if (cV4 !== null && eV4 !== null) return cV4 === eV4;
    const cV6 = parseIpv6Groups(client);
    const eV6 = parseIpv6Groups(entry);
    if (cV6 !== null && eV6 !== null) return matchIpv6Prefix(cV6, eV6, 128);
    return false;
  }

  const slashParts = entry.split("/");
  if (slashParts.length !== 2) return false;
  const [baseRaw, prefixRaw] = slashParts;
  if (!/^\d{1,3}$/.test(prefixRaw)) return false;
  const prefix = Number(prefixRaw);
  const base = canonicalizeIpForAllowlist(baseRaw);

  const baseV4 = extractIpv4Uint32(base);
  if (baseV4 !== null) {
    if (prefix < 0 || prefix > 32) return false;
    const clientV4 = extractIpv4Uint32(client);
    if (clientV4 === null) return false;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (clientV4 & mask) >>> 0 === (baseV4 & mask) >>> 0;
  }

  const baseV6 = parseIpv6Groups(base);
  if (baseV6 !== null) {
    if (prefix < 0 || prefix > 128) return false;
    const clientV6 = parseIpv6Groups(client);
    if (clientV6 === null) return false;
    return matchIpv6Prefix(clientV6, baseV6, prefix);
  }

  return false;
}

export function isAdminIpAllowed(access: ResolvedAdminAccess, req: NextRequest): boolean {
  if (!access.allowedIps || access.allowedIps.length === 0) return true;
  const ip = getTrustedClientIp(req);
  if (!ip) return false;
  return access.allowedIps.some((allowed) => matchIpOrCidr(ip, allowed));
}

const ATOMIC_BURST_INCR_LUA = `
local c = redis.call('INCR', KEYS[1])
if c == 1 or redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return c
`;

/**
 * Live compromised-admin watchout:
 * Detects sudden IP changes between consecutive admin mutations and rapid burst
 * actions, emitting a high-priority security signal for L4 review without
 * silently discarding the audit event.
 */
export async function monitorCompromisedAdminAction(params: {
  adminEmail: string;
  action: string;
  req: NextRequest;
  amountNgn?: number;
}): Promise<{ suspicious: boolean; reasons: string[] }> {
  const cleanEmail = String(params.adminEmail || "").toLowerCase().trim();
  const ip = getTrustedClientIp(params.req) || "unknown";
  const reasons: string[] = [];

  if (!cleanEmail || !isRedisReady()) {
    return { suspicious: false, reasons };
  }

  try {
    const lastIpKey = `admin:watch:last_ip:${cleanEmail}`;
    const prevIp =
      typeof (redisConnection as any).get === "function"
        ? await redisConnection.get(lastIpKey).catch(() => null)
        : null;

    if (prevIp && prevIp !== ip) {
      reasons.push(`admin_ip_changed(${prevIp}->${ip})`);
    }
    if (typeof (redisConnection as any).set === "function") {
      await redisConnection.set(lastIpKey, ip, "EX", 86400).catch(() => {});
    }

    const burstKey = `admin:watch:burst:${cleanEmail}`;
    let burstCount = 0;
    if (typeof (redisConnection as any).eval === "function") {
      burstCount = Number(
        await (redisConnection as any).eval(ATOMIC_BURST_INCR_LUA, 1, burstKey, "120").catch(() => 0)
      );
    } else if (typeof (redisConnection as any).multi === "function") {
      const m = (redisConnection as any).multi();
      m.incr(burstKey);
      m.expire(burstKey, 120);
      const res = await m.exec().catch(() => null);
      burstCount = Number(Array.isArray(res) && Array.isArray(res[0]) ? res[0][1] : 0);
    } else if (typeof (redisConnection as any).pipeline === "function") {
      const p = (redisConnection as any).pipeline();
      p.incr(burstKey);
      p.expire(burstKey, 120);
      const res = await p.exec().catch(() => null);
      burstCount = Number(Array.isArray(res) && Array.isArray(res[0]) ? res[0][1] : 0);
    } else if (typeof (redisConnection as any).incr === "function") {
      burstCount = Number(await redisConnection.incr(burstKey).catch(() => 0));
      if (burstCount === 1 && typeof (redisConnection as any).expire === "function") {
        await redisConnection.expire(burstKey, 120).catch(() => {});
      }
    }
    if (Number.isFinite(burstCount) && burstCount >= 10) {
      reasons.push(`admin_burst_mutations(${burstCount}/2m)`);
    }

    if (Number(params.amountNgn || 0) >= 500_000) {
      reasons.push(`high_value_admin_action(₦${Number(params.amountNgn)})`);
    }
  } catch {}

  if (reasons.length > 0) {
    void recordSecuritySignal("admin_velocity_limit", {
      email: cleanEmail,
      req: params.req,
      detail: `WATCHOUT action=${params.action} reasons=${reasons.join(",")}`,
    });
  }

  return { suspicious: reasons.length > 0, reasons };
}

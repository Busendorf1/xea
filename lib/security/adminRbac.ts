import { NextRequest } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { getTrustedClientIp } from "@/lib/edgeRateLimit";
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
      const msg = String(error.message || "").toLowerCase();
      if (error.code === "42P01" || msg.includes("does not exist")) {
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

  // NEVER escalate to L4_SUPER_ADMIN on DB read errors (fail closed!).
  // Bootstrap owners ONLY when query succeeded with no row, or table missing outside strict production.
  const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;
  if (!dbRowFound && !dbErrored && (!tableMissing || !isStrictProd)) {
    const owners = getOwnerBootstrapEmails();
    if (owners.has(cleanEmail)) {
      resolved = {
        email: cleanEmail,
        role: "L4_SUPER_ADMIN",
        isActive: true,
        allowedIps: [],
        maxSingleApprovalNgn: 100_000_000,
        source: "owner_bootstrap",
      };
    }
  }

  // Do not cache transient DB error denials in Redis for 60s
  if (!dbErrored && isRedisReady() && typeof (redisConnection as any).set === "function") {
    try {
      await redisConnection.set(cacheKey, JSON.stringify(resolved), "EX", 60);
    } catch {}
  }

  return resolved;
}

/**
 * Shared RBAC + IP allowlist + permission guard for all `/api/admin/*` routes.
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
  const { verifyAdminUser } = await import("@/lib/authHelper");
  const noStore = { "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0" };

  const admin = await verifyAdminUser(req);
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
    return {
      admin: null,
      access: null,
      response: NextResponse.json(
        { error: `Forbidden: Insufficient RBAC permission (${permission}).` },
        { status: 403, headers: noStore }
      ),
    };
  }

  return { admin, access, response: null };
}

export function isAdminIpAllowed(access: ResolvedAdminAccess, req: NextRequest): boolean {
  if (!access.allowedIps || access.allowedIps.length === 0) return true;
  const ip = getTrustedClientIp(req);
  if (!ip) return false;
  return access.allowedIps.includes(ip);
}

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
    if (typeof (redisConnection as any).incr === "function") {
      const burstCount = Number(await redisConnection.incr(burstKey).catch(() => 0));
      if (burstCount === 1 && typeof (redisConnection as any).expire === "function") {
        await redisConnection.expire(burstKey, 120).catch(() => {});
      }
      if (burstCount >= 10) {
        reasons.push(`admin_burst_mutations(${burstCount}/2m)`);
      }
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

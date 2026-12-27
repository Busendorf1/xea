import supabaseAdmin from "./utils/dbAdmin";
import {
  PERM_BAN_TOMBSTONE_REASONS,
  markTombstoneRejoined,
} from "./security/deactivatedTombstone";

export const SESSION_ABSOLUTE_MAX_MS = 24 * 60 * 60 * 1000; // 24-hour hard session lifetime

async function upstashDel(keys: string[], sremDeactivatedEmail?: string): Promise<void> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token || (keys.length === 0 && !sremDeactivatedEmail)) return;
  const base = url.replace(/\/+$/, "");

  try {
    if (keys.length > 0) {
      await fetch(`${base}/del/${keys.map((k) => encodeURIComponent(k)).join("/")}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
    }
    if (sremDeactivatedEmail) {
      await fetch(`${base}/srem/deactivated%3Ausers/${encodeURIComponent(sremDeactivatedEmail)}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
    }
  } catch {
    // Best-effort cache eviction only
  }
}

async function checkEmailPermanentBanStateEdge(
  email: string
): Promise<"banned" | "not_banned" | "unavailable"> {
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail) return "unavailable";

  try {
    const [{ data: deact, error: deactErr }, { data: userRow, error: userErr }] = await Promise.all([
      supabaseAdmin
        .from("deactivated_users")
        .select("email, reason")
        .eq("email", cleanEmail)
        .maybeSingle(),
      supabaseAdmin
        .from("users")
        .select("ad_account_status")
        .eq("email", cleanEmail)
        .maybeSingle(),
    ]);

    if (deactErr || userErr) {
      return "unavailable";
    }

    const reason = String((deact as { reason?: string } | null)?.reason || "")
      .toLowerCase()
      .trim();
    const acctStatus = String((userRow as { ad_account_status?: string } | null)?.ad_account_status || "")
      .toLowerCase()
      .trim();
    if (
      PERM_BAN_TOMBSTONE_REASONS.has(reason) ||
      acctStatus === "perm_banned" ||
      acctStatus === "banned"
    ) {
      return "banned";
    }
    return "not_banned";
  } catch {
    return "unavailable";
  }
}

export async function isEmailPermanentlyBannedEdge(email: string): Promise<boolean> {
  const state = await checkEmailPermanentBanStateEdge(email);
  // Fail closed on DB errors so transient outages never allow permanent-ban bypasses
  return state !== "not_banned";
}

export async function isSessionRevokedEdge(
  email: string,
  loginAtMs?: number
): Promise<boolean> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) return true;

  // Hard 24-hour session expiration check
  if (typeof loginAtMs === "number" && Number.isFinite(loginAtMs) && loginAtMs > 0) {
    if (Date.now() - loginAtMs >= SESSION_ABSOLUTE_MAX_MS) {
      return true;
    }
  }

  let checkedRedis = false;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) {
    try {
      const res = await fetch(
        `${url.replace(/\/+$/, "")}/get/${encodeURIComponent(`revoked_before:${cleanEmail}`)}`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(1500),
        }
      );
      if (res.ok) {
        checkedRedis = true;
        const json = (await res.json()) as { result?: string | null };
        const revokedBeforeMs = json?.result ? Number(json.result) : 0;
        if (Number.isFinite(revokedBeforeMs) && revokedBeforeMs > 0) {
          if (!loginAtMs || !Number.isFinite(loginAtMs) || loginAtMs < revokedBeforeMs) {
            return true;
          }
          return false;
        }
      }
    } catch {
      // Fall through to Postgres sessions_revoked_at
    }
  }

  try {
    const { data, error } = await supabaseAdmin
      .from("users")
      .select("sessions_revoked_at")
      .eq("email", cleanEmail)
      .maybeSingle();

    if (!error) {
      const rawIso = (data as { sessions_revoked_at?: string | null } | null)?.sessions_revoked_at;
      const dbRevokedMs = rawIso ? Date.parse(String(rawIso)) : 0;
      if (Number.isFinite(dbRevokedMs) && dbRevokedMs > 0) {
        if (!loginAtMs || !Number.isFinite(loginAtMs) || loginAtMs < dbRevokedMs) {
          return true;
        }
      }
      return false;
    }

    const msg = String(error.message || "").toLowerCase();
    if (error.code === "42703" || msg.includes("sessions_revoked_at")) {
      return false;
    }
  } catch {
    // Both checks failed below
  }

  // If Redis was checked cleanly and found no cutoff, allow; otherwise fail closed in production
  if (checkedRedis) return false;
  return process.env.NODE_ENV === "production" && !process.env.VITEST;
}

/**
 * Edge-safe counterpart to clearSelfDeactivationForRejoin.
 * Never imports ioredis / Node built-ins so Next.js Edge Middleware compiles cleanly.
 * Preserves `deactivated_users` rows by setting `rejoined_at` (never deleting AML linkage).
 */
export async function clearSelfDeactivationForRejoinEdge(
  email: string
): Promise<{ allowed: boolean; permanentlyBanned: boolean; unavailable?: boolean }> {
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail) return { allowed: false, permanentlyBanned: false };

  const banState = await checkEmailPermanentBanStateEdge(cleanEmail);
  if (banState === "banned") {
    return { allowed: false, permanentlyBanned: true };
  }
  if (banState === "unavailable") {
    // Fail closed without deleting or falsely permanently banning during transient DB outage
    return { allowed: false, permanentlyBanned: false, unavailable: true };
  }

  try {
    const markRes = await markTombstoneRejoined(supabaseAdmin, cleanEmail);
    if (markRes.permanentlyBanned) {
      return { allowed: false, permanentlyBanned: true };
    }
    if (!markRes.ok) {
      return { allowed: false, permanentlyBanned: false, unavailable: true };
    }

    const { data: leftoverUser } = await supabaseAdmin
      .from("users")
      .select("id, ad_account_status")
      .eq("email", cleanEmail)
      .maybeSingle();

    if (leftoverUser && leftoverUser.ad_account_status === "deactivated") {
      const { error: delErr } = await supabaseAdmin
        .from("users")
        .delete()
        .eq("id", leftoverUser.id);

      if (delErr) {
        const ts = Date.now();
        await supabaseAdmin
          .from("users")
          .update({
            ad_account_status: "active",
            has_updated_profile: false,
            country: "PLACEHOLDER",
            state: "PLACEHOLDER",
            location: "PLACEHOLDER",
            phone: `PLACEHOLDER_PHONE_${ts}`,
            passphrase: `PLACEHOLDER_PASS_${ts}`,
            balance: 0,
            monetized: "false",
            monetization_clicks: 0,
            is_agent: false,
            referred_by: null,
          })
          .eq("id", leftoverUser.id);
      }
    }
  } catch {
    return { allowed: false, permanentlyBanned: false, unavailable: true };
  }

  await upstashDel([
    `deactivated:${cleanEmail}`,
    `user:profile:${cleanEmail}`,
    `profile:${cleanEmail}`,
    `auth:status:${cleanEmail}`,
  ], cleanEmail);

  return { allowed: true, permanentlyBanned: false };
}

import supabaseAdmin from "./utils/dbAdmin";

const PERMANENT_BAN_REASONS = new Set(["admin_perm_banned", "perm_banned"]);
export const SESSION_ABSOLUTE_MAX_MS = 24 * 60 * 60 * 1000; // 24-hour hard session lifetime

async function upstashDel(keys: string[]): Promise<void> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token || keys.length === 0) return;

  try {
    await fetch(`${url.replace(/\/+$/, "")}/del/${keys.map((k) => encodeURIComponent(k)).join("/")}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    // Best-effort cache eviction only
  }
}

export async function isEmailPermanentlyBannedEdge(email: string): Promise<boolean> {
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail) return false;

  try {
    const [{ data: deact }, { data: userRow }] = await Promise.all([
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

    const reason = String((deact as { reason?: string } | null)?.reason || "")
      .toLowerCase()
      .trim();
    if (PERMANENT_BAN_REASONS.has(reason) || userRow?.ad_account_status === "perm_banned") {
      return true;
    }
  } catch {
    // Fail open only for permanent-ban precheck; downstream route guards re-verify
  }

  return false;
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
 */
export async function clearSelfDeactivationForRejoinEdge(
  email: string
): Promise<{ allowed: boolean; permanentlyBanned: boolean }> {
  const cleanEmail = email.toLowerCase().trim();
  if (!cleanEmail) return { allowed: false, permanentlyBanned: false };

  if (await isEmailPermanentlyBannedEdge(cleanEmail)) {
    return { allowed: false, permanentlyBanned: true };
  }

  try {
    await supabaseAdmin.from("deactivated_users").delete().eq("email", cleanEmail);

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
    // Non-blocking cleanup
  }

  await upstashDel([`deactivated:${cleanEmail}`, `user_profile:${cleanEmail}`, `auth:status:${cleanEmail}`]);

  return { allowed: true, permanentlyBanned: false };
}

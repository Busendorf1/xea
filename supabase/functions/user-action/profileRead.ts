import { getVerifiedUserEmail, invalidateEdgeAuthCacheForUser } from "../_shared/auth.ts";
import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { errorResponse, isAdminEmail, jsonResponse, RESERVED_USERNAMES } from "../_shared/cors.ts";
import { decryptProfilePIIEdge } from "../_shared/crypto.ts";
import { maskPhoneNumberUnifiedEdge } from "../_shared/phoneFormat.ts";
import { invalidateUserAdCreditEdge } from "../_shared/adCreditCache.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";

const PROFILE_COOLDOWN_MS = 15 * 24 * 60 * 60 * 1000;
const PERMANENT_BAN_REASONS = new Set(["admin_perm_banned", "perm_banned", "banned"]);

function isMissingProfileColError(err: unknown, col: string): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = String(e.code || "").toUpperCase();
  const msg = String(e.message || "");
  return (
    code === "42703" ||
    code === "PGRST204" ||
    (msg.toLowerCase().includes(col.toLowerCase()) &&
      /does not exist|could not find|schema cache/i.test(msg))
  );
}

export interface DeactivationState {
  isDeactivated: boolean;
  isPermBanned: boolean;
  deactivatedAtMs: number | null;
  rejoinedCount: number;
  lookupError?: boolean;
}

function evaluateDeactRow(
  // deno-lint-ignore no-explicit-any
  d: Record<string, any> | null | undefined,
): DeactivationState {
  if (!d) {
    return { isDeactivated: false, isPermBanned: false, deactivatedAtMs: null, rejoinedCount: 0 };
  }
  const reason = typeof d.reason === "string" ? d.reason.trim().toLowerCase() : "";
  const isPermBanned = PERMANENT_BAN_REASONS.has(reason);
  const rejoined = d.rejoined_at !== null && d.rejoined_at !== undefined && d.rejoined_at !== "";
  const rejoinedCount = Math.max(0, Number(d.rejoined_count || 0));
  if (rejoined && !isPermBanned) {
    return { isDeactivated: false, isPermBanned: false, deactivatedAtMs: null, rejoinedCount };
  }
  const parsedAt = d.deactivated_at ? new Date(String(d.deactivated_at)).getTime() : NaN;
  return {
    isDeactivated: true,
    isPermBanned,
    deactivatedAtMs: Number.isFinite(parsedAt) ? parsedAt : null,
    rejoinedCount,
  };
}

export async function getDeactivationState(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  email: string,
): Promise<DeactivationState> {
  let cols = "email, reason, deactivated_at, rejoined_at, rejoined_count";
  for (let i = 0; i < 3; i++) {
    const { data, error } = await supabase
      .from("deactivated_users")
      .select(cols)
      .eq("email", email)
      .maybeSingle();

    if (!error) {
      return evaluateDeactRow(data);
    }
    if (cols.includes("rejoined_count") && isMissingProfileColError(error, "rejoined_count")) {
      cols = "email, reason, deactivated_at, rejoined_at";
      continue;
    }
    if (cols.includes("rejoined_at") && isMissingProfileColError(error, "rejoined_at")) {
      cols = "email, reason, deactivated_at";
      continue;
    }
    return {
      isDeactivated: true,
      isPermBanned: false,
      deactivatedAtMs: null,
      rejoinedCount: 0,
      lookupError: true,
    };
  }
  return {
    isDeactivated: true,
    isPermBanned: false,
    deactivatedAtMs: null,
    rejoinedCount: 0,
    lookupError: true,
  };
}

export async function isDeactivatedEmail(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  email: string,
): Promise<boolean> {
  const state = await getDeactivationState(supabase, email);
  return state.isDeactivated;
}

function getBearerIssuedAtMs(req?: Request): number | null {
  if (!req) return null;
  const authHeader =
    req.headers.get("x-user-authorization") ||
    req.headers.get("authorization") ||
    req.headers.get("Authorization") ||
    "";
  if (!authHeader.toLowerCase().startsWith("bearer ")) return null;
  const token = authHeader.slice(7).trim();
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded));
    return typeof payload?.iat === "number" && Number.isFinite(payload.iat)
      ? payload.iat * 1000
      : null;
  } catch {
    return null;
  }
}

function sanitizeProfileClientIp(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!clean) return "unknown";
  if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(clean)) {
    if (clean === "0.0.0.0") return "unknown";
    return clean.split(".").every((o) => Number(o) <= 255) ? clean : "unknown";
  }
  if (!clean.includes(":") || clean.length > 45 || !/^[0-9a-f:.]+$/.test(clean)) {
    return "unknown";
  }
  try {
    const parsed = new URL(`http://[${clean}]/`).hostname;
    if (!parsed.startsWith("[") || !parsed.endsWith("]")) return "unknown";
    const ipv6 = parsed.slice(1, -1);
    if (ipv6 === "::") return "unknown";
    const mapped = ipv6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mapped) {
      const hi = parseInt(mapped[1], 16);
      const lo = parseInt(mapped[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return v4 === "0.0.0.0" ? "unknown" : v4;
    }
    return ipv6;
  } catch {
    return "unknown";
  }
}

function getProfileClientIp(req: Request): string {
  const cfIp = (req.headers.get("cf-connecting-ip") || "").trim();
  if (cfIp) return sanitizeProfileClientIp(cfIp);
  const realIp = (req.headers.get("x-real-ip") || "").trim();
  if (realIp) return sanitizeProfileClientIp(realIp);
  const xff = (req.headers.get("x-forwarded-for") || "").trim();
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return sanitizeProfileClientIp(parts[parts.length - 1]);
  }
  return "unknown";
}

export async function handleCheckUsername(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  req: Request,
  body: Record<string, unknown>,
): Promise<Response> {
  const clientIp = getProfileClientIp(req);
  const ipRl = await checkEdgeRateLimit(`check_username:ip:${clientIp}`, 30, 60);
  if (!ipRl.allowed) {
    return errorResponse("Too many username checks. Please wait a moment.", 429, {
      retryAfter: ipRl.retryAfter,
    });
  }

  const rawUsername = String(body?.username || "")
    .trim()
    .toLowerCase()
    .replace(/^@/, "");
  if (!rawUsername || rawUsername.length < 3 || rawUsername.length > 30) {
    return jsonResponse({
      available: false,
      message: "Username must be between 3 and 30 characters",
    });
  }
  if (!/^[a-z0-9_-]{3,30}$/.test(rawUsername)) {
    return jsonResponse({
      available: false,
      message: "Username may only contain letters, numbers, underscores, or hyphens",
    });
  }
  if (RESERVED_USERNAMES.has(rawUsername)) {
    return jsonResponse({
      available: false,
      message: "This username is reserved and cannot be used",
    });
  }

  const verifiedCaller = await getVerifiedUserEmail(req);
  const callerEmail = (
    verifiedCaller && verifiedCaller !== "service_role" ? verifiedCaller : ""
  )
    .toLowerCase()
    .trim();

  const { data: existing } = await supabase
    .from("users")
    .select("email")
    .in("username", [rawUsername, `@${rawUsername}`])
    .limit(1)
    .maybeSingle();

  if (existing && String(existing.email || "").toLowerCase().trim() !== callerEmail) {
    return jsonResponse({ available: false, message: "Username is already taken" });
  }

  return jsonResponse({ available: true, message: "Username available" });
}

function generateEdgeReferralCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let acc = BigInt(0);
  for (const b of bytes) {
    acc = (acc << BigInt(8)) | BigInt(b);
  }
  return `PA${acc.toString(36).toUpperCase().padStart(10, "0").slice(0, 10)}`;
}

export interface PreloadedUserContext {
  hasDeact?: boolean;
  // deno-lint-ignore no-explicit-any
  deactRow?: Record<string, any> | null;
  hasUser?: boolean;
  // deno-lint-ignore no-explicit-any
  userRow?: Record<string, any> | null;
}

export async function fetchProfileData(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  req?: Request,
  preloaded?: PreloadedUserContext,
): Promise<
  | {
      ok: true;
      data: Record<string, unknown>;
      // deno-lint-ignore no-explicit-any
      rawUserRow: Record<string, any>;
    }
  | { ok: false; response: Response }
> {
  const [deactState, fetchedUserRes] = await Promise.all([
    preloaded?.hasDeact
      ? Promise.resolve(evaluateDeactRow(preloaded.deactRow))
      : getDeactivationState(supabase, cleanEmail),
    preloaded?.hasUser
      ? Promise.resolve({ data: preloaded.userRow ?? null, error: null })
      : supabase
          .from("users")
          .select("*")
          .eq("email", cleanEmail)
          .maybeSingle(),
  ]);

  if (deactState.lookupError || fetchedUserRes?.error) {
    return {
      ok: false,
      response: errorResponse(
        "Unable to verify account status right now. Please try again shortly.",
        503,
      ),
    };
  }

  let userRow = fetchedUserRes.data ?? null;
  const userStatus = String(userRow?.ad_account_status || "").toLowerCase().trim();
  const banReason = userRow?.ad_ban_reason ? String(userRow.ad_ban_reason).trim() : null;

  if (
    deactState.isPermBanned ||
    userStatus === "perm_banned" ||
    userStatus === "banned"
  ) {
    return {
      ok: false,
      response: errorResponse(
        "This account has been permanently banned and cannot be accessed.",
        403,
        {
          code: "ACCOUNT_PERM_BANNED",
          blocked: true,
          blockType: "permanent",
          blockedUntil: null,
          reason: banReason,
        },
      ),
    };
  }

  if (
    userStatus === "temp_blocked" ||
    userStatus === "temp_banned" ||
    userStatus === "suspended"
  ) {
    const rawUntil = userRow?.suspended_until || userRow?.ad_ban_until || null;
    const untilMs = rawUntil ? new Date(rawUntil).getTime() : NaN;
    if (Number.isFinite(untilMs) && untilMs <= Date.now()) {
      if (userRow?.id) {
        await supabase
          .from("users")
          .update({ ad_account_status: "active", suspended_until: null, ad_ban_reason: null })
          .eq("id", userRow.id);
        userRow = { ...userRow, ad_account_status: "active", suspended_until: null, ad_ban_reason: null };
        invalidateEdgeAuthCacheForUser(cleanEmail);
        await upstashPipeline([["DEL", `auth:status:${cleanEmail}`]], 1500).catch(() => null);
      }
    } else {
      const untilLabel =
        rawUntil && Number.isFinite(untilMs)
          ? ` until ${new Date(untilMs).toLocaleDateString("en-US", {
              year: "numeric",
              month: "short",
              day: "numeric",
            })}`
          : "";
      const reasonSuffix = banReason ? ` Reason: ${banReason}` : "";
      return {
        ok: false,
        response: errorResponse(
          `Your account has been temporarily blocked${untilLabel} and cannot access Paayh right now.${reasonSuffix}`,
          403,
          {
            code: "ACCOUNT_BLOCKED",
            blocked: true,
            blockType: "temporary",
            blockedUntil: rawUntil,
            reason: banReason,
          },
        ),
      };
    }
  }

  if (deactState.isDeactivated) {
    const iatMs = getBearerIssuedAtMs(req);
    const isFreshLoginAfterDeactivation =
      iatMs !== null &&
      deactState.deactivatedAtMs !== null &&
      iatMs > deactState.deactivatedAtMs + 1000;

    if (!isFreshLoginAfterDeactivation) {
      return {
        ok: false,
        response: errorResponse(
          "This account has been deactivated and cannot be accessed.",
          403,
          { code: "ACCOUNT_DEACTIVATED" },
        ),
      };
    }

    // Preserve the `deactivated_users` row for AML `email <-> pseudonym` linkage:
    // mark `rejoined_at` (never DELETE the row, and never modify permanent-ban rows).
    const nextRejoinedCount = Math.max(0, Number(deactState.rejoinedCount || 0)) + 1;
    const rejoinPayload: Record<string, unknown> = {
      rejoined_at: new Date().toISOString(),
      rejoined_count: nextRejoinedCount,
    };
    let rejoinUpdErr: unknown = null;
    let rejoinUpdatedRows: unknown = undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      let q = supabase
        .from("deactivated_users")
        .update(rejoinPayload)
        .eq("email", cleanEmail);
      // Include reason.is.null so legacy rows with NULL reason still update while permanent bans stay excluded.
      if (typeof q?.or === "function") {
        q = q.or("reason.is.null,reason.not.in.(admin_perm_banned,perm_banned,banned)");
      } else if (typeof q?.not === "function") {
        q = q.not("reason", "in", '("admin_perm_banned","perm_banned","banned")');
      }
      const res = typeof q?.select === "function" ? await q.select("email") : await q;
      const error = res?.error ?? null;
      if (!error) {
        rejoinUpdErr = null;
        rejoinUpdatedRows = res?.data;
        break;
      }
      if ("rejoined_count" in rejoinPayload && isMissingProfileColError(error, "rejoined_count")) {
        delete rejoinPayload.rejoined_count;
        continue;
      }
      rejoinUpdErr = error;
      break;
    }

    if (rejoinUpdErr) {
      if (String((rejoinUpdErr as { message?: unknown }).message || "").includes("PERM_BAN_TOMBSTONE_PROTECTED")) {
        return {
          ok: false,
          response: errorResponse(
            "This account has been permanently banned and cannot be accessed.",
            403,
            {
              code: "ACCOUNT_PERM_BANNED",
              blocked: true,
              blockType: "permanent",
              blockedUntil: null,
              reason: banReason,
            },
          ),
        };
      }
      if (isMissingProfileColError(rejoinUpdErr, "rejoined_at")) {
        console.warn("deactivated_users.rejoined_at column not yet migrated; refusing to delete AML tombstone on rejoin.");
      }
      return {
        ok: false,
        response: errorResponse(
          "Unable to complete account reactivation right now. Please try again shortly.",
          503,
        ),
      };
    }

    // Detect concurrent permanent-ban race when PostgREST returns 0 updated rows.
    if (Array.isArray(rejoinUpdatedRows) && rejoinUpdatedRows.length === 0) {
      const recheck = await getDeactivationState(supabase, cleanEmail);
      if (recheck.lookupError) {
        return {
          ok: false,
          response: errorResponse(
            "Unable to verify account status right now. Please try again shortly.",
            503,
          ),
        };
      }
      if (recheck.isPermBanned) {
        return {
          ok: false,
          response: errorResponse(
            "This account has been permanently banned and cannot be accessed.",
            403,
            {
              code: "ACCOUNT_PERM_BANNED",
              blocked: true,
              blockType: "permanent",
              blockedUntil: null,
              reason: banReason,
            },
          ),
        };
      }
      if (recheck.isDeactivated) {
        return {
          ok: false,
          response: errorResponse(
            "Unable to complete account reactivation right now. Please try again shortly.",
            503,
          ),
        };
      }
    }

    if (userStatus === "deactivated") {
      const { error: delLeftoverErr } = await supabase
        .from("users")
        .delete()
        .eq("email", cleanEmail)
        .eq("ad_account_status", userRow.ad_account_status);
      if (delLeftoverErr) {
        const ts = Date.now();
        await supabase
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
          .eq("email", cleanEmail)
          .eq("ad_account_status", userRow.ad_account_status);
      }
      userRow = null;
    }

    invalidateEdgeAuthCacheForUser(cleanEmail);
    await upstashPipeline(
      [
        ["DEL", `deactivated:${cleanEmail}`],
        ["SREM", "deactivated:users", cleanEmail],
        ["DEL", `auth:status:${cleanEmail}`],
        ["DEL", `user:profile:${cleanEmail}`],
        ["DEL", `profile:${cleanEmail}`],
      ],
      2000,
    ).catch(() => null);
  } else if (userStatus === "deactivated") {
    return {
      ok: false,
      response: errorResponse(
        "This account has been deactivated and cannot be accessed.",
        403,
        { code: "ACCOUNT_DEACTIVATED" },
      ),
    };
  }

  if (!userRow) {
    const referralCode = generateEdgeReferralCode();
    const dummyPhone = `PLACEHOLDER_PHONE_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const dummyPassphrase = `PLACEHOLDER_PASS_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const defaultUsername = `user_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    let newlyProvisioned = false;

    const { error: rpcErr } = await supabase.rpc("auto_provision_user", {
      p_email: cleanEmail,
      p_first_name: "Member",
      p_last_name: "",
      p_profile_image: "",
      p_business_name: "",
      p_phone: dummyPhone,
      p_passphrase: dummyPassphrase,
    });

    if (!rpcErr) {
      newlyProvisioned = true;
    } else {
      const { error: insertErr } = await supabase.from("users").insert([
        {
          email: cleanEmail,
          username: defaultUsername,
          phone: dummyPhone,
          passphrase: dummyPassphrase,
          dob: "1970-01-01",
          country: "PLACEHOLDER",
          state: "PLACEHOLDER",
          location: "PLACEHOLDER",
          balance: 0,
          monetized: "false",
          monetization_clicks: 0,
          atw_tier: "ATW1",
          attention_worth_score: 0.1,
          referral_code: referralCode,
          has_updated_profile: false,
          created_at: new Date().toISOString(),
        },
      ]);
      if (!insertErr) {
        newlyProvisioned = true;
      }
    }

    if (newlyProvisioned) {
      await upstashPipeline([["DEL", "public:member_count:v1"]], 1500).catch(() => null);
      // Auto-grant free sign-up ad credit (with referral-nudge notification) if enabled in Admin
      try {
        const grantRpcRes = await supabase.rpc("grant_new_signup_ad_credit_if_enabled", {
          p_user_email: cleanEmail,
          p_referral_code: null,
        });
        if (grantRpcRes?.data?.granted === true) {
          await Promise.allSettled([
            invalidateUserAdCreditEdge(cleanEmail),
            upstashPipeline(
              [
                ["DEL", `notifications:user:${cleanEmail}`],
                ["DEL", `notifications:priv:${cleanEmail}`],
                ["DEL", `notifications:${cleanEmail}`],
                ["INCR", `notifications:ver:${cleanEmail}`],
              ],
              1500,
            ),
          ]);
        }
      } catch {
        // Non-blocking: never fail account creation if credit migration isn't applied yet
      }
    }

    const { data: created } = await supabase
      .from("users")
      .select("*")
      .eq("email", cleanEmail)
      .maybeSingle();
    userRow = created;
  }

  if (!userRow) {
    return {
      ok: false,
      response: errorResponse("Unable to load your profile right now. Please try again.", 404),
    };
  }

  const decrypted = await decryptProfilePIIEdge(userRow);
  const adminUser = isAdminEmail(cleanEmail);
  let editMsRemaining = 0;
  let editDaysRemaining = 0;
  let editLockedUntil: string | null = null;

  if (!adminUser && userRow.has_updated_profile && userRow.lastUpdated) {
    const lastMs = new Date(userRow.lastUpdated).getTime();
    if (Number.isFinite(lastMs) && lastMs > 0) {
      const targetMs = lastMs + PROFILE_COOLDOWN_MS;
      const diff = targetMs - Date.now();
      if (diff > 0) {
        editMsRemaining = diff;
        editDaysRemaining = Math.ceil(diff / (24 * 60 * 60 * 1000));
        editLockedUntil = new Date(targetMs).toISOString();
      }
    }
  }

  const atw = computeAtwTierDetails({
    email: cleanEmail,
    clicks: userRow.monetization_clicks,
    attentionWorthScore: userRow.attention_worth_score,
    currentTier: userRow.atw_tier,
    isAffiliate: userRow.is_affiliate,
    isCareer: userRow.is_career,
  });

  return {
    ok: true,
    rawUserRow: userRow,
    data: {
      ...decrypted,
      phone: maskPhoneNumberUnifiedEdge(decrypted.phone),
      phone_masked: maskPhoneNumberUnifiedEdge(decrypted.phone),
      is_admin: adminUser,
      cooldown_until: userRow.suspended_until || null,
      security_hold_until: userRow.security_hold_until || null,
      balance: Number(userRow.balance || 0),
      atw_tier: atw.tier,
      atw_level: atw.tierLevel,
      holding_cap: atw.isUnlimited ? null : atw.holdingCap,
      attention_worth_score: atw.score,
      can_edit_profile: editMsRemaining <= 0,
      edit_days_remaining: editDaysRemaining,
      edit_ms_remaining: editMsRemaining,
      edit_locked_until: editLockedUntil,
    },
  };
}

export async function handleGetProfile(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  req?: Request,
): Promise<Response> {
  const res = await fetchProfileData(supabase, cleanEmail, req);
  return res.ok ? jsonResponse(res.data) : res.response;
}

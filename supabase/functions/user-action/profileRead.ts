import { getVerifiedUserEmail } from "../_shared/auth.ts";
import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { errorResponse, isAdminEmail, jsonResponse, RESERVED_USERNAMES } from "../_shared/cors.ts";
import { decryptProfilePIIEdge } from "../_shared/crypto.ts";
import { maskPhoneNumberUnifiedEdge } from "../_shared/phoneFormat.ts";
import { checkEdgeRateLimit } from "../_shared/rateLimit.ts";

const PROFILE_COOLDOWN_MS = 15 * 24 * 60 * 60 * 1000;
const PERMANENT_BAN_REASONS = new Set(["admin_perm_banned", "perm_banned"]);

export interface DeactivationState {
  isDeactivated: boolean;
  isPermBanned: boolean;
  deactivatedAtMs: number | null;
}

export async function getDeactivationState(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  email: string,
): Promise<DeactivationState> {
  const { data } = await supabase
    .from("deactivated_users")
    .select("email, reason, deactivated_at")
    .eq("email", email)
    .maybeSingle();

  if (!data) {
    return { isDeactivated: false, isPermBanned: false, deactivatedAtMs: null };
  }

  const reason = typeof data.reason === "string" ? data.reason.trim().toLowerCase() : "";
  const isPermBanned = PERMANENT_BAN_REASONS.has(reason);
  const parsedAt = data.deactivated_at ? new Date(data.deactivated_at).getTime() : NaN;
  return {
    isDeactivated: true,
    isPermBanned,
    deactivatedAtMs: Number.isFinite(parsedAt) ? parsedAt : null,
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

function getProfileClientIp(req: Request): string {
  const cfIp = (req.headers.get("cf-connecting-ip") || "").trim();
  if (cfIp) return cfIp;
  const realIp = (req.headers.get("x-real-ip") || "").trim();
  if (realIp) return realIp;
  const xff = (req.headers.get("x-forwarded-for") || "").trim();
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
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
      ? Promise.resolve((() => {
          const d = preloaded.deactRow;
          if (!d) return { isDeactivated: false, isPermBanned: false, deactivatedAtMs: null };
          const reason = typeof d.reason === "string" ? d.reason.trim().toLowerCase() : "";
          const parsedAt = d.deactivated_at ? new Date(String(d.deactivated_at)).getTime() : NaN;
          return {
            isDeactivated: true,
            isPermBanned: PERMANENT_BAN_REASONS.has(reason),
            deactivatedAtMs: Number.isFinite(parsedAt) ? parsedAt : null,
          };
        })())
      : getDeactivationState(supabase, cleanEmail),
    preloaded?.hasUser
      ? Promise.resolve({ data: preloaded.userRow ?? null })
      : supabase
          .from("users")
          .select("*")
          .eq("email", cleanEmail)
          .maybeSingle(),
  ]);

  let userRow = fetchedUserRes.data ?? null;

  if (deactState.isPermBanned || userRow?.ad_account_status === "perm_banned") {
    return {
      ok: false,
      response: errorResponse(
        "This account has been permanently banned and cannot be accessed.",
        403,
        { code: "ACCOUNT_PERM_BANNED" },
      ),
    };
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

    await supabase
      .from("deactivated_users")
      .delete()
      .eq("email", cleanEmail)
      .not("reason", "in", '("admin_perm_banned","perm_banned")');

    if (userRow?.ad_account_status === "deactivated") {
      await supabase
        .from("users")
        .delete()
        .eq("email", cleanEmail)
        .eq("ad_account_status", "deactivated");
      userRow = null;
    }
  } else if (userRow?.ad_account_status === "deactivated") {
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

    const { error: rpcErr } = await supabase.rpc("auto_provision_user", {
      p_email: cleanEmail,
      p_first_name: "Member",
      p_last_name: "",
      p_profile_image: "",
      p_business_name: "",
      p_phone: dummyPhone,
      p_passphrase: dummyPassphrase,
    });

    if (rpcErr) {
      await supabase.from("users").insert([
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

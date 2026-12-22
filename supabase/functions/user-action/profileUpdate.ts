import {
  computeEmailHash,
  computePhoneHash,
  errorResponse,
  isAdminEmail,
  jsonResponse,
  RESERVED_USERNAMES,
  sanitizeCsvArray,
} from "../_shared/cors.ts";
import {
  decryptProfilePIIEdge,
  decryptSensitiveFieldEdge,
  encryptSensitiveFieldEdge,
} from "../_shared/crypto.ts";
import { getUserCurrencyEdge } from "../_shared/adPricing.ts";
import { buildUserLocationHashesEdge } from "../_shared/locationHash.ts";
import { isMaskedPhoneNumberEdge, validatePhoneNumberInputEdge } from "../_shared/phoneFormat.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import { sanitizePostgrestValue, validateSafeMediaUrl } from "../_shared/urlValidation.ts";
import { getDeactivationState, isDeactivatedEmail } from "./profileRead.ts";

const l1CurrencyTierCooldown = new Map<string, number>();

const PROFILE_COOLDOWN_MS = 15 * 24 * 60 * 60 * 1000;
const CURRENCY_TIER_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

async function computePhoneHashCandidatesEdge(rawPhone: string): Promise<string[]> {
  const trimmed = rawPhone.trim();
  const digits = trimmed.replace(/\D/g, "");
  const variants = new Set<string>([trimmed]);
  if (digits) {
    variants.add(digits);
    variants.add(`+${digits}`);
    if (digits.startsWith("234") && digits.length === 13) {
      variants.add(`0${digits.slice(3)}`);
      variants.add(digits.slice(3));
    } else if (digits.startsWith("0") && digits.length === 11) {
      variants.add(`234${digits.slice(1)}`);
      variants.add(`+234${digits.slice(1)}`);
      variants.add(digits.slice(1));
    } else if (digits.length === 10) {
      variants.add(`0${digits}`);
      variants.add(`234${digits}`);
      variants.add(`+234${digits}`);
    }
  }
  const hashes = await Promise.all(Array.from(variants).map((v) => computePhoneHash(v)));
  return Array.from(new Set(hashes.filter(Boolean)));
}

async function hasUnpaidDraftsEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<boolean> {
  try {
    const [{ data: adDrafts, error: adErr }, { data: hlDrafts, error: hlErr }] = await Promise.all([
      supabase
        .from("adds")
        .select("id, status, payment_status")
        .eq("user_email", cleanEmail)
        .is("completed_at", null)
        .limit(10),
      supabase
        .from("news")
        .select("id, status, payment_status")
        .eq("user_email", cleanEmail)
        .limit(10),
    ]);
    if (adErr || hlErr) return true;
    const isUnpaidActive = (row: { status?: string; payment_status?: string }) => {
      const st = String(row?.status || "").toLowerCase();
      const ps = String(row?.payment_status || "").toLowerCase();
      if (st === "rejected" || st === "cancelled") return false;
      return ps !== "paid" && ps !== "active_edit";
    };
    return Boolean(
      (Array.isArray(adDrafts) && adDrafts.some(isUnpaidActive)) ||
        (Array.isArray(hlDrafts) && hlDrafts.some(isUnpaidActive)),
    );
  } catch {
    return true;
  }
}

// Mirrors Math.floor(ALL_TARGETING_OPTIONS[dim].length * 0.8) from lib/categoryTargetingMap.ts
const VIEWER_TARGETING_CAPS: Record<string, number> = {
  industry: 26,
  interest: 28,
  lifestyle: 24,
  behavior: 25,
  personality: 24,
};

async function checkCurrencyTierCooldownEdge(emailLower: string): Promise<boolean> {
  const l1Exp = l1CurrencyTierCooldown.get(emailLower);
  if (l1Exp && l1Exp > Date.now()) return true;
  if (l1Exp) l1CurrencyTierCooldown.delete(emailLower);

  const res = await upstashPipeline([
    ["GET", `currency_tier_cooldown:${emailLower}`],
    ["GET", `cooldown:country_tier:${emailLower}`],
  ]).catch(() => null);
  if (Array.isArray(res) && (Boolean(res[0]?.result) || Boolean(res[1]?.result))) {
    l1CurrencyTierCooldown.set(emailLower, Date.now() + 60_000);
    return true;
  }
  return false;
}

async function setCurrencyTierCooldownEdge(emailLower: string): Promise<void> {
  const ttlSec = Math.floor(CURRENCY_TIER_COOLDOWN_MS / 1000);
  if (l1CurrencyTierCooldown.size > 5000) {
    const oldest = l1CurrencyTierCooldown.keys().next().value;
    if (oldest) l1CurrencyTierCooldown.delete(oldest);
  }
  l1CurrencyTierCooldown.set(emailLower, Date.now() + CURRENCY_TIER_COOLDOWN_MS);
  await upstashPipeline([
    ["SET", `currency_tier_cooldown:${emailLower}`, "1", "EX", ttlSec],
    ["SET", `cooldown:country_tier:${emailLower}`, "1", "EX", ttlSec],
  ]).catch(() => null);
}

async function syncSecurityHoldToRedis(emailLower: string, holdUntilIso: string) {
  await upstashPipeline([
    ["SET", `security:hold:${emailLower}`, holdUntilIso, "EX", 86400],
  ]).catch(() => null);
}

function normalizeStringSetEqual(a: unknown, b: unknown): boolean {
  const norm = (val: unknown) =>
    Array.from(new Set(sanitizeCsvArray(val).map((s) => s.toLowerCase()))).sort().join("|");
  return norm(a) === norm(b);
}

function parseExactUtcDobAge(rawDob: unknown): { valid: boolean; age: number; birthYear: number } {
  const str = String(rawDob ?? "").trim();
  const ymd = /^(\d{4})-(\d{2})-(\d{2})/.exec(str);
  const parsed = ymd
    ? new Date(Date.UTC(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3])))
    : new Date(str);
  if (Number.isNaN(parsed.getTime())) {
    return { valid: false, age: -1, birthYear: 0 };
  }
  if (
    ymd &&
    (parsed.getUTCFullYear() !== Number(ymd[1]) ||
      parsed.getUTCMonth() !== Number(ymd[2]) - 1 ||
      parsed.getUTCDate() !== Number(ymd[3]))
  ) {
    return { valid: false, age: -1, birthYear: 0 };
  }
  const now = new Date();
  let age = now.getUTCFullYear() - parsed.getUTCFullYear();
  const monthDiff = now.getUTCMonth() - parsed.getUTCMonth();
  if (monthDiff < 0 || (monthDiff === 0 && now.getUTCDate() < parsed.getUTCDate())) {
    age -= 1;
  }
  return { valid: true, age, birthYear: parsed.getUTCFullYear() };
}

export async function handleUpdateProfile(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const deactState = await getDeactivationState(supabase, cleanEmail);
  if (deactState.isPermBanned) {
    return errorResponse("Permanently banned accounts cannot be updated.", 403, {
      code: "ACCOUNT_PERM_BANNED",
    });
  }
  if (deactState.isDeactivated) {
    return errorResponse("Deactivated accounts cannot be updated.", 403);
  }

  const { data: existingUser } = await supabase
    .from("users")
    .select("*")
    .eq("email", cleanEmail)
    .maybeSingle();

  if (existingUser?.ad_account_status === "perm_banned") {
    return errorResponse("Permanently banned accounts cannot be updated.", 403, {
      code: "ACCOUNT_PERM_BANNED",
    });
  }

  if (!existingUser || existingUser.ad_account_status === "deactivated") {
    return errorResponse("Active user profile not found.", 404);
  }

  const adminUser = isAdminEmail(cleanEmail);
  const incomingEmployment = body.employment !== undefined ? body.employment : (body.employmentStatus ?? body.employment_status);
  const incomingBusinessName = body.business_name !== undefined ? body.business_name : body.businessName;
  const incomingIntlTravel = body.intl_travel !== undefined ? body.intl_travel : body.intlTravel;
  const incomingLocalTravel = body.local_travel !== undefined ? body.local_travel : body.localTravel;

  const strChanged = (incoming: unknown, existing: unknown): boolean => {
    if (incoming === undefined) return false;
    return String(incoming ?? "").trim().toLowerCase() !== String(existing ?? "").trim().toLowerCase();
  };
  const dobChanged = (() => {
    if (body.dob === undefined || String(body.dob ?? "").trim() === "") return false;
    const parsedIncoming = parseExactUtcDobAge(body.dob);
    const parsedExisting = existingUser.dob ? parseExactUtcDobAge(existingUser.dob) : null;
    if (!parsedIncoming.valid) return true;
    if (!parsedExisting?.valid) return true;
    return parsedIncoming.birthYear !== parsedExisting.birthYear;
  })();
  const demographicChanged = Boolean(
    dobChanged ||
      strChanged(body.country, existingUser.country) ||
      strChanged(body.state, existingUser.state) ||
      strChanged(body.location, existingUser.location) ||
      strChanged(body.gender, existingUser.gender) ||
      strChanged(incomingEmployment, existingUser.employment) ||
      (body.industry !== undefined && !normalizeStringSetEqual(body.industry, existingUser.industry)) ||
      (body.interest !== undefined && !normalizeStringSetEqual(body.interest, existingUser.interest)) ||
      (body.lifestyle !== undefined && !normalizeStringSetEqual(body.lifestyle, existingUser.lifestyle)) ||
      (body.behavior !== undefined && !normalizeStringSetEqual(body.behavior, existingUser.behavior)) ||
      (body.personality !== undefined && !normalizeStringSetEqual(body.personality, existingUser.personality)) ||
      (incomingIntlTravel !== undefined && Boolean(incomingIntlTravel) !== Boolean(existingUser.intl_travel)) ||
      (incomingLocalTravel !== undefined && Boolean(incomingLocalTravel) !== Boolean(existingUser.local_travel)),
  );
  if (
    !adminUser &&
    existingUser.has_updated_profile &&
    existingUser.lastUpdated &&
    demographicChanged
  ) {
    const lastMs = new Date(existingUser.lastUpdated).getTime();
    if (Number.isFinite(lastMs) && Date.now() - lastMs < PROFILE_COOLDOWN_MS) {
      return errorResponse("You can only update your demographic profile once every 15 days.", 429);
    }
  }

  // Enforce 30-day NGN<->USD pricing-tier cooldown & unpaid-draft lock on profile country edits
  let profileCurrencyTierChanged = false;
  if (!adminUser && body.country !== undefined && existingUser.country) {
    const curCountryRaw = String(existingUser.country).trim();
    const nextCountryRaw = String(body.country).trim();
    const isInitialCountry = !curCountryRaw || curCountryRaw.toUpperCase() === "PLACEHOLDER";
    if (
      !isInitialCountry &&
      nextCountryRaw &&
      getUserCurrencyEdge(curCountryRaw) !== getUserCurrencyEdge(nextCountryRaw)
    ) {
      profileCurrencyTierChanged = true;
      if (await hasUnpaidDraftsEdge(supabase, cleanEmail)) {
        return errorResponse(
          "You cannot change your pricing country while you have unpaid campaign or highlight drafts.",
          400,
        );
      }
      if (await checkCurrencyTierCooldownEdge(cleanEmail)) {
        return errorResponse(
          "Pricing region changes between NGN and USD tiers are limited to once every 30 days.",
          429,
        );
      }
      if (existingUser.lastUpdated) {
        const lastMs = new Date(existingUser.lastUpdated).getTime();
        if (Number.isFinite(lastMs) && Date.now() - lastMs < CURRENCY_TIER_COOLDOWN_MS) {
          return errorResponse(
            "Pricing region changes between NGN and USD tiers are limited to once every 30 days.",
            429,
          );
        }
      }
    }
  }

  const incomingProfileImage = body.profileImage ?? body.profile_image;
  let safeProfileImage = existingUser.profileImage;
  if (incomingProfileImage !== undefined) {
    const urlCheck = validateSafeMediaUrl(incomingProfileImage);
    if (!urlCheck.valid) {
      return errorResponse(urlCheck.error || "Invalid profile image URL.", 400);
    }
    safeProfileImage = urlCheck.sanitized;
  }

  let nextUsername = existingUser.username;
  if (body.username !== undefined && String(body.username || "").trim() !== "") {
    const rawUname = String(body.username || "").trim();
    const cleanUname = rawUname.toLowerCase().replace(/^@/, "");
    if (cleanUname.length < 3 || !/^[a-z0-9_-]{3,30}$/.test(cleanUname)) {
      return errorResponse(
        "Username must be 3-30 chars (letters, numbers, underscores, or hyphens).",
        400,
      );
    }
    if (!adminUser && RESERVED_USERNAMES.has(cleanUname)) {
      return errorResponse("This username is reserved and cannot be used.", 400);
    }
    const { data: taken } = await supabase
      .from("users")
      .select("email")
      .in("username", [cleanUname, `@${cleanUname}`])
      .limit(1)
      .maybeSingle();
    if (taken && String(taken.email || "").toLowerCase().trim() !== cleanEmail) {
      return errorResponse("This username is already taken.", 409);
    }
    nextUsername = cleanUname;
  }

  let nextDob = existingUser.dob;
  if (body.dob !== undefined && String(body.dob).trim() !== "") {
    const dobCheck = parseExactUtcDobAge(body.dob);
    if (!dobCheck.valid) {
      return errorResponse("Invalid date of birth format.", 400);
    }
    if (dobCheck.age < 18 || dobCheck.age > 120) {
      return errorResponse("You must be at least 18 years old to use this platform.", 400);
    }
    nextDob = `${dobCheck.birthYear}-01-01`;
  }

  let nextPhone = existingUser.phone;
  let nextPhoneHash = existingUser.phone_hash;
  let phoneChangedHoldUntil: string | null = null;
  if (body.phone !== undefined && String(body.phone).trim() !== "" && !isMaskedPhoneNumberEdge(body.phone)) {
    const phoneCheck = validatePhoneNumberInputEdge(body.phone, {
      defaultCountry:
        (typeof body.country === "string" && body.country.trim()) ||
        (typeof existingUser.country === "string" ? existingUser.country : null),
      required: true,
    });
    if (!phoneCheck.ok) {
      return errorResponse(phoneCheck.error, 400);
    }
    const rawPhone = phoneCheck.e164;
    const digits = rawPhone.replace(/\D/g, "");
    const phoneHash = await computePhoneHash(rawPhone);
    const phoneHashCandidates = await computePhoneHashCandidatesEdge(rawPhone);
    const { data: hashConflict } = await supabase
      .from("users")
      .select("email")
      .in("phone_hash", phoneHashCandidates)
      .limit(5);

    const conflictRow = (hashConflict || []).find(
      (r: { email: string }) => String(r.email || "").toLowerCase().trim() !== cleanEmail,
    );
    if (conflictRow) {
      return errorResponse("This phone number is already in use by another account.", 409);
    }

    const existingHash =
      typeof existingUser.phone_hash === "string" ? existingUser.phone_hash.trim() : "";
    const hashMatches = Boolean(existingHash && existingHash === phoneHash);
    const rawStoredPhone = existingUser.phone ? String(existingUser.phone).trim() : "";
    const existingDecrypted = rawStoredPhone
      ? await decryptSensitiveFieldEdge(rawStoredPhone)
      : "";
    const existingDigits =
      existingDecrypted &&
      !String(existingDecrypted).startsWith("PLACEHOLDER") &&
      !/^enc:v[12]:/.test(String(existingDecrypted))
        ? existingDecrypted.replace(/\D/g, "")
        : "";
    const numbersEquivalent = Boolean(
      digits &&
        existingDigits &&
        (digits === existingDigits ||
          (digits.length >= 10 &&
            existingDigits.length >= 10 &&
            digits.slice(-10) === existingDigits.slice(-10))),
    );
    const isPhoneChanged = Boolean(
      digits &&
        !hashMatches &&
        rawStoredPhone &&
        !rawStoredPhone.startsWith("PLACEHOLDER") &&
        ((existingDigits && !numbersEquivalent) ||
          (!existingDigits && existingHash && existingHash !== phoneHash)),
    );

    if (
      (existingDigits && !numbersEquivalent) ||
      !existingDigits ||
      !/^enc:v[12]:/.test(rawStoredPhone)
    ) {
      nextPhone = await encryptSensitiveFieldEdge(rawPhone);
    }
    nextPhoneHash = phoneHash;

    if (isPhoneChanged) {
      phoneChangedHoldUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    }
  }

  let nextReferredBy = existingUser.referred_by;
  const rawInvite = String(body.referralCode || body.referredBy || body.inviteCode || "").trim();
  if (rawInvite && !existingUser.referred_by) {
    const safeToken = sanitizePostgrestValue(rawInvite).replace(/^@/, "");
    if (safeToken) {
      let refUser: { email?: string; referral_code?: string; username?: string } | null = null;
      const upperCode = safeToken.toUpperCase();
      const lowerUser = safeToken.toLowerCase();
      const { data: exactCode } = await supabase
        .from("users")
        .select("email, referral_code, username")
        .eq("referral_code", upperCode)
        .maybeSingle();
      if (exactCode) {
        refUser = exactCode;
      } else {
        const codeVariants = Array.from(
          new Set([safeToken, lowerUser].filter((v) => v && v !== upperCode)),
        );
        let byCode: { email?: string; referral_code?: string; username?: string } | null = null;
        if (codeVariants.length > 0) {
          const codeQ = supabase.from("users").select("email, referral_code, username");
          const codeRes = await (
            codeVariants.length === 1
              ? codeQ.eq("referral_code", codeVariants[0])
              : codeQ.in("referral_code", codeVariants)
          ).maybeSingle();
          byCode = codeRes.data;
        }
        if (byCode) {
          refUser = byCode;
        } else {
          const { data: exactUser } = await supabase
            .from("users")
            .select("email, referral_code, username")
            .eq("username", lowerUser)
            .maybeSingle();
          if (exactUser) {
            refUser = exactUser;
          } else {
            const userVariants = Array.from(
              new Set([safeToken, `@${lowerUser}`, `@${safeToken}`].filter((v) => v && v !== lowerUser)),
            );
            if (userVariants.length > 0) {
              const userQ = supabase.from("users").select("email, referral_code, username");
              const userRes = await (
                userVariants.length === 1
                  ? userQ.eq("username", userVariants[0])
                  : userQ.in("username", userVariants)
              ).maybeSingle();
              if (userRes.data) refUser = userRes.data;
            }
          }
        }
      }

      if (refUser?.email) {
        const refEmail = String(refUser.email).toLowerCase().trim();
        if (refEmail !== cleanEmail && !(await isDeactivatedEmail(supabase, refEmail))) {
          nextReferredBy = refEmail;
          await Promise.resolve(
            supabase.from("referrals").upsert(
              {
                referrer_email: refEmail,
                referee_email: cleanEmail,
                status: "active",
              },
              { onConflict: "referee_email" },
            ),
          ).catch(() => {});
        }
      }
    }
  }

  const nextFirstName =
    body.firstName !== undefined
      ? await encryptSensitiveFieldEdge(String(body.firstName).trim())
      : existingUser.firstName;
  const nextLastName =
    body.lastName !== undefined
      ? await encryptSensitiveFieldEdge(String(body.lastName).trim())
      : existingUser.lastName;

  const emailHash = existingUser.email_hash || (await computeEmailHash(cleanEmail));

  const nextTargeting: Record<string, string[]> = {};
  for (const dim of ["industry", "interest", "behavior", "lifestyle", "personality"] as const) {
    if (body[dim] !== undefined) {
      const cleaned = Array.from(new Set(sanitizeCsvArray(body[dim])));
      const maxCap = VIEWER_TARGETING_CAPS[dim];
      if (maxCap > 0 && cleaned.length > maxCap) {
        return errorResponse(
          `You can select at most ${maxCap} options (80% max) for ${dim}.`,
          400,
        );
      }
      nextTargeting[dim] = cleaned;
    } else {
      nextTargeting[dim] = existingUser[dim];
    }
  }

  const nextCountryVal =
    body.country !== undefined ? String(body.country).trim() : existingUser.country;
  const nextStateVal =
    body.state !== undefined ? String(body.state).trim() : existingUser.state;
  const nextLocationVal =
    body.location !== undefined ? String(body.location).trim() : existingUser.location;
  const edgeLocHashes = await buildUserLocationHashesEdge({
    country: body.country !== undefined ? nextCountryVal : undefined,
    state: body.state !== undefined ? nextStateVal : undefined,
    location: body.location !== undefined ? nextLocationVal : undefined,
  }).catch(() => ({}));

  const updatePayload: Record<string, unknown> = {
    username: nextUsername,
    firstName: nextFirstName,
    lastName: nextLastName,
    profileImage: safeProfileImage,
    bio: body.bio !== undefined ? String(body.bio).slice(0, 500) : existingUser.bio,
    business_name:
      incomingBusinessName !== undefined
        ? String(incomingBusinessName).slice(0, 120)
        : existingUser.business_name,
    dob: nextDob,
    phone: nextPhone,
    phone_hash: nextPhoneHash,
    email_hash: emailHash,
    country: nextCountryVal,
    state: nextStateVal,
    location: nextLocationVal,
    ...edgeLocHashes,
    gender: body.gender !== undefined ? String(body.gender).trim() : existingUser.gender,
    employment: incomingEmployment !== undefined ? String(incomingEmployment).trim() : existingUser.employment,
    interest: nextTargeting.interest,
    industry: nextTargeting.industry,
    behavior: nextTargeting.behavior,
    lifestyle: nextTargeting.lifestyle,
    personality: nextTargeting.personality,
    intl_travel:
      incomingIntlTravel !== undefined ? Boolean(incomingIntlTravel) : existingUser.intl_travel,
    local_travel:
      incomingLocalTravel !== undefined ? Boolean(incomingLocalTravel) : existingUser.local_travel,
    referred_by: nextReferredBy,
    has_updated_profile: true,
    lastUpdated: new Date().toISOString(),
    ...(phoneChangedHoldUntil ? { security_hold_until: phoneChangedHoldUntil } : {}),
  };

  let { data: updated, error: updErr } = await supabase
    .from("users")
    .update(updatePayload)
    .eq("email", cleanEmail)
    .select("*")
    .maybeSingle();

  if (
    updErr &&
    Object.keys(edgeLocHashes).length > 0 &&
    (updErr.code === "42703" || String(updErr.message || "").includes("hash"))
  ) {
    for (const k of Object.keys(edgeLocHashes)) delete updatePayload[k];
    const retry = await supabase
      .from("users")
      .update(updatePayload)
      .eq("email", cleanEmail)
      .select("*")
      .maybeSingle();
    updated = retry.data;
    updErr = retry.error;
  }

  if (updErr) {
    console.error("handleUpdateProfile db error:", updErr.message || updErr);
    return errorResponse("Failed to update profile.", 400);
  }

  if (profileCurrencyTierChanged) {
    await setCurrencyTierCooldownEdge(cleanEmail);
  }

  if (!existingUser.has_updated_profile) {
    try {
      const { data: existingWelcome } = await supabase
        .from("notifications")
        .select("id")
        .eq("user_email", cleanEmail)
        .eq("title", "Welcome to Paayh")
        .limit(1)
        .maybeSingle();

      if (!existingWelcome) {
        const resolvedCountry = String(updatePayload.country || existingUser.country || "").trim();
        const priceLabel = getUserCurrencyEdge(resolvedCountry || null) === "USD" ? "$1" : "₦2,500";
        await supabase.from("notifications").insert({
          user_email: cleanEmail,
          title: "Welcome to Paayh",
          message: `Hold tight. When offers matched to your interests and location go live, you'll be among the first to see them. Own a business? Reach your first 100 people from ${priceLabel} to start selling.`,
          read: false,
        });
      }
    } catch {
      // Non-blocking welcome notification
    }
  }

  if (phoneChangedHoldUntil) {
    await syncSecurityHoldToRedis(cleanEmail, phoneChangedHoldUntil);
    try {
      await supabase.from("notifications").insert({
        user_email: cleanEmail,
        title: "Security Alert: Phone Number Updated",
        message:
          "Your phone number was updated. For your protection, withdrawals, outgoing and incoming transfers, and wallet payments are temporarily placed on a 24-hour security hold.",
        read: false,
      });
    } catch {
      // Non-blocking security alert
    }
  }

  const decrypted = updated ? await decryptProfilePIIEdge(updated) : {};
  return jsonResponse({ success: true, user: decrypted });
}

export async function handleRecalibrateLocation(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
  req?: Request,
): Promise<Response> {
  if (await isDeactivatedEmail(supabase, cleanEmail)) {
    return errorResponse("Account is deactivated.", 403);
  }

  const adminUser = isAdminEmail(cleanEmail);
  if (!adminUser) {
    const recalLimit = await checkEdgeRateLimit(`recalibrate_loc:${cleanEmail}`, 10, 86_400);
    if (!recalLimit.allowed) {
      return errorResponse(
        "Location recalibration limit reached for today. Please try again later.",
        429,
        { retryAfter: recalLimit.retryAfter },
      );
    }
  }

  const country = String(body?.country || "").trim();
  const state = String(body?.state || "").trim();
  const location = String(body?.location || "").trim();
  if (!country || country.length < 2 || country.length > 100 || state.length > 100 || location.length > 100) {
    return errorResponse("Invalid location parameters.", 400);
  }

  const hasLat = body?.latitude !== undefined && body?.latitude !== null;
  const hasLon = body?.longitude !== undefined && body?.longitude !== null;
  if (hasLat !== hasLon) {
    return errorResponse("Both latitude and longitude are required.", 400);
  }
  if (hasLat && hasLon) {
    const lat = Number(body.latitude);
    const lon = Number(body.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      return errorResponse("Coordinates out of valid bounds.", 400);
    }
    if (Math.abs(lat) < 0.0001 && Math.abs(lon) < 0.0001) {
      return errorResponse("Invalid GPS coordinates (0, 0).", 400);
    }
  }
  if (body?.accuracy !== undefined && body?.accuracy !== null) {
    const acc = Number(body.accuracy);
    if (!Number.isFinite(acc) || acc < 0 || acc > 500_000) {
      return errorResponse("Implausible location accuracy.", 400);
    }
  }

  const { data: curUser } = await supabase
    .from("users")
    .select("country, lastUpdated")
    .eq("email", cleanEmail)
    .maybeSingle();

  const prevCountryRaw = String(curUser?.country || "").trim();
  const isInitialCountry = !prevCountryRaw || prevCountryRaw.toUpperCase() === "PLACEHOLDER";
  const nextCurrency = getUserCurrencyEdge(country);
  const isCurrencyTierSwitch = Boolean(
    !isInitialCountry &&
      getUserCurrencyEdge(prevCountryRaw) !== nextCurrency,
  );

  // Verify IP-Geo plausibility against edge-injected country headers on currency-tier switches
  if (!adminUser && isCurrencyTierSwitch && req) {
    const rawIpCountry = String(
      req.headers.get("cf-ipcountry") ||
        req.headers.get("x-vercel-ip-country") ||
        req.headers.get("x-country-code") ||
        "",
    )
      .trim()
      .toUpperCase();
    if (/^[A-Z]{2}$/.test(rawIpCountry) && rawIpCountry !== "XX" && rawIpCountry !== "T1") {
      const ipCurrency = rawIpCountry === "NG" ? "NGN" : "USD";
      if (ipCurrency !== nextCurrency) {
        return errorResponse(
          "Reported location does not match your current network region for a pricing-tier change.",
          403,
        );
      }
    }
  }

  if (!adminUser && isCurrencyTierSwitch) {
    if (await hasUnpaidDraftsEdge(supabase, cleanEmail)) {
      return errorResponse(
        "You cannot change your pricing country while you have unpaid campaign or highlight drafts.",
        400,
      );
    }
    if (await checkCurrencyTierCooldownEdge(cleanEmail)) {
      return errorResponse(
        "Pricing region changes between NGN and USD tiers are limited to once every 30 days.",
        429,
      );
    }
    if (curUser?.lastUpdated) {
      const lastMs = new Date(String(curUser.lastUpdated)).getTime();
      if (Number.isFinite(lastMs) && Date.now() - lastMs < CURRENCY_TIER_COOLDOWN_MS) {
        return errorResponse(
          "Pricing region changes between NGN and USD tiers are limited to once every 30 days.",
          429,
        );
      }
    }
  }

  const recalLocHashes = await buildUserLocationHashesEdge({
    country,
    state,
    location,
  }).catch(() => ({}));

  const recalPayload: Record<string, unknown> = {
    country,
    state,
    location,
    ...recalLocHashes,
    ...(isCurrencyTierSwitch ? { lastUpdated: new Date().toISOString() } : {}),
  };
  const recalUpdRes = await supabase
    .from("users")
    .update(recalPayload)
    .eq("email", cleanEmail);

  if (
    recalUpdRes?.error &&
    Object.keys(recalLocHashes).length > 0 &&
    (recalUpdRes.error.code === "42703" || String(recalUpdRes.error.message || "").includes("hash"))
  ) {
    await supabase
      .from("users")
      .update({
        country,
        state,
        location,
        ...(isCurrencyTierSwitch ? { lastUpdated: new Date().toISOString() } : {}),
      })
      .eq("email", cleanEmail);
  }

  if (isCurrencyTierSwitch) {
    await setCurrencyTierCooldownEdge(cleanEmail);
  }

  return jsonResponse({
    updated: true,
    source: body?.source || "gps",
    current: { country, state, location },
  });
}

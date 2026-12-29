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
  getPhoneBlindHashCandidatesEdge,
  matchesCandidatePhoneHashEdge,
} from "../_shared/crypto.ts";
import { getUserCurrencyEdge } from "../_shared/adPricing.ts";
import { buildUserLocationHashesEdge } from "../_shared/locationHash.ts";
import { isMaskedPhoneNumberEdge, validatePhoneNumberInputEdge } from "../_shared/phoneFormat.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import { sanitizePostgrestValue, validateSafeMediaUrl } from "../_shared/urlValidation.ts";
import { getDeactivationState, isDeactivatedEmail } from "./profileRead.ts";
import { primeUserIdCacheEdge, resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";
import { extractDeviceIdEdge, hashDeviceIdEdge } from "./sessions.ts";

const l1CurrencyTierCooldown = new Map<string, number>();

const PROFILE_COOLDOWN_MS = 15 * 24 * 60 * 60 * 1000;
const CURRENCY_TIER_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

function parseTravelFlagEdge(val: unknown): boolean {
  if (val === true || val === 1) return true;
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase();
    return norm === "true" || norm === "yes" || norm === "1";
  }
  return false;
}

const COUNTRY_CODE_ALIASES_EDGE: Record<string, string[]> = {
  NG: ["nigeria", "federal republic of nigeria", "ng", "nga", "ngn"],
  US: ["united states", "united states of america", "usa", "us"],
  GB: ["united kingdom", "uk", "great britain", "england", "scotland", "wales", "northern ireland", "gb"],
  AE: ["united arab emirates", "uae", "ae"],
  KR: ["south korea", "republic of korea", "korea", "kr"],
  CD: ["democratic republic of the congo", "dr congo", "drc", "cd"],
  CG: ["republic of the congo", "congo", "cg"],
  CI: ["cote d'ivoire", "ivory coast", "ci"],
  CZ: ["czechia", "czech republic", "cz"],
  TR: ["turkey", "turkiye", "tr"],
};

function isCountryPlausibleForEdgeGeo(claimedCountry: string, edgeCountryCode: string): boolean {
  const code = edgeCountryCode.trim().toUpperCase();
  if (!code || code === "XX" || code === "T1" || !/^[A-Z]{2}$/.test(code)) {
    return true;
  }
  const claimed = claimedCountry.trim().toLowerCase().replace(/\s+/g, " ");
  if (!claimed) return false;

  const aliases = COUNTRY_CODE_ALIASES_EDGE[code];
  const claimedIsNigeria =
    COUNTRY_CODE_ALIASES_EDGE.NG.includes(claimed) || /\bnigeria\b/.test(claimed);
  if (code === "NG") return claimedIsNigeria;
  if (claimedIsNigeria) return false;

  if (claimed === code.toLowerCase()) return true;
  if (aliases && aliases.some((a) => claimed === a || claimed.includes(a))) return true;

  try {
    const displayNames = new Intl.DisplayNames(["en"], { type: "region" });
    const expected = displayNames.of(code)?.toLowerCase().trim();
    if (expected && expected !== code.toLowerCase()) {
      if (claimed === expected || claimed.includes(expected) || expected.includes(claimed)) {
        return true;
      }
      return false;
    }
  } catch {
    // Allow non-NG claim if Intl.DisplayNames unavailable
  }
  return true;
}

function sanitizeEdgeClientIp(raw: string): string | null {
  let clean = raw.trim().toLowerCase();
  if (!clean || clean.length > 64) return null;
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice(7);
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(mapped)) clean = mapped;
  }
  if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(clean)) {
    if (clean === "0.0.0.0") return null;
    return clean.split(".").every((o) => Number(o) <= 255) ? clean : null;
  }
  if (clean.includes(":") && /^[0-9a-f:.]+$/.test(clean) && clean !== "::") {
    return clean;
  }
  return null;
}

function getEdgeClientIpForReferral(req?: Request): string | null {
  if (!req) return null;
  const raw =
    (req.headers.get("cf-connecting-ip") || "").trim() ||
    (req.headers.get("x-real-ip") || "").trim() ||
    (req.headers.get("x-forwarded-for") || "").split(",").pop()?.trim() ||
    "";
  return raw ? sanitizeEdgeClientIp(raw) : null;
}

async function invalidateSharedProfileCachesEdge(
  cleanEmail: string,
  usernames: Array<string | null | undefined> = [],
  includeFeed = false,
): Promise<void> {
  const cmds: Array<Array<string | number>> = [
    ["DEL", `user:profile:${cleanEmail}`],
    ["DEL", `profile:${cleanEmail}`],
    ["DEL", `user:recipient:email:${cleanEmail}`],
    ["DEL", `user:recipient:${cleanEmail}`],
  ];
  const seen = new Set<string>();
  for (const rawU of usernames) {
    const cleanU = String(rawU || "").toLowerCase().trim().replace(/^@+/, "");
    if (!cleanU || seen.has(cleanU)) continue;
    seen.add(cleanU);
    cmds.push(["DEL", `user:recipient:username:${cleanU}`]);
    cmds.push(["DEL", `user:recipient:${cleanU}`]);
  }
  if (includeFeed) {
    cmds.push(["DEL", `feed:ad_ids:${cleanEmail}`]);
    cmds.push(["DEL", `feed:ads:${cleanEmail}`]);
    cmds.push(["DEL", `feed:profiles:${cleanEmail}`]);
    try {
      const verRes = await upstashPipeline([["GET", "feed:pool:version"]], 400).catch(() => null);
      const rawVer = verRes?.[0]?.result;
      if (rawVer && /^\d+$/.test(String(rawVer)) && String(rawVer) !== "0") {
        const v = String(rawVer);
        cmds.push(["DEL", `feed:ad_ids:${cleanEmail}:v${v}`]);
        cmds.push(["DEL", `feed:profiles:${cleanEmail}:v${v}`]);
      }
    } catch {}
  }
  await upstashPipeline(cmds, 2000).catch(() => null);
}

function parseProfileUniqueViolationEdge(
  err: unknown,
): { field: "username" | "phone_hash" | "generic"; message: string } | null {
  if (!err || typeof err !== "object") return null;
  const e = err as {
    code?: unknown;
    message?: unknown;
    details?: unknown;
    detail?: unknown;
    hint?: unknown;
    constraint?: unknown;
    constraint_name?: unknown;
  };
  const code = String(e.code ?? "");
  const message = String(e.message ?? "").toLowerCase();
  const details = String(e.details ?? e.detail ?? "").toLowerCase();
  const hint = String(e.hint ?? "").toLowerCase();
  const constraint = String(e.constraint ?? e.constraint_name ?? "").toLowerCase();
  const combined = `${constraint} ${message} ${details} ${hint}`;

  const isUniqueViolation =
    code === "23505" ||
    combined.includes("duplicate key value violates unique constraint") ||
    combined.includes("unique_violation");
  if (!isUniqueViolation) return null;

  if (
    constraint === "uq_users_phone_hash" ||
    combined.includes("uq_users_phone_hash") ||
    details.startsWith("key (phone_hash)=") ||
    message.includes("this phone number is already") ||
    message.includes("phone number is already registered") ||
    message.includes("phone number is already in use")
  ) {
    return {
      field: "phone_hash",
      message: "This phone number is already registered to another account.",
    };
  }
  if (
    constraint === "uq_users_lower_trim_username" ||
    constraint === "unique_username" ||
    combined.includes("uq_users_lower_trim_username") ||
    combined.includes("unique_username") ||
    details.startsWith("key (lower(btrim(username)))=") ||
    details.startsWith("key (lower(trim(username)))=") ||
    details.startsWith("key (username)=") ||
    message.includes("this username is already") ||
    message.includes("username is already taken")
  ) {
    return {
      field: "username",
      message: "This username is already taken. Please choose another.",
    };
  }
  return {
    field: "generic",
    message: "This account information is already in use by another account.",
  };
}

async function hasUnpaidDraftsEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<boolean> {
  const SLICE_LIMIT = 200;
  const isMissingCol = (err: unknown): boolean => {
    if (!err || typeof err !== "object") return false;
    const e = err as { code?: unknown; message?: unknown };
    const code = String(e.code || "").toUpperCase();
    const msg = String(e.message || "").toLowerCase();
    return (
      code === "42703" ||
      code === "PGRST204" ||
      /column .* does not exist|could not find .* column/i.test(msg)
    );
  };
  const isUnpaidActive = (row: { status?: string; payment_status?: string; admin_statement?: string }) => {
    const ps = String(row?.payment_status ?? "").toLowerCase().trim();
    if (ps === "paid" || ps === "active_edit") return false;
    const st = String(row?.status ?? "").toLowerCase().trim();
    if (st === "rejected" || st === "cancelled" || st === "completed") return false;
    const adminStmt = String(row?.admin_statement ?? "").toUpperCase().trim();
    if (adminStmt.startsWith("REJECTED:")) return false;
    return true;
  };
  const queryTable = async (table: "adds" | "news", filterCompletedNull: boolean) => {
    const run = async (cols: string, useCompletedNull: boolean) => {
      // deno-lint-ignore no-explicit-any
      let q: any = supabase.from(table).select(cols).eq("user_email", cleanEmail);
      if (useCompletedNull && typeof q?.is === "function") {
        q = q.is("completed_at", null);
      }
      if (typeof q?.or === "function") {
        // NULL-safe PostgREST filter so advertisers with >10 paid ads cannot bypass the draft check
        q = q
          .or("payment_status.is.null,payment_status.not.in.(paid,active_edit)")
          .or("status.is.null,status.not.in.(rejected,cancelled,completed)");
      }
      return await q.limit(SLICE_LIMIT);
    };
    let includeAdminStmt = true;
    let useCompletedNull = filterCompletedNull;
    let res = await run("id, status, payment_status, admin_statement", useCompletedNull);
    for (let attempt = 0; attempt < 2 && res?.error && isMissingCol(res.error); attempt++) {
      const msg = String((res.error as { message?: unknown }).message || "").toLowerCase();
      let changed = false;
      if (includeAdminStmt && (msg.includes("admin_statement") || (!msg.includes("completed_at") && !msg.includes("payment_status")))) {
        includeAdminStmt = false;
        changed = true;
      }
      if (useCompletedNull && msg.includes("completed_at")) {
        useCompletedNull = false;
        changed = true;
      }
      if (!changed) break;
      res = await run(
        includeAdminStmt ? "id, status, payment_status, admin_statement" : "id, status, payment_status",
        useCompletedNull,
      );
    }
    return res;
  };
  try {
    const [adRes, hlRes] = await Promise.all([
      queryTable("adds", true),
      queryTable("news", false),
    ]);
    if (adRes?.error || hlRes?.error) return true;
    const adRows = Array.isArray(adRes?.data) ? adRes.data : [];
    const hlRows = Array.isArray(hlRes?.data) ? hlRes.data : [];
    const found = adRows.some(isUnpaidActive) || hlRows.some(isUnpaidActive);
    // Fail closed if filtered slice hit cap and all rows were REJECTED:
    if (!found && (adRows.length >= SLICE_LIMIT || hlRows.length >= SLICE_LIMIT)) {
      return true;
    }
    return found;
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
  req?: Request,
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
    if (incoming === undefined || incoming === null) return false;
    const incNorm = String(incoming).trim().toLowerCase();
    if (!incNorm) return false;
    return incNorm !== String(existing ?? "").trim().toLowerCase();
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
      (incomingIntlTravel !== undefined &&
        parseTravelFlagEdge(incomingIntlTravel) !== parseTravelFlagEdge(existingUser.intl_travel)) ||
      (incomingLocalTravel !== undefined &&
        parseTravelFlagEdge(incomingLocalTravel) !== parseTravelFlagEdge(existingUser.local_travel)),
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
    if (!isInitialCountry && nextCountryRaw.toUpperCase() === "PLACEHOLDER") {
      return errorResponse("Please provide a valid country.", 400);
    }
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
    const cleanUname = rawUname.toLowerCase().replace(/^@+/, "");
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
    const phoneHashCandidates = await getPhoneBlindHashCandidatesEdge(rawPhone);
    const { data: hashConflict, error: hashConflictErr } = await supabase
      .from("users")
      .select("email")
      .in("phone_hash", phoneHashCandidates)
      .neq("email", cleanEmail)
      .limit(5);

    if (
      hashConflictErr &&
      hashConflictErr.code !== "42703" &&
      !String(hashConflictErr.message || "").includes("phone_hash")
    ) {
      console.error(
        "profileUpdate phone_hash uniqueness check error:",
        hashConflictErr.message || hashConflictErr,
      );
      return errorResponse("Could not verify phone number uniqueness. Please try again.", 500);
    }

    const conflictRow = (hashConflict || []).find(
      (r: { email: string }) => String(r.email || "").toLowerCase().trim() !== cleanEmail,
    );
    if (conflictRow) {
      return errorResponse("This phone number is already in use by another account.", 409);
    }

    const existingHash =
      typeof existingUser.phone_hash === "string" ? existingUser.phone_hash.trim() : "";
    const hashMatches = matchesCandidatePhoneHashEdge(phoneHashCandidates, existingHash);
    const rawStoredPhone = existingUser.phone ? String(existingUser.phone).trim() : "";
    const existingDecrypted = rawStoredPhone
      ? await decryptSensitiveFieldEdge(rawStoredPhone)
      : "";
    const isExistingPlaceholder =
      !rawStoredPhone ||
      rawStoredPhone.toUpperCase().startsWith("PLACEHOLDER") ||
      (typeof existingDecrypted === "string" &&
        existingDecrypted.trim().toUpperCase().startsWith("PLACEHOLDER"));
    const existingDigits =
      !isExistingPlaceholder &&
      existingDecrypted &&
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
        !isExistingPlaceholder &&
        ((existingDigits && !numbersEquivalent) ||
          (!existingDigits && existingHash && !hashMatches)),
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
      let refUser: {
        email?: string;
        referral_code?: string;
        username?: string;
        agent_banned_until?: string | null;
        ad_account_status?: string | null;
      } | null = null;
      const upperCode = safeToken.toUpperCase();
      const lowerUser = safeToken.toLowerCase();
      const { data: exactCode } = await supabase
        .from("users")
        .select("email, referral_code, username, agent_banned_until, ad_account_status")
        .eq("referral_code", upperCode)
        .maybeSingle();
      if (exactCode) {
        refUser = exactCode;
      } else {
        const codeVariants = Array.from(
          new Set([safeToken, lowerUser].filter((v) => v && v !== upperCode)),
        );
        let byCode: typeof refUser = null;
        if (codeVariants.length > 0) {
          const codeQ = supabase
            .from("users")
            .select("email, referral_code, username, agent_banned_until, ad_account_status");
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
            .select("email, referral_code, username, agent_banned_until, ad_account_status")
            .eq("username", lowerUser)
            .maybeSingle();
          if (exactUser) {
            refUser = exactUser;
          } else {
            const userVariants = Array.from(
              new Set([safeToken, `@${lowerUser}`, `@${safeToken}`].filter((v) => v && v !== lowerUser)),
            );
            if (userVariants.length > 0) {
              const userQ = supabase
                .from("users")
                .select("email, referral_code, username, agent_banned_until, ad_account_status");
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
        const refAccountStatus = String(refUser.ad_account_status || "").toLowerCase().trim();
        const refBanUntilMs = refUser.agent_banned_until
          ? new Date(String(refUser.agent_banned_until)).getTime()
          : 0;
        let isRefBanned =
          refAccountStatus === "perm_banned" ||
          refAccountStatus === "banned" ||
          refAccountStatus === "deactivated" ||
          (Number.isFinite(refBanUntilMs) && refBanUntilMs > Date.now());
        if (!isRefBanned) {
          const banCache = await upstashPipeline([["GET", `agent:ban:${refEmail}`]], 1500).catch(() => null);
          const rawBan = banCache?.[0]?.result;
          if (typeof rawBan === "string" && rawBan) {
            try {
              const parsedBan = JSON.parse(rawBan);
              const cachedBanMs = parsedBan?.bannedUntil ? new Date(String(parsedBan.bannedUntil)).getTime() : 0;
              if (parsedBan?.banned && Number.isFinite(cachedBanMs) && cachedBanMs > Date.now()) {
                isRefBanned = true;
              }
            } catch {
              isRefBanned = true;
            }
          }
        }
        if (refEmail !== cleanEmail && !isRefBanned && !(await isDeactivatedEmail(supabase, refEmail))) {
          const rawDevForRef = req ? extractDeviceIdEdge(req) : "";
          const refDeviceHash = rawDevForRef ? await hashDeviceIdEdge(rawDevForRef) : null;
          const refClientIp = getEdgeClientIpForReferral(req);

          let deviceAlreadyReferred = false;
          if (refDeviceHash) {
            const { data: dupDevice, error: dupDeviceErr } = await supabase
              .from("referrals")
              .select("referee_email")
              .eq("device_hash", refDeviceHash)
              .limit(1)
              .maybeSingle();
            if (
              dupDeviceErr ||
              (dupDevice && String(dupDevice.referee_email || "").toLowerCase().trim() !== cleanEmail)
            ) {
              deviceAlreadyReferred = true;
            }
          }

          const { data: reverseEdge, error: reverseErr } = await supabase
            .from("referrals")
            .select("id")
            .eq("referrer_email", cleanEmail)
            .eq("referee_email", refEmail)
            .maybeSingle();
          const { data: existingEdge, error: existingEdgeErr } = await supabase
            .from("referrals")
            .select("id, referrer_email, status, opt_out_status, is_opted_out, total_commission_earned")
            .eq("referee_email", cleanEmail)
            .maybeSingle();
          const hasActiveEdge =
            existingEdge &&
            existingEdge.is_opted_out !== true &&
            existingEdge.status !== "opted_out" &&
            existingEdge.opt_out_status !== "accepted" &&
            existingEdge.opt_out_status !== "forced";

          if (
            !deviceAlreadyReferred &&
            !reverseErr &&
            !existingEdgeErr &&
            !reverseEdge &&
            !hasActiveEdge
          ) {
            const existingRefEmail = String(existingEdge?.referrer_email || "").toLowerCase().trim();
            const preservedCommission =
              existingRefEmail === refEmail
                ? Math.max(0, Number(existingEdge?.total_commission_earned) || 0)
                : 0.0;
            const initialCommissionRate = existingUser?.is_agent ? 0.02 : 0.01;
            const { error: refUpsertErr } = await supabase.from("referrals").upsert(
              {
                referrer_email: refEmail,
                referee_email: cleanEmail,
                device_hash: refDeviceHash,
                ip_address: refClientIp,
                status: "pending",
                interactions_count: 0,
                commission_rate: initialCommissionRate,
                total_commission_earned: preservedCommission,
                is_opted_out: false,
                opt_out_status: "none",
                opt_out_requested_by: null,
                opt_out_requested_at: null,
                qualified_at: null,
              },
              { onConflict: "referee_email" },
            );
            if (!refUpsertErr) {
              nextReferredBy = refEmail;
              await upstashPipeline(
                [
                  ["DEL", `agent:edge:${cleanEmail}`],
                  ["DEL", `agent:downline:${refEmail}`],
                  ["DEL", `agent:net_cache:${refEmail}`],
                  ["DEL", `agent:net_cache:${cleanEmail}`],
                ],
                1500,
              ).catch(() => null);
            } else {
              console.warn("profileUpdate referral upsert failed:", refUpsertErr.message || refUpsertErr);
            }
          }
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

  const emailHash = await computeEmailHash(cleanEmail);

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
    body.country !== undefined && String(body.country).trim() !== ""
      ? String(body.country).trim()
      : existingUser.country;
  const nextStateVal =
    body.state !== undefined && String(body.state).trim() !== ""
      ? String(body.state).trim()
      : existingUser.state;
  const nextLocationVal =
    body.location !== undefined && String(body.location).trim() !== ""
      ? String(body.location).trim()
      : existingUser.location;
  const edgeLocHashes = await buildUserLocationHashesEdge({
    country: body.country !== undefined && String(body.country).trim() !== "" ? nextCountryVal : undefined,
    state: body.state !== undefined && String(body.state).trim() !== "" ? nextStateVal : undefined,
    location: body.location !== undefined && String(body.location).trim() !== "" ? nextLocationVal : undefined,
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
    gender:
      body.gender !== undefined && String(body.gender).trim() !== ""
        ? String(body.gender).trim()
        : existingUser.gender,
    employment:
      incomingEmployment !== undefined && String(incomingEmployment).trim() !== ""
        ? String(incomingEmployment).trim()
        : existingUser.employment,
    interest: nextTargeting.interest,
    industry: nextTargeting.industry,
    behavior: nextTargeting.behavior,
    lifestyle: nextTargeting.lifestyle,
    personality: nextTargeting.personality,
    intl_travel:
      incomingIntlTravel !== undefined
        ? parseTravelFlagEdge(incomingIntlTravel)
        : existingUser.intl_travel,
    local_travel:
      incomingLocalTravel !== undefined
        ? parseTravelFlagEdge(incomingLocalTravel)
        : existingUser.local_travel,
    referred_by: nextReferredBy,
    has_updated_profile: true,
    ...(demographicChanged || profileCurrencyTierChanged || !existingUser.has_updated_profile
      ? { lastUpdated: new Date().toISOString() }
      : {}),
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
    !parseProfileUniqueViolationEdge(updErr) &&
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
    const conflict = parseProfileUniqueViolationEdge(updErr);
    if (conflict) {
      return errorResponse(conflict.message, 409, {
        code: "CONFLICT",
        field: conflict.field,
      });
    }
    console.error("handleUpdateProfile db error:", updErr.message || updErr);
    return errorResponse("Failed to update profile.", 400);
  }

  if (profileCurrencyTierChanged) {
    await setCurrencyTierCooldownEdge(cleanEmail);
  }

  await invalidateSharedProfileCachesEdge(
    cleanEmail,
    [existingUser?.username, nextUsername],
    demographicChanged || profileCurrencyTierChanged,
  );

  const resolvedUserId = (updated?.id || existingUser.id)
    ? String(updated?.id || existingUser.id)
    : await resolveUserIdByEmailEdge(supabase, cleanEmail);
  if (updated?.id || existingUser.id) {
    primeUserIdCacheEdge(cleanEmail, String(updated?.id || existingUser.id));
  }

  if (!existingUser.has_updated_profile) {
    try {
      const welcomeBaseQuery = supabase
        .from("notifications")
        .select("id");
      const { data: existingWelcome } = await (
        resolvedUserId
          ? welcomeBaseQuery.eq("user_id", resolvedUserId)
          : welcomeBaseQuery.eq("user_email", cleanEmail)
      )
        .eq("title", "Welcome to Paayh")
        .limit(1)
        .maybeSingle();

      if (!existingWelcome) {
        const resolvedCountry = String(updatePayload.country || existingUser.country || "").trim();
        const priceLabel = getUserCurrencyEdge(resolvedCountry || null) === "USD" ? "$1" : "₦2,500";
        await supabase.from("notifications").insert({
          user_email: cleanEmail,
          ...(resolvedUserId ? { user_id: resolvedUserId } : {}),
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
        ...(resolvedUserId ? { user_id: resolvedUserId } : {}),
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

  const { data: curUser, error: curUserErr } = await supabase
    .from("users")
    .select("country, state, location, lastUpdated")
    .eq("email", cleanEmail)
    .maybeSingle();

  if (curUserErr) {
    return errorResponse("Failed to verify current profile.", 500);
  }
  if (!curUser) {
    return errorResponse("Active user profile not found.", 404);
  }

  const prevCountryRaw = String(curUser.country || "").trim();
  const isInitialCountry = !prevCountryRaw || prevCountryRaw.toUpperCase() === "PLACEHOLDER";
  const nextCurrency = getUserCurrencyEdge(country);
  const isCurrencyTierSwitch = Boolean(
    !isInitialCountry &&
      getUserCurrencyEdge(prevCountryRaw) !== nextCurrency,
  );

  // Verify IP-Geo plausibility against trusted edge-injected country headers (US/UK/NG + all ISO countries parity with Web)
  if (!adminUser && req) {
    const rawIpCountry = String(
      req.headers.get("cf-ipcountry") ||
        req.headers.get("x-vercel-ip-country") ||
        "",
    )
      .trim()
      .toUpperCase();
    if (
      /^[A-Z]{2}$/.test(rawIpCountry) &&
      rawIpCountry !== "XX" &&
      rawIpCountry !== "T1" &&
      !isCountryPlausibleForEdgeGeo(country, rawIpCountry)
    ) {
      return errorResponse(
        "Location mismatch detected. Please verify your location without a proxy or spoofed country.",
        403,
      );
    }
  }

  const isUnchangedLocation =
    prevCountryRaw.toLowerCase() === country.toLowerCase() &&
    String(curUser.state || "").trim().toLowerCase() === state.toLowerCase() &&
    String(curUser.location || "").trim().toLowerCase() === location.toLowerCase();
  if (isUnchangedLocation) {
    return jsonResponse({
      updated: false,
      message: "Location is already calibrated to current position.",
      source: body?.source || "gps",
      current: {
        country: curUser.country,
        state: curUser.state,
        location: curUser.location,
      },
    });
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
  let recalUpdRes = await supabase
    .from("users")
    .update(recalPayload)
    .eq("email", cleanEmail);

  if (
    recalUpdRes?.error &&
    Object.keys(recalLocHashes).length > 0 &&
    (recalUpdRes.error.code === "42703" || String(recalUpdRes.error.message || "").includes("hash"))
  ) {
    recalUpdRes = await supabase
      .from("users")
      .update({
        country,
        state,
        location,
        ...(isCurrencyTierSwitch ? { lastUpdated: new Date().toISOString() } : {}),
      })
      .eq("email", cleanEmail);
  }

  if (recalUpdRes?.error) {
    console.error("handleRecalibrateLocation db error:", recalUpdRes.error.message || recalUpdRes.error);
    return errorResponse("Failed to persist updated location.", 500);
  }

  if (isCurrencyTierSwitch) {
    await setCurrencyTierCooldownEdge(cleanEmail);
  }

  await invalidateSharedProfileCachesEdge(cleanEmail, [], true);

  return jsonResponse({
    updated: true,
    source: body?.source || "gps",
    current: { country, state, location },
  });
}

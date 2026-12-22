import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { invalidateCachedProfile, invalidateCachedRecipient } from "@/lib/utils/cache";
import { getUserCurrency } from "@/lib/utils/currency";
import { isMaskedPhoneNumber, validatePhoneNumberInput } from "@/lib/utils/phoneFormat";

const COUNTRY_TIER_COOLDOWN_DAYS = 30;
const COUNTRY_TIER_COOLDOWN_SECONDS = COUNTRY_TIER_COOLDOWN_DAYS * 24 * 60 * 60;
const EMPTY_COUNTRY_SENTINELS = new Set(["", "placeholder", "null", "undefined"]);
const l1CountryTierCooldown = new Map<string, number>();
const MAX_L1_COUNTRY_TIER_COOLDOWN_ENTRIES = 10_000;

function hasUnpaidPendingDraft(rows: Array<Record<string, any>> | null | undefined): boolean {
  if (!Array.isArray(rows) || rows.length === 0) return false;
  return rows.some((row) => {
    const paymentStatus = String(row?.payment_status ?? "").toLowerCase().trim();
    if (paymentStatus === "paid") return false;
    const status = String(row?.status ?? "").toLowerCase().trim();
    if (status === "rejected" || status === "completed") return false;
    const adminStmt = String(row?.admin_statement ?? "").toUpperCase().trim();
    if (adminStmt.startsWith("REJECTED:")) return false;
    return true;
  });
}

const RESERVED_USERNAMES = new Set([
  "admin",
  "administrator",
  "paayh",
  "paayhofficial",
  "support",
  "help",
  "security",
  "billing",
  "official",
  "staff",
  "moderator",
  "system",
  "root",
  "api",
  "auth",
  "login",
  "logout",
  "xea",
]);
import { getProfileEditCooldownState } from "@/lib/utils/profileCooldown";
import {
  encryptSensitiveField,
  decryptSensitiveField,
  hashPassphraseOneWay,
  blindHashPII,
  coarsenDobToBirthYear,
} from "@/lib/security/piiCrypto";
import { validateProfileImageUrl } from "@/lib/security/profileUrlValidator";
import { buildUserLocationHashes } from "@/lib/security/locationHash";
import { ALL_TARGETING_OPTIONS, TargetingDimension } from "@/lib/categoryTargetingMap";

function legacyPhoneSha256(digits: string): string {
  return crypto.createHash("sha256").update(`xea-phone-v1:${digits}`).digest("hex");
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const isAdmin = isAdminEmail(emailLower);

    const rl = await checkRateLimit(req, {
      limit: 15,
      windowSeconds: 60,
      identifier: emailLower,
      identifierPrefix: "profile_update",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const data = await req.json();

    // Enforce bounded text field lengths to prevent payload bloating / DoS
    if (typeof data?.bio === "string" && data.bio.length > 500) {
      return NextResponse.json({ error: "Bio cannot exceed 500 characters." }, { status: 400 });
    }
    for (const field of ["firstName", "lastName", "business_name", "businessName", "country", "state", "location"] as const) {
      if (typeof data?.[field] === "string" && data[field].length > 100) {
        return NextResponse.json({ error: `${field} cannot exceed 100 characters.` }, { status: 400 });
      }
    }

    // Validate profileImage URL upfront against strict HTTPS allowlist (blocks XSS/SSRF)
    let validatedProfileImage: string | undefined = undefined;
    if (data?.profileImage !== undefined) {
      const imgCheck = validateProfileImageUrl(data.profileImage);
      if (!imgCheck.valid) {
        return NextResponse.json({ error: imgCheck.error || "Invalid profile image URL." }, { status: 400 });
      }
      validatedProfileImage = imgCheck.sanitized;
    }

    // Check if this is an avatar-only update (`profileImage` only) — exempt from 15-day demographic/profile cooldown
    const nonAvatarKeys = Object.keys(data || {}).filter(
      (k) => k !== "profileImage" && k !== "email" && data[k] !== undefined
    );
    const isAvatarOnlyUpdate = data?.profileImage !== undefined && nonAvatarKeys.length === 0;

    if (isAvatarOnlyUpdate) {
      const { error: avatarErr } = await supabaseAdmin
        .from("users")
        .update({ profileImage: validatedProfileImage ?? "" })
        .eq("email", emailLower);
      if (avatarErr) {
        return NextResponse.json({ error: "Could not update profile photo." }, { status: 500 });
      }
      await invalidateCachedProfile(emailLower);
      return NextResponse.json({ success: true, message: "Profile photo updated successfully" }, { status: 200 });
    }

    // 1. Server-Side 15-Day Cooldown Enforcement (for users who have already completed initial setup)
    const { data: existingUser } = await supabaseAdmin
      .from("users")
      .select('id, "lastUpdated", has_updated_profile, "firstName", "lastName", phone, phone_hash, country')
      .eq("email", emailLower)
      .maybeSingle();

    const cooldownState = getProfileEditCooldownState({
      hasUpdatedProfile: existingUser?.has_updated_profile,
      lastUpdated: existingUser?.lastUpdated,
      isAdmin,
    });

    if (cooldownState.isLocked) {
      return NextResponse.json(
        {
          error: `You can only update your profile once every 15 days. (${cooldownState.daysRemaining} day(s) remaining)`,
          nextAvailableDate: cooldownState.nextAvailableIso,
          daysRemaining: cooldownState.daysRemaining,
        },
        { status: 429 }
      );
    }

    // 1b. Geo-Currency Arbitrage Protection (NGN vs USD pricing tier switch guard)
    // Allow first-time profile setup (empty/PLACEHOLDER existing country) and same-tier switches freely.
    // For established users switching pricing tier (NGN <-> USD), enforce a 30-day cooldown AND block
    // switching while any pending/approved unpaid drafts exist in `adds` or `news`.
    const existingCountryRaw = String(existingUser?.country ?? "").trim();
    const hasEstablishedCountry = !EMPTY_COUNTRY_SENTINELS.has(existingCountryRaw.toLowerCase());
    const incomingCountryRaw =
      data?.country !== undefined && data?.country !== null ? String(data.country).trim() : "";

    if (!isAdmin && hasEstablishedCountry && data?.country !== undefined) {
      if (incomingCountryRaw.toLowerCase() === "placeholder") {
        return NextResponse.json(
          { error: "Please provide a valid country." },
          { status: 400 }
        );
      }
    }

    let isCurrencyTierSwitch = false;
    if (
      !isAdmin &&
      hasEstablishedCountry &&
      incomingCountryRaw.length > 0 &&
      !EMPTY_COUNTRY_SENTINELS.has(incomingCountryRaw.toLowerCase())
    ) {
      const existingCurrency = getUserCurrency(existingCountryRaw);
      const incomingCurrency = getUserCurrency(incomingCountryRaw);
      isCurrencyTierSwitch = existingCurrency !== incomingCurrency;
    }

    if (isCurrencyTierSwitch) {
      const countryTierCooldownKey = `cooldown:country_tier:${emailLower}`;
      const legacyTierCooldownKey = `currency_tier_cooldown:${emailLower}`;
      let blockedUntilMs = 0;

      try {
        const redisMod = await import("@/lib/redis");
        const redis = redisMod.default;
        const isRedisReady = redisMod.isRedisReady;
        if (typeof isRedisReady === "function" && isRedisReady()) {
          const [rawPrimary, rawLegacy] = await Promise.all([
            redis.get(countryTierCooldownKey).catch(() => null),
            redis.get(legacyTierCooldownKey).catch(() => null),
          ]);
          const rawCooldown = rawPrimary || rawLegacy;
          const activeKey = rawPrimary ? countryTierCooldownKey : legacyTierCooldownKey;
          if (rawCooldown) {
            const parsedMs = /^\d+$/.test(String(rawCooldown)) && String(rawCooldown).length > 4
              ? Number(rawCooldown)
              : Date.parse(String(rawCooldown));
            if (Number.isFinite(parsedMs) && parsedMs > Date.now()) {
              blockedUntilMs = parsedMs;
            } else {
              let ttlSec = 0;
              try {
                if (typeof (redis as any).ttl === "function") {
                  ttlSec = Number(await (redis as any).ttl(activeKey)) || 0;
                }
              } catch {}
              blockedUntilMs =
                Date.now() + (ttlSec > 0 ? ttlSec * 1000 : COUNTRY_TIER_COOLDOWN_SECONDS * 1000);
            }
          }
        }
      } catch {
        // Graceful fallback to L1 cooldown map if Redis is unavailable
      }

      const l1UntilMs = l1CountryTierCooldown.get(emailLower) || 0;
      if (l1UntilMs > Date.now()) {
        blockedUntilMs = Math.max(blockedUntilMs, l1UntilMs);
      } else if (l1UntilMs > 0) {
        l1CountryTierCooldown.delete(emailLower);
      }

      if (blockedUntilMs > Date.now()) {
        const daysRemaining = Math.max(
          1,
          Math.ceil((blockedUntilMs - Date.now()) / (24 * 60 * 60 * 1000))
        );
        return NextResponse.json(
          {
            error: `You can only switch your billing region/currency tier once every ${COUNTRY_TIER_COOLDOWN_DAYS} days. (${daysRemaining} day(s) remaining)`,
            nextAvailableDate: new Date(blockedUntilMs).toISOString(),
            daysRemaining,
          },
          { status: 429 }
        );
      }

      const [addsDraftRes, newsDraftRes] = await Promise.all([
        supabaseAdmin
          .from("adds")
          .select("id, status, payment_status, admin_statement")
          .eq("user_email", emailLower)
          .limit(20),
        supabaseAdmin
          .from("news")
          .select("id, status, payment_status, admin_statement")
          .eq("user_email", emailLower)
          .limit(20),
      ]);

      let pendingAdsRows = addsDraftRes.data;
      let pendingAdsErr = addsDraftRes.error;
      if (
        pendingAdsErr &&
        (pendingAdsErr.code === "42703" || String(pendingAdsErr.message || "").includes("column"))
      ) {
        const fb = await supabaseAdmin
          .from("adds")
          .select("id")
          .eq("user_email", emailLower)
          .limit(1);
        pendingAdsRows = fb.data as any;
        pendingAdsErr = fb.error;
      }

      let pendingNewsRows = newsDraftRes.data;
      let pendingNewsErr = newsDraftRes.error;
      if (
        pendingNewsErr &&
        (pendingNewsErr.code === "42703" || String(pendingNewsErr.message || "").includes("column"))
      ) {
        const fb = await supabaseAdmin
          .from("news")
          .select("id")
          .eq("user_email", emailLower)
          .limit(1);
        pendingNewsRows = fb.data as any;
        pendingNewsErr = fb.error;
      }

      if (pendingAdsErr || pendingNewsErr) {
        console.error(
          "❌ Failed to verify pending drafts during currency-tier switch:",
          pendingAdsErr || pendingNewsErr
        );
        return NextResponse.json(
          { error: "Unable to verify pending campaign drafts right now. Please try again later." },
          { status: 503 }
        );
      }

      if (hasUnpaidPendingDraft(pendingAdsRows) || hasUnpaidPendingDraft(pendingNewsRows)) {
        return NextResponse.json(
          {
            error:
              "You cannot switch your country pricing currency tier while you have pending or approved unpaid campaign or highlight drafts. Please settle payment or delete your pending drafts first.",
          },
          { status: 400 }
        );
      }
    }

    // 2. Check phone uniqueness via indexed `phone_hash` blind indexes (HMAC + legacy SHA-256 fallback)
    // Ignore masked display strings like "***********78" or legacy "••••5678" so saving profile never corrupts phone or triggers holds
    const rawPhoneInput = data.phone;
    const isMaskedPhoneSubmission = isMaskedPhoneNumber(rawPhoneInput);
    const phone = isMaskedPhoneSubmission ? undefined : rawPhoneInput;
    if (isMaskedPhoneSubmission) {
      delete data.phone;
    }
    let normalizedIncomingPhone = "";
    if (phone !== undefined && phone !== null && String(phone).trim() !== "") {
      const phoneCheck = validatePhoneNumberInput(phone, {
        defaultCountry: (typeof data.country === "string" && data.country.trim()) || existingUser?.country,
        required: true,
      });
      if (!phoneCheck.ok) {
        return NextResponse.json({ error: phoneCheck.error }, { status: 400 });
      }
      normalizedIncomingPhone = phoneCheck.e164;
      data.phone = normalizedIncomingPhone;
      const phoneDigits = normalizedIncomingPhone.replace(/\D/g, "");
      const phoneVariantDigits = new Set<string>([phoneDigits, normalizedIncomingPhone]);
      if (phoneDigits.startsWith("234") && phoneDigits.length === 13) {
        phoneVariantDigits.add(`0${phoneDigits.slice(3)}`);
        phoneVariantDigits.add(phoneDigits.slice(3));
      }

      const candidateHashes = Array.from(
        new Set(
          Array.from(phoneVariantDigits).flatMap((v) => [
            blindHashPII(v),
            legacyPhoneSha256(v.replace(/\D/g, "")),
          ]).filter(Boolean)
        )
      );

      let phoneOwnerFound = false;
      if (candidateHashes.length > 0) {
        const { data: hashMatch, error: hashErr } = await supabaseAdmin
          .from("users")
          .select("id")
          .in("phone_hash", candidateHashes)
          .neq("email", emailLower)
          .limit(1)
          .maybeSingle();

        if (hashErr && hashErr.code !== "42703" && !String(hashErr.message || "").includes("phone_hash")) {
          console.error("❌ Phone hash uniqueness check error:", hashErr);
          return NextResponse.json({ error: "Try again later" }, { status: 500 });
        }
        if (hashMatch) {
          phoneOwnerFound = true;
        }
      }

      if (phoneOwnerFound) {
        return NextResponse.json({ error: "This phone number is already in use by another user." }, { status: 400 });
      }
    }

    // 3. Check username validity, reserved blocklist & uniqueness if username is provided in update
    const usernameInput = data.username;
    let cleanUsername: string | null = null;
    if (usernameInput !== undefined && usernameInput !== null && String(usernameInput).trim() !== "") {
      const rawUsernameStr = String(usernameInput).trim();
      cleanUsername = rawUsernameStr.toLowerCase().replace(/^@/, "");
      if (cleanUsername.length < 3 || cleanUsername.length > 30) {
        return NextResponse.json(
          { error: "Username must be between 3 and 30 characters." },
          { status: 400 }
        );
      }
      if (!/^[a-z0-9_-]{3,30}$/.test(cleanUsername)) {
        return NextResponse.json(
          { error: "Username can only contain letters, numbers, underscores, and hyphens." },
          { status: 400 }
        );
      }
      if (!isAdmin && RESERVED_USERNAMES.has(cleanUsername)) {
        return NextResponse.json(
          { error: "This username is reserved. Please choose another." },
          { status: 400 }
        );
      }
      const handlesToCheck = [cleanUsername, `@${cleanUsername}`];
      const { data: usernameCheck, error: userErr } = await supabaseAdmin
        .from("users")
        .select("id")
        .in("username", handlesToCheck)
        .neq("email", emailLower)
        .limit(1)
        .maybeSingle();

      if (userErr) {
        console.error("❌ Username check error:", userErr);
        return NextResponse.json({ error: "Try again later" }, { status: 500 });
      }

      if (usernameCheck) {
        return NextResponse.json({ error: "This username is already taken. Please choose another." }, { status: 400 });
      }
    }

    // Build the update payload dynamically (NEVER allow passphrase here — Wallet PIN is strictly managed via /api/wallet/pin)
    const allowedFields = [
      "username",
      "dob",
      "country",
      "state",
      "location",
      "phone",
      "industry",
      "interest",
      "behavior",
      "lifestyle",
      "personality",
      "intl_travel",
      "local_travel",
      "profileImage",
      "bio",
      "gender",
      "employment",
      "business_name",
      "has_updated_profile",
      "firstName",
      "lastName",
    ];

    const updateData: any = {
      lastUpdated: new Date().toISOString(),
    };

    allowedFields.forEach((field) => {
      if (data[field] !== undefined) {
        if (field === "intl_travel") {
          updateData.intl_travel = data.intl_travel === true || data.intl_travel === "yes";
        } else if (field === "local_travel") {
          updateData.local_travel = data.local_travel === true || data.local_travel === "yes";
        } else if (field === "username" && cleanUsername) {
          updateData.username = cleanUsername;
        } else if (field === "profileImage") {
          updateData.profileImage = validatedProfileImage;
        } else {
          updateData[field] = data[field];
        }
      }
    });

    // Support camelCase payloads from profile-setup component
    if (data.intlTravel !== undefined) {
      updateData.intl_travel = data.intlTravel === true || data.intlTravel === "yes";
    }
    if (data.localTravel !== undefined) {
      updateData.local_travel = data.localTravel === true || data.localTravel === "yes";
    }
    if (data.businessName !== undefined) {
      updateData.business_name = data.businessName;
    }

    // Enforce <= 80% viewer profile targeting cap per parameter group
    for (const arrField of ["industry", "interest", "behavior", "lifestyle", "personality"] as TargetingDimension[]) {
      const rawVal = updateData[arrField];
      if (rawVal === undefined || rawVal === null) continue;
      const items = Array.isArray(rawVal)
        ? rawVal.map((v: unknown) => String(v || "").trim()).filter(Boolean)
        : typeof rawVal === "string"
        ? rawVal.split(",").map((v) => v.trim()).filter(Boolean)
        : [];
      const deduped = Array.from(new Set(items));
      const maxAllowed = Math.floor((ALL_TARGETING_OPTIONS[arrField]?.length || 0) * 0.8);
      if (maxAllowed > 0 && deduped.length > maxAllowed) {
        return NextResponse.json(
          {
            error: `You can select at most ${maxAllowed} options (80% max) for ${arrField}.`,
          },
          { status: 400 }
        );
      }
      if (Array.isArray(rawVal)) {
        updateData[arrField] = deduped;
      }
    }

    // Sanitize and validate 18+ DOB using exact UTC calendar comparison
    let sanitizedDob: string | null = null;
    if (updateData.dob && updateData.dob !== "PLACEHOLDER" && String(updateData.dob).trim() !== "") {
      const parsedDate = new Date(updateData.dob);
      if (!isNaN(parsedDate.getTime())) {
        const now = new Date();
        let age = now.getUTCFullYear() - parsedDate.getUTCFullYear();
        const monthDiff = now.getUTCMonth() - parsedDate.getUTCMonth();
        if (monthDiff < 0 || (monthDiff === 0 && now.getUTCDate() < parsedDate.getUTCDate())) {
          age -= 1;
        }
        if (age < 18) {
          return NextResponse.json(
            { error: "You must be at least 18 years old to use this platform." },
            { status: 400 }
          );
        }
        sanitizedDob = coarsenDobToBirthYear(parsedDate.toISOString().split("T")[0]);
      }
    }

    const encryptedPassphrase = updateData.passphrase
      ? hashPassphraseOneWay(updateData.passphrase)
      : null;
    const encryptedPhone = updateData.phone
      ? encryptSensitiveField(String(updateData.phone).trim())
      : null;

    // Prepare encrypted firstName / lastName and HMAC blind hashes BEFORE DB writes
    const piiPatch: Record<string, any> = {
      email_hash: blindHashPII(emailLower),
    };
    const locHashes: Record<string, any> = {};
    try {
      Object.assign(
        locHashes,
        buildUserLocationHashes({
          country: updateData.country,
          state: updateData.state,
          location: updateData.location,
        })
      );
    } catch {
      // Non-fatal in environments missing dedicated LOCATION_HASH_SECRET
    }
    let phoneChangedHoldUntil: string | null = null;
    if (updateData.phone && !isMaskedPhoneNumber(updateData.phone)) {
      const { detectGenuinePhoneChange } = await import("@/lib/security/securityHoldHelper");
      const newPhoneDigits = String(updateData.phone).replace(/\D/g, "");
      const candidateNewHashes = [
        blindHashPII(newPhoneDigits),
        legacyPhoneSha256(newPhoneDigits),
      ].filter(Boolean) as string[];
      piiPatch.phone_hash = blindHashPII(newPhoneDigits);
      const isPhoneChanged = detectGenuinePhoneChange({
        rawIncomingPhone: updateData.phone,
        newPhoneDigits,
        newPhoneHashes: candidateNewHashes,
        existingUser,
        decryptPhoneFn: decryptSensitiveField,
      });
      if (isPhoneChanged) {
        phoneChangedHoldUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
        piiPatch.security_hold_until = phoneChangedHoldUntil;
      }
    }
    const rawFirst = updateData.firstName !== undefined ? updateData.firstName : existingUser?.firstName;
    if (rawFirst && typeof rawFirst === "string" && rawFirst.trim() !== "" && !/^enc:v[12]:/.test(rawFirst)) {
      piiPatch.firstName = encryptSensitiveField(rawFirst.trim());
    }
    const rawLast = updateData.lastName !== undefined ? updateData.lastName : existingUser?.lastName;
    if (rawLast && typeof rawLast === "string" && rawLast.trim() !== "" && !/^enc:v[12]:/.test(rawLast)) {
      piiPatch.lastName = encryptSensitiveField(rawLast.trim());
    }

    let rpcSuccess = false;
    try {
      const { error: rpcError } = await supabaseAdmin.rpc("update_user_profile", {
        p_email: emailLower,
        p_username: updateData.username || null,
        p_dob: sanitizedDob,
        p_country: updateData.country || null,
        p_state: updateData.state || null,
        p_location: updateData.location || null,
        p_phone: encryptedPhone,
        p_passphrase: encryptedPassphrase,
        p_industry: updateData.industry || null,
        p_interest: updateData.interest || null,
        p_behavior: updateData.behavior || null,
        p_lifestyle: updateData.lifestyle || null,
        p_personality: updateData.personality || null,
        p_gender: updateData.gender || null,
        p_employment: updateData.employment || null,
        p_intl_travel: updateData.intl_travel !== undefined ? updateData.intl_travel : null,
        p_local_travel: updateData.local_travel !== undefined ? updateData.local_travel : null,
        p_profile_image: validatedProfileImage !== undefined ? validatedProfileImage : null,
        p_bio: updateData.bio || null,
        p_business_name: updateData.business_name || null,
        p_has_updated_profile: true,
      });

      if (!rpcError) {
        rpcSuccess = true;
      } else {
        console.warn("⚠️ update_user_profile RPC failed, falling back to direct service_role update:", rpcError.message);
      }
    } catch (e: any) {
      console.warn("⚠️ update_user_profile RPC exception:", e?.message || e);
    }

    if (!rpcSuccess) {
      // Direct service-role database update (includes firstName/lastName/blind hashes atomically in one row write)
      const directPayload: Record<string, any> = {
        ...piiPatch,
        ...locHashes,
        lastUpdated: new Date().toISOString(),
        has_updated_profile: true,
      };

      if (updateData.username) directPayload.username = updateData.username;
      if (sanitizedDob) directPayload.dob = sanitizedDob;
      if (updateData.country) directPayload.country = updateData.country;
      if (updateData.state) directPayload.state = updateData.state;
      if (updateData.location) directPayload.location = updateData.location;
      if (encryptedPhone) directPayload.phone = encryptedPhone;
      if (encryptedPassphrase) directPayload.passphrase = encryptedPassphrase;
      if (updateData.industry) directPayload.industry = updateData.industry;
      if (updateData.interest) directPayload.interest = updateData.interest;
      if (updateData.behavior) directPayload.behavior = updateData.behavior;
      if (updateData.lifestyle) directPayload.lifestyle = updateData.lifestyle;
      if (updateData.personality) directPayload.personality = updateData.personality;
      if (updateData.gender) directPayload.gender = updateData.gender;
      if (updateData.employment) directPayload.employment = updateData.employment;
      if (updateData.intl_travel !== undefined) directPayload.intl_travel = updateData.intl_travel;
      if (updateData.local_travel !== undefined) directPayload.local_travel = updateData.local_travel;
      if (validatedProfileImage !== undefined) directPayload.profileImage = validatedProfileImage;
      if (updateData.bio !== undefined) directPayload.bio = updateData.bio;
      if (updateData.business_name !== undefined) directPayload.business_name = updateData.business_name;

      let { error: directErr } = await supabaseAdmin
        .from("users")
        .update(directPayload)
        .eq("email", emailLower);

      if (
        directErr &&
        Object.keys(locHashes).length > 0 &&
        (directErr.code === "42703" || String(directErr.message || "").includes("hash"))
      ) {
        for (const k of Object.keys(locHashes)) delete directPayload[k];
        const retryRes = await supabaseAdmin
          .from("users")
          .update(directPayload)
          .eq("email", emailLower);
        directErr = retryRes.error;
      }

      if (directErr) {
        console.error("❌ Direct service-role update failed:", directErr.message);
        return NextResponse.json({ error: "Could not save profile updates. Please try again." }, { status: 500 });
      }
    } else {
      // update_user_profile RPC doesn't accept firstName/lastName/blind hashes; persist them explicitly and fail closed on error
      let { error: piiErr } = await supabaseAdmin
        .from("users")
        .update({ ...piiPatch, ...locHashes })
        .eq("email", emailLower);

      if (
        piiErr &&
        Object.keys(locHashes).length > 0 &&
        (piiErr.code === "42703" || String(piiErr.message || "").includes("hash"))
      ) {
        const retryPii = await supabaseAdmin
          .from("users")
          .update(piiPatch)
          .eq("email", emailLower);
        piiErr = retryPii.error;
      }

      if (piiErr) {
        console.error("❌ Failed to persist encrypted name / PII blind indexes:", piiErr.message);
        return NextResponse.json({ error: "Could not save profile details. Please try again." }, { status: 500 });
      }
    }

    // Send idempotent localized warm welcome notification on initial profile setup completion
    if (!existingUser?.has_updated_profile) {
      try {
        const { data: existingWelcome } = await supabaseAdmin
          .from("notifications")
          .select("id")
          .eq("user_email", emailLower)
          .eq("title", "Welcome to Paayh")
          .limit(1)
          .maybeSingle();

        if (!existingWelcome) {
          const { getLocalizedWelcomeMessage } = await import("@/lib/utils/welcomeMessage");
          const welcome = getLocalizedWelcomeMessage(updateData.country || existingUser?.country || null);
          const welcomeRow = {
            user_email: emailLower,
            title: welcome.notificationTitle,
            message: welcome.notificationBody,
            read: false,
            created_at: new Date().toISOString(),
          };
          await supabaseAdmin.from("notifications").insert(welcomeRow);
        }
      } catch {
        // Non-blocking welcome notification
      }
    }

    // Record 30-day currency-tier switch cooldown after DB persistence succeeds
    if (isCurrencyTierSwitch) {
      const nextSwitchUntilMs = Date.now() + COUNTRY_TIER_COOLDOWN_SECONDS * 1000;
      const nextSwitchIso = new Date(nextSwitchUntilMs).toISOString();
      if (l1CountryTierCooldown.size >= MAX_L1_COUNTRY_TIER_COOLDOWN_ENTRIES) {
        const oldestKey = l1CountryTierCooldown.keys().next().value;
        if (oldestKey) l1CountryTierCooldown.delete(oldestKey);
      }
      l1CountryTierCooldown.set(emailLower, nextSwitchUntilMs);
      try {
        const redisMod = await import("@/lib/redis");
        const redis = redisMod.default;
        const isRedisReady = redisMod.isRedisReady;
        if (typeof isRedisReady === "function" && isRedisReady()) {
          await Promise.all([
            redis
              .set(
                `cooldown:country_tier:${emailLower}`,
                nextSwitchIso,
                "EX",
                COUNTRY_TIER_COOLDOWN_SECONDS
              )
              .catch(() => {}),
            redis
              .set(
                `currency_tier_cooldown:${emailLower}`,
                nextSwitchIso,
                "EX",
                COUNTRY_TIER_COOLDOWN_SECONDS
              )
              .catch(() => {}),
          ]);
        }
      } catch {
        // Graceful fallback already recorded in L1 map
      }
    }

    // Apply 24h Redis security hold & in-app security notification when phone changes
    if (phoneChangedHoldUntil) {
      try {
        const redis = (await import("@/lib/redis")).default;
        const { isRedisReady } = await import("@/lib/redis");
        if (isRedisReady()) {
          await redis.set(`security:hold:${emailLower}`, phoneChangedHoldUntil, "EX", 86400).catch(() => {});
        }
      } catch {}
      try {
        const notifRow = {
          user_email: emailLower,
          title: "Security Alert: Phone Number Updated",
          message:
            "Your phone number was updated. For your protection, outgoing transfers, incoming transfers, wallet-pay payments, and withdrawals are temporarily placed on a 24-hour security hold.",
          read: false,
          created_at: new Date().toISOString(),
        };
        await supabaseAdmin.from("notifications").insert(notifRow);
        const { dispatchNotificationWebhook } = await import("@/lib/webhookDispatcher");
        dispatchNotificationWebhook(notifRow).catch(() => {});
      } catch {}
    }

    // Invalidate cached profile, recipient cache, and feed targeting caches in L1 & L2 Redis
    await Promise.all([
      invalidateCachedProfile(emailLower),
      invalidateCachedRecipient(emailLower, cleanUsername),
    ]);

    // Auto-bind referral code if present in cookie or payload
    try {
      const refCode = data.referralCode || req.cookies.get("paayh_ref_code")?.value;
      if (refCode && String(refCode).trim()) {
        const { bindUserToAgentByCode } = await import("@/lib/agentSystem");
        await bindUserToAgentByCode({
          refereeEmail: emailLower,
          referralCode: String(refCode).trim(),
        }).catch(() => {});
      }
    } catch {}

    try {
      const redis = (await import("@/lib/redis")).default;
      const { isRedisReady } = await import("@/lib/redis");
      if (isRedisReady()) {
        await Promise.all([
          redis.del(`feed:ad_ids:${emailLower}`),
          redis.del(`feed:ads:${emailLower}`),
          redis.del(`feed:profiles:${emailLower}`),
        ]).catch(() => {});
      }
    } catch {}

    const { recordUserConsent } = await import("@/lib/security/consentLog");
    void recordUserConsent({
      email: emailLower,
      policyType: "bundle",
      source: "profile_update",
      req,
    });

    return NextResponse.json({ success: true, message: "Profile updated successfully" }, { status: 200 });
  } catch (err: any) {
    console.error("Unexpected error:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}

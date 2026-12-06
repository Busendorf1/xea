import {
  computeEmailHash,
  computePhoneHash,
  errorResponse,
  isAdminEmail,
  jsonResponse,
  sanitizeCsvArray,
} from "../_shared/cors.ts";
import {
  decryptProfilePIIEdge,
  decryptSensitiveFieldEdge,
  encryptSensitiveFieldEdge,
} from "../_shared/crypto.ts";
import { getUserCurrencyEdge } from "../_shared/adPricing.ts";
import { sanitizePostgrestValue, validateSafeMediaUrl } from "../_shared/urlValidation.ts";
import { getDeactivationState, isDeactivatedEmail } from "./profileRead.ts";

const PROFILE_COOLDOWN_MS = 15 * 24 * 60 * 60 * 1000;

// Mirrors Math.floor(ALL_TARGETING_OPTIONS[dim].length * 0.8) from lib/categoryTargetingMap.ts
const VIEWER_TARGETING_CAPS: Record<string, number> = {
  industry: 26,
  interest: 28,
  lifestyle: 24,
  behavior: 25,
  personality: 24,
};

async function syncSecurityHoldToRedis(emailLower: string, holdUntilIso: string) {
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token) return;
  try {
    await fetch(
      `${url.replace(/\/+$/, "")}/set/${encodeURIComponent(`security:hold:${emailLower}`)}/${encodeURIComponent(holdUntilIso)}/EX/86400`,
      { method: "POST", headers: { Authorization: `Bearer ${token}` } },
    );
  } catch {
    // Best-effort cache sync
  }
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
  const demographicChanged = Boolean(
    body.dob ||
      body.country ||
      body.state ||
      body.location ||
      body.gender ||
      body.employment ||
      body.industry ||
      body.interest,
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
    const parsedDob = new Date(String(body.dob));
    if (Number.isNaN(parsedDob.getTime())) {
      return errorResponse("Invalid date of birth format.", 400);
    }
    const birthYear = parsedDob.getUTCFullYear();
    const age = new Date().getUTCFullYear() - birthYear;
    if (age < 18 || age > 120) {
      return errorResponse("You must be at least 18 years old to use this platform.", 400);
    }
    nextDob = `${birthYear}-01-01`;
  }

  let nextPhone = existingUser.phone;
  let nextPhoneHash = existingUser.phone_hash;
  let phoneChangedHoldUntil: string | null = null;
  if (body.phone !== undefined && String(body.phone).trim() !== "" && !String(body.phone).includes("*")) {
    const rawPhone = String(body.phone).trim();
    const digits = rawPhone.replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15) {
      return errorResponse("Please provide a valid phone number (10-15 digits).", 400);
    }
    const phoneHash = await computePhoneHash(rawPhone);
    const { data: hashConflict } = await supabase
      .from("users")
      .select("email")
      .eq("phone_hash", phoneHash)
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

  const updatePayload: Record<string, unknown> = {
    username: nextUsername,
    firstName: nextFirstName,
    lastName: nextLastName,
    profileImage: safeProfileImage,
    bio: body.bio !== undefined ? String(body.bio).slice(0, 500) : existingUser.bio,
    business_name:
      body.business_name !== undefined
        ? String(body.business_name).slice(0, 120)
        : existingUser.business_name,
    dob: nextDob,
    phone: nextPhone,
    phone_hash: nextPhoneHash,
    email_hash: emailHash,
    country: body.country !== undefined ? String(body.country).trim() : existingUser.country,
    state: body.state !== undefined ? String(body.state).trim() : existingUser.state,
    location: body.location !== undefined ? String(body.location).trim() : existingUser.location,
    gender: body.gender !== undefined ? String(body.gender).trim() : existingUser.gender,
    employment: body.employment !== undefined ? String(body.employment).trim() : existingUser.employment,
    interest: nextTargeting.interest,
    industry: nextTargeting.industry,
    behavior: nextTargeting.behavior,
    lifestyle: nextTargeting.lifestyle,
    personality: nextTargeting.personality,
    intl_travel:
      body.intl_travel !== undefined ? Boolean(body.intl_travel) : existingUser.intl_travel,
    local_travel:
      body.local_travel !== undefined ? Boolean(body.local_travel) : existingUser.local_travel,
    referred_by: nextReferredBy,
    has_updated_profile: true,
    lastUpdated: new Date().toISOString(),
    ...(phoneChangedHoldUntil ? { security_hold_until: phoneChangedHoldUntil } : {}),
  };

  const { data: updated, error: updErr } = await supabase
    .from("users")
    .update(updatePayload)
    .eq("email", cleanEmail)
    .select("*")
    .maybeSingle();

  if (updErr) {
    return errorResponse(updErr.message || "Failed to update profile.", 400);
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
        const priceLabel = getUserCurrencyEdge(resolvedCountry || null) === "USD" ? "$1" : "₦1,500";
        await supabase.from("notifications").insert({
          user_email: cleanEmail,
          title: "Welcome to Paayh",
          message: `Hold tight. When offers matched to your interests and location go live, you'll be among the first to see them. Own a business? Reach your first 100 people from ${priceLabel} to start selling.`,
          is_read: false,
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
          "Your phone number was updated. For your protection, withdrawals and P2P transfers are temporarily placed on a 24-hour security hold.",
        is_read: false,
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
): Promise<Response> {
  if (await isDeactivatedEmail(supabase, cleanEmail)) {
    return errorResponse("Account is deactivated.", 403);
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

  await supabase
    .from("users")
    .update({
      country,
      state,
      location,
    })
    .eq("email", cleanEmail);

  return jsonResponse({
    updated: true,
    source: body?.source || "gps",
    current: { country, state, location },
  });
}

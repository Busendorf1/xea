import { NextResponse } from "next/server";
import supabaseAdmin from "../utils/dbAdmin";
import redisConnection, { isRedisReady } from "../redis";
import {
  getBufferRoutedAndLegacyKeys,
  REDIS_KEY_ATW_BUFFER,
  REDIS_KEY_USER_CLICK_PROGRESS,
} from "../impressions/constants";
import { blindHashPII, encryptSensitiveField } from "../security/piiCrypto";
import { isMaskedPhoneNumber, validatePhoneNumberInput } from "../utils/phoneFormat";
import { recordAdminAudit } from "./adminAudit";
import { invalidateAdminRbacCache, isProtectedAdminAccount } from "../security/adminRbac";

async function invalidateMonetizationAndClickCaches(
  email: string,
  options?: { clearProgressBuffer?: boolean; clearAtwBuffer?: boolean }
): Promise<void> {
  const emailLower = String(email || "").toLowerCase().trim();
  if (!emailLower) return;
  const { invalidateCachedProfile } = await import("../utils/cache");
  await invalidateCachedProfile(emailLower).catch(() => {});
  if (isRedisReady()) {
    const epochKey = `user:progress_epoch:${emailLower}`;
    const resetAtKey = `user:progress_reset_at:${emailLower}`;
    const epochTtlSeconds = 86400 * 90;
    const tasks: Promise<unknown>[] = [
      typeof (redisConnection as any).incr === "function"
        ? Promise.resolve((redisConnection as any).incr(epochKey)).then(() =>
            typeof (redisConnection as any).expire === "function"
              ? (redisConnection as any).expire(epochKey, epochTtlSeconds).catch(() => {})
              : undefined
          )
        : Promise.resolve(),
      typeof (redisConnection as any).set === "function"
        ? Promise.resolve(
            redisConnection.set(resetAtKey, String(Date.now()), "EX", epochTtlSeconds)
          )
        : Promise.resolve(),
      redisConnection.del(`user:live_clicks:v2:${emailLower}`),
      redisConnection.del(`user:live_clicks:${emailLower}`),
      redisConnection.del(`user:live_atw_score:v2:${emailLower}`),
      redisConnection.del(`profile:${emailLower}`),
      redisConnection.del(`monetize:status:v2:${emailLower}`),
      redisConnection.del(`monetize:status:${emailLower}`),
      redisConnection.del(`monetize:${emailLower}`),
      redisConnection.del(`monetize:db_sync_cd:${emailLower}`),
      redisConnection.del(`monetize:inactivity_sync_cd:${emailLower}`),
    ];
    if (options?.clearProgressBuffer && typeof (redisConnection as any).hdel === "function") {
      tasks.push(
        ...getBufferRoutedAndLegacyKeys(REDIS_KEY_USER_CLICK_PROGRESS, emailLower).map((k) =>
          (redisConnection as any).hdel(k, emailLower)
        )
      );
    }
    if (options?.clearAtwBuffer && typeof (redisConnection as any).hdel === "function") {
      tasks.push(
        ...getBufferRoutedAndLegacyKeys(REDIS_KEY_ATW_BUFFER, emailLower).map((k) =>
          (redisConnection as any).hdel(k, emailLower)
        )
      );
    }
    await Promise.allSettled(tasks);
  }
}

export async function handleToggleMonetization(adminEmail: string, userId: string, payload: any) {
  const { nextMonetizedVal, nextMonetizedType, isCurrentlyMonetized } = payload || {};
  const normalizedVal =
    nextMonetizedVal === true || String(nextMonetizedVal).toLowerCase() === "yes" || String(nextMonetizedVal).toLowerCase() === "true"
      ? "yes"
      : nextMonetizedVal === false || String(nextMonetizedVal).toLowerCase() === "no" || String(nextMonetizedVal).toLowerCase() === "false"
        ? "no"
        : null;

  if (!normalizedVal) {
    return NextResponse.json({ error: "Invalid monetization value. Expected 'yes' or 'no'." }, { status: 400 });
  }

  const { data: previousUser } = await supabaseAdmin
    .from("users")
    .select("email, monetized, has_cancelled_monetization")
    .eq("id", userId)
    .maybeSingle();

  if (!previousUser) {
    return NextResponse.json({ error: "Target user not found" }, { status: 404 });
  }

  const enabling = normalizedVal === "yes";
  const nowIso = new Date().toISOString();
  const updateData: Record<string, any> = {
    // Store canonical "true" / "false" (or "no" when explicitly disabled by admin so 500-click auto-enable does not override admin revocation)
    monetized: enabling ? "true" : "no",
    monetization_type: null,
    monetized_until: null,
    monetized_at: enabling ? nowIso : null,
  };
  if (enabling) {
    updateData.has_cancelled_monetization = false;
    // Refresh last_active_at so an admin-enabled user who was inactive >=30d is not immediately auto-reset on /api/monetize read
    updateData.last_active_at = nowIso;
  }

  const { error } = await supabaseAdmin
    .from("users")
    .update(updateData)
    .eq("id", userId);

  if (error) throw error;

  if (previousUser.email) {
    await invalidateMonetizationAndClickCaches(previousUser.email, {
      clearProgressBuffer: !enabling,
    });
  }

  await recordAdminAudit(
    adminEmail,
    "toggle_monetization",
    userId,
    "user",
    null,
    { monetized: previousUser.monetized, wasCurrentlyMonetized: isCurrentlyMonetized },
    { monetized: enabling ? "true" : "no", monetization_type: nextMonetizedType ?? null }
  );

  return NextResponse.json({ success: true, monetized: normalizedVal });
}

export async function handleResetClicks(adminEmail: string, userId: string, payload: any) {
  const parsedClicks = parseInt(String(payload?.clicks ?? 0), 10);
  if (!Number.isFinite(parsedClicks) || parsedClicks < 0) {
    return NextResponse.json({ error: "Invalid clicks value" }, { status: 400 });
  }
  const clicks = Math.max(0, parsedClicks);

  const { data: previousUser } = await supabaseAdmin
    .from("users")
    .select("monetization_clicks, email")
    .eq("id", userId)
    .maybeSingle();

  if (!previousUser) {
    return NextResponse.json({ error: "Target user not found" }, { status: 404 });
  }

  const { error } = await supabaseAdmin
    .from("users")
    .update({ monetization_clicks: clicks })
    .eq("id", userId);

  if (error) throw error;

  if (previousUser?.email) {
    await invalidateMonetizationAndClickCaches(previousUser.email, {
      clearProgressBuffer: true,
    });
  }

  await recordAdminAudit(
    adminEmail,
    "reset_monetization_clicks",
    userId,
    "user",
    `Monetization clicks updated to ${clicks}`,
    previousUser,
    { monetization_clicks: clicks }
  );

  return NextResponse.json({ success: true, clicks });
}

export async function handleUpdateUserProfile(adminEmail: string, userId: string, payload: any) {
  const {
    firstName,
    lastName,
    business_name,
    phone,
    state,
    country,
    location,
    bio,
    industry,
    interest,
    lifestyle,
    behavior,
    personality,
    gender,
    employment,
    atw_tier,
  } = payload || {};

  const { data: previousUser } = await supabaseAdmin
    .from("users")
    .select('id, email, "firstName", "lastName", business_name, phone, state, country, location, bio, industry, interest, lifestyle, behavior, personality, gender, employment, atw_tier')
    .eq("id", userId)
    .maybeSingle();

  if (!previousUser) {
    return NextResponse.json({ error: "Target user not found" }, { status: 404 });
  }

  const targetEmailLower = String(previousUser.email || "").toLowerCase().trim();
  const actorEmailLower = String(adminEmail || "").toLowerCase().trim();
  if (
    targetEmailLower &&
    targetEmailLower !== actorEmailLower &&
    (await isProtectedAdminAccount(targetEmailLower))
  ) {
    return NextResponse.json(
      { error: "Cannot modify another administrator account." },
      { status: 403 }
    );
  }

  const updates: Record<string, any> = {};
  if (firstName !== undefined) {
    const cleanFirst = typeof firstName === "string" ? firstName.trim() : "";
    updates.firstName = cleanFirst ? encryptSensitiveField(cleanFirst) : null;
  }
  if (lastName !== undefined) {
    const cleanLast = typeof lastName === "string" ? lastName.trim() : "";
    updates.lastName = cleanLast ? encryptSensitiveField(cleanLast) : null;
  }
  if (business_name !== undefined) updates.business_name = business_name?.trim() || null;
  if (phone !== undefined && !isMaskedPhoneNumber(phone)) {
    const cleanPhone = typeof phone === "string" ? phone.trim() : "";
    if (!cleanPhone) {
      updates.phone = null;
      updates.phone_hash = null;
    } else {
      const phoneCheck = validatePhoneNumberInput(cleanPhone, {
        defaultCountry:
          (typeof country === "string" && country.trim()) ||
          previousUser.country ||
          null,
        required: true,
      });
      if (!phoneCheck.ok) {
        return NextResponse.json({ error: phoneCheck.error }, { status: 400 });
      }
      updates.phone = encryptSensitiveField(phoneCheck.e164);
      updates.phone_hash = blindHashPII(phoneCheck.e164.replace(/\D/g, "")) || null;
    }
  }
  if (state !== undefined) updates.state = state?.trim() || null;
  if (country !== undefined) updates.country = country?.trim() || null;
  if (location !== undefined) updates.location = location?.trim() || null;
  if (bio !== undefined) updates.bio = bio?.trim() || null;
  if (industry !== undefined) updates.industry = industry || null;
  if (interest !== undefined) updates.interest = interest || null;
  if (lifestyle !== undefined) updates.lifestyle = lifestyle || null;
  if (behavior !== undefined) updates.behavior = behavior || null;
  if (personality !== undefined) updates.personality = personality || null;
  if (gender !== undefined) updates.gender = gender || null;
  if (employment !== undefined) updates.employment = employment || null;
  if (atw_tier !== undefined) updates.atw_tier = atw_tier || null;

  const { error } = await supabaseAdmin
    .from("users")
    .update(updates)
    .eq("id", userId);

  if (error) {
    if ((error as any).code === "23505") {
      return NextResponse.json(
        { error: "A user with this phone number or unique profile value already exists." },
        { status: 409 }
      );
    }
    throw error;
  }

  if (previousUser.email) {
    const { invalidateCachedProfile } = await import("../utils/cache");
    await invalidateCachedProfile(previousUser.email).catch(() => {});
  }

  await recordAdminAudit(
    adminEmail,
    "update_user_profile",
    userId,
    "user",
    "Admin updated user profile fields",
    {
      business_name: previousUser.business_name,
      state: previousUser.state,
      country: previousUser.country,
      location: previousUser.location,
      gender: previousUser.gender,
      employment: previousUser.employment,
      atw_tier: previousUser.atw_tier,
    },
    {
      updated_fields: Object.keys(updates),
    }
  );

  return NextResponse.json({ success: true, updated: Object.keys(updates) });
}

export async function handleUpdateSpecialRoles(adminEmail: string, userId: string, payload: any) {
  const { isCareer, isAffiliate, affiliateRole } = payload || {};
  const { data: previousUser } = await supabaseAdmin
    .from("users")
    .select("id, email, is_career, is_affiliate, affiliate_role, monetized")
    .eq("id", userId)
    .maybeSingle();

  if (!previousUser) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  if (await isProtectedAdminAccount(previousUser.email)) {
    return NextResponse.json(
      { error: "Cannot modify special roles for an administrator account." },
      { status: 403 }
    );
  }

  const updates: Record<string, any> = {
    is_career: Boolean(isCareer),
    is_affiliate: Boolean(isAffiliate),
    affiliate_role: isAffiliate ? String(affiliateRole || "Platform Affiliate").trim() : null,
  };

  if (updates.is_career || updates.is_affiliate) {
    updates.monetized = "true";
  }

  const { error } = await supabaseAdmin
    .from("users")
    .update(updates)
    .eq("id", userId);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  if (previousUser.email) {
    const { invalidateCachedProfile } = await import("@/lib/utils/cache");
    await invalidateCachedProfile(previousUser.email).catch(() => {});
    await invalidateAdminRbacCache(previousUser.email).catch(() => {});
  }
  const { invalidateAffiliateRosterCache } = await import("@/lib/affiliateEngine");
  invalidateAffiliateRosterCache();

  await recordAdminAudit(
    adminEmail,
    "update_special_roles",
    userId,
    "user",
    `Updated special roles: Career=${updates.is_career}, Affiliate=${updates.is_affiliate} (${updates.affiliate_role})`,
    previousUser,
    updates
  );

  return NextResponse.json({ success: true, updated: updates });
}

export async function handleToggleAgent(adminEmail: string, userId: string, payload: any) {
  const { makeAgent } = payload || {};
  const { data: targetUser } = await supabaseAdmin
    .from("users")
    .select("email, username")
    .eq("id", userId)
    .maybeSingle();

  if (!targetUser?.email) {
    return NextResponse.json({ error: "Target user not found" }, { status: 404 });
  }

  const userEmail = targetUser.email.toLowerCase().trim();
  if (await isProtectedAdminAccount(userEmail)) {
    return NextResponse.json(
      { error: "Cannot modify agent status for an administrator account." },
      { status: 403 }
    );
  }
  const shouldBeAgent = Boolean(makeAgent);

  if (shouldBeAgent) {
    const { registerUserAsAgent } = await import("@/lib/agentSystem");
    const regRes = await registerUserAsAgent(userEmail);
    if (regRes && regRes.success === false) {
      return NextResponse.json(
        { error: regRes.error || "Failed to grant agent status" },
        { status: regRes.statusCode || 500 }
      );
    }
  } else {
    const { error: revokeErr } = await supabaseAdmin
      .from("users")
      .update({ is_agent: false, agent_registered_at: null })
      .eq("email", userEmail);
    if (revokeErr) {
      console.error("❌ Failed to revoke agent status:", revokeErr.message || revokeErr);
      return NextResponse.json(
        { error: "Failed to revoke agent status" },
        { status: 500 }
      );
    }
    const { memoryAgentFlags, invalidateAgentCaches } = await import("@/lib/agent/agentCache");
    memoryAgentFlags.set(userEmail, { isAgent: false, registeredAt: null });
    const { isRedisReady } = await import("@/lib/redis");
    if (isRedisReady()) {
      await redisConnection.set(
        `agent:status:${userEmail}`,
        JSON.stringify({ isAgent: false, registeredAt: null }),
        "EX",
        86400 * 365
      ).catch(() => {});
      await redisConnection.del(`agent:net_cache:${userEmail}`).catch(() => {});
    }
    await invalidateAgentCaches([userEmail]).catch(() => {});
  }

  const { invalidateCachedProfile } = await import("../utils/cache");
  await invalidateCachedProfile(userEmail).catch(() => {});
  await invalidateAdminRbacCache(userEmail).catch(() => {});

  await recordAdminAudit(
    adminEmail,
    shouldBeAgent ? "grant_agent_status" : "revoke_agent_status",
    userId,
    "user",
    null,
    null,
    { is_agent: shouldBeAgent }
  );

  return NextResponse.json({ success: true, is_agent: shouldBeAgent });
}

export async function handleBanAgent(adminEmail: string, userId: string, payload: any) {
  const { banType, days, customUntil, reason, detachFollowers } = payload || {};
  const { data: targetUser } = await supabaseAdmin
    .from("users")
    .select("email, username")
    .eq("id", userId)
    .maybeSingle();

  if (!targetUser?.email) {
    return NextResponse.json({ error: "Target user not found" }, { status: 404 });
  }

  const userEmail = targetUser.email.toLowerCase().trim();
  if (await isProtectedAdminAccount(userEmail)) {
    return NextResponse.json(
      { error: "Cannot ban or restrict an administrator account." },
      { status: 403 }
    );
  }
  const { setAgentBan, removeAllAgentFollowers } = await import("../agentSystem");

  const normalizedBanType = String(banType || "perm").toLowerCase().trim();
  if (normalizedBanType !== "perm" && normalizedBanType !== "temp" && normalizedBanType !== "unban") {
    return NextResponse.json(
      { error: "Invalid banType. Allowed: perm, temp, unban." },
      { status: 400 }
    );
  }

  const MAX_TEMP_AGENT_BAN_DAYS = 3650;
  let computedBannedUntil: string | null = null;
  if (normalizedBanType === "perm") {
    computedBannedUntil = "2099-12-31T23:59:59.000Z";
  } else if (normalizedBanType === "temp") {
    if (customUntil) {
      const parsedMs = Date.parse(String(customUntil));
      if (Number.isNaN(parsedMs)) {
        return NextResponse.json({ error: "Invalid customUntil date" }, { status: 400 });
      }
      const deltaMs = parsedMs - Date.now();
      if (deltaMs <= 0 || deltaMs > MAX_TEMP_AGENT_BAN_DAYS * 86400000) {
        return NextResponse.json(
          { error: `customUntil must be in the future and within ${MAX_TEMP_AGENT_BAN_DAYS} days` },
          { status: 400 }
        );
      }
      computedBannedUntil = new Date(parsedMs).toISOString();
    } else if (days !== undefined && days !== null && days !== "") {
      const d = Number(days);
      if (!Number.isFinite(d) || d < 1 || d > MAX_TEMP_AGENT_BAN_DAYS) {
        return NextResponse.json(
          { error: `days must be a valid number between 1 and ${MAX_TEMP_AGENT_BAN_DAYS}` },
          { status: 400 }
        );
      }
      computedBannedUntil = new Date(Date.now() + d * 86400000).toISOString();
    } else {
      computedBannedUntil = new Date(Date.now() + 30 * 86400000).toISOString();
    }
  }

  await setAgentBan({
    email: userEmail,
    banType: normalizedBanType,
    bannedUntil: computedBannedUntil,
    reason: reason || "Violation of agency policies or user complaints",
  });

  if (detachFollowers && normalizedBanType !== "unban") {
    await removeAllAgentFollowers({
      agentEmail: userEmail,
      reason: `Agency ban enacted: ${reason || "Violation"}`,
    });
  }

  const { invalidateCachedProfile } = await import("../utils/cache");
  await invalidateCachedProfile(userEmail).catch(() => {});
  await invalidateAdminRbacCache(userEmail).catch(() => {});

  await recordAdminAudit(
    adminEmail,
    normalizedBanType === "unban" ? "lift_agent_ban" : "ban_agent",
    userId,
    "user",
    null,
    null,
    { banType: normalizedBanType, bannedUntil: computedBannedUntil, reason, detachFollowers }
  );

  return NextResponse.json({
    success: true,
    banned: normalizedBanType !== "unban",
    banType: normalizedBanType,
    bannedUntil: computedBannedUntil,
  });
}

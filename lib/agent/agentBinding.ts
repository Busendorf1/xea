import supabaseAdmin, * as dbAdminNs from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { decryptProfilePII } from "@/lib/security/piiCrypto";
import { checkIpSubnetRateLimit } from "@/lib/referralEngine";
import type { AdvertiserProfileData } from "@/components/ui/AdvertiserHoverCard";
import { StoredReferralEdge } from "./agentTypes";
import {
  getRedisValuesClusterSafe,
  memoryAgentFlags,
  memoryReferralEdges,
  invalidateAgentCaches,
} from "./agentCache";
import {
  resolveReferrerEmailByCode,
  checkIsUserAgent,
} from "./agentCore";

export function getSafeReadDb() {
  try {
    return dbAdminNs.supabaseReadOnly || supabaseAdmin;
  } catch {
    return supabaseAdmin;
  }
}

export async function bindUserToAgentByCode({
  refereeEmail,
  referralCode,
  ipAddress,
  deviceHash,
}: {
  refereeEmail: string;
  referralCode: string;
  ipAddress?: string;
  deviceHash?: string | null;
}): Promise<{
  success: boolean;
  referrerEmail?: string;
  error?: string;
  statusCode?: number;
  retryable?: boolean;
  alreadyBound?: boolean;
}> {
  const cleanReferee = refereeEmail.toLowerCase().trim();
  const cleanCode = referralCode.trim();
  if (!cleanReferee || !cleanCode) {
    return { success: false, error: "Missing parameters.", statusCode: 400 };
  }

  // Guard malformed deviceHash while allowing legitimate null/omitted server & cookie-less browser calls
  if (deviceHash !== undefined && deviceHash !== null) {
    if (typeof deviceHash !== "string" || !deviceHash.trim() || deviceHash.trim().length > 128) {
      return { success: false, error: "Invalid device identifier.", statusCode: 400 };
    }
  }

  // IP subnet rate-limiting parity with lib/referralEngine.ts (30/day per IPv4 /24 or IPv6 /64, fail-closed)
  const cleanIp = typeof ipAddress === "string" && ipAddress.trim() ? ipAddress.trim() : null;
  if (cleanIp) {
    const ipCheck = await checkIpSubnetRateLimit(cleanIp);
    if (ipCheck.unavailable) {
      return {
        success: false,
        error: "Referral service is temporarily unavailable. Please try again shortly.",
        statusCode: 503,
        retryable: true,
      };
    }
    if (!ipCheck.allowed) {
      return {
        success: false,
        error: "Daily referral limit reached from this network. Please try again tomorrow.",
        statusCode: 429,
        retryable: true,
      };
    }
  }

  const referrerEmail = await resolveReferrerEmailByCode(cleanCode);
  if (!referrerEmail) {
    return { success: false, error: "Invalid referral code.", statusCode: 400 };
  }

  if (referrerEmail === cleanReferee) {
    return { success: false, error: "You cannot refer your own account.", statusCode: 400 };
  }

  // Block circular referrals (A <-> B) so two accounts cannot mutually farm agent commission
  try {
    const { data: reverseEdge, error: reverseErr } = await supabaseAdmin
      .from("referrals")
      .select("id")
      .eq("referrer_email", cleanReferee)
      .eq("referee_email", referrerEmail)
      .maybeSingle();
    if (reverseErr) {
      console.error("❌ Reverse referral lookup error:", reverseErr);
      return {
        success: false,
        error: "Something went wrong, please try again.",
        statusCode: 503,
        retryable: true,
      };
    }
    if (reverseEdge) {
      return { success: false, error: "Circular referrals are not permitted.", statusCode: 400 };
    }
  } catch (err) {
    console.error("❌ Unexpected reverse referral lookup error:", err);
    return {
      success: false,
      error: "Something went wrong, please try again.",
      statusCode: 503,
      retryable: true,
    };
  }

  // Block banned/revoked referrers while allowing active regular users & agents to invite followers
  const referrerStatus = await checkIsUserAgent(referrerEmail);
  if (referrerStatus.lookupFailed) {
    return {
      success: false,
      error: "Something went wrong, please try again.",
      statusCode: 503,
      retryable: true,
    };
  }
  if (referrerStatus.isBanned) {
    return { success: false, error: "This referral link is currently unavailable.", statusCode: 400 };
  }

  let existingReferrerEmail: string | null = null;
  let existingTotalCommissionEarned = 0;
  try {
    const { data: existingRef, error: existingErr } = await supabaseAdmin
      .from("referrals")
      .select("id, referrer_email, status, opt_out_status, is_opted_out, total_commission_earned")
      .eq("referee_email", cleanReferee)
      .maybeSingle();

    if (existingErr) {
      console.error("❌ Existing referral lookup error:", existingErr);
      return {
        success: false,
        error: "Something went wrong, please try again.",
        statusCode: 503,
        retryable: true,
      };
    }

    if (existingRef) {
      existingReferrerEmail = String(existingRef.referrer_email || "").toLowerCase().trim() || null;
      existingTotalCommissionEarned = Math.max(0, Number(existingRef.total_commission_earned) || 0);
      if (
        existingRef.is_opted_out !== true &&
        existingRef.status !== "opted_out" &&
        existingRef.opt_out_status !== "accepted" &&
        existingRef.opt_out_status !== "forced"
      ) {
        return {
          success: true,
          alreadyBound: true,
          referrerEmail: existingReferrerEmail || undefined,
        };
      }
      // Never reset opted-out referral history back to pending / interactions_count: 0 / created_at: nowIso
      return {
        success: false,
        error: "This account has previously opted out of referrals and cannot be re-bound.",
        statusCode: 409,
      };
    }
  } catch (err) {
    console.error("❌ Unexpected existing referral lookup error:", err);
    return {
      success: false,
      error: "Something went wrong, please try again.",
      statusCode: 503,
      retryable: true,
    };
  }

  // Never fabricate a fake hash from the email address (which defeats same-device sybil detection).
  // Use only a real device fingerprint hash supplied by the caller, or NULL when unavailable.
  const cleanDeviceHash =
    typeof deviceHash === "string" && deviceHash.trim()
      ? deviceHash.trim().slice(0, 128)
      : null;

  if (cleanDeviceHash) {
    try {
      const { data: dupDevice, error: dupErr } = await supabaseAdmin
        .from("referrals")
        .select("referee_email")
        .eq("device_hash", cleanDeviceHash)
        .limit(1)
        .maybeSingle();

      if (dupErr) {
        console.error("❌ Referral duplicate-device lookup error:", dupErr);
        return {
          success: false,
          error: "Something went wrong, please try again.",
          statusCode: 503,
          retryable: true,
        };
      }

      if (dupDevice && String(dupDevice.referee_email || "").toLowerCase().trim() !== cleanReferee) {
        return {
          success: false,
          error: "This device has already been registered with a referral.",
          statusCode: 409,
        };
      }
    } catch (err) {
      console.error("❌ Unexpected duplicate-device lookup error:", err);
      return {
        success: false,
        error: "Something went wrong, please try again.",
        statusCode: 503,
        retryable: true,
      };
    }
  }

  const { isAgent: isRefereeAlreadyAgent } = await checkIsUserAgent(cleanReferee);
  const initialRate = isRefereeAlreadyAgent ? 0.02 : 0.01;
  const nowIso = new Date().toISOString();

  const preservedCommission =
    existingReferrerEmail === referrerEmail ? existingTotalCommissionEarned : 0.0;

  try {
    // ignoreDuplicates: true emits ON CONFLICT (referee_email) DO NOTHING so concurrent races never reset opted-out rows.
    // Select back referrer_email when supported so a losing concurrent request never hijacks users.referred_by, caches, or notifications.
    const upsertPayload = {
      referrer_email: referrerEmail,
      referee_email: cleanReferee,
      device_hash: cleanDeviceHash,
      ip_address: cleanIp,
      status: "pending",
      interactions_count: 0,
      commission_rate: initialRate,
      total_commission_earned: preservedCommission,
      is_opted_out: false,
      opt_out_status: "none",
      opt_out_requested_by: null,
      opt_out_requested_at: null,
      created_at: nowIso,
      qualified_at: null,
    };
    const executeUpsert = async (payload: Record<string, any>) => {
      const chain: any = supabaseAdmin
        .from("referrals")
        .upsert(payload, { onConflict: "referee_email", ignoreDuplicates: true });
      if (chain && typeof chain.select === "function") {
        const res = await chain.select("referrer_email").maybeSingle();
        return { data: res?.data ?? null, error: res?.error ?? null, checkedRow: true };
      }
      const res = await chain;
      return { data: res?.data ?? null, error: res?.error ?? null, checkedRow: false };
    };

    let upsertRes = await executeUpsert(upsertPayload);
    if (upsertRes.error) {
      if (upsertRes.error.code === "23505") {
        return {
          success: false,
          error: "This device or account has already been registered with a referral.",
          statusCode: 409,
        };
      }

      const isMissingColErr = /column .* does not exist|schema cache/i.test(
        String(upsertRes.error.message || "")
      );
      if (!isMissingColErr) {
        console.error("❌ Failed to upsert referral binding:", upsertRes.error);
        return {
          success: false,
          error: "Something went wrong, please try again.",
          statusCode: 503,
          retryable: true,
        };
      }

      upsertRes = await executeUpsert({
        referrer_email: referrerEmail,
        referee_email: cleanReferee,
        device_hash: cleanDeviceHash,
        ip_address: cleanIp,
        status: "pending",
        interactions_count: 0,
      });

      if (upsertRes.error) {
        if (upsertRes.error.code === "23505") {
          return {
            success: false,
            error: "This device or account has already been registered with a referral.",
            statusCode: 409,
          };
        }
        console.error("❌ Fallback referral binding upsert failed:", upsertRes.error);
        return {
          success: false,
          error: "Something went wrong, please try again.",
          statusCode: 503,
          retryable: true,
        };
      }
    }

    if (upsertRes.checkedRow && !upsertRes.data) {
      const { data: winner } = await supabaseAdmin
        .from("referrals")
        .select("referrer_email, status, opt_out_status, is_opted_out")
        .eq("referee_email", cleanReferee)
        .maybeSingle();
      if (
        winner &&
        (winner.is_opted_out === true ||
          winner.status === "opted_out" ||
          winner.opt_out_status === "accepted" ||
          winner.opt_out_status === "forced")
      ) {
        return {
          success: false,
          error: "This account has previously opted out of referrals and cannot be re-bound.",
          statusCode: 409,
        };
      }
      return {
        success: true,
        alreadyBound: true,
        referrerEmail: winner?.referrer_email
          ? String(winner.referrer_email).toLowerCase().trim()
          : undefined,
      };
    }
  } catch (err) {
    console.error("❌ Unexpected referral binding upsert error:", err);
    return {
      success: false,
      error: "Something went wrong, please try again.",
      statusCode: 503,
      retryable: true,
    };
  }

  try {
    const userUpdBase: any = supabaseAdmin
      .from("users")
      .update({ referred_by: referrerEmail })
      .eq("email", cleanReferee);
    const { error: userUpdErr } = await (
      typeof userUpdBase?.is === "function" ? userUpdBase.is("referred_by", null) : userUpdBase
    );
    if (userUpdErr) {
      console.error("❌ Failed to update users.referred_by in agentBinding:", userUpdErr);
      try {
        const delChain: any = supabaseAdmin.from("referrals");
        if (typeof delChain?.delete === "function") {
          await delChain
            .delete()
            .eq("referee_email", cleanReferee)
            .eq("referrer_email", referrerEmail);
        }
      } catch {}
      await invalidateAgentCaches([cleanReferee, referrerEmail]).catch(() => {});
      return {
        success: false,
        error: "Something went wrong, please try again.",
        statusCode: 503,
        retryable: true,
      };
    }
  } catch (userUpdErr) {
    console.error("❌ Unexpected users.referred_by update error in agentBinding:", userUpdErr);
    try {
      const delChain: any = supabaseAdmin.from("referrals");
      if (typeof delChain?.delete === "function") {
        await delChain
          .delete()
          .eq("referee_email", cleanReferee)
          .eq("referrer_email", referrerEmail);
      }
    } catch {}
    await invalidateAgentCaches([cleanReferee, referrerEmail]).catch(() => {});
    return {
      success: false,
      error: "Something went wrong, please try again.",
      statusCode: 503,
      retryable: true,
    };
  }

  const edge: StoredReferralEdge = {
    referrerEmail,
    refereeEmail: cleanReferee,
    commissionRate: initialRate,
    totalCommissionEarned: preservedCommission,
    optOutStatus: "none",
    optOutRequestedAt: null,
    createdAt: nowIso,
  };
  memoryReferralEdges.set(cleanReferee, edge);

  if (isRedisReady()) {
    await Promise.all([
      redisConnection.set(`agent:edge:${cleanReferee}`, JSON.stringify(edge), "EX", 86400 * 365).catch(() => {}),
      redisConnection.sadd(`agent:downline:${referrerEmail}`, cleanReferee).catch(() => {}),
      redisConnection.expire(`agent:downline:${referrerEmail}`, 600).catch(() => {}),
    ]);
  }

  // Notify upline agent of new follower joined (deduped so retries/re-binds don't spam notifications)
  if (existingReferrerEmail !== referrerEmail) {
    try {
      let shouldNotify = true;
      if (isRedisReady()) {
        const dedupeRes = await redisConnection
          .set(`agent:join_notif:${referrerEmail}:${cleanReferee}`, "1", "EX", 86400, "NX")
          .catch(() => "OK");
        if (dedupeRes !== "OK") {
          shouldNotify = false;
        }
      }

      if (shouldNotify) {
        const { data: refUserRaw } = await supabaseAdmin
          .from("users")
          .select('username, "firstName", "lastName"')
          .eq("email", cleanReferee)
          .maybeSingle();
        const refUser = refUserRaw ? decryptProfilePII(refUserRaw) || refUserRaw : null;
        const cleanHandle =
          typeof refUser?.username === "string"
            ? refUser.username.replace(/^@+/, "").trim()
            : "";
        const safeFirst =
          typeof refUser?.firstName === "string" && !/^enc:v\d+:/i.test(refUser.firstName.trim())
            ? refUser.firstName.trim()
            : "";
        const safeLast =
          typeof refUser?.lastName === "string" && !/^enc:v\d+:/i.test(refUser.lastName.trim())
            ? refUser.lastName.trim()
            : "";
        const displayName =
          cleanHandle && !cleanHandle.includes("@") && !/^enc:v\d+:/i.test(cleanHandle)
            ? `@${cleanHandle}`
            : `${safeFirst} ${safeLast}`.trim() || "A new member";
        const notifTitle = "New Follower Joined Your Network";
        const notifMessage = `${displayName} has joined using your referral code. You will earn ${Math.round(initialRate * 100)}% commission on their qualified ad earnings.`;

        const { data: existingNotif, error: notifLookupErr } = await supabaseAdmin
          .from("notifications")
          .select("id")
          .eq("user_email", referrerEmail)
          .eq("title", notifTitle)
          .eq("message", notifMessage)
          .limit(1)
          .maybeSingle();

        if (!notifLookupErr && !existingNotif) {
          const { error: notifInsertErr } = await supabaseAdmin.from("notifications").insert({
            user_email: referrerEmail,
            title: notifTitle,
            message: notifMessage,
          });
          if (notifInsertErr) {
            console.warn("⚠️ Failed to insert new follower notification:", notifInsertErr);
          }
        }
      }
    } catch (notifErr) {
      console.warn("⚠️ Failed to send new follower notification:", notifErr);
    }
  }

  await invalidateAgentCaches([cleanReferee, referrerEmail]);

  return { success: true, referrerEmail };
}

/**
 * Batch fetches user display profiles and AdvertiserHoverCard metadata without exposing raw email
 */
export async function fetchUserDisplayMap(emails: string[]): Promise<
  Record<
    string,
    {
      username: string;
      displayName: string;
      profileImage: string | null;
      profile: AdvertiserProfileData;
      isAgent: boolean;
      missing?: boolean;
    }
  >
> {
  const result: Record<
    string,
    {
      username: string;
      displayName: string;
      profileImage: string | null;
      profile: AdvertiserProfileData;
      isAgent: boolean;
      /** True only when the DB lookup succeeded and no account exists (deleted user). */
      missing?: boolean;
    }
  > = {};
  let dbLookupSucceeded = false;

  const uniqueEmails = Array.from(new Set(emails.map((e) => e.toLowerCase().trim()).filter(Boolean)));
  if (uniqueEmails.length === 0) return result;

  const redisAgentFlagMap = new Map<string, boolean>();
  if (isRedisReady()) {
    try {
      const rawStatuses = await getRedisValuesClusterSafe(
        uniqueEmails.map((e) => `agent:status:${e}`)
      );
      uniqueEmails.forEach((e, idx) => {
        const raw = rawStatuses[idx];
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            if (typeof parsed?.isAgent === "boolean") {
              redisAgentFlagMap.set(e, parsed.isAgent);
            }
          } catch {}
        }
      });
    } catch {}
  }

  try {
    const readDb = getSafeReadDb();
    const selectCols =
      'email, username, "firstName", "lastName", business_name, "profileImage", bio, location, country, monetized, monetization_clicks, created_at, gender, is_agent, is_career, is_affiliate, affiliate_role';
    const { fetchActiveDeactivatedEmailSet } = await import("@/lib/security/deactivatedTombstone");
    const [{ data: rows, error }, deactRes] = await Promise.all([
      readDb.from("users").select(selectCols).in("email", uniqueEmails),
      fetchActiveDeactivatedEmailSet(readDb, uniqueEmails).then(
        (r) => r,
        () => ({ set: new Set<string>(), errored: false })
      ),
    ]);

    if (!error && Array.isArray(rows)) dbLookupSucceeded = true;
    const finalRows: any[] = !error && Array.isArray(rows) ? [...rows] : [];

    // Check bounded active deactivated_users set so deactivated accounts never surface
    // in follower lists while rejoined users (rejoined_at IS NOT NULL) stay visible.
    const deactivatedSet = deactRes.set;

    for (const rawRow of finalRows as any[]) {
      const r = decryptProfilePII(rawRow) || rawRow;
      const e = String(r.email || "").toLowerCase().trim();
      if (!e || deactivatedSet.has(e)) continue;
      const cleanHandle = String(r.username || e)
        .split("@")[0]
        .replace(/^@/, "")
        .trim();
      const fullName =
        r.business_name && String(r.business_name).trim()
          ? String(r.business_name).trim()
          : `${r.firstName || ""} ${r.lastName || ""}`.trim() || cleanHandle;
      const isAgentFlag =
        typeof r.is_agent === "boolean" && r.is_agent
          ? true
          : redisAgentFlagMap.has(e)
          ? Boolean(redisAgentFlagMap.get(e))
          : Boolean(memoryAgentFlags.get(e)?.isAgent);
      const isMonetized =
        r.monetized === true ||
        r.monetized === "true" ||
        r.monetized === "yes" ||
        r.monetized === "1" ||
        Number(r.monetization_clicks || 0) >= 500;

      result[e] = {
        username: cleanHandle,
        displayName: fullName,
        profileImage: r.profileImage || null,
        isAgent: isAgentFlag,
        profile: {
          business_name: r.business_name || undefined,
          firstName: r.firstName || undefined,
          lastName: r.lastName || undefined,
          username: cleanHandle,
          profileImage: r.profileImage || undefined,
          bio: r.bio || undefined,
          location: r.location && r.location !== "PLACEHOLDER" ? r.location : undefined,
          country: r.country && r.country !== "PLACEHOLDER" ? r.country : undefined,
          monetized: isMonetized,
          created_at: r.created_at || undefined,
          gender: r.gender || null,
          is_career: Boolean(r.is_career),
          is_affiliate: Boolean(r.is_affiliate),
          affiliate_role: r.affiliate_role || null,
        },
      };
    }
  } catch {}

  for (const e of uniqueEmails) {
    if (!result[e]) {
      const fallbackName = e.split("@")[0];
      result[e] = {
        username: fallbackName,
        displayName: fallbackName,
        profileImage: null,
        missing: dbLookupSucceeded,
        isAgent: Boolean(memoryAgentFlags.get(e)?.isAgent),
        profile: {
          username: fallbackName,
          firstName: fallbackName,
        },
      };
    }
  }

  return result;
}

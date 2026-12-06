import crypto from "crypto";
import supabaseAdmin, * as dbAdminNs from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { decryptProfilePII } from "@/lib/security/piiCrypto";
import type { AdvertiserProfileData } from "@/components/ui/AdvertiserHoverCard";
import { StoredReferralEdge } from "./agentTypes";
import {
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
}: {
  refereeEmail: string;
  referralCode: string;
  ipAddress?: string;
}): Promise<{ success: boolean; referrerEmail?: string; error?: string }> {
  const cleanReferee = refereeEmail.toLowerCase().trim();
  const cleanCode = referralCode.trim();
  if (!cleanReferee || !cleanCode) {
    return { success: false, error: "Missing parameters." };
  }

  const referrerEmail = await resolveReferrerEmailByCode(cleanCode);
  if (!referrerEmail) {
    return { success: false, error: "Invalid referral code." };
  }

  if (referrerEmail === cleanReferee) {
    return { success: false, error: "You cannot refer your own account." };
  }

  // Block circular referrals (A <-> B) so two accounts cannot mutually farm agent commission
  try {
    const { data: reverseEdge } = await supabaseAdmin
      .from("referrals")
      .select("id")
      .eq("referrer_email", cleanReferee)
      .eq("referee_email", referrerEmail)
      .maybeSingle();
    if (reverseEdge) {
      return { success: false, error: "Circular referrals are not permitted." };
    }
  } catch {}

  // Block banned/revoked referrers while allowing active regular users & agents to invite followers
  const referrerStatus = await checkIsUserAgent(referrerEmail);
  if (referrerStatus.isBanned) {
    return { success: false, error: "This referral link is currently unavailable." };
  }

  try {
    const { data: existingRef } = await supabaseAdmin
      .from("referrals")
      .select("id, referrer_email, status, opt_out_status, is_opted_out")
      .eq("referee_email", cleanReferee)
      .maybeSingle();

    if (
      existingRef &&
      existingRef.is_opted_out !== true &&
      existingRef.status !== "opted_out" &&
      existingRef.opt_out_status !== "accepted" &&
      existingRef.opt_out_status !== "forced"
    ) {
      return {
        success: true,
        referrerEmail: String(existingRef.referrer_email || "").toLowerCase().trim(),
      };
    }
  } catch {}

  const { isAgent: isRefereeAlreadyAgent } = await checkIsUserAgent(cleanReferee);
  const initialRate = isRefereeAlreadyAgent ? 0.02 : 0.01;
  const nowIso = new Date().toISOString();
  const deviceHash = `web_${crypto.createHash("sha256").update(cleanReferee).digest("hex").slice(0, 20)}`;

  try {
    const { error: upsertErr } = await supabaseAdmin.from("referrals").upsert(
      {
        referrer_email: referrerEmail,
        referee_email: cleanReferee,
        device_hash: deviceHash,
        ip_address: ipAddress || null,
        status: "qualified",
        interactions_count: 5,
        commission_rate: initialRate,
        total_commission_earned: 0.0,
        is_opted_out: false,
        opt_out_status: "none",
        opt_out_requested_at: null,
        created_at: nowIso,
        qualified_at: nowIso,
      },
      { onConflict: "referee_email" }
    );

    if (upsertErr) {
      await supabaseAdmin.from("referrals").upsert(
        {
          referrer_email: referrerEmail,
          referee_email: cleanReferee,
          device_hash: deviceHash,
          ip_address: ipAddress || null,
          status: "qualified",
          interactions_count: 5,
        },
        { onConflict: "referee_email" }
      );
    }
  } catch {}

  try {
    await supabaseAdmin.from("users").update({ referred_by: referrerEmail }).eq("email", cleanReferee);
  } catch {}

  const edge: StoredReferralEdge = {
    referrerEmail,
    refereeEmail: cleanReferee,
    commissionRate: initialRate,
    totalCommissionEarned: 0,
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

  // Notify upline agent of new follower joined
  try {
    const { data: refUser } = await supabaseAdmin
      .from("users")
      .select("username, firstName, lastName")
      .eq("email", cleanReferee)
      .maybeSingle();
    const displayName = refUser?.username
      ? `@${refUser.username.replace(/^@/, "")}`
      : `${refUser?.firstName || ""} ${refUser?.lastName || ""}`.trim() || cleanReferee;

    await supabaseAdmin.from("notifications").insert({
      user_email: referrerEmail,
      title: "New Follower Joined Your Network",
      message: `${displayName} has joined using your referral code. You will earn ${Math.round(initialRate * 100)}% commission on their qualified ad earnings.`,
    });
  } catch (notifErr) {
    console.warn("⚠️ Failed to send new follower notification:", notifErr);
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
      const rawStatuses = await redisConnection.mget(uniqueEmails.map((e) => `agent:status:${e}`));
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
    const [{ data: rows, error }, deactRes] = await Promise.all([
      readDb.from("users").select(selectCols).in("email", uniqueEmails),
      readDb
        .from("deactivated_users")
        .select("email")
        .in("email", uniqueEmails)
        .then((r: any) => r, () => ({ data: [] })),
    ]);

    if (!error && Array.isArray(rows)) dbLookupSucceeded = true;
    const finalRows: any[] = !error && Array.isArray(rows) ? [...rows] : [];

    // Check bounded deactivated_users set so deactivated accounts never surface in follower lists
    const deactivatedSet = new Set<string>();
    const deactRows = (deactRes as any)?.data;
    if (Array.isArray(deactRows)) {
      for (const d of deactRows) {
        const de = String(d?.email || "").toLowerCase().trim();
        if (de) deactivatedSet.add(de);
      }
    }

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

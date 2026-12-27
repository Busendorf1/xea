import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { StoredReferralEdge } from "./agentTypes";
import {
  memoryAgentFlags,
  memoryCodeToEmail,
  memoryReferralEdges,
  invalidateAgentCaches,
} from "./agentCache";
import {
  ensureUserReferralCode,
  generateDeterministicCode,
  generateRandomReferralCode,
  l1MissedCodeCache,
  resolveReferrerEmailByCode,
} from "./agentCodes";
import {
  checkAgencyStatusChangeRateLimit,
  l1AgencyToggleHistory,
  mapOptOutToDbStatus,
  recordAgencyStatusChange,
  resolveOptOutFromDbRow,
  setAgentBan,
  updateReferralOptOutInDb,
} from "./agentStatusAndSanctions";

export {
  generateRandomReferralCode,
  generateDeterministicCode,
  ensureUserReferralCode,
  resolveReferrerEmailByCode,
  l1AgencyToggleHistory,
  checkAgencyStatusChangeRateLimit,
  recordAgencyStatusChange,
  resolveOptOutFromDbRow,
  mapOptOutToDbStatus,
  updateReferralOptOutInDb,
  setAgentBan,
};

export async function checkIsUserAgent(
  email: string,
  options?: { bypassCache?: boolean }
): Promise<{
  isAgent: boolean;
  registeredAt: string | null;
  isBanned: boolean;
  bannedUntil: string | null;
  banReason: string | null;
  lookupFailed?: boolean;
}> {
  const cleanEmail = email.toLowerCase().trim();
  const bypassCache = Boolean(options?.bypassCache);

  // 1. Check Redis for active agent ban
  if (isRedisReady()) {
    try {
      const banRaw = await redisConnection.get(`agent:ban:${cleanEmail}`);
      if (banRaw) {
        const banData = JSON.parse(banRaw);
        if (banData && banData.banned) {
          const banUntilMs = banData.bannedUntil ? new Date(banData.bannedUntil).getTime() : 0;
          if (banUntilMs > Date.now()) {
            return {
              isAgent: false,
              registeredAt: null,
              isBanned: true,
              bannedUntil: banData.bannedUntil,
              banReason: banData.reason || null,
            };
          }
        }
      }
    } catch {}
  }

  // 2. Check Redis & L1 cache for agent status unless caller requested authoritative DB read
  if (!bypassCache) {
    if (isRedisReady()) {
      try {
        const raw = await redisConnection.get(`agent:status:${cleanEmail}`);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed.isAgent === "boolean") {
            return {
              isAgent: parsed.isBanned ? false : parsed.isAgent,
              registeredAt: parsed.registeredAt || null,
              isBanned: Boolean(parsed.isBanned),
              bannedUntil: parsed.bannedUntil || null,
              banReason: parsed.banReason || null,
            };
          }
        }
      } catch {}
    }

    const mem = memoryAgentFlags.get(cleanEmail);
    if (mem) {
      const isBanned = Boolean(mem.isBanned && mem.bannedUntil && new Date(mem.bannedUntil).getTime() > Date.now());
      return {
        isAgent: isBanned ? false : mem.isAgent,
        registeredAt: mem.registeredAt,
        isBanned,
        bannedUntil: mem.bannedUntil || null,
        banReason: mem.banReason || null,
      };
    }
  }

  try {
    let row: any = null;
    const { data, error } = await supabaseAdmin
      .from("users")
      .select("is_agent, agent_registered_at, agent_banned_until, agent_ban_reason")
      .eq("email", cleanEmail)
      .maybeSingle();

    if (!error) {
      row = data;
    } else {
      const errCode = String((error as any)?.code || "").toUpperCase();
      const errMsg = String((error as any)?.message || "").toLowerCase();
      const isMissingBanCol =
        errCode === "42703" ||
        errCode === "PGRST204" ||
        ((errMsg.includes("does not exist") || errMsg.includes("could not find")) &&
          errMsg.includes("agent_ban"));
      if (!isMissingBanCol) {
        console.error("❌ checkIsUserAgent DB lookup failed (never failing open):", error);
        return {
          isAgent: false,
          registeredAt: null,
          isBanned: false,
          bannedUntil: null,
          banReason: null,
          lookupFailed: true,
        };
      }
      const fallback = await supabaseAdmin
        .from("users")
        .select("is_agent, agent_registered_at")
        .eq("email", cleanEmail)
        .maybeSingle();
      if (fallback.error) {
        console.error("❌ checkIsUserAgent fallback DB lookup failed:", fallback.error);
        return {
          isAgent: false,
          registeredAt: null,
          isBanned: false,
          bannedUntil: null,
          banReason: null,
          lookupFailed: true,
        };
      }
      row = fallback.data;
    }

    if (row) {
      const isBanned = Boolean(row.agent_banned_until && new Date(row.agent_banned_until).getTime() > Date.now());
      const isAgent = isBanned ? false : Boolean(row.is_agent);
      const res = {
        isAgent,
        registeredAt: row.agent_registered_at || null,
        isBanned,
        bannedUntil: isBanned ? row.agent_banned_until : null,
        banReason: isBanned ? row.agent_ban_reason : null,
      };
      memoryAgentFlags.set(cleanEmail, res);
      if (isRedisReady()) {
        await redisConnection.set(`agent:status:${cleanEmail}`, JSON.stringify(res), "EX", 3600).catch(() => {});
      }
      return res;
    }

    if (bypassCache) {
      memoryAgentFlags.delete(cleanEmail);
    }
  } catch (err) {
    console.error("❌ checkIsUserAgent unexpected error:", err);
    return {
      isAgent: false,
      registeredAt: null,
      isBanned: false,
      bannedUntil: null,
      banReason: null,
      lookupFailed: true,
    };
  }

  return { isAgent: false, registeredAt: null, isBanned: false, bannedUntil: null, banReason: null };
}

export async function registerUserAsAgent(email: string): Promise<{
  success: boolean;
  referralCode: string;
  registeredAt: string;
  alreadyAgent?: boolean;
  statusCode?: number;
  error?: string;
}> {
  const cleanEmail = email.toLowerCase().trim();
  const banStatus = await checkIsUserAgent(cleanEmail, { bypassCache: true });
  if (banStatus.lookupFailed) {
    return {
      success: false,
      statusCode: 503,
      referralCode: "",
      registeredAt: "",
      error: "Something went wrong, please try again.",
    };
  }
  if (banStatus.isBanned) {
    return {
      success: false,
      statusCode: 403,
      referralCode: "",
      registeredAt: "",
      error: `Agency privileges are currently suspended${banStatus.bannedUntil ? ` until ${new Date(banStatus.bannedUntil).toLocaleDateString()}` : ""}${banStatus.banReason ? ` (Reason: ${banStatus.banReason})` : ""}.`,
    };
  }

  // Short-circuit cleanly if user is already an active agent (never resend upline notification or overwrite code)
  if (banStatus.isAgent) {
    let existingCode = "";
    try {
      existingCode = await ensureUserReferralCode(cleanEmail);
    } catch (codeErr) {
      console.error("❌ Failed to ensure existing agent referral code:", codeErr);
      return {
        success: false,
        statusCode: 500,
        referralCode: "",
        registeredAt: "",
        error: "Something went wrong, please try again.",
      };
    }
    return {
      success: true,
      alreadyAgent: true,
      referralCode: existingCode,
      registeredAt: banStatus.registeredAt || new Date().toISOString(),
    };
  }

  const effectiveRegisteredAt = new Date().toISOString();

  // Preserve any existing referral_code (never overwrite existing codes!)
  let existingCode = "";
  try {
    const { data: existingRow } = await supabaseAdmin
      .from("users")
      .select("referral_code")
      .eq("email", cleanEmail)
      .maybeSingle();
    if (existingRow?.referral_code) {
      existingCode = String(existingRow.referral_code).toUpperCase().trim();
    }
  } catch {}

  let updatedRow: any = null;
  let assignedCode = existingCode;
  try {
    let updateErr: any = null;
    for (let attempt = 0; attempt < (existingCode ? 1 : 3); attempt++) {
      const candidateCode = existingCode || generateRandomReferralCode();
      const updatePayload: Record<string, any> = {
        is_agent: true,
        agent_registered_at: effectiveRegisteredAt,
        ...(existingCode ? {} : { referral_code: candidateCode }),
      };

      const primaryRes = await supabaseAdmin
        .from("users")
        .update(updatePayload)
        .eq("email", cleanEmail)
        .select('email, referral_code, username, "firstName", "lastName", business_name')
        .maybeSingle();

      updatedRow = primaryRes.data;
      updateErr = primaryRes.error;
      if (updateErr && /agent_registered_at|column .* does not exist/i.test(String(updateErr.message || ""))) {
        const fallbackPayload: Record<string, any> = {
          is_agent: true,
          ...(existingCode ? {} : { referral_code: candidateCode }),
        };
        const fallbackRes = await supabaseAdmin
          .from("users")
          .update(fallbackPayload)
          .eq("email", cleanEmail)
          .select('email, referral_code, username, "firstName", "lastName", business_name')
          .maybeSingle();
        updatedRow = fallbackRes.data;
        updateErr = fallbackRes.error;
      }

      if (!updateErr) {
        assignedCode = candidateCode;
        break;
      }
      if (updateErr.code !== "23505" && !String(updateErr.message || "").includes("duplicate")) {
        break;
      }
    }

    if (updateErr) {
      console.error("❌ Failed to persist agent registration in database:", updateErr.message);
      return {
        success: false,
        statusCode: 500,
        referralCode: "",
        registeredAt: "",
        error: "Something went wrong, please try again.",
      };
    }

    if (!updatedRow) {
      console.error("❌ Agent registration matched 0 user rows for email:", cleanEmail);
      return {
        success: false,
        statusCode: 404,
        referralCode: "",
        registeredAt: "",
        error: "User profile not found. Please complete your profile first.",
      };
    }
  } catch (dbEx: any) {
    console.error("❌ Database exception during agent registration:", dbEx?.message || dbEx);
    return {
      success: false,
      statusCode: 500,
      referralCode: "",
      registeredAt: "",
      error: "Something went wrong, please try again.",
    };
  }

  const referralCode = String(updatedRow?.referral_code || assignedCode || "")
    .toUpperCase()
    .trim();
  if (!referralCode) {
    console.error("❌ Agent registration succeeded without a persisted referral code:", cleanEmail);
    return {
      success: false,
      statusCode: 500,
      referralCode: "",
      registeredAt: "",
      error: "Something went wrong, please try again.",
    };
  }
  l1MissedCodeCache.delete(referralCode);
  memoryAgentFlags.set(cleanEmail, { isAgent: true, registeredAt: effectiveRegisteredAt });
  memoryCodeToEmail.set(referralCode, cleanEmail);

  let uplineEmail: string | null = null;
  const redisReady = isRedisReady();

  const [refResult, redisEdgeRaw] = await Promise.all([
    (async () => {
      try {
        const { data: refRow } = await supabaseAdmin
          .from("referrals")
          .select("*")
          .eq("referee_email", cleanEmail)
          .maybeSingle();

        const optOut = refRow ? resolveOptOutFromDbRow(refRow) : "none";
        if (
          refRow &&
          refRow.status !== "opted_out" &&
          optOut !== "accepted" &&
          optOut !== "forced"
        ) {
          const refUpline = refRow.referrer_email?.toLowerCase().trim() || null;
          await supabaseAdmin.from("referrals").update({ commission_rate: 0.02 }).eq("id", refRow.id);
          return refUpline;
        }
      } catch {}
      return null;
    })(),
    (async () => {
      if (!redisReady) return null;
      const pipe = typeof (redisConnection as any).pipeline === "function" ? redisConnection.pipeline() : null;
      if (
        pipe &&
        typeof (pipe as any).set === "function" &&
        typeof (pipe as any).get === "function" &&
        typeof (pipe as any).del === "function" &&
        typeof (pipe as any).exec === "function"
      ) {
        pipe.set(
          `agent:status:${cleanEmail}`,
          JSON.stringify({ isAgent: true, registeredAt: effectiveRegisteredAt }),
          "EX",
          86400 * 365
        );
        pipe.set(`agent:code:${referralCode}`, cleanEmail, "EX", 86400 * 90);
        pipe.del(`agent:net_cache:${cleanEmail}`);
        pipe.get(`agent:edge:${cleanEmail}`);
        const pipeRes = await pipe.exec().catch(() => null);
        return Array.isArray(pipeRes) ? ((pipeRes[3]?.[1] as string | null) ?? null) : null;
      }

      const [, , , edgeRaw] = await Promise.all([
        redisConnection
          .set(
            `agent:status:${cleanEmail}`,
            JSON.stringify({ isAgent: true, registeredAt: effectiveRegisteredAt }),
            "EX",
            86400 * 365
          )
          .catch(() => {}),
        redisConnection.set(`agent:code:${referralCode}`, cleanEmail, "EX", 86400 * 90).catch(() => {}),
        redisConnection.del(`agent:net_cache:${cleanEmail}`).catch(() => {}),
        redisConnection.get(`agent:edge:${cleanEmail}`).catch(() => null),
      ]);
      return edgeRaw;
    })(),
  ]);

  uplineEmail = refResult;

  const memEdge = memoryReferralEdges.get(cleanEmail);
  if (memEdge && memEdge.optOutStatus !== "accepted" && memEdge.optOutStatus !== "forced") {
    memEdge.commissionRate = 0.02;
    uplineEmail = uplineEmail || memEdge.referrerEmail;
  }

  let updatedEdgeJson: string | null = null;
  if (redisEdgeRaw) {
    try {
      const edge: StoredReferralEdge = JSON.parse(redisEdgeRaw);
      if (edge.optOutStatus !== "accepted" && edge.optOutStatus !== "forced") {
        edge.commissionRate = 0.02;
        uplineEmail = uplineEmail || edge.referrerEmail;
        updatedEdgeJson = JSON.stringify(edge);
      }
    } catch {}
  }

  const postTasks: Promise<unknown>[] = [
    invalidateAgentCaches([cleanEmail, uplineEmail]),
    invalidateCachedProfile(cleanEmail).catch(() => {}),
  ];

  if (redisReady && updatedEdgeJson) {
    postTasks.push(
      redisConnection.set(`agent:edge:${cleanEmail}`, updatedEdgeJson, "EX", 86400 * 365).catch(() => {})
    );
  }

  if (uplineEmail && uplineEmail !== cleanEmail) {
    const refereeDisplayName = updatedRow?.username
      ? `@${String(updatedRow.username).replace(/^@+/, "")}`
      : updatedRow?.business_name ||
        `${updatedRow?.firstName || ""} ${updatedRow?.lastName || ""}`.trim() ||
        cleanEmail;

    postTasks.push(
      Promise.resolve(
        supabaseAdmin.from("notifications").insert({
          user_email: uplineEmail,
          title: "Network Member Became an Agent (2% Commission Activated)",
          message: `${refereeDisplayName} in your network has registered as an Agent. Your commission on their personal ad earnings has increased from 1% to 2%. Whenever they view ads and earn, you will now receive 2% of their earnings (up from 1%).`,
        })
      ).catch((notifErr) => {
        console.warn("⚠️ Error creating agent upgrade notification:", notifErr);
      })
    );
  }

  await Promise.all(postTasks);

  return {
    success: true,
    referralCode,
    registeredAt: effectiveRegisteredAt,
  };
}

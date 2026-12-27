import { decryptSensitiveFieldEdge, encryptSensitiveFieldEdge } from "../_shared/crypto.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";

const AGENT_SHARD_FLUSH_COOLDOWN_SECONDS = 30;
const AGENT_SHARD_FLUSH_COOLDOWN_MS = AGENT_SHARD_FLUSH_COOLDOWN_SECONDS * 1000;
const MAX_SHARD_FLUSH_LOCAL_ENTRIES = 5000;
const localShardFlushCooldown = new Map<string, number>();

async function acquireEdgeAgentShardFlushSlot(emailLower: string): Promise<boolean> {
  const pipeRes = await upstashPipeline([
    ["SET", `agent:shard_flush_cd:${emailLower}`, "1", "EX", AGENT_SHARD_FLUSH_COOLDOWN_SECONDS, "NX"],
  ]);
  if (pipeRes && pipeRes[0] && !pipeRes[0].error) {
    return pipeRes[0].result === "OK" || pipeRes[0].result === 1 || pipeRes[0].result === true;
  }

  const now = Date.now();
  const prevExp = localShardFlushCooldown.get(emailLower);
  if (prevExp && prevExp > now) {
    return false;
  }
  if (localShardFlushCooldown.size >= MAX_SHARD_FLUSH_LOCAL_ENTRIES) {
    const oldest = localShardFlushCooldown.keys().next().value;
    if (oldest) localShardFlushCooldown.delete(oldest);
  }
  localShardFlushCooldown.set(emailLower, now + AGENT_SHARD_FLUSH_COOLDOWN_MS);
  return true;
}

async function deriveOpaqueEdgeInviteId(rowId: unknown, refEmail: string): Promise<string> {
  const cleanId = String(rowId || "").trim();
  if (cleanId && !cleanId.includes("@")) return cleanId;
  const secret = String(
    Deno.env.get("PII_ENCRYPTION_KEY") || Deno.env.get("AUTH0_SECRET") || "",
  ).trim();
  const enc = new TextEncoder();
  const payload = enc.encode(`invite:${refEmail.toLowerCase().trim()}`);
  if (secret) {
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, payload));
    return `inv_${Array.from(sig).slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
  return `inv_${Array.from(digest).slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function resolveOptOutFromRow(row: Record<string, unknown>): string {
  const status = String(row.status || "active").toLowerCase().trim();
  const optOutCol = String(row.opt_out_status || "").toLowerCase().trim();
  const reqBy = String(row.opt_out_requested_by || "").toLowerCase().trim();
  if (
    row.is_opted_out === true ||
    status === "opted_out" ||
    optOutCol === "accepted" ||
    optOutCol === "forced"
  ) {
    return "opted_out";
  }
  if (
    status === "req_remove" ||
    optOutCol === "agent_requested" ||
    ((status === "opt_out_requested" || status === "requested") && reqBy === "agent")
  ) {
    return "agent_requested";
  }
  if (
    status === "req_unfollow" ||
    optOutCol === "requested" ||
    status === "opt_out_requested" ||
    status === "requested"
  ) {
    return "requested";
  }
  if (status === "rej_unfollow" || optOutCol === "rejected") {
    return "rejected";
  }
  return "active";
}

const SAFE_EMAIL_FOR_FILTER = /^[^\s@,'"%()]+@[^\s@,'"%()]+$/;
const STRICT_ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

function encodeEdgeInviteCursor(createdAt: string, refereeEmail: string): string {
  return `${createdAt}::${refereeEmail.toLowerCase().trim()}`;
}

function decodeEdgeInviteCursor(cursor?: unknown): { createdAt: string; refereeEmail: string } | null {
  if (!cursor || typeof cursor !== "string") return null;
  const idx = cursor.indexOf("::");
  if (idx <= 0) return null;
  const createdAt = cursor.slice(0, idx).trim();
  const refereeEmail = cursor.slice(idx + 2).toLowerCase().trim();
  if (
    !createdAt ||
    !refereeEmail ||
    !STRICT_ISO_TIMESTAMP_RE.test(createdAt) ||
    Number.isNaN(Date.parse(createdAt)) ||
    !SAFE_EMAIL_FOR_FILTER.test(refereeEmail)
  ) {
    return null;
  }
  return { createdAt, refereeEmail };
}

export async function buildAgentNetworkResponse(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  emailLower: string,
  options?: { cursor?: string | null; limit?: number },
): Promise<Record<string, unknown>> {
  const decodedCursor = decodeEdgeInviteCursor(options?.cursor);
  const pageLimit = Math.max(1, Math.min(100, Number(options?.limit) || 50));

  const fetchEdgeUserRow = async () => {
    const primary = await supabase
      .from("users")
      .select("email, username, is_agent, agent_registered_at, agent_banned_until, referral_code, mutuals, mutual_count, agent_total_earned, agent_invites_count")
      .eq("email", emailLower)
      .maybeSingle();
    if (!primary?.error) return primary;
    const errCode = String((primary.error as { code?: unknown })?.code || "").toUpperCase();
    const errMsg = String((primary.error as { message?: unknown })?.message || "").toLowerCase();
    const isMissingBanCol =
      errCode === "42703" ||
      errCode === "PGRST204" ||
      ((errMsg.includes("does not exist") || errMsg.includes("could not find")) &&
        errMsg.includes("agent_ban"));
    if (!isMissingBanCol) return primary;
    return supabase
      .from("users")
      .select("email, username, is_agent, agent_registered_at, referral_code, mutuals, mutual_count, agent_total_earned, agent_invites_count")
      .eq("email", emailLower)
      .maybeSingle();
  };

  const { data: initialUserData } = await fetchEdgeUserRow();

  if (!initialUserData) {
    return { error: "User profile not found." };
  }

  let userData = initialUserData;
  const isBannedAgentInitial = Boolean(
    userData.agent_banned_until && new Date(String(userData.agent_banned_until)).getTime() > Date.now(),
  );
  const isEligibleForShardFlush =
    (!isBannedAgentInitial && Boolean(userData.is_agent)) || Number(userData.agent_invites_count || 0) > 0;
  const shouldFlushShards = isEligibleForShardFlush
    ? await acquireEdgeAgentShardFlushSlot(emailLower)
    : false;
  if (shouldFlushShards) {
    await Promise.resolve(
      supabase.rpc("flush_agent_commission_shards_atomic", {
        p_target_email: emailLower,
      }),
    ).catch(() => {});
  }

  const isBannedAgent = Boolean(
    userData.agent_banned_until && new Date(String(userData.agent_banned_until)).getTime() > Date.now(),
  );
  const isAgent = isBannedAgent ? false : Boolean(userData.is_agent);
  const referralCode = userData.referral_code || userData.username || "";

  let dlQuery = supabase
    .from("referrals")
    .select("id, referrer_email, referee_email, status, opt_out_status, is_opted_out, opt_out_requested_by, opt_out_requested_at, commission_rate, total_commission_earned, created_at")
    .eq("referrer_email", emailLower)
    .neq("status", "opted_out");

  if (decodedCursor) {
    dlQuery = dlQuery.or(
      `created_at.lt.${decodedCursor.createdAt},and(created_at.eq.${decodedCursor.createdAt},referee_email.lt.${decodedCursor.refereeEmail})`,
    );
  }

  const [dlRes, upRes, refreshedUserRes] = await Promise.all([
    dlQuery
      .order("created_at", { ascending: false })
      .order("referee_email", { ascending: false })
      .limit(pageLimit + 1),
    supabase
      .from("referrals")
      .select("id, referrer_email, referee_email, status, opt_out_status, is_opted_out, opt_out_requested_by, opt_out_requested_at, commission_rate, total_commission_earned, created_at")
      .eq("referee_email", emailLower)
      .limit(5),
    shouldFlushShards
      ? supabase
          .from("users")
          .select("email, username, is_agent, agent_registered_at, referral_code, mutuals, mutual_count, agent_total_earned, agent_invites_count")
          .eq("email", emailLower)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ]);

  if (refreshedUserRes?.data) {
    userData = refreshedUserRes.data;
  }

  const allDownlineRows = (dlRes.data || []) as Record<string, unknown>[];
  const hasMoreInvites = allDownlineRows.length > pageLimit;
  const rawDownlineRows = hasMoreInvites ? allDownlineRows.slice(0, pageLimit) : allDownlineRows;
  const lastRow = rawDownlineRows.length > 0 ? rawDownlineRows[rawDownlineRows.length - 1] : null;
  const nextCursor =
    hasMoreInvites && lastRow?.created_at && lastRow?.referee_email
      ? encodeEdgeInviteCursor(String(lastRow.created_at), String(lastRow.referee_email))
      : null;

  const activeDownlineRows = rawDownlineRows.filter((r) => {
    const refEmail = String(r.referee_email || "").toLowerCase().trim();
    return Boolean(refEmail) && refEmail !== emailLower && resolveOptOutFromRow(r) !== "opted_out";
  });

  const upRow = (upRes.data || []).find(
    (r: Record<string, unknown>) =>
      resolveOptOutFromRow(r) !== "opted_out" &&
      String(r.referrer_email || "").toLowerCase().trim() !== emailLower,
  );
  const hasActiveUp = Boolean(upRow && upRow.referrer_email);
  const upOpt = hasActiveUp ? resolveOptOutFromRow(upRow) : "active";

  const rawMutuals: string[] = Array.isArray(userData.mutuals)
    ? Array.from(
        new Set(
          userData.mutuals
            .map((m: unknown) => String(m || "").toLowerCase().trim())
            .filter(Boolean),
        ),
      )
    : [];

  const emailsToLookup = new Set<string>();
  for (const r of activeDownlineRows) {
    emailsToLookup.add(String(r.referee_email || "").toLowerCase().trim());
  }
  if (hasActiveUp && upRow.referrer_email) {
    emailsToLookup.add(String(upRow.referrer_email).toLowerCase().trim());
  }
  for (const m of rawMutuals) {
    emailsToLookup.add(m);
  }

  const profileMap: Record<string, Record<string, unknown>> = {};
  const deactivatedSet = new Set<string>();
  let dbLookupSucceeded = false;

  if (emailsToLookup.size > 0) {
    const lookupArr = Array.from(emailsToLookup);
    const chunkSize = 50;
    const chunks: string[][] = [];
    for (let i = 0; i < lookupArr.length; i += chunkSize) {
      chunks.push(lookupArr.slice(i, i + chunkSize));
    }
    const selectCols =
      'email, username, "firstName", "lastName", business_name, "profileImage", bio, location, country, monetized, monetization_clicks, created_at, gender, is_agent';
    const fetchAgentDeactChunk = async (chunk: string[]) => {
      const res = await supabase
        .from("deactivated_users")
        .select("email, reason, rejoined_at")
        .in("email", chunk);
      if (
        res?.error &&
        (String(res.error.code || "") === "42703" ||
          String(res.error.code || "") === "PGRST204" ||
          String(res.error.message || "").toLowerCase().includes("rejoined_at"))
      ) {
        return await supabase
          .from("deactivated_users")
          .select("email, reason")
          .in("email", chunk);
      }
      return res;
    };
    const [profChunkResults, deactChunkResults] = await Promise.all([
      Promise.all(chunks.map((chunk) => supabase.from("users").select(selectCols).in("email", chunk))),
      Promise.all(chunks.map((chunk) => fetchAgentDeactChunk(chunk))),
    ]);

    const profErr = profChunkResults.find((r) => r?.error)?.error || null;
    const profRows = profChunkResults.flatMap((r) => (Array.isArray(r?.data) ? r.data : []));
    const deactRows = deactChunkResults.flatMap((r) => (Array.isArray(r?.data) ? r.data : []));

    if (!profErr && profChunkResults.every((r) => Array.isArray(r?.data))) {
      dbLookupSucceeded = true;
    }
    for (const d of deactRows || []) {
      const row = d as { email?: string; reason?: unknown; rejoined_at?: unknown };
      const r = String(row.reason || "").toLowerCase().trim();
      const active =
        r === "admin_perm_banned" ||
        r === "perm_banned" ||
        r === "banned" ||
        row.rejoined_at === null ||
        row.rejoined_at === undefined ||
        row.rejoined_at === "";
      if (!active) continue;
      const de = String(row.email || "").toLowerCase().trim();
      if (de) deactivatedSet.add(de);
    }

    await Promise.all(
      (profRows || []).map(async (r: Record<string, unknown>) => {
        const e = String(r.email || "").toLowerCase().trim();
        if (!e || deactivatedSet.has(e)) return;
        const rawUname =
          typeof r.username === "string"
            ? r.username.trim().replace(/^@+/, "")
            : "";
        const handle = rawUname && !rawUname.includes("@") ? rawUname : "";
        const [firstNameRaw, lastNameRaw] = await Promise.all([
          typeof r.firstName === "string" ? decryptSensitiveFieldEdge(r.firstName) : Promise.resolve(""),
          typeof r.lastName === "string" ? decryptSensitiveFieldEdge(r.lastName) : Promise.resolve(""),
        ]);
        const firstName = firstNameRaw || "";
        const lastName = lastNameRaw || "";
        const fullName =
          r.business_name && String(r.business_name).trim()
            ? String(r.business_name).trim()
            : `${firstName} ${lastName}`.trim() || (handle ? `@${handle}` : "Member");
        const isMonetized =
          r.monetized === true ||
          ["true", "yes", "1", "t"].includes(String(r.monetized || "").toLowerCase()) ||
          Number(r.monetization_clicks || 0) >= 500;

        profileMap[e] = {
          username: handle,
          displayName: fullName,
          profileImage: r.profileImage || null,
          isAgent: Boolean(r.is_agent),
          profile: {
            business_name: r.business_name || undefined,
            firstName: firstName || undefined,
            lastName: lastName || undefined,
            username: handle,
            profileImage: r.profileImage || undefined,
            bio: r.bio || undefined,
            location: r.location && r.location !== "PLACEHOLDER" ? r.location : undefined,
            country: r.country && r.country !== "PLACEHOLDER" ? r.country : undefined,
            monetized: isMonetized,
            created_at: r.created_at || undefined,
            gender: r.gender || undefined,
          },
        };
      }),
    );
  }

  let totalAgentEarned = 0;
  let pendingOptOutRequestsCount = 0;

  const rawInvites = await Promise.all(
    activeDownlineRows.map(async (row: Record<string, unknown>, idx: number) => {
      const refEmail = String(row.referee_email || "").toLowerCase().trim();
      const isRefDeactivated =
        deactivatedSet.has(refEmail) || (dbLookupSucceeded && !profileMap[refEmail]);
      // Match Web lib/agent/agentNetwork.ts: exclude deleted/deactivated accounts from visible invites, invitesCount & earnings
      if (isRefDeactivated) {
        return null;
      }

      const earned = Math.round((Number(row.total_commission_earned) || 0) * 100) / 100;
      totalAgentEarned = Math.round((totalAgentEarned + earned) * 100) / 100;

      const prof = profileMap[refEmail] || {
        username: "",
        displayName: "Member",
        profileImage: null,
        isAgent: false,
        profile: { username: "" },
      };
      const optOut = resolveOptOutFromRow(row);
      if (optOut === "requested") pendingOptOutRequestsCount += 1;
      const isRefAgent = Boolean(prof.isAgent) || Number(row.commission_rate || 0) >= 0.02;
      let encryptedRefereeKey = "";
      try {
        encryptedRefereeKey = (await encryptSensitiveFieldEdge(refEmail)) || "";
      } catch {
        encryptedRefereeKey = "";
      }
      const inviteId = await deriveOpaqueEdgeInviteId(row.id, refEmail);

      return {
        id: prof.username || `member_${String(row.id || idx)}`,
        inviteId,
        refereeKey: encryptedRefereeKey,
        username: prof.username,
        displayName: prof.displayName,
        profileImage: prof.profileImage,
        profile: prof.profile,
        isAgent: isRefAgent,
        commissionRatePct: isRefAgent ? 2 : 1,
        earnedFromUser: earned,
        optOutStatus: optOut,
        optOutRequestedAt: row.opt_out_requested_at || null,
        joinedAt: row.created_at || new Date().toISOString(),
      };
    }),
  );
  const invites = rawInvites.filter((item): item is NonNullable<typeof item> => item !== null);

  let uplineAgent: Record<string, unknown> | null = null;
  if (hasActiveUp && upRow.referrer_email) {
    const upEmail = String(upRow.referrer_email).toLowerCase().trim();
    const isUpDeleted = deactivatedSet.has(upEmail) || (dbLookupSucceeded && !profileMap[upEmail]);
    if (!isUpDeleted) {
      const upProf = profileMap[upEmail] || {
        username: "",
        displayName: "Member",
        profileImage: null,
        isAgent: true,
        profile: { username: "" },
      };
      if (upOpt === "agent_requested") pendingOptOutRequestsCount += 1;
      uplineAgent = {
        username: upProf.username,
        displayName: upProf.displayName,
        profileImage: upProf.profileImage,
        profile: upProf.profile,
        isRefereeAgent: isAgent,
        deductionRatePct: isAgent ? 2 : 1,
        totalGainedFromMe:
          Math.round((Number(upRow.total_commission_earned) || 0) * 100) / 100,
        optOutStatus: upOpt,
        optOutRequestedAt: upRow.opt_out_requested_at || null,
        joinedAt: upRow.created_at || new Date().toISOString(),
      };
    }
  }

  const liveMutuals = rawMutuals.filter((mEmail) => {
    if (deactivatedSet.has(mEmail)) return false;
    if (dbLookupSucceeded && !profileMap[mEmail]) return false;
    return true;
  });

  const mutuals = liveMutuals.map((mEmail, idx) => {
    const mProf = profileMap[mEmail] || {
      username: "",
      displayName: "Member",
      profileImage: null,
      profile: { username: "" },
    };
    return {
      id: mProf.username || `mutual_${idx}`,
      username: mProf.username,
      displayName: mProf.displayName,
      profileImage: mProf.profileImage,
      profile: mProf.profile,
    };
  });

  const mutualsCount =
    liveMutuals.length < rawMutuals.length
      ? mutuals.length
      : Math.max(Number(userData.mutual_count || 0), mutuals.length);
  const preAggInvites = Number(userData.agent_invites_count || 0);
  const preAggEarned = Math.round(Number(userData.agent_total_earned || 0) * 100) / 100;

  return {
    success: true,
    isAgent,
    agentRegisteredAt: userData.agent_registered_at || null,
    referralCode,
    totalAgentEarned: hasMoreInvites || Boolean(decodedCursor) ? Math.max(totalAgentEarned, preAggEarned) : totalAgentEarned,
    invitesCount: hasMoreInvites || Boolean(decodedCursor) ? Math.max(invites.length, preAggInvites) : invites.length,
    uplineAgentsCount: uplineAgent ? 1 : 0,
    mutualsCount,
    pendingOptOutRequestsCount,
    invites,
    uplineAgent,
    mutuals,
    nextCursor,
    hasMoreInvites,
  };
}

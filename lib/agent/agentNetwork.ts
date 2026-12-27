import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  AgentNetworkPayload,
  AgentNetworkQueryOptions,
  DownlineInviteItem,
  MutualUserItem,
  StoredReferralEdge,
  UplineAgentInfo,
} from "./agentTypes";
import {
  getRedisValuesClusterSafe,
  memoryAgentFlags,
  memoryReferralEdges,
  l1NetworkCache,
} from "./agentCache";
import {
  ensureUserReferralCode,
  resolveOptOutFromDbRow,
} from "./agentCore";
import {
  bindUserToAgentByCode,
  fetchUserDisplayMap,
  getSafeReadDb,
} from "./agentBinding";

export { bindUserToAgentByCode, fetchUserDisplayMap };

const SAFE_EMAIL_FOR_OR_FILTER = /^[^\s@,'"%()]+@[^\s@,'"%()]+$/;
const STRICT_ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const AGENT_SHARD_FLUSH_COOLDOWN_SECONDS = 30;
const AGENT_SHARD_FLUSH_COOLDOWN_MS = AGENT_SHARD_FLUSH_COOLDOWN_SECONDS * 1000;
const MAX_SHARD_FLUSH_L1_ENTRIES = 5000;
const l1ShardFlushCooldown = new Map<string, number>();

function deriveOpaqueInviteId(rowId: string | undefined, refEmail: string): string {
  const cleanId = String(rowId || "").trim();
  if (cleanId) return cleanId;
  const secret = String(process.env.PII_ENCRYPTION_KEY || process.env.AUTH0_SECRET || "").trim();
  if (secret) {
    return `inv_${crypto
      .createHmac("sha256", secret)
      .update(`invite:${refEmail.toLowerCase().trim()}`)
      .digest("hex")
      .slice(0, 24)}`;
  }
  return `inv_${crypto.createHash("sha256").update(`invite:${refEmail.toLowerCase().trim()}`).digest("hex").slice(0, 24)}`;
}

export async function acquireAgentShardFlushSlot(cleanEmail: string): Promise<boolean> {
  const now = Date.now();
  if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
    try {
      const res = await redisConnection.set(
        `agent:shard_flush_cd:${cleanEmail}`,
        "1",
        "EX",
        AGENT_SHARD_FLUSH_COOLDOWN_SECONDS,
        "NX"
      );
      if (res === "OK" || res === 1 || res === true) {
        return true;
      }
      if (res === null) {
        return false;
      }
    } catch {}
  }

  const prevExp = l1ShardFlushCooldown.get(cleanEmail);
  if (prevExp && prevExp > now) {
    return false;
  }
  if (l1ShardFlushCooldown.size >= MAX_SHARD_FLUSH_L1_ENTRIES) {
    const oldest = l1ShardFlushCooldown.keys().next().value;
    if (oldest) l1ShardFlushCooldown.delete(oldest);
  }
  l1ShardFlushCooldown.set(cleanEmail, now + AGENT_SHARD_FLUSH_COOLDOWN_MS);
  return true;
}

export function encodeInviteCursor(createdAt: string, refereeEmail: string): string {
  return `${createdAt}::${refereeEmail.toLowerCase().trim()}`;
}

export function decodeInviteCursor(
  cursor?: string | null
): { createdAt: string; refereeEmail: string } | null {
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
    !SAFE_EMAIL_FOR_OR_FILTER.test(refereeEmail)
  ) {
    return null;
  }
  return { createdAt, refereeEmail };
}

export async function getAgentNetworkData(
  email: string,
  bypassCacheOrOptions: boolean | AgentNetworkQueryOptions = false
): Promise<AgentNetworkPayload> {
  const cleanEmail = email.toLowerCase().trim();
  const now = Date.now();
  const opts: AgentNetworkQueryOptions =
    typeof bypassCacheOrOptions === "boolean"
      ? { bypassCache: bypassCacheOrOptions }
      : bypassCacheOrOptions || {};
  const bypassCache = Boolean(opts.bypassCache);
  const decodedCursor = decodeInviteCursor(opts.cursor);
  const pageLimit = Math.max(1, Math.min(100, Number(opts.limit) || 50));

  if (!bypassCache && !decodedCursor) {
    const l1 = l1NetworkCache.get(cleanEmail);
    if (l1 && l1.expiresAt > now) {
      return l1.data;
    }
    if (isRedisReady()) {
      try {
        const cachedRaw = await redisConnection.get(`agent:net_cache:${cleanEmail}`);
        if (cachedRaw) {
          const parsed: AgentNetworkPayload = JSON.parse(cachedRaw);
          l1NetworkCache.set(cleanEmail, { data: parsed, expiresAt: now + 15000 });
          return parsed;
        }
      } catch {}
    }
  }

  const readDb = opts.usePrimary ? supabaseAdmin : getSafeReadDb();
  const downlineMap = new Map<string, StoredReferralEdge>();
  let uplineEdge: StoredReferralEdge | null = null;

  let downlineQuery = readDb
    .from("referrals")
    .select("*")
    .eq("referrer_email", cleanEmail)
    .neq("status", "opted_out");

  if (decodedCursor) {
    downlineQuery = downlineQuery.or(
      `created_at.lt.${decodedCursor.createdAt},and(created_at.eq.${decodedCursor.createdAt},referee_email.lt.${decodedCursor.refereeEmail})`
    );
  }

  const fetchSingleUserMeta = async () => {
    const primary = await readDb
      .from("users")
      .select(
        "referral_code, is_agent, agent_registered_at, agent_banned_until, agent_ban_reason, mutual_count, mutuals, agent_invites_count, agent_total_earned"
      )
      .eq("email", cleanEmail)
      .maybeSingle();
    if (!primary.error) return primary;
    const errCode = String((primary.error as any)?.code || "").toUpperCase();
    const errMsg = String((primary.error as any)?.message || "").toLowerCase();
    const isMissingBanCol =
      errCode === "42703" ||
      errCode === "PGRST204" ||
      ((errMsg.includes("does not exist") || errMsg.includes("could not find")) &&
        errMsg.includes("agent_ban"));
    if (!isMissingBanCol) {
      console.error("❌ fetchSingleUserMeta DB lookup failed (never stripping agent_banned_until):", primary.error);
      return primary;
    }
    return readDb
      .from("users")
      .select("referral_code, is_agent, agent_registered_at, mutual_count, mutuals, agent_invites_count, agent_total_earned")
      .eq("email", cleanEmail)
      .maybeSingle();
  };

  const [dlRes, upRes, userMutualRes, banRaw] = await Promise.all([
    downlineQuery
      .order("created_at", { ascending: false })
      .order("referee_email", { ascending: false })
      .limit(pageLimit + 1),
    readDb.from("referrals").select("*").eq("referee_email", cleanEmail).maybeSingle(),
    fetchSingleUserMeta(),
    isRedisReady()
      ? redisConnection.get(`agent:ban:${cleanEmail}`).catch(() => null)
      : Promise.resolve(null),
  ]);

  const userRow: any = userMutualRes?.data || null;
  let flushRes: any = null;
  const shouldAttemptShardFlush =
    Boolean(userRow?.is_agent) || Number(userRow?.agent_invites_count || 0) > 0;
  if (shouldAttemptShardFlush && typeof (supabaseAdmin as any)?.rpc === "function") {
    const canFlush = await acquireAgentShardFlushSlot(cleanEmail);
    if (canFlush) {
      flushRes = await Promise.resolve(
        (supabaseAdmin as any).rpc("flush_agent_commission_shards_atomic", {
          p_target_email: cleanEmail,
        })
      ).catch(() => null);
    }
  }
  let redisBanData: any = null;
  if (banRaw) {
    try {
      const parsed = JSON.parse(banRaw);
      if (parsed?.banned && parsed.bannedUntil && new Date(parsed.bannedUntil).getTime() > Date.now()) {
        redisBanData = parsed;
      }
    } catch {}
  }

  const dbBanned = Boolean(
    userRow?.agent_banned_until && new Date(userRow.agent_banned_until).getTime() > Date.now()
  );
  const isBanned = Boolean(redisBanData || dbBanned);
  const agentStatus = {
    isAgent: isBanned
      ? false
      : userRow
      ? Boolean(userRow.is_agent)
      : Boolean(memoryAgentFlags.get(cleanEmail)?.isAgent),
    registeredAt: userRow
      ? userRow.agent_registered_at || null
      : memoryAgentFlags.get(cleanEmail)?.registeredAt || null,
    isBanned,
    bannedUntil: redisBanData?.bannedUntil || (dbBanned ? userRow?.agent_banned_until : null),
    banReason: redisBanData?.reason || (dbBanned ? userRow?.agent_ban_reason : null),
  };

  if (userRow) {
    memoryAgentFlags.set(cleanEmail, agentStatus);
    if (bypassCache && isRedisReady()) {
      redisConnection
        .set(`agent:status:${cleanEmail}`, JSON.stringify(agentStatus), "EX", 3600)
        .catch(() => {});
    }
  }

  const referralCode = userRow?.referral_code
    ? String(userRow.referral_code).toUpperCase().trim()
    : await ensureUserReferralCode(cleanEmail).catch(() => "");

  const flushedAmt = Number((flushRes as any)?.data?.credited || 0);
  if (flushedAmt > 0 && userRow) {
    userRow.agent_total_earned =
      Math.round((Number(userRow.agent_total_earned || 0) + flushedAmt) * 100) / 100;
  }

  const rawMutualEmails: string[] = Array.isArray(userMutualRes.data?.mutuals)
    ? Array.from(
        new Set(
          (userMutualRes.data.mutuals as string[])
            .map((m) => String(m || "").toLowerCase().trim())
            .filter(Boolean)
        )
      )
    : [];

  const allFetchedRows = !dlRes.error && Array.isArray(dlRes.data) ? dlRes.data : [];
  const hasMoreInvites = allFetchedRows.length > pageLimit;
  const pageRows = hasMoreInvites ? allFetchedRows.slice(0, pageLimit) : allFetchedRows;
  const lastRawRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : null;
  const nextCursor =
    hasMoreInvites && lastRawRow?.created_at && lastRawRow?.referee_email
      ? encodeInviteCursor(String(lastRawRow.created_at), String(lastRawRow.referee_email))
      : null;

  for (const row of pageRows) {
    const refEmail = String(row.referee_email || "").toLowerCase().trim();
    if (!refEmail || refEmail === cleanEmail) continue;
    const status = String(row.status || "active").toLowerCase().trim();
    const optOut = resolveOptOutFromDbRow(row);
    if (row.is_opted_out === true || status === "opted_out" || optOut === "accepted" || optOut === "forced") {
      continue;
    }

    downlineMap.set(refEmail, {
      id: row.id ? String(row.id) : undefined,
      referrerEmail: cleanEmail,
      refereeEmail: refEmail,
      commissionRate: Number(row.commission_rate) || 0.01,
      totalCommissionEarned: Number(row.total_commission_earned) || 0,
      optOutStatus: optOut,
      optOutRequestedAt: row.opt_out_requested_at || null,
      createdAt: row.created_at || new Date().toISOString(),
    });
  }

  if (upRes.data) {
    const upRow = upRes.data;
    const upRefEmail = String(upRow.referrer_email || "").toLowerCase().trim();
    const status = String(upRow.status || "active").toLowerCase().trim();
    const optOut = resolveOptOutFromDbRow(upRow);
    if (
      upRefEmail &&
      upRefEmail !== cleanEmail &&
      upRow.is_opted_out !== true &&
      status !== "opted_out" &&
      optOut !== "accepted" &&
      optOut !== "forced"
    ) {
      uplineEdge = {
        referrerEmail: upRefEmail,
        refereeEmail: cleanEmail,
        commissionRate: Number(upRow.commission_rate) || (agentStatus.isAgent ? 0.02 : 0.01),
        totalCommissionEarned: Number(upRow.total_commission_earned) || 0,
        optOutStatus: optOut,
        optOutRequestedAt: upRow.opt_out_requested_at || null,
        createdAt: upRow.created_at || new Date().toISOString(),
      };
    }
  }

  // Merge in-memory edges on page 1 so local / serverless workers immediately reflect recent state changes
  if (!decodedCursor) {
    for (const [refKey, memEdge] of memoryReferralEdges.entries()) {
      if (memEdge.referrerEmail === cleanEmail) {
        if (memEdge.optOutStatus === "accepted" || memEdge.optOutStatus === "forced") {
          downlineMap.delete(refKey);
        } else {
          const existing = downlineMap.get(refKey);
          if (existing) {
            downlineMap.set(refKey, {
              ...existing,
              optOutStatus: memEdge.optOutStatus,
              optOutRequestedAt: memEdge.optOutRequestedAt,
              totalCommissionEarned: Math.max(
                existing.totalCommissionEarned || 0,
                memEdge.totalCommissionEarned || 0
              ),
            });
          } else {
            downlineMap.set(refKey, memEdge);
          }
        }
      }
    }
  }

  const memUp = memoryReferralEdges.get(cleanEmail);
  if (memUp) {
    if (memUp.optOutStatus === "accepted" || memUp.optOutStatus === "forced") {
      uplineEdge = null;
    } else if (uplineEdge) {
      uplineEdge = {
        ...uplineEdge,
        optOutStatus: memUp.optOutStatus,
        optOutRequestedAt: memUp.optOutRequestedAt,
        totalCommissionEarned: Math.max(
          uplineEdge.totalCommissionEarned || 0,
          memUp.totalCommissionEarned || 0
        ),
      };
    } else {
      uplineEdge = memUp;
    }
  }

  // Bounded O(page_size) Redis edge lookup (no unbounded smembers/mget on 100k+ invite graphs)
  if (isRedisReady()) {
    try {
      const pageEmails = Array.from(downlineMap.keys());
      const [rawEdges, rawUp] = await Promise.all([
        pageEmails.length > 0
          ? getRedisValuesClusterSafe(pageEmails.map((m) => `agent:edge:${m}`)).catch(() => [])
          : Promise.resolve([]),
        redisConnection.get(`agent:edge:${cleanEmail}`).catch(() => null),
      ]);

      for (const raw of rawEdges || []) {
        if (!raw) continue;
        const parsed: StoredReferralEdge = JSON.parse(raw);
        if (parsed.referrerEmail === cleanEmail && downlineMap.has(parsed.refereeEmail)) {
          if (parsed.optOutStatus === "accepted" || parsed.optOutStatus === "forced") {
            downlineMap.delete(parsed.refereeEmail);
          } else {
            const existing = downlineMap.get(parsed.refereeEmail);
            downlineMap.set(parsed.refereeEmail, {
              ...parsed,
              id: existing?.id || parsed.id,
              totalCommissionEarned: Math.max(
                existing?.totalCommissionEarned || 0,
                parsed.totalCommissionEarned || 0
              ),
            });
          }
        }
      }

      if (rawUp) {
        const parsedUp: StoredReferralEdge = JSON.parse(rawUp);
        if (parsedUp.optOutStatus === "accepted" || parsedUp.optOutStatus === "forced") {
          uplineEdge = null;
        } else {
          uplineEdge = {
            ...parsedUp,
            totalCommissionEarned: Math.max(
              uplineEdge?.totalCommissionEarned || 0,
              parsedUp.totalCommissionEarned || 0
            ),
          };
        }
      }
    } catch {}
  }

  const emailsToLookup = Array.from(downlineMap.keys());
  if (uplineEdge?.referrerEmail) {
    emailsToLookup.push(uplineEdge.referrerEmail);
  }
  for (const mEmail of rawMutualEmails) {
    emailsToLookup.push(mEmail);
  }
  const profileMap = await fetchUserDisplayMap(emailsToLookup);

  const invites: DownlineInviteItem[] = [];
  let totalAgentEarned = 0;
  let pendingOptOutRequestsCount = 0;

  const staleDownlineEmails: string[] = [];

  for (const [refEmail, edge] of downlineMap.entries()) {
    // Deleted or deactivated accounts must never appear as followers, even if a stale cache edge survives
    if (profileMap[refEmail]?.missing) {
      staleDownlineEmails.push(refEmail);
      continue;
    }
    const prof = profileMap[refEmail] || {
      username: refEmail.split("@")[0],
      displayName: refEmail.split("@")[0],
      profileImage: null,
      isAgent: false,
      profile: { username: refEmail.split("@")[0] },
    };
    const isRefAgent = prof.isAgent || edge.commissionRate >= 0.02;
    const ratePct = isRefAgent ? 2 : 1;
    const earned = Math.round((edge.totalCommissionEarned || 0) * 100) / 100;
    totalAgentEarned = Math.round((totalAgentEarned + earned) * 100) / 100;

    if (edge.optOutStatus === "requested") {
      pendingOptOutRequestsCount += 1;
    }

    invites.push({
      id: prof.username,
      inviteId: deriveOpaqueInviteId(edge.id, refEmail),
      refereeKey: refEmail,
      email: refEmail,
      refereeEmail: refEmail,
      username: prof.username,
      displayName: prof.displayName,
      profileImage: prof.profileImage,
      profile: prof.profile,
      isAgent: isRefAgent,
      commissionRatePct: ratePct,
      earnedFromUser: earned,
      optOutStatus: edge.optOutStatus,
      optOutRequestedAt: edge.optOutRequestedAt,
      joinedAt: edge.createdAt,
    });
  }

  // Self-heal stale downline Redis set entries so deleted/deactivated accounts stop resurfacing
  if (isRedisReady() && staleDownlineEmails.length > 0) {
    redisConnection.srem(`agent:downline:${cleanEmail}`, ...staleDownlineEmails).catch(() => {});
  }

  let uplineAgent: UplineAgentInfo | null = null;
  if (uplineEdge && uplineEdge.referrerEmail && !profileMap[uplineEdge.referrerEmail]?.missing) {
    const upProf = profileMap[uplineEdge.referrerEmail] || {
      username: uplineEdge.referrerEmail.split("@")[0],
      displayName: uplineEdge.referrerEmail.split("@")[0],
      profileImage: null,
      isAgent: true,
      profile: { username: uplineEdge.referrerEmail.split("@")[0] },
    };
    const deductionPct = agentStatus.isAgent ? 2 : 1;
    if (uplineEdge.optOutStatus === "agent_requested") {
      pendingOptOutRequestsCount += 1;
    }
    uplineAgent = {
      username: upProf.username,
      displayName: upProf.displayName,
      email: uplineEdge.referrerEmail,
      referrerEmail: uplineEdge.referrerEmail,
      profileImage: upProf.profileImage,
      profile: upProf.profile,
      isRefereeAgent: agentStatus.isAgent,
      deductionRatePct: deductionPct,
      totalGainedFromMe: Math.round((uplineEdge.totalCommissionEarned || 0) * 100) / 100,
      optOutStatus: uplineEdge.optOutStatus,
      optOutRequestedAt: uplineEdge.optOutRequestedAt,
      joinedAt: uplineEdge.createdAt,
    };
  }

  const liveMutualEmails = rawMutualEmails.filter((mEmail) => !profileMap[mEmail]?.missing);
  const mutuals: MutualUserItem[] = liveMutualEmails.map((mEmail) => {
    const mProf = profileMap[mEmail] || {
      username: mEmail.split("@")[0],
      displayName: mEmail.split("@")[0],
      profileImage: null,
      isAgent: false,
      profile: { username: mEmail.split("@")[0] },
    };
    return {
      id: mProf.username,
      username: mProf.username,
      displayName: mProf.displayName,
      profileImage: mProf.profileImage,
      profile: mProf.profile,
    };
  });

  // If any mutual was a deleted account, trust the filtered live list over the stored counter
  const mutualsCount =
    liveMutualEmails.length < rawMutualEmails.length
      ? mutuals.length
      : Math.max(Number(userMutualRes.data?.mutual_count || 0), mutuals.length);

  // Use pre-aggregated counters for O(1) scale when paginated; on single-page lists match live visible invites
  const preAggregatedInvites = Number(userMutualRes.data?.agent_invites_count || 0);
  const preAggregatedEarned = Math.round(Number(userMutualRes.data?.agent_total_earned || 0) * 100) / 100;
  const totalActiveCount =
    hasMoreInvites || Boolean(decodedCursor)
      ? Math.max(invites.length, preAggregatedInvites)
      : invites.length;
  const resolvedTotalEarned =
    hasMoreInvites || Boolean(decodedCursor)
      ? Math.max(totalAgentEarned, preAggregatedEarned)
      : totalAgentEarned;

  const payload: AgentNetworkPayload = {
    isAgent: agentStatus.isAgent,
    agentRegisteredAt: agentStatus.registeredAt,
    referralCode,
    totalAgentEarned: resolvedTotalEarned,
    invitesCount: totalActiveCount,
    uplineAgentsCount: uplineAgent ? 1 : 0,
    mutualsCount,
    pendingOptOutRequestsCount,
    invites,
    uplineAgent,
    mutuals,
    nextCursor,
    hasMoreInvites,
  };

  if (!decodedCursor) {
    l1NetworkCache.set(cleanEmail, { data: payload, expiresAt: now + 15000 });
    if (isRedisReady()) {
      await redisConnection.set(`agent:net_cache:${cleanEmail}`, JSON.stringify(payload), "EX", 60).catch(() => {});
    }
  }

  return payload;
}

import { NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "../utils/dbAdmin";
import redisConnection, { isRedisReady } from "../redis";
import { getSpecialRoleProfile } from "../adminHelper";
import { decryptProfilePII, decryptSensitiveField } from "../security/piiCrypto";

export function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

export function sanitizeAdminUserRow<T extends Record<string, any>>(row: T): T {
  const decrypted = decryptProfilePII(row) || ({ ...row } as Record<string, any>);
  delete decrypted.passphrase;
  delete decrypted.wallet_pin_hash;
  delete decrypted.bvn_hash;
  delete decrypted.nin_hash;
  return decrypted as T;
}

export async function getAdminListsVersion(): Promise<string> {
  if (!isRedisReady()) return "0";
  try {
    return (await redisConnection.get("admin:lists:version")) || "0";
  } catch {
    return "0";
  }
}

export async function handleGetAgentsList(searchParams: URLSearchParams) {
  const search = searchParams.get("search")?.trim() || "";
  const fresh = searchParams.get("fresh") === "true";
  const ver = await getAdminListsVersion();
  const cacheKey = `admin:agents:list:v${ver}:${search.toLowerCase()}`;

  if (!fresh && !search && isRedisReady()) {
    try {
      const cached = await redisConnection.get(cacheKey);
      if (cached) {
        return NextResponse.json(JSON.parse(cached), {
          headers: {
            "Cache-Control": "private, max-age=15, stale-while-revalidate=30",
            "X-Cache": "HIT",
          },
        });
      }
    } catch {}
  }

  const dbClient = fresh ? supabaseAdmin : (supabaseReadOnly || supabaseAdmin);
  const cleanSearch = search.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();
  const buildAgentsQuery = (cols: string) => {
    let q = dbClient.from("users").select(cols);
    if (cleanSearch) {
      // Exact indexed B-tree lookups only (zero leading-wildcard ilike full-table scans at 500M+ scale)
      const lowerSearch = cleanSearch.toLowerCase();
      const upperSearch = cleanSearch.toUpperCase();
      const handleSearch = lowerSearch.replace(/^@+/, "");
      if (lowerSearch.includes("@") && !cleanSearch.startsWith("@")) {
        q = q.eq("email", lowerSearch);
      } else {
        q = q.or(
          `username.eq.${handleSearch},referral_code.eq.${upperSearch},email.eq.${lowerSearch}`
        );
      }
    } else {
      q = q.eq("is_agent", true);
    }
    return q.order("created_at", { ascending: false }).limit(200);
  };

  let { data: matchedUsers, error: usersErr } = await buildAgentsQuery(
    'id, username, email, "firstName", "lastName", "profileImage", balance, referral_code, suspended_until, created_at, is_agent, agent_registered_at, agent_banned_until, agent_ban_reason'
  );

  if (usersErr && (usersErr.code === "42703" || /does not exist|agent_ban/i.test(String(usersErr.message || "")))) {
    console.warn("⚠️ Retrying admin agents query without optional agent_banned_* columns:", usersErr.message);
    ({ data: matchedUsers, error: usersErr } = await buildAgentsQuery(
      'id, username, email, "firstName", "lastName", "profileImage", balance, referral_code, suspended_until, created_at, is_agent, agent_registered_at'
    ));
  }

  if (usersErr && (usersErr.code === "42703" || /does not exist/i.test(String(usersErr.message || "")))) {
    console.warn("⚠️ Retrying admin agents query with wildcard fallback:", usersErr.message);
    ({ data: matchedUsers, error: usersErr } = await buildAgentsQuery("*"));
  }

  if (usersErr) {
    console.error("❌ Error fetching agents list:", usersErr);
    return NextResponse.json({ error: "Failed to fetch agents list" }, { status: 500 });
  }

  const allCandidates = matchedUsers || [];
  const candidateEmails = allCandidates.map((u: any) => (u.email || "").toLowerCase().trim()).filter(Boolean);

  const followerCountMap = new Map<string, number>();
  const earningsMap = new Map<string, number>();

  if (candidateEmails.length > 0) {
    const { data: aggRows, error: aggErr } = await dbClient.rpc("get_agents_referral_aggregates", {
      p_emails: candidateEmails,
    });

    if (!aggErr && Array.isArray(aggRows)) {
      aggRows.forEach((row: any) => {
        const refEmail = String(row.referrer_email || "").toLowerCase().trim();
        if (!refEmail) return;
        followerCountMap.set(refEmail, Number(row.followers_count) || 0);
        earningsMap.set(refEmail, Number(row.total_earned) || 0);
      });
    } else {
      const { data: refRows } = await dbClient
        .from("referrals")
        .select("referrer_email, total_commission_earned, status")
        .in("referrer_email", candidateEmails)
        .limit(5000);

      (refRows || []).forEach((row: any) => {
        const refEmail = (row.referrer_email || "").toLowerCase().trim();
        if (!refEmail) return;
        if (row.status !== "opted_out") {
          followerCountMap.set(refEmail, (followerCountMap.get(refEmail) || 0) + 1);
        }
        const earned = Number(row.total_commission_earned) || 0;
        earningsMap.set(refEmail, (earningsMap.get(refEmail) || 0) + earned);
      });
    }
  }

  const agents = allCandidates.map((rawUser: any) => {
    const u = sanitizeAdminUserRow(rawUser);
    const emailLower = (u.email || "").toLowerCase().trim();
    const isBanned = Boolean(u.agent_banned_until && new Date(u.agent_banned_until).getTime() > Date.now());
    const isAgent = isBanned ? false : Boolean(u.is_agent);
    const special = getSpecialRoleProfile(emailLower, u);
    const followersCount = followerCountMap.get(emailLower) || 0;
    const totalEarned = earningsMap.get(emailLower) || 0;

    return {
      id: u.id,
      username: u.username,
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      profileImage: u.profileImage,
      balance: u.balance || 0,
      referral_code: u.referral_code,
      created_at: u.created_at,
      is_agent: isAgent,
      is_agent_banned: isBanned,
      agent_banned_until: u.agent_banned_until || null,
      agent_ban_reason: u.agent_ban_reason || null,
      registered_at: u.agent_registered_at || null,
      is_career: special.isCareer,
      is_affiliate: special.isAffiliate,
      affiliate_role: special.affiliateRole,
      followers_count: followersCount,
      total_earned: totalEarned,
    };
  });

  const filteredAgents = search
    ? agents
    : agents.filter((a) => a.is_agent || a.is_agent_banned || a.followers_count > 0 || a.referral_code);

  if (isRedisReady()) {
    await redisConnection.set(cacheKey, JSON.stringify({ agents: filteredAgents }), "EX", 30).catch(() => {});
  }

  return NextResponse.json({ agents: filteredAgents });
}

export async function handleGetFollowersList(searchParams: URLSearchParams) {
  const page = Math.max(0, parseSafeInt(searchParams.get("page"), 0));
  const limit = Math.min(Math.max(parseSafeInt(searchParams.get("limit"), 50), 1), 100);
  const search = searchParams.get("search")?.trim() || "";
  const agentEmail = searchParams.get("agentEmail")?.trim().toLowerCase() || "";

  const cleanSearch = search.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();
  const dbClient = supabaseReadOnly || supabaseAdmin;
  let query = dbClient
    .from("referrals")
    .select(
      "id, referrer_email, referee_email, commission_rate, total_commission_earned, status, opt_out_status, created_at, interactions_count",
      { count: "estimated" }
    );

  if (agentEmail) {
    query = query.eq("referrer_email", agentEmail);
  }
  if (cleanSearch) {
    const lowerSearch = cleanSearch.toLowerCase();
    query = query.or(`referee_email.eq.${lowerSearch},referrer_email.eq.${lowerSearch}`);
  }

  const { data: rows, count, error } = await query
    .order("created_at", { ascending: false })
    .range(page * limit, (page + 1) * limit - 1);

  if (error) {
    console.error("❌ Error fetching followers list:", error);
    return NextResponse.json({ error: "Failed to fetch followers list" }, { status: 500 });
  }

  const refRows = rows || [];
  const rawEmailSet = new Set<string>();
  refRows.forEach((r: any) => {
    if (r.referee_email) {
      rawEmailSet.add(String(r.referee_email).trim());
      rawEmailSet.add(String(r.referee_email).toLowerCase().trim());
    }
    if (r.referrer_email) {
      rawEmailSet.add(String(r.referrer_email).trim());
      rawEmailSet.add(String(r.referrer_email).toLowerCase().trim());
    }
  });
  const emailsToLookup = Array.from(rawEmailSet).filter(Boolean);

  const profileMap = new Map<string, any>();
  if (emailsToLookup.length > 0) {
    const { data: profiles } = await dbClient
      .from("users")
      .select('id, username, email, "firstName", "lastName", "profileImage", referral_code')
      .in("email", emailsToLookup);

    (profiles || []).forEach((p: any) => {
      const decFirst = decryptSensitiveField(p.firstName) || "";
      const decLast = decryptSensitiveField(p.lastName) || "";
      profileMap.set((p.email || "").toLowerCase().trim(), {
        ...p,
        firstName: decFirst,
        lastName: decLast,
      });
    });
  }

  const followers = refRows.map((row: any) => {
    const refLower = (row.referee_email || "").toLowerCase().trim();
    const agentLower = (row.referrer_email || "").toLowerCase().trim();
    const refProfile = profileMap.get(refLower);
    const agentProfile = profileMap.get(agentLower);

    return {
      id: row.id,
      follower_email: row.referee_email,
      follower_username: refProfile?.username || refLower.split("@")[0],
      follower_name: refProfile ? `${refProfile.firstName || ""} ${refProfile.lastName || ""}`.trim() : "",
      follower_id: refProfile?.id || null,
      agent_email: row.referrer_email,
      agent_username: agentProfile?.username || agentLower.split("@")[0],
      agent_name: agentProfile ? `${agentProfile.firstName || ""} ${agentProfile.lastName || ""}`.trim() : "",
      agent_id: agentProfile?.id || null,
      agent_code: agentProfile?.referral_code || null,
      commission_rate: Number(row.commission_rate) || 0.02,
      total_commission_earned: Number(row.total_commission_earned) || 0,
      status: row.status || "active",
      opt_out_status: row.opt_out_status || "none",
      interactions_count: row.interactions_count || 0,
      created_at: row.created_at,
    };
  });

  return NextResponse.json({
    followers,
    count: count || 0,
    page,
    limit,
  });
}

export async function handleGetAffiliatesList(searchParams: URLSearchParams) {
  const page = Math.max(0, parseSafeInt(searchParams.get("page"), 0));
  const limit = Math.min(Math.max(parseSafeInt(searchParams.get("limit"), 50), 1), 100);
  const search = searchParams.get("search")?.trim().toLowerCase() || "";
  const fresh = searchParams.get("fresh") === "true";
  const ver = await getAdminListsVersion();
  const cacheKey = `admin:affiliates:list:v${ver}:${page}:${limit}:${search}`;

  if (!fresh && isRedisReady()) {
    try {
      const cached = await redisConnection.get(cacheKey);
      if (cached) {
        return NextResponse.json(JSON.parse(cached), {
          headers: {
            "Cache-Control": "private, max-age=15, stale-while-revalidate=30",
            "X-Cache": "HIT",
          },
        });
      }
    } catch {}
  }

  const dbClient = fresh ? supabaseAdmin : (supabaseReadOnly || supabaseAdmin);
  const cleanSearch = search.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();
  let affQuery = dbClient
    .from("users")
    .select(
      'id, username, email, "firstName", "lastName", "profileImage", balance, is_career, is_affiliate, affiliate_role, affiliate_earned_total, referral_code, monetized, created_at, phone, country',
      { count: "estimated" }
    )
    .eq("is_affiliate", true);

  if (cleanSearch) {
    const lowerSearch = cleanSearch.toLowerCase();
    const upperSearch = cleanSearch.toUpperCase();
    const handleSearch = lowerSearch.replace(/^@+/, "");
    affQuery = affQuery.or(
      `email.eq.${lowerSearch},username.eq.${handleSearch},referral_code.eq.${upperSearch}`
    );
  }

  const { data: affUsers, count: affCount, error: affErr } = await affQuery
    .order("created_at", { ascending: false })
    .range(page * limit, (page + 1) * limit - 1);

  if (affErr) {
    console.error("❌ Error fetching affiliates list:", affErr);
    return NextResponse.json({ error: "Failed to fetch affiliates list" }, { status: 500 });
  }

  const responsePayload = {
    affiliates: (affUsers || []).map((u: any) => sanitizeAdminUserRow(u)),
    count: affCount || 0,
    page,
    limit,
  };

  if (isRedisReady()) {
    await redisConnection.set(cacheKey, JSON.stringify(responsePayload), "EX", 30).catch(() => {});
  }

  return NextResponse.json(responsePayload);
}

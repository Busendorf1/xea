import { decryptSensitiveFieldEdge, encryptSensitiveFieldEdge } from "../_shared/crypto.ts";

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

  const { data: initialUserData } = await supabase
    .from("users")
    .select("email, username, is_agent, agent_registered_at, referral_code, mutuals, mutual_count, agent_total_earned, agent_invites_count")
    .eq("email", emailLower)
    .maybeSingle();

  if (!initialUserData) {
    return { error: "User profile not found." };
  }

  let userData = initialUserData;
  const shouldFlushShards =
    Boolean(userData.is_agent) || Number(userData.agent_invites_count || 0) > 0;
  if (shouldFlushShards) {
    await Promise.resolve(
      supabase.rpc("flush_agent_commission_shards_atomic", {
        p_target_email: emailLower,
      }),
    ).catch(() => {});
  }

  const isAgent = Boolean(userData.is_agent);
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
    const selectCols =
      'email, username, "firstName", "lastName", business_name, "profileImage", bio, location, country, monetized, monetization_clicks, created_at, gender, is_agent';
    const [{ data: profRows, error: profErr }, { data: deactRows }] = await Promise.all([
      supabase.from("users").select(selectCols).in("email", lookupArr),
      supabase.from("deactivated_users").select("email").in("email", lookupArr),
    ]);

    if (!profErr && Array.isArray(profRows)) {
      dbLookupSucceeded = true;
    }
    for (const d of deactRows || []) {
      const de = String((d as { email?: string }).email || "").toLowerCase().trim();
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

  const invites = await Promise.all(
    activeDownlineRows.map(async (row: Record<string, unknown>, idx: number) => {
      const refEmail = String(row.referee_email || "").toLowerCase().trim();
      const isRefDeactivated =
        deactivatedSet.has(refEmail) || (dbLookupSucceeded && !profileMap[refEmail]);
      const earned = Math.round((Number(row.total_commission_earned) || 0) * 100) / 100;
      totalAgentEarned = Math.round((totalAgentEarned + earned) * 100) / 100;

      if (isRefDeactivated) {
        return {
          id: `deactivated_${String(row.id || idx)}`,
          refereeKey: "",
          username: "",
          displayName: "Deactivated Member",
          profileImage: null,
          profile: { username: "", displayName: "Deactivated Member" },
          isDeactivated: true,
          isAgent: false,
          commissionRatePct: Number(row.commission_rate || 0) >= 0.02 ? 2 : 1,
          earnedFromUser: earned,
          optOutStatus: "opted_out",
          optOutRequestedAt: row.opt_out_requested_at || null,
          joinedAt: row.created_at || new Date().toISOString(),
        };
      }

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

      return {
        id: prof.username || `member_${String(row.id || idx)}`,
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

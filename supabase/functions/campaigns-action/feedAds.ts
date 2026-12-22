import { evaluateAccountBlockRows, getVerifiedUserEmail } from "../_shared/auth.ts";
import { isEdgeDbCircuitOpen } from "../_shared/bookmarkCostGuard.ts";
import { jsonResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import {
  type CampaignCandidate,
  computeCampaignBroadeningPlanEdge,
  evaluateAdTargeting,
  interleaveBiddedAndStandardAds,
  rankAndSpaceAds,
  type ViewerTargetingProfile,
} from "../_shared/targeting.ts";
import { hydrateEdgePublisherProfiles, sanitizeEdgePublicFeedItems, signEarnTokenEdge } from "./feedProfiles.ts";
import { normalizePollCountsEdge, normalizePollOptionsEdge } from "./engagementPollVote.ts";
import {
  evaluateFreshCohortEnrollmentEdge,
  loadReservedSlotsByAdIdsEdge,
} from "../_shared/retargetCohort.ts";

const EDGE_AD_SELECT_FIELDS =
  "id, user_email, title, ad_media, ad_media_type, hls_url, ad_content, ad_type, custom_sponsor_name, custom_sponsor_handle, custom_sponsor_logo, post_style, custom_brand_name, custom_logo_url, product_name, product_price, product_cta_type, product_cta_link, action_phone, action_whatsapp, action_email, action_website, action_ios, action_android, action_watch_now, ad_action_buttons, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll, allow_bookmark, bookmark_count, cost_per_impression, bid_price, is_bidded, is_boosted, boosted_amount, boosted_at, display_mutual_button, mutual_targets, mutual_adds_count, mutual_impression_count, interest, industry, behavior, lifestyle, personality, country, state, province, gender, employment_status, age_range, targeting_all, is_paused, is_admin_post, admin_statement, user_frequency_cap, campaign_days, impressions, impression_count, completed_at, created_at, approved_at, scheduled_start_at, scheduled_end_at, is_rollover, rollover_started_at, broadening_stage, rollover_balance, daily_impression_cap, daily_impression_count, last_reset_date, is_ai_content, target_behavior_segments, target_user_emails";

function parseMutualTargetsArrayEdge(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((entry) => String(entry ?? "").toLowerCase().trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((entry) => String(entry ?? "").toLowerCase().trim()).filter(Boolean);
        }
      } catch {
        // Fall through to Postgres array parsing
      }
    }
    return trimmed
      .replace(/^\{|\}$/g, "")
      .split(",")
      .map((s) => s.trim().replace(/^["']+|["']+$/g, "").toLowerCase())
      .filter(Boolean);
  }
  return [];
}

async function fetchEdgeRedisViewerFreq(
  viewerEmail: string,
  todayDate: string,
  candidateAdIds: string[],
): Promise<{
  lifetimeMap: Record<string, number>;
  todayMap: Record<string, number>;
  seenSet: Set<string>;
  lastViewedMap: Record<string, number>;
}> {
  const empty = { lifetimeMap: {}, todayMap: {}, seenSet: new Set<string>(), lastViewedMap: {} };
  if (!viewerEmail || candidateAdIds.length === 0) return empty;

  // Strictly O(M) HMGET + SMISMEMBER scoped to candidateAdIds instead of O(N) HGETALL/SMEMBERS over lifetime history
  const scopedIds = candidateAdIds.slice(0, 400);

  try {
    const rows = await upstashPipeline(
      [
        ["HMGET", `user:freq_lifetime:${viewerEmail}`, ...scopedIds],
        ["HMGET", `user:freq:${viewerEmail}:${todayDate}`, ...scopedIds],
        ["HMGET", `user:pacing:${viewerEmail}:${todayDate}`, ...scopedIds],
        ["SMISMEMBER", `seen:ads:${viewerEmail}`, ...scopedIds],
        ["SMISMEMBER", `earned:ads:${viewerEmail}`, ...scopedIds],
        ["HMGET", `user:last_viewed:${viewerEmail}`, ...scopedIds],
      ],
      800,
    );
    if (!Array.isArray(rows)) return empty;

    const parseHmgetInt = (raw: unknown): Record<string, number> => {
      const map: Record<string, number> = {};
      if (!Array.isArray(raw)) return map;
      for (let i = 0; i < scopedIds.length; i++) {
        const v = Math.max(0, Math.floor(Number(raw[i]) || 0));
        if (v > 0) map[scopedIds[i]] = v;
      }
      return map;
    };

    const parseHmgetTs = (raw: unknown): Record<string, number> => {
      const map: Record<string, number> = {};
      if (!Array.isArray(raw)) return map;
      for (let i = 0; i < scopedIds.length; i++) {
        const val = raw[i];
        if (!val) continue;
        const ms = typeof val === "number" ? val : Date.parse(String(val));
        if (Number.isFinite(ms) && ms > 0) {
          map[scopedIds[i]] = ms;
        }
      }
      return map;
    };

    const lifetimeMap = parseHmgetInt(rows[0]?.result);
    const freqToday = parseHmgetInt(rows[1]?.result);
    const pacingToday = parseHmgetInt(rows[2]?.result);
    const todayMap: Record<string, number> = { ...freqToday };
    for (const [k, v] of Object.entries(pacingToday)) {
      todayMap[k] = Math.max(todayMap[k] || 0, v);
    }

    const seenSet = new Set<string>();
    for (const rawFlags of [rows[3]?.result, rows[4]?.result]) {
      if (Array.isArray(rawFlags)) {
        for (let i = 0; i < scopedIds.length; i++) {
          if (Number(rawFlags[i]) === 1) {
            seenSet.add(scopedIds[i]);
          }
        }
      }
    }
    const lastViewedMap = parseHmgetTs(rows[5]?.result);
    return { lifetimeMap, todayMap, seenSet, lastViewedMap };
  } catch {
    return empty;
  }
}

export async function handleGetFeed(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  req: Request,
  body: Record<string, unknown>,
): Promise<Response> {
  const verifiedEmail = await getVerifiedUserEmail(req);
  // Zero-Trust: NEVER trust client-supplied body.email or x-user-email unless authenticated as service_role
  const viewerEmail =
    verifiedEmail && verifiedEmail !== "service_role"
      ? verifiedEmail
      : verifiedEmail === "service_role"
        ? String(req.headers.get("x-user-email") || body?.email || "")
            .toLowerCase()
            .trim()
        : "";

  const limit = Math.max(1, Math.min(50, Number(body?.limit || 25)));
  const offset = Math.max(0, Number(body?.offset || 0));

  const [viewerRes, viewerDeactRes, blockedAdsRes, blockedAdvRes] = await Promise.all([
    viewerEmail
      ? supabase
          .from("users")
          .select(
            "id, email, gender, dob, country, state, location, interest, industry, behavior, lifestyle, personality, employment, employment_status, ad_account_status, suspended_until, ad_ban_reason, mutuals",
          )
          .eq("email", viewerEmail)
          .maybeSingle()
      : Promise.resolve({ data: null }),
    viewerEmail
      ? supabase
          .from("deactivated_users")
          .select("email, reason")
          .eq("email", viewerEmail)
          .maybeSingle()
      : Promise.resolve({ data: null }),
    viewerEmail
      ? supabase.from("blocked_ads").select("ad_id").eq("reporter_email", viewerEmail).limit(500)
      : Promise.resolve({ data: [] }),
    viewerEmail
      ? supabase.from("blocked_advertisers").select("advertiser_email").eq("reporter_email", viewerEmail).limit(500)
      : Promise.resolve({ data: [] }),
  ]);

  if (
    viewerEmail &&
    (viewerDeactRes.data || viewerRes.data?.ad_account_status === "deactivated")
  ) {
    return jsonResponse({ ads: [], error: "Account is deactivated." }, 403);
  }

  if (viewerEmail) {
    const blockInfo = await evaluateAccountBlockRows(supabase, viewerDeactRes.data, viewerRes.data);
    if (blockInfo.blocked) {
      return jsonResponse(
        {
          code: "ACCOUNT_BLOCKED",
          blocked: true,
          blockType: blockInfo.blockType || "permanent",
          blockedUntil: blockInfo.blockedUntil ?? null,
          reason: blockInfo.reason ?? null,
          ads: [],
          error: blockInfo.message || "Your account is currently blocked from accessing Paayh.",
        },
        403,
      );
    }
  }

  const viewerProfile: ViewerTargetingProfile | null = viewerRes.data || null;
  const viewerCountry = String(viewerProfile?.country || "").trim();
  const hasViewerCountry =
    viewerCountry.length > 0 && viewerCountry.toUpperCase() !== "PLACEHOLDER";

  const buildPoolQuery = (sliceMode: "main" | "standard" | "rollover") => {
    let q = supabase
      .from("addsactive")
      .select(EDGE_AD_SELECT_FIELDS)
      .is("completed_at", null)
      .or("is_paused.is.null,is_paused.eq.false");

    if (sliceMode === "rollover") {
      q = q.eq("is_rollover", true);
    } else if (sliceMode === "standard") {
      q = q.or("is_bidded.is.null,is_bidded.eq.false");
    }

    if (hasViewerCountry) {
      const safeCountry = viewerCountry.replace(/[,()*%\\'"]/g, "").trim();
      if (safeCountry) {
        const titleCountry = safeCountry
          .split(/\s+/)
          .map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : ""))
          .join(" ");
        const countryVariants = Array.from(
          new Set([
            safeCountry,
            safeCountry.toLowerCase(),
            safeCountry.toUpperCase(),
            titleCountry,
            "all",
            "All",
            "ALL",
            "global",
            "Global",
          ].filter(Boolean))
        );
        q = q.or(
          `targeting_all.eq.true,is_admin_post.eq.true,country.is.null,country.eq.,country.in.(${countryVariants.join(",")})`,
        );
      }
    }

    const sliceLimit = sliceMode === "rollover" ? 60 : sliceMode === "standard" ? 65 : 250;
    return q
      .order("bid_price", { ascending: false, nullsFirst: false })
      .order("cost_per_impression", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false })
      .limit(sliceLimit);
  };

  const buildMutualQuery = () => {
    if (!viewerEmail) return Promise.resolve({ data: [], error: null });
    const q = supabase
      .from("addsactive")
      .select(EDGE_AD_SELECT_FIELDS)
      .is("completed_at", null)
      .or("is_paused.is.null,is_paused.eq.false");
    if (typeof q?.contains !== "function") {
      return Promise.resolve({ data: [], error: null });
    }
    return q.contains("mutual_targets", [viewerEmail]).limit(25);
  };

  const [mainAdsRes, standardAdsRes, rolloverAdsRes, mutualAdsRes] = await Promise.all([
    buildPoolQuery("main"),
    Promise.resolve(buildPoolQuery("standard")).catch(() => ({ data: [], error: null })),
    Promise.resolve(buildPoolQuery("rollover")).catch(() => ({ data: [], error: null })),
    Promise.resolve(buildMutualQuery()).catch(() => ({ data: [], error: null })),
  ]);

  const mergedById = new Map<string, CampaignCandidate>();
  for (const ad of mainAdsRes.data || []) {
    if (ad?.id) mergedById.set(String(ad.id), ad as CampaignCandidate);
  }
  if (!standardAdsRes.error) {
    for (const ad of standardAdsRes.data || []) {
      if (ad?.id && !mergedById.has(String(ad.id))) mergedById.set(String(ad.id), ad as CampaignCandidate);
    }
  }
  if (!rolloverAdsRes.error) {
    for (const ad of rolloverAdsRes.data || []) {
      if (ad?.id && !mergedById.has(String(ad.id))) mergedById.set(String(ad.id), ad as CampaignCandidate);
    }
  }
  if (!mutualAdsRes.error) {
    for (const ad of mutualAdsRes.data || []) {
      if (ad?.id && !mergedById.has(String(ad.id))) mergedById.set(String(ad.id), ad as CampaignCandidate);
    }
  }

  const poolAds = Array.from(mergedById.values());
  if (poolAds.length === 0) {
    return jsonResponse({ ads: [], count: 0 });
  }

  const candidateAdIds = poolAds.map((a) => String(a.id));
  const candidateOwners = Array.from(
    new Set(poolAds.map((a) => String(a.user_email || a.email || "").toLowerCase().trim()).filter(Boolean)),
  );

  const nowMs = Date.now();
  const todayDate = new Date(nowMs).toISOString().slice(0, 10);

  const fetchAllCandidateImpressions = async () => {
    if (!viewerEmail || candidateAdIds.length === 0) return [] as Array<Record<string, unknown>>;
    const CHUNK = 200;
    const chunks: string[][] = [];
    for (let i = 0; i < candidateAdIds.length; i += CHUNK) {
      chunks.push(candidateAdIds.slice(i, i + CHUNK));
    }
    const results = await Promise.all(
      chunks.map(async (chunk) => {
        const { data } = await supabase
          .from("ad_impressions")
          .select("ad_id, view_count, today_view_count, last_viewed_at")
          .eq("user_email", viewerEmail)
          .in("ad_id", chunk)
          .limit(CHUNK);
        return Array.isArray(data) ? data : [];
      }),
    );
    return results.flat();
  };

  const multiViewCandidateIds = poolAds
    .filter((a) => !a.is_admin_post && Number(a.user_frequency_cap ?? a.frequency_cap ?? 1) > 1)
    .map((a) => String(a.id));

  const fetchDeactivatedOwners = async () => {
    if (candidateOwners.length === 0) return { data: [] as Array<{ email: string }> };
    const CHUNK = 200;
    const chunks: string[][] = [];
    for (let i = 0; i < candidateOwners.length; i += CHUNK) {
      chunks.push(candidateOwners.slice(i, i + CHUNK));
    }
    const results = await Promise.all(
      chunks.map(async (chunk) => {
        const { data } = await supabase
          .from("deactivated_users")
          .select("email")
          .in("email", chunk)
          .limit(CHUNK);
        return Array.isArray(data) ? (data as Array<{ email: string }>) : [];
      }),
    );
    return { data: results.flat() };
  };

  const [deactOwnersRes, impressionRows, redisFreq, reservedSlotsByAdId] = await Promise.all([
    fetchDeactivatedOwners(),
    fetchAllCandidateImpressions(),
    fetchEdgeRedisViewerFreq(viewerEmail, todayDate, candidateAdIds),
    multiViewCandidateIds.length > 0
      ? loadReservedSlotsByAdIdsEdge(multiViewCandidateIds, supabase)
      : Promise.resolve({} as Record<string, number>),
  ]);

  const deactivatedSet = new Set<string>(
    (deactOwnersRes.data || []).map((r: { email: string }) => String(r.email || "").toLowerCase().trim()),
  );
  const blockedAdIds = new Set<string>(
    (blockedAdsRes.data || []).map((r: { ad_id: string }) => String(r.ad_id)),
  );
  const blockedAdvertisers = new Set<string>(
    (blockedAdvRes.data || []).map((r: { advertiser_email: string }) => String(r.advertiser_email || "").toLowerCase().trim()),
  );

  const impressionMap = new Map<string, { viewCount: number; todayViewCount: number; lastViewedMs: number | null }>();

  for (const imp of impressionRows) {
    const adId = String(imp.ad_id || "");
    if (!adId) continue;
    const lastMs = imp.last_viewed_at ? new Date(String(imp.last_viewed_at)).getTime() : NaN;
    const isToday = Boolean(imp.last_viewed_at) && String(imp.last_viewed_at).slice(0, 10) === todayDate;
    const dbToday = isToday ? Number(imp.today_view_count || 0) : 0;
    const dbTotal = Math.max(Number(imp.view_count || 0), dbToday);
    impressionMap.set(adId, {
      viewCount: dbTotal,
      todayViewCount: dbToday,
      lastViewedMs: Number.isFinite(lastMs) ? lastMs : null,
    });
  }

  for (const adId of new Set([
    ...Object.keys(redisFreq.lifetimeMap),
    ...Object.keys(redisFreq.todayMap),
    ...Object.keys(redisFreq.lastViewedMap),
  ])) {
    const prev = impressionMap.get(adId);
    const mergedToday = Math.max(prev?.todayViewCount || 0, redisFreq.todayMap[adId] || 0);
    const mergedTotal = Math.max(prev?.viewCount || 0, redisFreq.lifetimeMap[adId] || 0, mergedToday);
    const redisLastMs = redisFreq.lastViewedMap[adId] || null;
    const mergedLastMs =
      prev?.lastViewedMs && redisLastMs
        ? Math.max(prev.lastViewedMs, redisLastMs)
        : prev?.lastViewedMs ?? redisLastMs ?? null;
    impressionMap.set(adId, {
      viewCount: mergedTotal,
      todayViewCount: mergedToday,
      lastViewedMs: mergedLastMs,
    });
  }

  const strictFresh: Array<CampaignCandidate & { _relevanceScore?: number }> = [];
  const strictRetargeted: Array<CampaignCandidate & { _relevanceScore?: number }> = [];
  const relaxedGeoDemoFresh: Array<CampaignCandidate & { _relevanceScore?: number }> = [];
  const relaxedGeoDemoRetargeted: Array<CampaignCandidate & { _relevanceScore?: number }> = [];

  for (const ad of poolAds) {
    const adId = String(ad.id || "");
    const advEmail = String(ad.user_email || ad.email || "").toLowerCase().trim();
    const adminStmt = String(ad.admin_statement || "").toUpperCase();

    if (!adId || ad.is_paused === true || ad.completed_at) continue;
    if (adminStmt.startsWith("REJECTED:") || adminStmt.startsWith("BLOCKED:")) continue;
    if (!ad.is_admin_post && viewerEmail && advEmail === viewerEmail) continue;
    if (advEmail && deactivatedSet.has(advEmail)) continue;
    if (blockedAdIds.has(adId)) continue;
    if (advEmail && blockedAdvertisers.has(advEmail)) continue;

    const targetImps = Number(ad.impressions || 0);
    const curImps = Number(ad.impression_count || 0);
    if (!ad.is_admin_post && targetImps > 0 && curImps >= targetImps) continue;

    const isMutualTargetViewer =
      Boolean(viewerEmail) &&
      parseMutualTargetsArrayEdge(ad.mutual_targets).includes(viewerEmail);

    const dailyCap = Number(ad.daily_impression_cap || 0);
    if (!isMutualTargetViewer && dailyCap > 0 && String(ad.last_reset_date || "") === todayDate) {
      const effectiveDailyCap = dailyCap + Math.max(0, Number(ad.rollover_balance || 0));
      if (Number(ad.daily_impression_count || 0) >= effectiveDailyCap) continue;
    }

    const plan = computeCampaignBroadeningPlanEdge(ad, nowMs);
    if (plan.isScheduledFuture || plan.isExpiredPlatformPost) continue;

    const impInfo = impressionMap.get(adId);
    const todayViews = impInfo?.todayViewCount || 0;
    const rawSeenCount = impInfo
      ? impInfo.viewCount
      : redisFreq.seenSet.has(adId)
      ? plan.baseUserCap
      : 0;
    const seenCount = Math.max(rawSeenCount, todayViews);

    if (viewerEmail) {
      if (isMutualTargetViewer) {
        // Each targeted mutual receives the Mutual Ad at most once (matches separate 0..50 counter)
        if (seenCount >= 1) continue;
      } else if (!ad.is_admin_post) {
        if (seenCount >= plan.effectiveUserCap) continue;
        if (seenCount > 0) {
          if (todayViews >= plan.dailyUserCap) continue;
          if (impInfo?.lastViewedMs !== null && impInfo?.lastViewedMs !== undefined) {
            if (nowMs - impInfo.lastViewedMs < plan.minSpacingMs) continue;
          }
        } else if (plan.effectiveUserCap > 1) {
          const reservedSlots = Number(reservedSlotsByAdId[adId] || 0);
          if (reservedSlots > 0 || (targetImps > 0 && targetImps - curImps < plan.effectiveUserCap)) {
            const cohortCheck = evaluateFreshCohortEnrollmentEdge({
              impressionsTarget: targetImps,
              impressionCount: curImps,
              effectiveUserCap: plan.effectiveUserCap,
              broadeningStage: plan.broadeningStage,
              reservedSlots,
              isPlatformPost: plan.isUnpaidPlatform,
            });
            if (!cohortCheck.allowed) continue;
          }
        }
      } else if (Number(ad.user_frequency_cap) > 0) {
        const adminCap = Math.max(1, Math.floor(Number(ad.user_frequency_cap)));
        if (seenCount >= adminCap) continue;
      }
    }

    const effectiveViewerProfile: ViewerTargetingProfile | null = viewerProfile
      ? { ...viewerProfile, email: viewerProfile.email || viewerEmail || undefined }
      : viewerEmail
        ? ({ email: viewerEmail } as ViewerTargetingProfile)
        : null;

    const strictCheck = evaluateAdTargeting(ad, effectiveViewerProfile, {
      allowRolloverPsychographics: plan.broadeningStage >= 1,
      broadeningStage: plan.broadeningStage,
    });
    const urgencyBoost = (plan.urgencyMultiplier - 1) * 20;

    if (strictCheck.eligible) {
      const enriched = { ...ad, _relevanceScore: strictCheck.relevanceScore + urgencyBoost };
      if (seenCount > 0) strictRetargeted.push(enriched);
      else strictFresh.push(enriched);
      continue;
    }

    const relaxedCheck = evaluateAdTargeting(ad, effectiveViewerProfile, {
      allowRolloverPsychographics: true,
      broadeningStage: plan.broadeningStage,
    });
    if (relaxedCheck.eligible) {
      const enriched = { ...ad, _relevanceScore: relaxedCheck.relevanceScore + urgencyBoost };
      if (seenCount > 0) relaxedGeoDemoRetargeted.push(enriched);
      else relaxedGeoDemoFresh.push(enriched);
    }
  }

  const freshPool = strictFresh.length < 15 ? [...strictFresh, ...relaxedGeoDemoFresh] : strictFresh;
  const retargetPool = strictFresh.length + strictRetargeted.length < 15
    ? [...strictRetargeted, ...relaxedGeoDemoRetargeted]
    : strictRetargeted;

  // Retarget-completion-first prioritization: due enrolled retargets precede fresh ads
  const spacedRetargeted = interleaveBiddedAndStandardAds(rankAndSpaceAds(retargetPool));
  const spacedFresh = interleaveBiddedAndStandardAds(rankAndSpaceAds(freshPool));
  const combined: Array<CampaignCandidate & { _relevanceScore?: number }> = [
    ...spacedRetargeted,
    ...spacedFresh,
  ];

  const servedAt = Date.now();
  const sliced = combined.slice(offset, offset + limit).map(({ _relevanceScore, ...rest }) => rest);

  // Single batched poll-vote + O(pageSize) bookmark lookup (zero N+1!)
  const pageAdIds = sliced
    .map((ad) => String(ad.id || ""))
    .filter(Boolean);
  const pollAdIds = sliced
    .filter((ad) => normalizePollOptionsEdge(ad.poll_options).length >= 2)
    .map((ad) => String(ad.id || ""))
    .filter(Boolean);

  const userPollVotes = new Map<string, number>();
  const bookmarkedAdIdSet = new Set<string>();
  if (viewerEmail && pageAdIds.length > 0) {
    await Promise.all([
      pollAdIds.length > 0
        ? Promise.resolve(
            supabase
              .from("ad_poll_votes")
              .select("ad_id, option_index")
              .eq("user_email", viewerEmail)
              .in("ad_id", pollAdIds.slice(0, 200))
              .limit(200),
          )
            .then(({ data: voteRows }) => {
              for (const row of voteRows || []) {
                const vAdId = String(row?.ad_id || "");
                const optIdx = Number(row?.option_index);
                if (vAdId && Number.isFinite(optIdx) && optIdx >= 0 && optIdx < 5) {
                  userPollVotes.set(vAdId, optIdx);
                }
              }
            })
            .catch(() => {})
        : Promise.resolve(),
      !isEdgeDbCircuitOpen()
        ? Promise.resolve(
            supabase
              .from("ad_bookmarks")
              .select("ad_id")
              .eq("user_email", viewerEmail)
              .in("ad_id", pageAdIds.slice(0, 100)),
          )
            .then(({ data: bmRows }) => {
              for (const bm of bmRows || []) {
                const bmAdId = String(bm?.ad_id || "");
                if (bmAdId) bookmarkedAdIdSet.add(bmAdId);
              }
            })
            .catch(() => {})
        : Promise.resolve(),
    ]);
  }

  const hydratedSliced = sliced.map((ad) => {
    const adId = String(ad.id || "");
    const options = normalizePollOptionsEdge(ad.poll_options);
    const hasPoll = options.length >= 2;
    const counts = hasPoll ? normalizePollCountsEdge(ad.poll_vote_counts, options.length) : [];
    const sumCounts = counts.reduce((s, n) => s + n, 0);
    const totalVotes = hasPoll ? Math.max(sumCounts, Math.max(0, Math.floor(Number(ad.poll_total_votes) || 0))) : 0;
    const rawStyle = String(ad.post_style || "").trim().toLowerCase();
    const postStyle = rawStyle === "plain" || rawStyle === "branded" ? rawStyle : "standard";
    const customBrandName =
      typeof ad.custom_brand_name === "string" && ad.custom_brand_name.trim()
        ? ad.custom_brand_name.trim()
        : typeof ad.custom_sponsor_name === "string" && ad.custom_sponsor_name.trim()
        ? ad.custom_sponsor_name.trim()
        : null;
    const customLogoUrl =
      typeof ad.custom_logo_url === "string" && ad.custom_logo_url.trim()
        ? ad.custom_logo_url.trim()
        : typeof ad.custom_sponsor_logo === "string" && ad.custom_sponsor_logo.trim()
        ? ad.custom_sponsor_logo.trim()
        : null;

    return {
      ...ad,
      poll_question: hasPoll && typeof ad.poll_question === "string" ? ad.poll_question.trim() : null,
      poll_options: hasPoll ? options : [],
      poll_vote_counts: hasPoll ? counts : [],
      poll_total_votes: totalVotes,
      user_poll_vote: hasPoll && userPollVotes.has(adId) ? userPollVotes.get(adId)! : null,
      post_style: postStyle,
      custom_brand_name: customBrandName,
      custom_logo_url: customLogoUrl,
      is_admin_post: Boolean(ad.is_admin_post),
      is_bookmarked: bookmarkedAdIdSet.has(adId),
    };
  });

  const canSignFeedTokens = Boolean(verifiedEmail && verifiedEmail !== "service_role" && viewerEmail);
  const ranked = canSignFeedTokens
    ? await Promise.all(
        hydratedSliced.map(async (ad) => {
          const earnToken = await signEarnTokenEdge(String(ad.id || ""), viewerEmail, servedAt, "feed");
          return earnToken
            ? {
                ...ad,
                earnToken,
                verification_token: earnToken,
                _token: earnToken,
                servedAt,
                served_at: servedAt,
                _served_at: servedAt,
              }
            : {
                ...ad,
                servedAt,
                served_at: servedAt,
                _served_at: servedAt,
              };
        }),
      )
    : hydratedSliced;

  const adPublisherEmails = ranked.map((ad) => String(ad.user_email || ad.email || "").trim()).filter(Boolean);
  const profiles = await hydrateEdgePublisherProfiles(supabase, adPublisherEmails);
  const rawViewerMutuals = (viewerProfile as Record<string, unknown> | null)?.mutuals;
  const viewerMutuals = Array.isArray(rawViewerMutuals)
    ? (rawViewerMutuals as string[])
    : typeof rawViewerMutuals === "string" && rawViewerMutuals.trim()
      ? rawViewerMutuals.split(",").map((m) => m.trim()).filter(Boolean)
      : null;
  const sanitizedAds = await sanitizeEdgePublicFeedItems(
    ranked as Array<Record<string, unknown>>,
    viewerEmail,
    viewerMutuals,
    profiles,
  );

  return jsonResponse({ ads: sanitizedAds, profiles, count: sanitizedAds.length });
}

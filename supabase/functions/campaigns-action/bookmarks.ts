import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import {
  hydrateEdgePublisherProfiles,
  sanitizeEdgePublicFeedItems,
  signEarnTokenEdge,
} from "./feedProfiles.ts";

const BOOKMARK_SUMMARY_TTL_SEC = 20;
const bookmarkSummaryCacheKey = (email: string) => `bookmark:summary:${email}`;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_CHAR_WHITELIST_REGEX = /^[A-Za-z0-9\s.,?]+$/;
const URL_OR_DOMAIN_REGEX =
  /\b(?:https?|ftp|www|wa\.me|t\.me|bit\.ly|tinyurl|goo\.gl|youtu\.be|linktr\.ee)\b|\b[a-z0-9-]{2,}\.[a-z]{2,}\b/i;
const SCRIPT_OR_SQL_PATTERN_REGEX =
  /(?:<\s*script|javascript\s*:|onerror\s*=|onload\s*=|union\s+select|drop\s+table|insert\s+into|delete\s+from|alter\s+table|truncate\s+table|select\s+\*\s+from)/i;

function validateBookmarkMessageEdge(raw: unknown): { valid: boolean; sanitized: string; error?: string } {
  if (typeof raw !== "string") return { valid: false, sanitized: "", error: "Please enter a message." };
  const normalized = raw.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (!normalized) return { valid: false, sanitized: "", error: "Message cannot be empty." };
  if (normalized.length > 180) {
    return { valid: false, sanitized: normalized.slice(0, 180), error: "Message must be 180 characters or fewer." };
  }
  if (!SAFE_CHAR_WHITELIST_REGEX.test(normalized)) {
    return {
      valid: false,
      sanitized: normalized,
      error: "Only plain letters, numbers, spaces, fullstops, commas, and question marks are allowed.",
    };
  }
  if (URL_OR_DOMAIN_REGEX.test(normalized) || SCRIPT_OR_SQL_PATTERN_REGEX.test(normalized)) {
    return { valid: false, sanitized: normalized, error: "Links, scripts, or blocked terms are not allowed." };
  }
  return { valid: true, sanitized: normalized };
}

export async function handleGetBookmarkSummary(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<Response> {
  const cacheKey = bookmarkSummaryCacheKey(cleanEmail);
  const cachedRes = await upstashPipeline([["GET", cacheKey]]).catch(() => null);
  const cachedRaw = cachedRes?.[0]?.result;
  if (typeof cachedRaw === "string" && cachedRaw) {
    try {
      const parsed = JSON.parse(cachedRaw);
      if (parsed && Array.isArray(parsed.bookmarkedAdIds)) {
        return jsonResponse({
          success: true,
          unreadCount: Math.max(0, Number(parsed.unreadCount || 0)),
          bookmarkedAdIds: parsed.bookmarkedAdIds,
        });
      }
    } catch {}
  }

  const { data, error } = await supabase.rpc("get_user_bookmark_summary_atomic", {
    p_user_email: cleanEmail,
  });
  if (!error && data && typeof data === "object") {
    const summary = {
      unreadCount: Math.max(0, Number((data as Record<string, unknown>).unreadCount || 0)),
      bookmarkedAdIds: Array.isArray((data as Record<string, unknown>).bookmarkedAdIds)
        ? (data as Record<string, unknown>).bookmarkedAdIds
        : [],
    };
    await upstashPipeline([
      ["SET", cacheKey, JSON.stringify(summary), "EX", String(BOOKMARK_SUMMARY_TTL_SEC)],
    ]).catch(() => null);
    return jsonResponse({ success: true, ...summary });
  }
  return jsonResponse({ success: true, unreadCount: 0, bookmarkedAdIds: [] });
}

export async function handleGetBookmarks(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const markViewed = body?.peek !== true;
  const [{ data: bookmarkRows, error: bmErr }, { data: viewerRow }] = await Promise.all([
    supabase
      .from("ad_bookmarks")
      .select("ad_id, created_at")
      .eq("user_email", cleanEmail)
      .order("created_at", { ascending: false })
      .limit(100),
    supabase.from("users").select("mutuals").eq("email", cleanEmail).maybeSingle(),
  ]);

  const rows = !bmErr && Array.isArray(bookmarkRows) ? bookmarkRows : [];
  if (rows.length === 0) {
    if (markViewed) {
      await Promise.resolve(
        supabase.rpc("mark_bookmarks_viewed_atomic", { p_user_email: cleanEmail }),
      ).catch(() => {});
    }
    return jsonResponse({ success: true, ads: [], profiles: {}, bookmarkedAdIds: [], unreadCount: 0 });
  }

  const candidateIds = rows.map((r: { ad_id?: string }) => String(r.ad_id || "")).filter(Boolean);
  const [{ data: activeAds }, { data: impressionRows }, { data: pollVoteRows }] = await Promise.all([
    supabase.from("addsactive").select("*").in("id", candidateIds),
    supabase
      .from("ad_impressions")
      .select("ad_id, view_count, total_earned")
      .eq("user_email", cleanEmail)
      .in("ad_id", candidateIds)
      .limit(500),
    supabase
      .from("ad_poll_votes")
      .select("ad_id, option_index")
      .eq("user_email", cleanEmail)
      .in("ad_id", candidateIds)
      .limit(500),
  ]);

  const earnedByAd = new Set<string>();
  const seenByAd = new Set<string>();
  const userVoteByAd = new Map<string, number>();
  for (const pv of pollVoteRows || []) {
    const pvAdId = String((pv as Record<string, unknown>)?.ad_id || "");
    const optIdx = Number((pv as Record<string, unknown>)?.option_index);
    if (pvAdId && Number.isInteger(optIdx) && optIdx >= 0) {
      userVoteByAd.set(pvAdId, optIdx);
    }
  }
  for (const imp of impressionRows || []) {
    const adId = String(imp?.ad_id || "");
    if (!adId) continue;
    if (Number(imp?.total_earned || 0) > 0) {
      earnedByAd.add(adId);
      seenByAd.add(adId);
    } else if (Number(imp?.view_count || 0) > 0) {
      seenByAd.add(adId);
    }
  }

  const activeMap = new Map<string, Record<string, unknown>>();
  const latestMsg = new Map<string, { id: string; message: string; created_at: string }>();
  for (const ad of activeAds || []) {
    const target = Number(ad.impressions || 0);
    const count = Number(ad.impression_count || 0);
    const expired = Boolean(ad.completed_at) || Boolean(ad.is_paused) || (target > 0 && count >= target);
    if (!expired) {
      const id = String(ad.id);
      activeMap.set(id, ad);
      if (ad.last_bookmark_message && String(ad.last_bookmark_message).trim()) {
        latestMsg.set(id, {
          id: `${id}:${String(ad.last_bookmark_message_at || "latest")}`,
          message: String(ad.last_bookmark_message).trim(),
          created_at: String(ad.last_bookmark_message_at || ad.created_at || new Date().toISOString()),
        });
      }
    }
  }

  const orderedAds: Record<string, unknown>[] = [];
  const bookmarkedAdIds: string[] = [];
  const ownerEmails: string[] = [];
  const servedAt = Date.now();

  for (const r of rows) {
    const id = String(r.ad_id || "");
    const ad = activeMap.get(id);
    if (!ad) continue;
    bookmarkedAdIds.push(id);
    const ownerEmail = String(ad.user_email || ad.email || "").toLowerCase().trim();
    if (ownerEmail) ownerEmails.push(ownerEmail);
    const token = await signEarnTokenEdge(id, cleanEmail, servedAt);
    const postStyle = typeof ad.post_style === "string" ? String(ad.post_style).trim().toLowerCase() : "standard";
    let rawOpts: unknown = ad.poll_options;
    if (typeof rawOpts === "string" && rawOpts.trim().startsWith("[")) {
      try {
        rawOpts = JSON.parse(rawOpts);
      } catch {
        rawOpts = [];
      }
    }
    const pollOptions =
      postStyle === "plain" || !Array.isArray(rawOpts)
        ? []
        : rawOpts.slice(0, 5).map((o: unknown) => String(o || "").trim()).filter(Boolean);
    const hasValidPoll = pollOptions.length >= 2;
    let rawCounts: unknown = ad.poll_vote_counts;
    if (typeof rawCounts === "string" && rawCounts.trim().startsWith("[")) {
      try {
        rawCounts = JSON.parse(rawCounts);
      } catch {
        rawCounts = [];
      }
    }
    const pollCounts = hasValidPoll
      ? pollOptions.map((_: string, idx: number) =>
          Math.max(0, Math.floor(Number(Array.isArray(rawCounts) ? rawCounts[idx] : 0) || 0)),
        )
      : [];
    const sumCounts = pollCounts.reduce((acc: number, c: number) => acc + c, 0);
    const pollTotalVotes = hasValidPoll
      ? Math.max(sumCounts, Math.max(0, Math.floor(Number(ad.poll_total_votes || 0))))
      : 0;
    const rawUserVote = userVoteByAd.has(id) ? userVoteByAd.get(id)! : null;
    const userPollVote =
      hasValidPoll && rawUserVote !== null && rawUserVote >= 0 && rawUserVote < pollOptions.length
        ? rawUserVote
        : null;

    orderedAds.push({
      ...ad,
      ...(token ? { verification_token: token, _token: token } : {}),
      served_at: servedAt,
      _served_at: servedAt,
      poll_question: hasValidPoll && typeof ad.poll_question === "string" ? ad.poll_question.trim() : null,
      poll_options: hasValidPoll ? pollOptions : [],
      poll_vote_counts: pollCounts,
      poll_total_votes: pollTotalVotes,
      user_poll_vote: userPollVote,
      allow_bookmark: ad.allow_bookmark !== false,
      is_bookmarked: true,
      is_earned: earnedByAd.has(id),
      is_seen: seenByAd.has(id),
      bookmarked_at: r.created_at,
      bookmark_message: latestMsg.get(id) || null,
    });
  }

  const profiles = await hydrateEdgePublisherProfiles(supabase, ownerEmails).catch(() => ({}));
  const rawMutuals = viewerRow?.mutuals;
  const viewerMutuals = Array.isArray(rawMutuals)
    ? (rawMutuals as string[])
    : typeof rawMutuals === "string" && rawMutuals.trim()
    ? rawMutuals.split(",").map((m: string) => m.trim()).filter(Boolean)
    : [];
  const sanitizedAds = await sanitizeEdgePublicFeedItems(orderedAds, cleanEmail, viewerMutuals, profiles);

  if (markViewed) {
    await Promise.all([
      Promise.resolve(
        supabase.rpc("mark_bookmarks_viewed_atomic", { p_user_email: cleanEmail }),
      ).catch(() => {}),
      upstashPipeline([
        [
          "SET",
          bookmarkSummaryCacheKey(cleanEmail),
          JSON.stringify({ unreadCount: 0, bookmarkedAdIds }),
          "EX",
          String(BOOKMARK_SUMMARY_TTL_SEC),
        ],
      ]).catch(() => null),
    ]);
  }

  return jsonResponse({
    success: true,
    ads: sanitizedAds,
    profiles,
    bookmarkedAdIds,
    unreadCount: 0,
  });
}

export async function handleToggleBookmark(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const adId = String(body?.adId || body?.ad_id || "").trim();
  const rawAction = String(body?.toggleAction || body?.bookmarkAction || "toggle").toLowerCase().trim();
  const action = rawAction === "add" ? "add" : rawAction === "remove" ? "remove" : "toggle";
  if (!UUID_REGEX.test(adId)) {
    return errorResponse("Invalid ad identifier.", 400);
  }

  const { data, error } = await supabase.rpc("toggle_ad_bookmark_atomic", {
    p_user_email: cleanEmail,
    p_ad_id: adId,
    p_action: action,
  });

  let isBookmarked = false;
  let bookmarkCount = 0;

  if (!error && data && typeof data === "object") {
    const resObj = data as Record<string, unknown>;
    if (resObj.success === false) {
      return jsonResponse(
        { success: false, code: resObj.code, error: resObj.error },
        resObj.code === "AD_EXPIRED" ? 410 : 400,
      );
    }
    isBookmarked = Boolean(resObj.bookmarked);
    bookmarkCount = Number(resObj.bookmarkCount || 0);
  } else {
    // Fallback direct table toggle when RPC is unavailable
    const { data: existing, error: existingErr } = await supabase
      .from("ad_bookmarks")
      .select("id")
      .eq("user_email", cleanEmail)
      .eq("ad_id", adId)
      .maybeSingle();
    if (existingErr) {
      return errorResponse(existingErr.message || "Unable to verify bookmark.", 500);
    }

    if (action === "remove" || (action === "toggle" && existing)) {
      if (existing) {
        const { error: delErr } = await supabase
          .from("ad_bookmarks")
          .delete()
          .eq("user_email", cleanEmail)
          .eq("ad_id", adId);
        if (delErr) return errorResponse(delErr.message || "Unable to remove bookmark.", 500);
      }
      isBookmarked = false;
    } else {
      let { data: activeAd, error: activeAdErr } = await supabase
        .from("addsactive")
        .select("id, completed_at, is_paused, impressions, impression_count, allow_bookmark")
        .eq("id", adId)
        .maybeSingle();
      if (activeAdErr) {
        const fb = await supabase
          .from("addsactive")
          .select("id, completed_at, is_paused, impressions, impression_count")
          .eq("id", adId)
          .maybeSingle();
        activeAd = fb.data;
      }
      if (activeAd && (activeAd as Record<string, unknown>).allow_bookmark === false) {
        return errorResponse("Bookmarks are disabled for this campaign.", 403);
      }
      const target = Number(activeAd?.impressions || 0);
      const count = Number(activeAd?.impression_count || 0);
      if (!activeAd || activeAd.completed_at || activeAd.is_paused || (target > 0 && count >= target)) {
        return jsonResponse(
          { success: false, code: "AD_EXPIRED", error: "This ad is no longer active and cannot be bookmarked." },
          410,
        );
      }
      const { error: upsertErr } = await supabase
        .from("ad_bookmarks")
        .upsert([{ user_email: cleanEmail, ad_id: adId }], { onConflict: "user_email,ad_id" });
      if (upsertErr) return errorResponse(upsertErr.message || "Unable to save bookmark.", 500);
      isBookmarked = true;
    }

    const { count } = await supabase
      .from("ad_bookmarks")
      .select("id", { count: "exact", head: true })
      .eq("ad_id", adId);
    bookmarkCount = Number(count || 0);
    await supabase.from("addsactive").update({ bookmark_count: bookmarkCount }).eq("id", adId);
  }

  const { data: summary } = await supabase.rpc("get_user_bookmark_summary_atomic", {
    p_user_email: cleanEmail,
  });
  const rawIds = Array.isArray((summary as Record<string, unknown> | null)?.bookmarkedAdIds)
    ? ((summary as Record<string, unknown>).bookmarkedAdIds as unknown[]).map((id) => String(id))
    : [];
  const bookmarkedAdIds = isBookmarked
    ? rawIds.includes(adId)
      ? rawIds
      : [adId, ...rawIds]
    : rawIds.filter((id) => id !== adId);

  const unreadCount = Math.max(0, Number((summary as Record<string, unknown> | null)?.unreadCount || 0));
  await upstashPipeline([
    [
      "SET",
      bookmarkSummaryCacheKey(cleanEmail),
      JSON.stringify({ unreadCount, bookmarkedAdIds }),
      "EX",
      String(BOOKMARK_SUMMARY_TTL_SEC),
    ],
  ]).catch(() => null);

  return jsonResponse({
    success: true,
    bookmarked: isBookmarked,
    bookmarkCount,
    bookmarkedAdIds,
  });
}

export async function handleSendBookmarkMessage(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const adId = String(body?.adId || body?.ad_id || "").trim();
  if (!UUID_REGEX.test(adId)) {
    return errorResponse("Invalid campaign identifier.", 400);
  }
  const validation = validateBookmarkMessageEdge(body?.message);
  if (!validation.valid) {
    return errorResponse(validation.error || "Invalid sales message.", 400);
  }

  const { data, error } = await supabase.rpc("send_ad_bookmark_message_atomic", {
    p_advertiser_email: cleanEmail,
    p_ad_id: adId,
    p_message: validation.sanitized,
  });
  if (error || !data) {
    return errorResponse("Unable to send bookmark reminder right now.", 500);
  }
  const resObj = data as Record<string, unknown>;
  if (resObj.success === false) {
    return jsonResponse(
      {
        success: false,
        code: resObj.code,
        error: resObj.error,
        ...(resObj.nextAllowedAt ? { nextAllowedAt: resObj.nextAllowedAt } : {}),
      },
      resObj.code === "COOLDOWN_24H" ? 429 : 400,
    );
  }
  return jsonResponse({
    success: true,
    adId,
    message: validation.sanitized,
    sentAt: resObj.sentAt,
    recipientCount: Number(resObj.recipientCount || 0),
  });
}

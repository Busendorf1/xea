import redisConnection, { isRedisReady } from "@/lib/redis";

const L1_POLL_VOTE_TTL_MS = 30 * 60 * 1000;
const MAX_L1_POLL_VOTES = 10_000;
const l1PollVotes = new Map<string, { optionIndex: number; expiresAt: number }>();

function makePollVoteKey(adId: string, emailKey: string): string {
  return `poll:voted:${String(adId || "").trim()}:${String(emailKey || "").toLowerCase().trim()}`;
}

export function normalizePollOptionsArray(raw: unknown): string[] {
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) arr = parsed;
    } catch {}
  }
  return arr
    .slice(0, 5)
    .map((item) => String(item ?? "").trim())
    .filter((s) => s.length > 0);
}

export function normalizePollVoteCountsArray(raw: unknown, optionCount: number): number[] {
  if (optionCount < 2) return [];
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) arr = parsed;
    } catch {}
  }
  const counts: number[] = [];
  for (let i = 0; i < optionCount; i++) {
    const val = Math.max(0, Math.floor(Number(arr[i]) || 0));
    counts.push(val);
  }
  return counts;
}

export function computePollPercentages(counts: number[], totalVotes?: number): number[] {
  const total =
    typeof totalVotes === "number" && totalVotes >= 0
      ? totalVotes
      : counts.reduce((sum, n) => sum + Math.max(0, n), 0);
  if (total <= 0) return counts.map(() => 0);
  return counts.map((c) => Math.round((Math.max(0, c) * 100) / total));
}

export function recordUserPollVoteL1(adId: string, emailKey: string, optionIndex: number): void {
  const key = makePollVoteKey(adId, emailKey);
  if (l1PollVotes.size >= MAX_L1_POLL_VOTES && !l1PollVotes.has(key)) {
    const oldest = l1PollVotes.keys().next().value;
    if (oldest !== undefined) l1PollVotes.delete(oldest);
  }
  l1PollVotes.set(key, {
    optionIndex,
    expiresAt: Date.now() + L1_POLL_VOTE_TTL_MS,
  });
}

export function getUserPollVoteL1(adId: string, emailKey: string): number | null {
  const key = makePollVoteKey(adId, emailKey);
  const entry = l1PollVotes.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    l1PollVotes.delete(key);
    return null;
  }
  return entry.optionIndex;
}

export async function persistUserPollVoteCache(
  adId: string,
  emailKey: string,
  optionIndex: number
): Promise<void> {
  recordUserPollVoteL1(adId, emailKey, optionIndex);
  if (isRedisReady()) {
    const key = makePollVoteKey(adId, emailKey);
    await redisConnection.set(key, String(optionIndex), "EX", 86400 * 30).catch(() => {});
  }
}

/**
 * Checks whether a viewer has voted on an ad's poll (L1 -> Redis -> Postgres `ad_poll_votes`).
 */
export async function getUserPollVoteOption(
  supabase: any,
  adId: string,
  emailKey: string
): Promise<number | null> {
  const cleanAdId = String(adId || "").trim();
  const cleanEmail = String(emailKey || "").toLowerCase().trim();
  if (!cleanAdId || !cleanEmail) return null;

  const l1Val = getUserPollVoteL1(cleanAdId, cleanEmail);
  if (l1Val !== null) return l1Val;

  const redisKey = makePollVoteKey(cleanAdId, cleanEmail);
  if (isRedisReady()) {
    try {
      const cached = await redisConnection.get(redisKey);
      if (cached !== null && cached !== undefined && cached !== "") {
        const parsed = Number.parseInt(String(cached), 10);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed < 5) {
          recordUserPollVoteL1(cleanAdId, cleanEmail, parsed);
          return parsed;
        }
      }
    } catch {}
  }

  try {
    if (typeof supabase?.from === "function") {
      const { data, error } = await supabase
        .from("ad_poll_votes")
        .select("option_index")
        .eq("ad_id", cleanAdId)
        .eq("user_email", cleanEmail)
        .maybeSingle();

      if (!error && data && typeof data.option_index === "number") {
        const idx = Math.floor(data.option_index);
        if (idx >= 0 && idx < 5) {
          await persistUserPollVoteCache(cleanAdId, cleanEmail, idx);
          return idx;
        }
      }
    }
  } catch {}

  return null;
}

/**
 * Single-batch hydration of poll metadata (`poll_question`, `poll_options`, `poll_vote_counts`,
 * `poll_total_votes`, `user_poll_vote`) and admin post style metadata (`post_style`,
 * `custom_brand_name`, `custom_logo_url`, `is_admin_post`) for feed items with ZERO N+1 queries.
 */
export async function hydrateFeedPollAndStyleMetadata<T extends Record<string, any>>(
  supabase: any,
  ads: T[],
  viewerEmailKey?: string | null
): Promise<T[]> {
  if (!Array.isArray(ads) || ads.length === 0) return ads;

  // Backfill poll/style columns when feed items originated from legacy `get_user_feed` RPC
  // or stale Redis `ad:detail:*` cache entries that lacked `poll_options` / `post_style`.
  const missingMetaIds: string[] = [];
  for (const ad of ads) {
    if (!ad || !ad.id) continue;
    const hasPollButton =
      Array.isArray(ad.ad_action_buttons) && ad.ad_action_buttons.includes("poll");
    if (
      ad.poll_options === undefined ||
      ad.poll_options === null ||
      ad.poll_question === undefined ||
      ad.post_style === undefined ||
      ad.allow_bookmark === undefined ||
      (hasPollButton && normalizePollOptionsArray(ad.poll_options).length < 2)
    ) {
      missingMetaIds.push(String(ad.id));
    }
  }

  const enrichedMetaByAdId = new Map<string, Record<string, any>>();
  if (missingMetaIds.length > 0 && typeof supabase?.from === "function") {
    try {
      const targetIds = missingMetaIds.slice(0, 200);
      const runMetaSelect = async (fields: string) => {
        const metaQuery: any = supabase
          .from("addsactive")
          .select(fields)
          .in("id", targetIds);
        return typeof metaQuery?.limit === "function" ? await metaQuery.limit(200) : await metaQuery;
      };
      let { data: metaRows, error: metaErr } = await runMetaSelect(
        "id, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll, post_style, custom_brand_name, custom_logo_url, allow_bookmark"
      );
      if (metaErr) {
        const fb = await runMetaSelect(
          "id, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll"
        );
        metaRows = fb.data;
        metaErr = fb.error;
      }
      if (!metaErr && Array.isArray(metaRows)) {
        for (const row of metaRows) {
          if (row?.id) {
            enrichedMetaByAdId.set(String(row.id), row);
          }
        }
      }
    } catch {
      // Non-fatal: pre-migration schemas or unit test mocks without addsactive meta rows
    }
  }

  const mergedAds: T[] =
    enrichedMetaByAdId.size > 0
      ? ads.map((ad) => {
          if (!ad || !ad.id) return ad;
          const meta = enrichedMetaByAdId.get(String(ad.id));
          if (!meta) return ad;
          const existingPollOpts = normalizePollOptionsArray(ad.poll_options);
          const metaPollOpts = normalizePollOptionsArray(meta.poll_options);
          return {
            ...ad,
            poll_question: ad.poll_question ?? meta.poll_question,
            poll_options:
              existingPollOpts.length >= 2
                ? ad.poll_options
                : metaPollOpts.length >= 2
                ? meta.poll_options
                : ad.poll_options !== undefined && ad.poll_options !== null
                ? ad.poll_options
                : meta.poll_options,
            poll_vote_counts: ad.poll_vote_counts ?? meta.poll_vote_counts,
            poll_total_votes: ad.poll_total_votes ?? meta.poll_total_votes,
            clicks_poll: ad.clicks_poll ?? meta.clicks_poll,
            post_style: ad.post_style !== undefined ? ad.post_style : meta.post_style,
            custom_brand_name: ad.custom_brand_name !== undefined ? ad.custom_brand_name : meta.custom_brand_name,
            custom_logo_url: ad.custom_logo_url !== undefined ? ad.custom_logo_url : meta.custom_logo_url,
            allow_bookmark: ad.allow_bookmark !== undefined ? ad.allow_bookmark : meta.allow_bookmark,
          };
        })
      : ads;

  const cleanViewer = String(viewerEmailKey || "").toLowerCase().trim();
  const pollAdIds: string[] = [];

  for (const ad of mergedAds) {
    if (!ad || !ad.id) continue;
    const opts = normalizePollOptionsArray(ad.poll_options);
    if (opts.length >= 2) {
      pollAdIds.push(String(ad.id));
    }
  }

  const userVotesByAdId = new Map<string, number>();

  if (cleanViewer && pollAdIds.length > 0) {
    const missingFromL1: string[] = [];
    for (const adId of pollAdIds) {
      const l1Vote = getUserPollVoteL1(adId, cleanViewer);
      if (l1Vote !== null) {
        userVotesByAdId.set(adId, l1Vote);
      } else {
        missingFromL1.push(adId);
      }
    }

    let missingFromRedis: string[] = [];
    if (missingFromL1.length > 0 && isRedisReady() && typeof redisConnection?.mget === "function") {
      try {
        const keys = missingFromL1.map((adId) => makePollVoteKey(adId, cleanViewer));
        const rawVals = await redisConnection.mget(keys);
        if (Array.isArray(rawVals)) {
          rawVals.forEach((raw, idx) => {
            const adId = missingFromL1[idx];
            const parsed = raw !== null && raw !== undefined && raw !== "" ? Number.parseInt(String(raw), 10) : NaN;
            if (Number.isFinite(parsed) && parsed >= 0 && parsed < 5) {
              userVotesByAdId.set(adId, parsed);
              recordUserPollVoteL1(adId, cleanViewer, parsed);
            } else {
              missingFromRedis.push(adId);
            }
          });
        } else {
          missingFromRedis = missingFromL1;
        }
      } catch {
        missingFromRedis = missingFromL1;
      }
    } else {
      missingFromRedis = missingFromL1;
    }

    if (missingFromRedis.length > 0 && typeof supabase?.from === "function") {
      try {
        const voteQuery: any = supabase
          .from("ad_poll_votes")
          .select("ad_id, option_index")
          .eq("user_email", cleanViewer)
          .in("ad_id", missingFromRedis.slice(0, 200));
        const { data: voteRows, error: voteErr } =
          typeof voteQuery?.limit === "function" ? await voteQuery.limit(200) : await voteQuery;

        if (!voteErr && Array.isArray(voteRows) && voteRows.length > 0) {
          const pipe =
            isRedisReady() && typeof (redisConnection as any).pipeline === "function"
              ? redisConnection.pipeline()
              : null;
          for (const row of voteRows) {
            const adId = String(row?.ad_id || "");
            const optIdx = Number(row?.option_index);
            if (adId && Number.isFinite(optIdx) && optIdx >= 0 && optIdx < 5) {
              userVotesByAdId.set(adId, optIdx);
              recordUserPollVoteL1(adId, cleanViewer, optIdx);
              if (pipe) {
                pipe.set(makePollVoteKey(adId, cleanViewer), String(optIdx), "EX", 86400 * 30);
              }
            }
          }
          if (pipe) pipe.exec().catch(() => {});
        }
      } catch {}
    }
  }

  return mergedAds.map((ad) => {
    if (!ad || typeof ad !== "object") return ad;
    const adId = String(ad.id || "");
    const options = normalizePollOptionsArray(ad.poll_options);
    const hasValidPoll = options.length >= 2;
    const counts = hasValidPoll ? normalizePollVoteCountsArray(ad.poll_vote_counts, options.length) : [];
    const sumCounts = counts.reduce((sum, n) => sum + n, 0);
    const totalVotes = hasValidPoll
      ? Math.max(sumCounts, Math.max(0, Math.floor(Number(ad.poll_total_votes) || 0)))
      : 0;
    const rawStyle = String(ad.post_style || "").trim().toLowerCase();
    const postStyle: "standard" | "branded" | "plain" =
      rawStyle === "plain" || rawStyle === "branded" ? rawStyle : "standard";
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
      poll_question: hasValidPoll && typeof ad.poll_question === "string" ? ad.poll_question.trim() : null,
      poll_options: hasValidPoll ? options : [],
      poll_vote_counts: hasValidPoll ? counts : [],
      poll_total_votes: totalVotes,
      user_poll_vote: hasValidPoll && userVotesByAdId.has(adId) ? userVotesByAdId.get(adId)! : null,
      post_style: postStyle,
      custom_brand_name: customBrandName,
      custom_logo_url: customLogoUrl,
      is_admin_post: Boolean(ad.is_admin_post),
    };
  });
}

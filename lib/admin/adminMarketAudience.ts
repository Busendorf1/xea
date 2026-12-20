import type {
  AdAudienceIntelligence,
  AdAudienceUserEntry,
  AdvertiserProfileLite,
  TopListenerEntry,
} from "./adminMarketTypes";
import {
  isMonetizedFlag,
  resolveDisplayName,
  round2,
  toPosInt,
  toPosNum,
} from "./adminMarketPrimitives";

const BUY_CLICK_TYPES = new Set(["product_cta", "website", "whatsapp", "phone"]);

export function estimateFocusSecondsFromEarning(
  amount: number,
  rawCpi: number,
  explicitFocusSeconds?: unknown
): { seconds: number; estimated: boolean } {
  const explicit = Number(explicitFocusSeconds);
  if (Number.isFinite(explicit) && explicit > 0) {
    return { seconds: Math.round(explicit), estimated: false };
  }
  const safeAmt = toPosNum(amount);
  const safeCpi = toPosNum(rawCpi);
  if (safeAmt > 0 && safeCpi > 0) {
    const share = Math.min(0.82, Math.max(0.492, safeAmt / safeCpi));
    const bonus = ((share - 0.492) / 0.328) * 20;
    return { seconds: Math.round(20 + bonus), estimated: true };
  }
  return { seconds: 20, estimated: true };
}

export function mergeAdAudienceEntries(input: {
  impressions: Array<Record<string, any>>;
  ctaClicks: Array<Record<string, any>>;
  pollVotes: Array<Record<string, any>>;
  earnPayments: Array<Record<string, any>>;
  profilesMap: Record<string, Partial<AdvertiserProfileLite>>;
  fallbackCpi?: number;
  ctaPerUserTrackingActive?: boolean;
}): AdAudienceIntelligence {
  const byEmail = new Map<
    string,
    {
      views: number;
      clickChannels: Map<string, number>;
      totalClicks: number;
      votedPoll: boolean;
      pollOptionIndex: number | null;
      explicitFocusSeconds: number;
      derivedFocusSeconds: number;
      totalEarned: number;
      lastActiveMs: number;
      lastActiveAt: string | null;
    }
  >();

  const touch = (emailRaw: unknown, timestamp?: unknown) => {
    const email = String(emailRaw || "").trim().toLowerCase();
    if (!email) return null;
    let rec = byEmail.get(email);
    if (!rec) {
      rec = {
        views: 0,
        clickChannels: new Map(),
        totalClicks: 0,
        votedPoll: false,
        pollOptionIndex: null,
        explicitFocusSeconds: 0,
        derivedFocusSeconds: 0,
        totalEarned: 0,
        lastActiveMs: 0,
        lastActiveAt: null,
      };
      byEmail.set(email, rec);
    }
    if (timestamp) {
      const ms = Date.parse(String(timestamp));
      if (Number.isFinite(ms) && ms > rec.lastActiveMs) {
        rec.lastActiveMs = ms;
        rec.lastActiveAt = new Date(ms).toISOString();
      }
    }
    return rec;
  };

  for (const imp of input.impressions || []) {
    const rec = touch(imp?.user_email, imp?.last_viewed_at || imp?.created_at);
    if (!rec) continue;
    const vc = Math.max(1, toPosInt(imp?.view_count) || 1);
    rec.views = Math.max(rec.views, vc);
    const explicitSecs = toPosInt(imp?.total_focus_seconds);
    if (explicitSecs > 0) {
      rec.explicitFocusSeconds = Math.max(rec.explicitFocusSeconds, explicitSecs);
    }
    const impEarned = toPosNum(imp?.total_earned);
    if (impEarned > 0) {
      rec.totalEarned = Math.max(rec.totalEarned, round2(impEarned));
    }
  }

  for (const clk of input.ctaClicks || []) {
    const rec = touch(clk?.user_email, clk?.last_clicked_at || clk?.first_clicked_at);
    if (!rec) continue;
    const ch = String(clk?.click_type || "product_cta").trim().toLowerCase();
    const cnt = Math.max(1, toPosInt(clk?.click_count) || 1);
    rec.clickChannels.set(ch, (rec.clickChannels.get(ch) || 0) + cnt);
    rec.totalClicks += cnt;
  }

  for (const pv of input.pollVotes || []) {
    const rec = touch(pv?.user_email, pv?.created_at);
    if (!rec) continue;
    rec.votedPoll = true;
    const opt = Number(pv?.option_index);
    if (Number.isInteger(opt) && opt >= 0) {
      rec.pollOptionIndex = opt;
    }
    if (!rec.clickChannels.has("poll")) {
      rec.clickChannels.set("poll", 1);
      rec.totalClicks += 1;
    }
    if (rec.views === 0) rec.views = 1;
  }

  const earnCountsByEmail = new Map<string, { sum: number; focusSum: number; anyExact: boolean }>();
  for (const pay of input.earnPayments || []) {
    const email = String(pay?.user_email || "").trim().toLowerCase();
    const rec = touch(email, pay?.created_at);
    if (!rec) continue;
    if (rec.views === 0) rec.views = 1;
    const amt = toPosNum(pay?.amount);
    const meta = (pay?.metadata && typeof pay.metadata === "object" ? pay.metadata : {}) as Record<
      string,
      any
    >;
    const rawCpi = toPosNum(meta.raw_cpi) || toPosNum(input.fallbackCpi);
    const focusInfo = estimateFocusSecondsFromEarning(
      amt,
      rawCpi,
      meta.focus_duration_seconds
    );
    const cur = earnCountsByEmail.get(email) || { sum: 0, focusSum: 0, anyExact: false };
    cur.sum = round2(cur.sum + amt);
    cur.focusSum += focusInfo.seconds;
    if (!focusInfo.estimated) cur.anyExact = true;
    earnCountsByEmail.set(email, cur);
  }

  for (const [email, eData] of earnCountsByEmail.entries()) {
    const rec = byEmail.get(email);
    if (!rec) continue;
    rec.totalEarned = Math.max(rec.totalEarned, eData.sum);
    rec.derivedFocusSeconds = eData.focusSum;
    if (eData.anyExact && rec.explicitFocusSeconds === 0) {
      rec.explicitFocusSeconds = eData.focusSum;
    }
  }

  const entries: AdAudienceUserEntry[] = [];
  let totalViews = 0;
  let totalCtaClicksLogged = 0;
  let totalFocusSeconds = 0;
  let totalPaidToEarners = 0;

  for (const [email, rec] of byEmail.entries()) {
    const profile = input.profilesMap[email] || null;
    const { displayName, username } = resolveDisplayName(email, profile);
    const focusIsEstimated = rec.explicitFocusSeconds <= 0;
    const focusSeconds =
      rec.explicitFocusSeconds > 0
        ? rec.explicitFocusSeconds
        : rec.derivedFocusSeconds > 0
        ? Math.max(rec.derivedFocusSeconds, rec.views * 16)
        : rec.views * 16;

    const clickChannels = Array.from(rec.clickChannels.entries()).map(([clickType, count]) => ({
      clickType,
      count,
    }));

    totalViews += rec.views;
    totalCtaClicksLogged += rec.totalClicks;
    totalFocusSeconds += focusSeconds;
    totalPaidToEarners = round2(totalPaidToEarners + rec.totalEarned);

    entries.push({
      userEmail: email,
      displayName,
      username,
      country: profile?.country ? String(profile.country) : null,
      atwTier: profile?.atw_tier ? String(profile.atw_tier) : null,
      isMonetized: isMonetizedFlag(profile?.monetized),
      views: rec.views,
      clicked: rec.totalClicks > 0,
      clickChannels,
      totalClicks: rec.totalClicks,
      votedPoll: rec.votedPoll,
      pollOptionIndex: rec.pollOptionIndex,
      focusSeconds,
      focusIsEstimated,
      totalEarned: round2(rec.totalEarned),
      lastActiveAt: rec.lastActiveAt,
    });
  }

  const viewers = [...entries].sort(
    (a, b) =>
      b.views - a.views ||
      b.focusSeconds - a.focusSeconds ||
      (b.lastActiveAt || "").localeCompare(a.lastActiveAt || "")
  );
  const clickers = entries
    .filter((e) => e.totalClicks > 0)
    .sort((a, b) => b.totalClicks - a.totalClicks || b.views - a.views);
  const topTimeSpent = [...entries].sort(
    (a, b) => b.focusSeconds - a.focusSeconds || b.totalEarned - a.totalEarned
  );
  const topEarners = entries
    .filter((e) => e.totalEarned > 0)
    .sort((a, b) => b.totalEarned - a.totalEarned || b.focusSeconds - a.focusSeconds);

  return {
    summary: {
      uniqueViewers: viewers.length,
      uniqueClickers: clickers.length,
      uniqueEarners: topEarners.length,
      totalViews,
      totalCtaClicksLogged,
      totalFocusSeconds,
      avgFocusSecondsPerViewer:
        viewers.length > 0 ? Math.round(totalFocusSeconds / viewers.length) : 0,
      totalPaidToEarners,
      ctaPerUserTrackingActive: Boolean(input.ctaPerUserTrackingActive),
    },
    viewers,
    clickers,
    topTimeSpent,
    topEarners,
  };
}

export function aggregateTopListeners(input: {
  impressions: Array<Record<string, any>>;
  ctaClicks: Array<Record<string, any>>;
  earnPayments: Array<Record<string, any>>;
  profilesMap: Record<string, Partial<AdvertiserProfileLite>>;
  adCpiById?: Record<string, number>;
}): TopListenerEntry[] {
  const byEmail = new Map<
    string,
    {
      totalEarned: number;
      explicitRetainedRevenue: number;
      derivedRetainedRevenue: number;
      explicitFocusSeconds: number;
      derivedFocusSeconds: number;
      totalViews: number;
      totalClicks: number;
      buyClicks: number;
      lastActiveMs: number;
      lastActiveAt: string | null;
    }
  >();

  const touch = (emailRaw: unknown, timestamp?: unknown) => {
    const email = String(emailRaw || "").trim().toLowerCase();
    if (!email) return null;
    let rec = byEmail.get(email);
    if (!rec) {
      rec = {
        totalEarned: 0,
        explicitRetainedRevenue: 0,
        derivedRetainedRevenue: 0,
        explicitFocusSeconds: 0,
        derivedFocusSeconds: 0,
        totalViews: 0,
        totalClicks: 0,
        buyClicks: 0,
        lastActiveMs: 0,
        lastActiveAt: null,
      };
      byEmail.set(email, rec);
    }
    if (timestamp) {
      const ms = Date.parse(String(timestamp));
      if (Number.isFinite(ms) && ms > rec.lastActiveMs) {
        rec.lastActiveMs = ms;
        rec.lastActiveAt = new Date(ms).toISOString();
      }
    }
    return rec;
  };

  for (const imp of input.impressions || []) {
    const rec = touch(imp?.user_email, imp?.last_viewed_at || imp?.created_at);
    if (!rec) continue;
    const views = Math.max(1, toPosInt(imp?.view_count) || 1);
    rec.totalViews += views;
    rec.explicitFocusSeconds += toPosInt(imp?.total_focus_seconds);

    const explicitRetained = toPosNum(imp?.platform_retained_revenue);
    if (explicitRetained > 0) {
      rec.explicitRetainedRevenue = round2(rec.explicitRetainedRevenue + explicitRetained);
    } else if (toPosNum(imp?.total_earned) === 0 && input.adCpiById) {
      const adCpi = toPosNum(input.adCpiById[String(imp?.ad_id || "")]);
      if (adCpi > 0) {
        rec.derivedRetainedRevenue = round2(rec.derivedRetainedRevenue + views * adCpi);
      }
    }
  }

  for (const clk of input.ctaClicks || []) {
    const rec = touch(clk?.user_email, clk?.last_clicked_at);
    if (!rec) continue;
    const cnt = Math.max(1, toPosInt(clk?.click_count) || 1);
    rec.totalClicks += cnt;
    const clickType = String(clk?.click_type || "").trim().toLowerCase();
    if (BUY_CLICK_TYPES.has(clickType)) {
      rec.buyClicks += cnt;
    }
  }

  const earnSums = new Map<string, { sum: number; focusSum: number; anyExact: boolean }>();
  for (const pay of input.earnPayments || []) {
    const email = String(pay?.user_email || "").trim().toLowerCase();
    const rec = touch(email, pay?.created_at);
    if (!rec) continue;
    const amt = toPosNum(pay?.amount);
    const meta = (pay?.metadata && typeof pay.metadata === "object" ? pay.metadata : {}) as Record<
      string,
      any
    >;
    const focusInfo = estimateFocusSecondsFromEarning(
      amt,
      toPosNum(meta.raw_cpi),
      meta.focus_duration_seconds
    );
    const cur = earnSums.get(email) || { sum: 0, focusSum: 0, anyExact: false };
    cur.sum = round2(cur.sum + amt);
    cur.focusSum += focusInfo.seconds;
    if (!focusInfo.estimated) cur.anyExact = true;
    earnSums.set(email, cur);
  }

  for (const [email, eData] of earnSums.entries()) {
    const rec = byEmail.get(email);
    if (!rec) continue;
    rec.totalEarned = round2(Math.max(rec.totalEarned, eData.sum));
    rec.derivedFocusSeconds = eData.focusSum;
    if (eData.anyExact && rec.explicitFocusSeconds === 0) {
      rec.explicitFocusSeconds = eData.focusSum;
    }
    if (rec.totalViews === 0) rec.totalViews = 1;
  }

  const list: TopListenerEntry[] = [];
  for (const [email, rec] of byEmail.entries()) {
    const profile = input.profilesMap[email] || null;
    const { displayName, username } = resolveDisplayName(email, profile);
    const isMonetized = isMonetizedFlag(profile?.monetized);
    const focusIsEstimated = rec.explicitFocusSeconds <= 0;
    const totalFocusSeconds =
      rec.explicitFocusSeconds > 0
        ? rec.explicitFocusSeconds
        : rec.derivedFocusSeconds > 0
        ? Math.max(rec.derivedFocusSeconds, rec.totalViews * 16)
        : rec.totalViews * 16;

    const platformRetainedRevenue =
      rec.explicitRetainedRevenue > 0
        ? rec.explicitRetainedRevenue
        : !isMonetized && rec.totalEarned === 0
        ? rec.derivedRetainedRevenue
        : 0;

    list.push({
      userEmail: email,
      displayName,
      username,
      country: profile?.country ? String(profile.country) : null,
      atwTier: profile?.atw_tier ? String(profile.atw_tier) : null,
      isMonetized,
      totalEarned: rec.totalEarned,
      platformRetainedRevenue,
      totalFocusSeconds,
      focusIsEstimated,
      totalViews: rec.totalViews,
      totalClicks: rec.totalClicks,
      buyClicks: rec.buyClicks,
      walletBalance: round2(toPosNum(profile?.balance)),
      totalWithdrawn: round2(toPosNum(profile?.withdrawal)),
      lastActiveAt: rec.lastActiveAt,
    });
  }

  return list.sort(
    (a, b) =>
      b.totalEarned - a.totalEarned ||
      b.totalFocusSeconds - a.totalFocusSeconds ||
      b.totalViews - a.totalViews
  );
}

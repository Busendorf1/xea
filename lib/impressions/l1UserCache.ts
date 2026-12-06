// ── L1 Per-User Pending Impression Cache (Guarantees 0ms Feed Max-Frequency Exclusion) ──
const L1_USER_IMP_TTL_MS = 15 * 60 * 1000;
const MAX_L1_USER_IMP_USERS = 5000;

interface L1UserAdImpEntry {
  viewCount: number;
  todayViewCount: number;
  todayDate: string;
  lastViewedIso: string;
  expiresAt: number;
}

const l1UserAdImpressions = new Map<string, Map<string, L1UserAdImpEntry>>();

export function recordL1UserAdImpression(
  emailKey: string,
  adId: string,
  options?: { absoluteViewCount?: number; absoluteTodayCount?: number; nowIso?: string }
): void {
  const cleanEmail = String(emailKey || "").toLowerCase().trim();
  const cleanAdId = String(adId || "").trim();
  if (!cleanEmail || !cleanAdId) return;

  const now = Date.now();
  const nowIso = options?.nowIso || new Date(now).toISOString();
  const todayDate = nowIso.slice(0, 10);

  let userMap = l1UserAdImpressions.get(cleanEmail);
  if (!userMap) {
    if (l1UserAdImpressions.size >= MAX_L1_USER_IMP_USERS) {
      const oldestKey = l1UserAdImpressions.keys().next().value;
      if (oldestKey !== undefined) l1UserAdImpressions.delete(oldestKey);
    }
    userMap = new Map();
    l1UserAdImpressions.set(cleanEmail, userMap);
  }

  const prev = userMap.get(cleanAdId);
  const validPrev = prev && prev.expiresAt > now ? prev : null;
  const nextViewCount =
    options?.absoluteViewCount !== undefined
      ? Math.max(options.absoluteViewCount, validPrev?.viewCount || 0)
      : (validPrev?.viewCount || 0) + 1;
  const prevTodayCount = validPrev && validPrev.todayDate === todayDate ? validPrev.todayViewCount : 0;
  const nextTodayCount =
    options?.absoluteTodayCount !== undefined
      ? Math.max(options.absoluteTodayCount, prevTodayCount)
      : prevTodayCount + 1;

  userMap.set(cleanAdId, {
    viewCount: nextViewCount,
    todayViewCount: nextTodayCount,
    todayDate,
    lastViewedIso: nowIso,
    expiresAt: now + L1_USER_IMP_TTL_MS,
  });
}

export function getL1UserAdImpressions(
  emailKey: string
): Map<string, { view_count: number; today_view_count: number; last_viewed_at: string }> {
  const out = new Map<string, { view_count: number; today_view_count: number; last_viewed_at: string }>();
  const cleanEmail = String(emailKey || "").toLowerCase().trim();
  if (!cleanEmail) return out;
  const userMap = l1UserAdImpressions.get(cleanEmail);
  if (!userMap) return out;

  const now = Date.now();
  const todayDate = new Date(now).toISOString().slice(0, 10);
  for (const [adId, entry] of userMap.entries()) {
    if (entry.expiresAt <= now) {
      userMap.delete(adId);
      continue;
    }
    out.set(adId, {
      view_count: entry.viewCount,
      today_view_count: entry.todayDate === todayDate ? entry.todayViewCount : 0,
      last_viewed_at: entry.lastViewedIso,
    });
  }
  if (userMap.size === 0) {
    l1UserAdImpressions.delete(cleanEmail);
  }
  return out;
}

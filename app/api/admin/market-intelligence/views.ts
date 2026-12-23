import { overlayPendingCampaignMetrics } from "@/lib/impressionBuffer";
import { NGN_AD_RATES } from "@/lib/utils/currency";
import {
  computeAdFinancials,
  dedupeCampaignRows,
  isMonetizedFlag,
  resolveDisplayName,
  type AdFinancialSummary,
  type AdvertiserLeaderboardEntry,
  type TopListenerEntry,
} from "@/lib/admin/adminMarketMetrics";
import {
  AD_PRIMARY_COLS,
  fetchProfilesMapByEmails,
  getOrComputeFallbackSnapshot,
  sanitizeSearchFilter,
} from "./snapshot";
import { isRollupReady } from "./rollups";

export async function handleAdvertisersView(
  dbClient: any,
  opts: {
    page: number;
    limit: number;
    status: string;
    category: string;
    search: string;
    fresh: boolean;
  }
) {
  const from = (opts.page - 1) * opts.limit;
  const to = from + opts.limit - 1;
  const search = sanitizeSearchFilter(opts.search);

  try {
    const rollupState = await isRollupReady(dbClient);
    if (rollupState.ready) {
      const ADVERTISER_ROLLUP_COLS =
        "user_email, total_spend, active_spend_committed, active_spend_consumed, active_remaining_circulation, concluded_spend, active_ads_count, concluded_ads_count, total_ads_count, is_currently_running, total_views, total_cta_clicks, categories";
      let q = dbClient.from("admin_advertiser_rollup").select(ADVERTISER_ROLLUP_COLS, { count: "estimated" });
      if (opts.status === "running") {
        q = q.eq("is_currently_running", true).order("active_spend_committed", { ascending: false });
      } else if (opts.status === "concluded") {
        q = q.gt("concluded_ads_count", 0).order("concluded_spend", { ascending: false });
      } else {
        q = q.order("total_spend", { ascending: false });
      }
      if (opts.category !== "all") {
        q = q.contains("categories", [opts.category]);
      }
      if (search) {
        const lower = search.trim().toLowerCase();
        q = q.eq("user_email", lower);
      }

      const res = await q.range(from, to);
      if (!res?.error && Array.isArray(res?.data)) {
        const emails = res.data.map((r: any) => String(r.user_email || "")).filter(Boolean);
        const profilesMap = await fetchProfilesMapByEmails(dbClient, emails);
        const items: AdvertiserLeaderboardEntry[] = res.data.map((r: any) => {
          const email = String(r.user_email || "").trim().toLowerCase();
          const prof = profilesMap[email] || null;
          const { displayName, username } = resolveDisplayName(email, prof);
          const views = Math.max(0, Number(r.total_views || 0));
          const clicks = Math.max(0, Number(r.total_cta_clicks || 0));
          return {
            userEmail: email,
            displayName,
            username,
            country: prof?.country ? String(prof.country) : null,
            isMonetized: isMonetizedFlag(prof?.monetized),
            totalSpend: Math.max(0, Number(r.total_spend || 0)),
            activeSpendCommitted: Math.max(0, Number(r.active_spend_committed || 0)),
            activeSpendConsumed: Math.max(0, Number(r.active_spend_consumed || 0)),
            activeRemainingCirculation: Math.max(0, Number(r.active_remaining_circulation || 0)),
            concludedSpend: Math.max(0, Number(r.concluded_spend || 0)),
            activeAdsCount: Math.max(0, Number(r.active_ads_count || 0)),
            concludedAdsCount: Math.max(0, Number(r.concluded_ads_count || 0)),
            totalAdsCount: Math.max(0, Number(r.total_ads_count || 0)),
            isCurrentlyRunning: Boolean(r.is_currently_running),
            totalViews: views,
            totalCtaClicks: clicks,
            ctr: views > 0 ? Math.round((clicks / views) * 10000) / 100 : 0,
            categories: Array.isArray(r.categories) ? r.categories : [],
            ads: [],
          };
        });
        const total = Number(res.count ?? items.length);
        return {
          success: true,
          mode: "rollup" as const,
          page: opts.page,
          limit: opts.limit,
          total,
          hasMore: from + items.length < total,
          items,
        };
      }
    }
  } catch {}

  const { snapshot } = await getOrComputeFallbackSnapshot(dbClient, opts.fresh);
  const qLower = search.toLowerCase();
  const filtered = (snapshot.advertisers as AdvertiserLeaderboardEntry[])
    .filter((adv) => {
      if (opts.status === "running" && !adv.isCurrentlyRunning) return false;
      if (opts.status === "concluded" && adv.concludedAdsCount === 0) return false;
      if (opts.category !== "all" && !adv.categories.includes(opts.category)) return false;
      if (qLower) {
        const hay = `${adv.displayName} ${adv.username || ""} ${adv.userEmail}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (opts.status === "running") {
        return b.activeSpendCommitted - a.activeSpendCommitted || b.totalSpend - a.totalSpend;
      }
      if (opts.status === "concluded") {
        return b.concludedSpend - a.concludedSpend || b.totalSpend - a.totalSpend;
      }
      return b.totalSpend - a.totalSpend;
    });

  const items = filtered.slice(from, to + 1);
  return {
    success: true,
    mode: "fallback" as const,
    page: opts.page,
    limit: opts.limit,
    total: filtered.length,
    hasMore: from + items.length < filtered.length,
    items,
  };
}

export async function handleAdvertiserAdsView(dbClient: any, rawEmail: string) {
  const cleanEmail = String(rawEmail || "").trim().toLowerCase();
  if (!cleanEmail) {
    return { success: false, error: "email parameter is required" };
  }

  const [activeRes, completedRes] = await Promise.all([
    dbClient
      .from("addsactive")
      .select(AD_PRIMARY_COLS)
      .eq("user_email", cleanEmail)
      .order("created_at", { ascending: false })
      .limit(100),
    dbClient
      .from("completed_ads")
      .select(AD_PRIMARY_COLS)
      .eq("user_email", cleanEmail)
      .order("completed_at", { ascending: false })
      .limit(100),
  ]);

  const rawActive = !activeRes?.error && Array.isArray(activeRes?.data) ? activeRes.data : [];
  const rawCompleted =
    !completedRes?.error && Array.isArray(completedRes?.data) ? completedRes.data : [];

  const overlaidActive = await overlayPendingCampaignMetrics(rawActive).catch(() => rawActive);
  const { active, concluded } = dedupeCampaignRows(overlaidActive, rawCompleted, []);
  const items: AdFinancialSummary[] = [...active, ...concluded]
    .filter((ad) => !ad.isAdminPost)
    .sort((a, b) => b.totalBudget - a.totalBudget);

  return {
    success: true,
    email: cleanEmail,
    items,
  };
}

export async function handleCampaignsView(
  dbClient: any,
  opts: {
    page: number;
    limit: number;
    status: string;
    category: string;
    sort: string;
    search: string;
  }
) {
  const from = (opts.page - 1) * opts.limit;
  const search = sanitizeSearchFilter(opts.search);

  const buildTableQuery = (table: "addsactive" | "completed_ads", countOnly = false) => {
    let q = dbClient
      .from(table)
      .select(countOnly ? "id" : AD_PRIMARY_COLS, { count: "estimated", head: countOnly })
      .eq("is_admin_post", false);
    if (opts.category !== "all") {
      q = q.eq("ad_type", opts.category);
    }
    if (search) {
      const s = search.trim();
      const lower = s.toLowerCase();
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
      if (isUuid) {
        q = q.eq("id", s);
      } else if (lower.includes("@") && !lower.includes(" ")) {
        q = q.eq("user_email", lower);
      } else if (Object.prototype.hasOwnProperty.call(NGN_AD_RATES, lower)) {
        q = q.or(`ad_type.eq.${lower},industry.eq.${lower}`);
      } else {
        q = q.gte("product_name", s).lt("product_name", `${s}\uffff`);
      }
    }
    if (!countOnly) {
      if (opts.sort === "views") {
        q = q.order("impression_count", { ascending: false, nullsFirst: false });
      } else if (opts.sort === "clicks") {
        q = q.order("clicks_product_cta", { ascending: false, nullsFirst: false });
      } else {
        q = q.order("total_cost", { ascending: false, nullsFirst: false });
      }
    }
    return q;
  };

  if (opts.status === "active") {
    const res = await buildTableQuery("addsactive").range(from, from + opts.limit - 1);
    const rows = !res?.error && Array.isArray(res?.data) ? res.data : [];
    const overlaid = await overlayPendingCampaignMetrics(rows).catch(() => rows);
    const items = overlaid.map((r: any) => computeAdFinancials(r, "addsactive"));
    const total = Number(res?.count ?? items.length);
    return {
      success: true,
      mode: "rollup" as const,
      page: opts.page,
      limit: opts.limit,
      total,
      hasMore: from + items.length < total,
      items,
    };
  }

  if (opts.status === "concluded") {
    const res = await buildTableQuery("completed_ads").range(from, from + opts.limit - 1);
    const rows = !res?.error && Array.isArray(res?.data) ? res.data : [];
    const items = rows.map((r: any) => computeAdFinancials(r, "completed_ads"));
    const total = Number(res?.count ?? items.length);
    return {
      success: true,
      mode: "rollup" as const,
      page: opts.page,
      limit: opts.limit,
      total,
      hasMore: from + items.length < total,
      items,
    };
  }

  // Combined "all": active slice then completed_ads slice across indexed tables
  const [activeCountRes, concludedCountRes] = await Promise.all([
    buildTableQuery("addsactive", true),
    buildTableQuery("completed_ads", true),
  ]);
  const totalActive = Number(activeCountRes?.count ?? 0);
  const totalConcluded = Number(concludedCountRes?.count ?? 0);
  const total = totalActive + totalConcluded;

  const items: AdFinancialSummary[] = [];
  if (from < totalActive) {
    const activeEnd = Math.min(from + opts.limit - 1, totalActive - 1);
    const aRes = await buildTableQuery("addsactive").range(from, activeEnd);
    const aRows = !aRes?.error && Array.isArray(aRes?.data) ? aRes.data : [];
    const overlaid = await overlayPendingCampaignMetrics(aRows).catch(() => aRows);
    items.push(...overlaid.map((r: any) => computeAdFinancials(r, "addsactive")));
  }

  const remaining = opts.limit - items.length;
  if (remaining > 0 && totalConcluded > 0) {
    const cStart = Math.max(0, from - totalActive);
    const cEnd = cStart + remaining - 1;
    const cRes = await buildTableQuery("completed_ads").range(cStart, cEnd);
    const cRows = !cRes?.error && Array.isArray(cRes?.data) ? cRes.data : [];
    items.push(...cRows.map((r: any) => computeAdFinancials(r, "completed_ads")));
  }

  return {
    success: true,
    mode: "rollup" as const,
    page: opts.page,
    limit: opts.limit,
    total,
    hasMore: from + items.length < total,
    items,
  };
}

export async function handleListenersView(
  dbClient: any,
  opts: {
    page: number;
    limit: number;
    sort: string;
    monetized: string;
    search: string;
    fresh: boolean;
  }
) {
  const from = (opts.page - 1) * opts.limit;
  const to = from + opts.limit - 1;
  const search = sanitizeSearchFilter(opts.search);

  try {
    const rollupState = await isRollupReady(dbClient);
    if (rollupState.ready) {
      const LISTENER_ROLLUP_COLS =
        "user_email, is_monetized, total_earned, platform_retained_revenue, total_focus_seconds, total_views, total_clicks, buy_clicks, last_active_at";
      let q = dbClient.from("admin_listener_rollup").select(LISTENER_ROLLUP_COLS, { count: "estimated" });
      if (opts.monetized === "monetized") {
        q = q.eq("is_monetized", true);
      } else if (opts.monetized === "unmonetized") {
        q = q.eq("is_monetized", false);
      }
      if (search) {
        const lower = search.trim().toLowerCase();
        q = q.eq("user_email", lower);
      }
      if (opts.sort === "time") {
        q = q.order("total_focus_seconds", { ascending: false });
      } else if (opts.sort === "views") {
        q = q.order("total_views", { ascending: false });
      } else if (opts.sort === "clicks") {
        q = q.order("total_clicks", { ascending: false });
      } else if (opts.sort === "buy_clicks") {
        q = q.order("buy_clicks", { ascending: false });
      } else if (opts.sort === "platform_earned") {
        q = q.order("platform_retained_revenue", { ascending: false });
      } else {
        q = q.order("total_earned", { ascending: false });
      }

      const res = await q.range(from, to);
      if (!res?.error && Array.isArray(res?.data)) {
        const emails = res.data.map((r: any) => String(r.user_email || "")).filter(Boolean);
        const profilesMap = await fetchProfilesMapByEmails(dbClient, emails);
        const items: TopListenerEntry[] = res.data.map((r: any) => {
          const email = String(r.user_email || "").trim().toLowerCase();
          const prof = profilesMap[email] || null;
          const { displayName, username } = resolveDisplayName(email, prof);
          return {
            userEmail: email,
            displayName,
            username,
            country: prof?.country ? String(prof.country) : null,
            atwTier: prof?.atw_tier ? String(prof.atw_tier) : null,
            isMonetized: prof ? isMonetizedFlag(prof.monetized) : Boolean(r.is_monetized),
            totalEarned: Math.max(0, Number(r.total_earned || 0)),
            platformRetainedRevenue: Math.max(0, Number(r.platform_retained_revenue || 0)),
            totalFocusSeconds: Math.max(0, Number(r.total_focus_seconds || 0)),
            focusIsEstimated: false,
            totalViews: Math.max(0, Number(r.total_views || 0)),
            totalClicks: Math.max(0, Number(r.total_clicks || 0)),
            buyClicks: Math.max(0, Number(r.buy_clicks || 0)),
            walletBalance: Math.max(0, Number(prof?.balance || 0)),
            totalWithdrawn: Math.max(0, Number(prof?.withdrawal || 0)),
            lastActiveAt: r.last_active_at ? String(r.last_active_at) : null,
          };
        });
        const total = Number(res.count ?? items.length);
        return {
          success: true,
          mode: "rollup" as const,
          page: opts.page,
          limit: opts.limit,
          total,
          hasMore: from + items.length < total,
          items,
        };
      }
    }
  } catch {}

  const { snapshot } = await getOrComputeFallbackSnapshot(dbClient, opts.fresh);
  const qLower = search.toLowerCase();
  const filtered = (snapshot.topListeners as TopListenerEntry[])
    .filter((u) => {
      if (opts.monetized === "monetized" && !u.isMonetized) return false;
      if (opts.monetized === "unmonetized" && u.isMonetized) return false;
      if (!qLower) return true;
      const hay = `${u.displayName} ${u.username || ""} ${u.userEmail}`.toLowerCase();
      return hay.includes(qLower);
    })
    .sort((a, b) => {
      if (opts.sort === "time") {
        return b.totalFocusSeconds - a.totalFocusSeconds || b.totalEarned - a.totalEarned;
      }
      if (opts.sort === "views") {
        return b.totalViews - a.totalViews || b.totalEarned - a.totalEarned;
      }
      if (opts.sort === "clicks") {
        return b.totalClicks - a.totalClicks || b.totalViews - a.totalViews;
      }
      if (opts.sort === "buy_clicks") {
        return b.buyClicks - a.buyClicks || b.totalClicks - a.totalClicks;
      }
      if (opts.sort === "platform_earned") {
        return b.platformRetainedRevenue - a.platformRetainedRevenue || b.totalViews - a.totalViews;
      }
      return b.totalEarned - a.totalEarned || b.totalFocusSeconds - a.totalFocusSeconds;
    });

  const items = filtered.slice(from, to + 1);
  return {
    success: true,
    mode: "fallback" as const,
    page: opts.page,
    limit: opts.limit,
    total: filtered.length,
    hasMore: from + items.length < filtered.length,
    items,
  };
}

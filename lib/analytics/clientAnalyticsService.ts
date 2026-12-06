import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import {
  computeAdFinancials,
  computeHighlightFinancials,
  isMonetizedFlag,
} from "@/lib/admin/adminMarketMetrics";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import {
  buildClientTimeBuckets,
  computeClientSeriesStats,
  findClientBucketIndex,
  type ClientAdvertiserAnalytics,
  type ClientMetricSeries,
  type ClientPersonalAnalyticsResponse,
  type ClientSeriesPoint,
  type ClientTimeframe,
} from "@/lib/analytics/clientAnalyticsDefs";
import {
  AD_COLS_FALLBACK,
  AD_COLS_PRIMARY,
  HL_COLS_FALLBACK,
  HL_COLS_PRIMARY,
  applyCaseInsensitiveEmailFilter,
  clearClientAnalyticsCaches,
  matchesEmail,
  queryImpressionsByAdIds,
  round2,
  safeBoundedQuery,
  withCoalescedCache,
} from "./clientAnalyticsCacheAndDb";
import { getClientMarketAnalytics } from "./clientMarketAnalytics";

export { clearClientAnalyticsCaches, getClientMarketAnalytics };

export async function getClientPersonalAnalytics(
  email: string,
  range: ClientTimeframe,
  nowMs: number = Date.now()
): Promise<ClientPersonalAnalyticsResponse> {
  const emailLower = email.toLowerCase().trim();

  return withCoalescedCache<ClientPersonalAnalyticsResponse>(
    `me:${emailLower}:${range}`,
    `client:analytics:me:${emailLower}:${range}`,
    async () => {
      const dbClient = supabaseReadOnly || supabaseAdmin;
      const spec = buildClientTimeBuckets(range, nowMs);
      const emailFilter = (q: any) => applyCaseInsensitiveEmailFilter(q, "user_email", emailLower);
      const userEmailFilter = (q: any) => applyCaseInsensitiveEmailFilter(q, "email", emailLower);

      const [
        marketSnapshot,
        userRows,
        paymentRows,
        listenerImpRows,
        listenerClickRows,
        activeAdRows,
        completedAdRows,
        legacyCompletedAdRows,
        pendingAdRows,
        activeHlRows,
        pendingHlRows,
      ] = await Promise.all([
        getClientMarketAnalytics(range, nowMs),
        safeBoundedQuery(
          dbClient,
          "users",
          "email, monetized, atw_tier, monetization_clicks, attention_worth_score, is_admin, country",
          "email, monetized, atw_tier, monetization_clicks, country",
          null,
          null,
          userEmailFilter,
          2
        ),
        safeBoundedQuery(
          dbClient,
          "payments",
          "amount, status, type, user_email, created_at",
          undefined,
          "created_at",
          null,
          (q) => emailFilter(q).in("type", ["earning", "earn", "ad_earning", "poll_earning"]),
          5000
        ),
        safeBoundedQuery(
          dbClient,
          "ad_impressions",
          "ad_id, user_email, view_count, total_focus_seconds, total_earned, last_viewed_at",
          "ad_id, user_email, view_count, last_viewed_at",
          "last_viewed_at",
          null,
          emailFilter,
          5000
        ),
        safeBoundedQuery(
          dbClient,
          "ad_cta_clicks",
          "user_email, click_count, last_clicked_at",
          undefined,
          "last_clicked_at",
          null,
          emailFilter,
          5000
        ),
        safeBoundedQuery(
          dbClient,
          "addsactive",
          AD_COLS_PRIMARY,
          AD_COLS_FALLBACK,
          "created_at",
          null,
          emailFilter,
          1000
        ),
        safeBoundedQuery(
          dbClient,
          "completed_ads",
          AD_COLS_PRIMARY,
          AD_COLS_FALLBACK,
          "completed_at",
          null,
          emailFilter,
          1000
        ),
        safeBoundedQuery(
          dbClient,
          "addscompleted",
          AD_COLS_PRIMARY,
          AD_COLS_FALLBACK,
          "created_at",
          null,
          emailFilter,
          1000
        ),
        safeBoundedQuery(
          dbClient,
          "adds",
          AD_COLS_PRIMARY,
          AD_COLS_FALLBACK,
          "created_at",
          null,
          emailFilter,
          500
        ),
        safeBoundedQuery(
          dbClient,
          "newsactive",
          HL_COLS_PRIMARY,
          HL_COLS_FALLBACK,
          "created_at",
          null,
          emailFilter,
          500
        ),
        safeBoundedQuery(
          dbClient,
          "news",
          HL_COLS_PRIMARY,
          HL_COLS_FALLBACK,
          "created_at",
          null,
          emailFilter,
          500
        ),
      ]);

      // --- 1. Listener Metrics ---
      const userRow =
        userRows.find((u) => matchesEmail(u.email, emailLower)) || userRows[0] || null;
      const isMonetized = isMonetizedFlag(userRow?.monetized);
      const tierDetails = computeAtwTierDetails(
        Number(userRow?.monetization_clicks || 0),
        userRow?.atw_tier,
        Boolean(userRow?.is_admin),
        userRow?.attention_worth_score
      );

      let verifiedViews = 0;
      let verifiedAttentionSeconds = 0;
      for (const imp of listenerImpRows) {
        if (!matchesEmail(imp.user_email, emailLower)) continue;
        const vCount = Math.max(1, Number(imp.view_count || 1));
        const focusSecs = Math.max(vCount * 16, Number(imp.total_focus_seconds || 0));
        verifiedViews += vCount;
        verifiedAttentionSeconds += focusSecs;
      }

      let verifiedEngagementClicks = 0;
      for (const clk of listenerClickRows) {
        if (!matchesEmail(clk.user_email, emailLower)) continue;
        verifiedEngagementClicks += Math.max(1, Number(clk.click_count || 1));
      }

      let payoutMultiplierPct = 0;
      if (isMonetized) {
        if (verifiedViews > 0 && verifiedAttentionSeconds > 0) {
          const avgFocus = verifiedAttentionSeconds / verifiedViews;
          const bonusSecs = Math.min(16, Math.max(0, avgFocus - 16));
          payoutMultiplierPct = Math.round((0.51 + (bonusSecs / 16) * 0.34) * 100);
        } else {
          payoutMultiplierPct = 51;
        }
      }

      const earnBucketValues = new Array<number>(spec.bucketCount).fill(0);
      let allTimeEarnedNgn = 0;
      for (const p of paymentRows) {
        if (!matchesEmail(p.user_email, emailLower)) continue;
        if (String(p.status || "").toLowerCase() !== "success") continue;
        const amt = Math.max(0, Number(p.amount || 0));
        if (amt <= 0) continue;
        allTimeEarnedNgn = round2(allTimeEarnedNgn + amt);
        const idx = findClientBucketIndex(spec, p.created_at, { clampOlderToFirstInAll: true });
        if (idx >= 0) {
          earnBucketValues[idx] = round2(earnBucketValues[idx] + amt);
        }
      }

      const earnPoints: ClientSeriesPoint[] = spec.buckets.map((b, i) => ({
        ts: b.ts,
        label: b.label,
        value: round2(earnBucketValues[i]),
      }));
      const earningsSeries: ClientMetricSeries = computeClientSeriesStats(
        "personal_earnings",
        "Personal Earnings",
        "currency",
        earnPoints
      );

      const multiplierFrac = payoutMultiplierPct / 100;
      const estimated1hNgn = round2(marketSnapshot.worthPerSecondNgn * 3600 * multiplierFrac);
      const estimated1dNgn = round2(marketSnapshot.worthPerSecondNgn * 86400 * multiplierFrac);

      // --- 2. Advertiser Metrics (strictly scoped to caller, zero category breakdown) ---
      const seenAdIds = new Set<string>();
      const userAds: Array<{ row: Record<string, any>; src: string }> = [];
      const addAdRows = (rows: Array<Record<string, any>>, src: string) => {
        for (const r of rows) {
          if (!matchesEmail(r.user_email, emailLower)) continue;
          if (r.is_admin_post) continue;
          const id = String(r.id || "");
          if (id) {
            if (seenAdIds.has(id)) continue;
            seenAdIds.add(id);
          }
          userAds.push({ row: r, src });
        }
      };
      addAdRows(activeAdRows, "addsactive");
      addAdRows(completedAdRows, "completed_ads");
      addAdRows(legacyCompletedAdRows, "addscompleted");
      addAdRows(pendingAdRows, "adds");

      const seenHlIds = new Set<string>();
      const userHighlights: Array<Record<string, any>> = [];
      for (const hl of [...activeHlRows, ...pendingHlRows]) {
        if (!matchesEmail(hl.user_email, emailLower)) continue;
        if (hl.is_admin_post) continue;
        const id = String(hl.id || "");
        if (id) {
          if (seenHlIds.has(id)) continue;
          seenHlIds.add(id);
        }
        userHighlights.push(hl);
      }

      const hasCampaigns = userAds.length > 0 || userHighlights.length > 0;
      let advertiser: ClientAdvertiserAnalytics;

      if (!hasCampaigns) {
        advertiser = { hasCampaigns: false };
      } else {
        const spendBucketValues = new Array<number>(spec.bucketCount).fill(0);
        const viewsBucketValues = new Array<number>(spec.bucketCount).fill(0);

        let totalSpendAllTimeNgn = 0;
        let totalViews = 0;
        let totalCtaClicks = 0;
        let activeCampaignsCount = 0;
        let fallbackCpiSum = 0;
        let fallbackCpiCount = 0;

        const adFinList = userAds.map((item) => {
          const fin = computeAdFinancials(item.row, item.src);
          return { item, fin };
        });

        const adIds = adFinList
          .map(({ item }) => String(item.row.id || ""))
          .filter(Boolean);

        const campaignImpRows =
          adIds.length > 0
            ? await queryImpressionsByAdIds(
                dbClient,
                adIds,
                "ad_id, view_count, last_viewed_at",
                undefined,
                null,
                5000
              )
            : [];

        const adsWithGranularImps = new Set<string>();
        let granularImpViewsTotal = 0;
        for (const imp of campaignImpRows) {
          const impAdId = String(imp.ad_id || "");
          if (impAdId) adsWithGranularImps.add(impAdId);
          const vCount = Math.max(1, Number(imp.view_count || 1));
          granularImpViewsTotal += vCount;
          const idx = findClientBucketIndex(spec, imp.last_viewed_at, {
            clampOlderToFirstInAll: true,
          });
          if (idx >= 0) {
            viewsBucketValues[idx] += vCount;
          }
        }

        totalViews += granularImpViewsTotal;

        for (const { item, fin } of adFinList) {
          if (fin.status === "active") activeCampaignsCount += 1;
          const spendAmt = fin.consumedSpend > 0 ? fin.consumedSpend : fin.totalBudget;
          totalSpendAllTimeNgn = round2(totalSpendAllTimeNgn + spendAmt);
          totalCtaClicks += fin.totalCtaClicks;
          if (fin.costPerImpression > 0) {
            fallbackCpiSum += fin.costPerImpression;
            fallbackCpiCount += 1;
          }

          const spendTs = item.row.created_at || item.row.completed_at;
          const sIdx = findClientBucketIndex(spec, spendTs, { clampOlderToFirstInAll: true });
          if (sIdx >= 0 && spendAmt > 0) {
            spendBucketValues[sIdx] = round2(spendBucketValues[sIdx] + spendAmt);
          }

          const id = String(item.row.id || "");
          if (!id || !adsWithGranularImps.has(id)) {
            if (fin.totalViews > 0) {
              totalViews += fin.totalViews;
              const vTs = item.row.completed_at || item.row.created_at;
              const vIdx = findClientBucketIndex(spec, vTs, { clampOlderToFirstInAll: true });
              if (vIdx >= 0) {
                viewsBucketValues[vIdx] += fin.totalViews;
              }
            }
          }
        }

        for (const hl of userHighlights) {
          const hFin = computeHighlightFinancials(hl);
          if (!hl.completed_at) activeCampaignsCount += 1;
          totalSpendAllTimeNgn = round2(totalSpendAllTimeNgn + hFin.spend);
          totalViews += hFin.views;
          totalCtaClicks += hFin.clicks;

          const hIdx = findClientBucketIndex(spec, hl.created_at, {
            clampOlderToFirstInAll: true,
          });
          if (hIdx >= 0) {
            if (hFin.spend > 0) {
              spendBucketValues[hIdx] = round2(spendBucketValues[hIdx] + hFin.spend);
            }
            if (hFin.views > 0) {
              viewsBucketValues[hIdx] += hFin.views;
            }
          }
        }

        const spendPoints: ClientSeriesPoint[] = spec.buckets.map((b, i) => ({
          ts: b.ts,
          label: b.label,
          value: round2(spendBucketValues[i]),
        }));
        const viewsPoints: ClientSeriesPoint[] = spec.buckets.map((b, i) => ({
          ts: b.ts,
          label: b.label,
          value: viewsBucketValues[i],
        }));

        const spendSeries = computeClientSeriesStats(
          "personal_spend",
          "Personal Campaign Spend",
          "currency",
          spendPoints
        );
        const viewsSeries = computeClientSeriesStats(
          "personal_views",
          "Personal Campaign Views",
          "count",
          viewsPoints
        );

        const ctrPct = totalViews > 0 ? round2((totalCtaClicks / totalViews) * 100) : 0;
        const personalAvgCpiNgn =
          totalViews > 0
            ? round2(totalSpendAllTimeNgn / totalViews)
            : fallbackCpiCount > 0
            ? round2(fallbackCpiSum / fallbackCpiCount)
            : 0;
        const platformAvgAttentionRateNgn = marketSnapshot.units.attention_16s.rateNgn;
        const cpiBenchmarkDeltaPct =
          platformAvgAttentionRateNgn > 0 && personalAvgCpiNgn > 0
            ? round2(
                ((personalAvgCpiNgn - platformAvgAttentionRateNgn) /
                  platformAvgAttentionRateNgn) *
                  100
              )
            : 0;

        advertiser = {
          hasCampaigns: true,
          activeCampaignsCount,
          totalCampaignsCount: userAds.length + userHighlights.length,
          totalSpendInPeriodNgn: spendSeries.total,
          totalSpendAllTimeNgn,
          totalViews,
          totalCtaClicks,
          ctrPct,
          personalAvgCpiNgn,
          platformAvgAttentionRateNgn,
          cpiBenchmarkDeltaPct,
          spendSeries,
          viewsSeries,
        };
      }

      return {
        success: true,
        range,
        baseCurrency: "NGN",
        generatedAt: new Date(nowMs).toISOString(),
        listener: {
          isMonetized,
          atwTier: tierDetails.tierCode,
          atwLevel: tierDetails.level,
          isMaxTier: tierDetails.isMaxTier,
          payoutMultiplierPct,
          payoutShareRangePct: {
            base16s: 51,
            bonus24s: 68,
            max32s: 85,
          },
          verifiedAttentionSeconds,
          verifiedViews,
          verifiedEngagementClicks,
          totalEarnedInPeriodNgn: earningsSeries.total,
          allTimeEarnedNgn,
          estimated1hNgn,
          estimated1dNgn,
          earningsSeries,
        },
        advertiser,
      };
    }
  );
}

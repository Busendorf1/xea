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
  DB_GRANULARITY_BY_RANGE,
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
import { getPendingUserCtaClicks } from "@/lib/admin/marketTelemetryBuffer";

interface PersonalAnalyticsRpcPayload {
  verified_views: number;
  verified_attention_seconds: number;
  verified_engagement_clicks: number;
  all_time_earned_ngn: number;
  earnings_buckets: Array<{ bucket_ts: string; total: number }>;
  campaign_view_buckets: Array<{ bucket_ts: string; total: number }>;
  campaign_granular_views: number;
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

async function tryFetchPersonalAnalyticsRpc(
  dbClient: any,
  emailLower: string,
  windowStartIso: string | null,
  granularity: string,
  adIds: string[] | null
): Promise<PersonalAnalyticsRpcPayload | null> {
  if (!dbClient || typeof dbClient.rpc !== "function") return null;
  try {
    const cleanAdIds =
      Array.isArray(adIds) && adIds.length > 0
        ? adIds.filter((id) => UUID_RE.test(id)).slice(0, 2000)
        : null;
    const { data, error } = await dbClient.rpc("get_client_personal_analytics_aggregates", {
      p_user_email: emailLower,
      p_window_start: windowStartIso,
      p_granularity: granularity,
      p_ad_ids: cleanAdIds && cleanAdIds.length > 0 ? cleanAdIds : null,
    });
    if (error || !data || typeof data !== "object") return null;
    const row = (Array.isArray(data) ? data[0] : data) as Record<string, any> | null;
    if (!row || typeof row.verified_views === "undefined") return null;
    return {
      verified_views: Math.max(0, Number(row.verified_views || 0)),
      verified_attention_seconds: Math.max(0, Number(row.verified_attention_seconds || 0)),
      verified_engagement_clicks: Math.max(0, Number(row.verified_engagement_clicks || 0)),
      all_time_earned_ngn: round2(Math.max(0, Number(row.all_time_earned_ngn || 0))),
      earnings_buckets: Array.isArray(row.earnings_buckets) ? row.earnings_buckets : [],
      campaign_view_buckets: Array.isArray(row.campaign_view_buckets)
        ? row.campaign_view_buckets
        : [],
      campaign_granular_views: Math.max(0, Number(row.campaign_granular_views || 0)),
    };
  } catch {
    return null;
  }
}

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
      const dbGran = DB_GRANULARITY_BY_RANGE[range];
      const windowStartIso = range === "ALL" ? null : new Date(spec.windowStartMs).toISOString();
      const emailFilter = (q: any) => applyCaseInsensitiveEmailFilter(q, "user_email", emailLower);
      const userEmailFilter = (q: any) => applyCaseInsensitiveEmailFilter(q, "email", emailLower);

      // 500M+ Scale Fast Path: single indexed Postgres RPC + O(1) Redis pending clicks + campaign metadata in parallel.
      const [
        marketSnapshot,
        rpcAgg,
        pendingCtaClicks,
        userRows,
        activeAdRows,
        completedAdRows,
        legacyCompletedAdRows,
        pendingAdRows,
        activeHlRows,
        pendingHlRows,
      ] = await Promise.all([
        getClientMarketAnalytics(range, nowMs),
        tryFetchPersonalAnalyticsRpc(dbClient, emailLower, windowStartIso, dbGran, null),
        getPendingUserCtaClicks(emailLower),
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

      // Fallback queries ONLY when the 500M-scale Postgres RPC is not yet deployed
      let paymentRows: Array<Record<string, any>> = [];
      let listenerImpRows: Array<Record<string, any>> = [];
      let listenerClickRows: Array<Record<string, any>> = [];
      if (!rpcAgg) {
        [paymentRows, listenerImpRows, listenerClickRows] = await Promise.all([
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
        ]);
      }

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
      let verifiedEngagementClicks = 0;
      const earnBucketValues = new Array<number>(spec.bucketCount).fill(0);
      let allTimeEarnedNgn = 0;

      if (rpcAgg) {
        verifiedViews = rpcAgg.verified_views;
        verifiedAttentionSeconds = rpcAgg.verified_attention_seconds;
        verifiedEngagementClicks = rpcAgg.verified_engagement_clicks + pendingCtaClicks;
        allTimeEarnedNgn = rpcAgg.all_time_earned_ngn;
        for (const b of rpcAgg.earnings_buckets) {
          const amt = Math.max(0, Number(b?.total || 0));
          if (amt <= 0) continue;
          const idx = findClientBucketIndex(spec, b?.bucket_ts, { clampOlderToFirstInAll: true });
          if (idx >= 0) {
            earnBucketValues[idx] = round2(earnBucketValues[idx] + amt);
          }
        }
      } else {
        for (const imp of listenerImpRows) {
          if (!matchesEmail(imp.user_email, emailLower)) continue;
          const vCount = Math.max(1, Number(imp.view_count || 1));
          const focusSecs = Math.max(vCount * 20, Number(imp.total_focus_seconds || 0));
          verifiedViews += vCount;
          verifiedAttentionSeconds += focusSecs;
        }

        for (const clk of listenerClickRows) {
          if (!matchesEmail(clk.user_email, emailLower)) continue;
          verifiedEngagementClicks += Math.max(1, Number(clk.click_count || 1));
        }
        verifiedEngagementClicks += pendingCtaClicks;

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
      }

      let payoutMultiplierPct = 0;
      if (isMonetized) {
        if (verifiedViews > 0 && verifiedAttentionSeconds > 0) {
          const avgFocus = verifiedAttentionSeconds / verifiedViews;
          const bonusSecs = Math.min(20, Math.max(0, avgFocus - 20));
          payoutMultiplierPct = Math.round((0.492 + (bonusSecs / 20) * 0.328) * 1000) / 10;
        } else {
          payoutMultiplierPct = 49.2;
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

        let usedRpcCampaignBuckets = false;
        const granularViewsByAdId = new Map<string, number>();

        if (adIds.length > 0 && rpcAgg) {
          const campaignRpc = await tryFetchPersonalAnalyticsRpc(
            dbClient,
            emailLower,
            windowStartIso,
            dbGran,
            adIds
          );
          if (campaignRpc && campaignRpc.campaign_view_buckets.length > 0) {
            usedRpcCampaignBuckets = true;
            for (const b of campaignRpc.campaign_view_buckets) {
              const cnt = Math.max(0, Number(b?.total || 0));
              if (cnt <= 0) continue;
              const idx = findClientBucketIndex(spec, b?.bucket_ts, {
                clampOlderToFirstInAll: true,
              });
              if (idx >= 0) {
                viewsBucketValues[idx] += cnt;
              }
            }
          }
        }

        if (!usedRpcCampaignBuckets && adIds.length > 0) {
          const campaignImpRows = await queryImpressionsByAdIds(
            dbClient,
            adIds,
            "ad_id, view_count, last_viewed_at",
            undefined,
            windowStartIso,
            5000
          );

          for (const imp of campaignImpRows) {
            const impAdId = String(imp.ad_id || "");
            const vCount = Math.max(1, Number(imp.view_count || 1));
            if (impAdId) {
              granularViewsByAdId.set(impAdId, (granularViewsByAdId.get(impAdId) || 0) + vCount);
            }
            const idx = findClientBucketIndex(spec, imp.last_viewed_at, {
              clampOlderToFirstInAll: true,
            });
            if (idx >= 0) {
              viewsBucketValues[idx] += vCount;
            }
          }
        }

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

          // Authoritative totalViews: never silently undercount viral campaigns past 5,000 rows
          const id = String(item.row.id || "");
          const granularForAd = id ? granularViewsByAdId.get(id) || 0 : 0;
          const authoritativeAdViews = Math.max(fin.totalViews, granularForAd);
          totalViews += authoritativeAdViews;

          if (!usedRpcCampaignBuckets && granularForAd === 0 && fin.totalViews > 0) {
            const vTs = item.row.completed_at || item.row.created_at;
            const vIdx = findClientBucketIndex(spec, vTs, { clampOlderToFirstInAll: true });
            if (vIdx >= 0) {
              viewsBucketValues[vIdx] += fin.totalViews;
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
            base16s: 49.2,
            bonus24s: 65.6,
            max32s: 82,
            base20s: 49.2,
            bonus30s: 65.6,
            max40s: 82,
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

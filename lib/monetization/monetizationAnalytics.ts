import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import { computeEffectiveMonetizationStatus } from "@/lib/utils/monetizationStatus";
import {
  buildClientTimeBuckets,
  findClientBucketIndex,
  type ClientTimeframe,
} from "@/lib/analytics/clientAnalyticsDefs";
import {
  applyCaseInsensitiveEmailFilter,
  matchesEmail,
  round2,
  safeBoundedQuery,
  withCoalescedCache,
} from "@/lib/analytics/clientAnalyticsCacheAndDb";
import { getClientMarketAnalytics } from "@/lib/analytics/clientMarketAnalytics";
import type {
  MonetizationAnalyticsResponse,
  MonetizationTimePoint,
} from "./monetizationAnalyticsDefs";

const BASE_MONETIZED_SHARE = 0.51; // 20s base attention share (51%)

export async function getMonetizationAnalytics(
  email: string,
  range: ClientTimeframe,
  nowMs: number = Date.now()
): Promise<MonetizationAnalyticsResponse> {
  const emailLower = email.toLowerCase().trim();

  return withCoalescedCache<MonetizationAnalyticsResponse>(
    `monetize:analytics:${emailLower}:${range}`,
    `monetize:analytics:v1:${emailLower}:${range}`,
    async () => {
      const dbClient = supabaseReadOnly || supabaseAdmin;
      const spec = buildClientTimeBuckets(range, nowMs);
      const windowStartIso =
        range === "ALL" ? null : new Date(spec.windowStartMs).toISOString();
      const emailFilter = (q: any) =>
        applyCaseInsensitiveEmailFilter(q, "user_email", emailLower);
      const userEmailFilter = (q: any) =>
        applyCaseInsensitiveEmailFilter(q, "email", emailLower);

      const [marketSnapshot, userRows, dailyRollupRows] = await Promise.all([
        getClientMarketAnalytics(range, nowMs),
        safeBoundedQuery(
          dbClient,
          "users",
          "email, monetized, monetization_clicks, has_cancelled_monetization, is_career, is_affiliate, affiliate_role",
          "email, monetized, monetization_clicks, has_cancelled_monetization",
          null,
          null,
          userEmailFilter,
          2
        ),
        range === "1H" || range === "24H"
          ? Promise.resolve([] as Array<Record<string, any>>)
          : safeBoundedQuery(
              dbClient,
              "user_monetization_daily",
              "user_email, day_date, time_spent_seconds, clicks_count, cta_clicks_count, amount_earned_ngn",
              undefined,
              "day_date",
              windowStartIso ? windowStartIso.slice(0, 10) : null,
              emailFilter,
              400
            ),
      ]);

      const useDailyRollups = dailyRollupRows.length > 0;
      const [impRows, ctaRows, earnPaymentRows] = useDailyRollups
        ? [[], [], []]
        : await Promise.all([
            safeBoundedQuery(
              dbClient,
              "ad_impressions",
              "user_email, view_count, total_focus_seconds, total_earned, last_viewed_at",
              "user_email, view_count, last_viewed_at",
              "last_viewed_at",
              windowStartIso,
              emailFilter,
              5000
            ),
            safeBoundedQuery(
              dbClient,
              "ad_cta_clicks",
              "user_email, click_count, last_clicked_at",
              undefined,
              "last_clicked_at",
              windowStartIso,
              emailFilter,
              5000
            ),
            safeBoundedQuery(
              dbClient,
              "payments",
              "user_email, amount, status, type, created_at",
              undefined,
              "created_at",
              windowStartIso,
              (q) =>
                emailFilter(q).in("type", [
                  "earning",
                  "earn",
                  "ad_earning",
                  "poll_earning",
                ]),
              5000
            ),
          ]);

      const userRow =
        userRows.find((u) => matchesEmail(u.email, emailLower)) ||
        userRows[0] ||
        null;
      const isExempt = isExemptFromBarriersAndInactivity(
        emailLower,
        userRow as any
      );
      const monStatus = computeEffectiveMonetizationStatus({
        email: emailLower,
        monetized: userRow?.monetized,
        monetization_clicks: userRow?.monetization_clicks,
        has_cancelled_monetization: userRow?.has_cancelled_monetization,
        is_career: userRow?.is_career,
        is_affiliate: userRow?.is_affiliate,
        affiliate_role: userRow?.affiliate_role,
        isExempt,
      });

      const isMonetized = monStatus.isMonetized && !monStatus.hasCancelled;
      const worthPerSecondNgn = Math.max(
        0,
        Number(marketSnapshot.worthPerSecondNgn || 0)
      );

      const timeBuckets = new Array<number>(spec.bucketCount).fill(0);
      const clicksBuckets = new Array<number>(spec.bucketCount).fill(0);
      const ctaBuckets = new Array<number>(spec.bucketCount).fill(0);
      const earnedBuckets = new Array<number>(spec.bucketCount).fill(0);
      const impEarnedFallbackBuckets = new Array<number>(spec.bucketCount).fill(0);

      for (const imp of impRows) {
        if (!matchesEmail(imp.user_email, emailLower)) continue;
        const idx = findClientBucketIndex(spec, imp.last_viewed_at, {
          clampOlderToFirstInAll: true,
        });
        if (idx < 0) continue;
        const views = Math.max(1, Number(imp.view_count || 1));
        const focusSecs = Math.max(
          views * 20,
          Number(imp.total_focus_seconds || 0)
        );
        timeBuckets[idx] += focusSecs;
        clicksBuckets[idx] += views;
        const impEarn = Math.max(0, Number(imp.total_earned || 0));
        if (impEarn > 0) {
          impEarnedFallbackBuckets[idx] = round2(
            impEarnedFallbackBuckets[idx] + impEarn
          );
        }
      }

      for (const cta of ctaRows) {
        if (!matchesEmail(cta.user_email, emailLower)) continue;
        const idx = findClientBucketIndex(spec, cta.last_clicked_at, {
          clampOlderToFirstInAll: true,
        });
        if (idx < 0) continue;
        const cnt = Math.max(1, Number(cta.click_count || 1));
        ctaBuckets[idx] += cnt;
      }

      let hasPaymentEarnings = false;
      if (useDailyRollups) {
        hasPaymentEarnings = true;
        for (const r of dailyRollupRows) {
          if (!matchesEmail(r.user_email, emailLower)) continue;
          const idx = findClientBucketIndex(spec, `${String(r.day_date || "")}T12:00:00Z`, {
            clampOlderToFirstInAll: true,
          });
          if (idx < 0) continue;
          timeBuckets[idx] += Math.max(0, Number(r.time_spent_seconds || 0));
          clicksBuckets[idx] += Math.max(0, Number(r.clicks_count || 0));
          ctaBuckets[idx] += Math.max(0, Number(r.cta_clicks_count || 0));
          earnedBuckets[idx] = round2(earnedBuckets[idx] + Math.max(0, Number(r.amount_earned_ngn || 0)));
        }
      } else {
        for (const p of earnPaymentRows) {
          if (!matchesEmail(p.user_email, emailLower)) continue;
          if (String(p.status || "").toLowerCase() !== "success") continue;
          const amt = Math.max(0, Number(p.amount || 0));
          if (amt <= 0) continue;
          const idx = findClientBucketIndex(spec, p.created_at, {
            clampOlderToFirstInAll: true,
          });
          if (idx >= 0) {
            hasPaymentEarnings = true;
            earnedBuckets[idx] = round2(earnedBuckets[idx] + amt);
          }
        }
      }

      let totalTimeSpentSeconds = 0;
      let totalAmountNgn = 0;
      let totalClicks = 0;
      let totalCtaClicks = 0;
      let activeBuckets = 0;

      const points: MonetizationTimePoint[] = spec.buckets.map((b, i) => {
        const secs = Math.round(timeBuckets[i]);
        const clicks = Math.round(clicksBuckets[i]);
        const ctaClicks = Math.round(ctaBuckets[i]);
        const mins = secs / 60;

        let amountNgn = 0;
        let isProjected = !isMonetized;
        if (isMonetized) {
          amountNgn = hasPaymentEarnings
            ? round2(earnedBuckets[i])
            : round2(impEarnedFallbackBuckets[i]);
          isProjected = false;
        } else {
          // For unmonetized or opted-out users, NEVER report earnings; compute value if monetized.
          amountNgn = round2(secs * worthPerSecondNgn * BASE_MONETIZED_SHARE);
          isProjected = true;
        }

        const amountPerMinNgn = mins > 0 ? round2(amountNgn / mins) : 0;
        const clicksPerMin = mins > 0 ? round2(clicks / mins) : 0;

        totalTimeSpentSeconds += secs;
        totalAmountNgn = round2(totalAmountNgn + amountNgn);
        totalClicks += clicks;
        totalCtaClicks += ctaClicks;
        if (secs > 0 || clicks > 0 || amountNgn > 0) activeBuckets += 1;

        return {
          ts: b.ts,
          label: b.label,
          timeSpentSeconds: secs,
          amountNgn,
          isProjected,
          clicks,
          ctaClicks,
          amountPerMinNgn,
          clicksPerMin,
        };
      });

      const totalMins = totalTimeSpentSeconds / 60;
      const avgAmountPerMinNgn =
        totalMins > 0 ? round2(totalAmountNgn / totalMins) : 0;
      const avgClicksPerMin =
        totalMins > 0 ? round2(totalClicks / totalMins) : 0;

      const nonZeroPoints = points.filter(
        (p) => p.timeSpentSeconds > 0 || p.clicks > 0 || p.amountNgn > 0
      );
      const scatterBase =
        nonZeroPoints.length > 0 ? nonZeroPoints : points.slice(-12);

      const scatterTimeVsAmount = [...scatterBase]
        .sort((a, b) => a.timeSpentSeconds - b.timeSpentSeconds)
        .map((p) => ({
          label: p.label,
          timeSpentSeconds: p.timeSpentSeconds,
          amountNgn: p.amountNgn,
          clicks: p.clicks,
        }));

      const scatterTimeVsClicks = [...scatterBase]
        .sort((a, b) => a.timeSpentSeconds - b.timeSpentSeconds)
        .map((p) => ({
          label: p.label,
          timeSpentSeconds: p.timeSpentSeconds,
          clicks: p.clicks,
          ctaClicks: p.ctaClicks,
        }));

      return {
        success: true,
        range,
        baseCurrency: "NGN",
        generatedAt: new Date(nowMs).toISOString(),
        isMonetized,
        hasCancelled: monStatus.hasCancelled,
        worthPerSecondNgn,
        basePayoutSharePct: 51,
        totals: {
          totalTimeSpentSeconds,
          totalAmountNgn,
          totalClicks,
          totalCtaClicks,
          avgAmountPerMinNgn,
          avgClicksPerMin,
          activeBuckets,
          totalBuckets: points.length,
        },
        points,
        scatterTimeVsAmount,
        scatterTimeVsClicks,
      };
    }
  );
}

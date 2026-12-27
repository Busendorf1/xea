import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  buildMonetizationAmountCopy,
  buildMonetizationClicksCopy,
  formatDurationCompact,
} from "@/lib/monetization/monetizationAnalyticsDefs";
import { PAAYH_LANGUAGES, getLanguageByCode } from "@/lib/i18n/languages";
import { SECURITY_NOTICE_COPY } from "@/lib/security/sessionHistoryDefs";
import { formatStorageBytes } from "@/lib/utils/clientCacheManager";

describe("Monetization graphs, Session History & Language selection (Web)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("never says 'amount earned' or 'earned' for unmonetized or cancelled accounts", () => {
    const unmon = buildMonetizationAmountCopy({
      isMonetized: false,
      hasCancelled: false,
      totalTimeSpentSeconds: 320,
      totalAmountNgn: 150,
      avgAmountPerMinNgn: 28.12,
      formattedTotal: "₦150.00",
      formattedPerMin: "₦28.12",
    });
    const combinedUnmon = `${unmon.title} ${unmon.eyebrow} ${unmon.metricLabel} ${unmon.tooltipLabel} ${unmon.explanation}`.toLowerCase();
    expect(combinedUnmon).toContain("if monetized");
    expect(combinedUnmon).not.toContain("amount earned");
    expect(combinedUnmon).not.toMatch(/\bearned\b/);

    const cancelled = buildMonetizationAmountCopy({
      isMonetized: true,
      hasCancelled: true,
      totalTimeSpentSeconds: 0,
      totalAmountNgn: 0,
      avgAmountPerMinNgn: 0,
      formattedTotal: "₦0.00",
      formattedPerMin: "₦0.00",
    });
    expect(`${cancelled.title} ${cancelled.explanation}`.toLowerCase()).toContain("if monetized");
    expect(`${cancelled.title} ${cancelled.explanation}`.toLowerCase()).not.toMatch(/\bearned\b/);

    const mon = buildMonetizationAmountCopy({
      isMonetized: true,
      hasCancelled: false,
      totalTimeSpentSeconds: 600,
      totalAmountNgn: 420,
      avgAmountPerMinNgn: 42,
      formattedTotal: "₦420.00",
      formattedPerMin: "₦42.00",
    });
    expect(mon.title).toBe("Time Spent vs. Amount Earned");
    expect(mon.explanation).toContain("₦420.00 earned");
  });

  it("formats durations, storage bytes, and click graph explanations cleanly", () => {
    expect(formatDurationCompact(45)).toBe("45s");
    expect(formatDurationCompact(125)).toBe("2m 5s");
    expect(formatDurationCompact(3660)).toBe("1h 1m");
    expect(formatStorageBytes(512)).toBe("512 B");
    expect(formatStorageBytes(2048)).toBe("2.0 KB");
    expect(formatStorageBytes(1024 * 1024 * 1.5)).toBe("1.50 MB");

    const clicksCopy = buildMonetizationClicksCopy({
      totalTimeSpentSeconds: 180,
      totalClicks: 9,
      avgClicksPerMin: 3,
    });
    expect(clicksCopy.title).toBe("Time Spent vs. Clicks");
    expect(clicksCopy.explanation).toContain("9 verified clicks");
    expect(clicksCopy.explanation).toContain("3.00 clicks/min");
  });

  it("keeps English active, enables beta static dictionaries, and marks additional languages as coming soon", () => {
    const english = getLanguageByCode("en");
    expect(english.status).toBe("available");
    expect(PAAYH_LANGUAGES.filter((l) => l.status === "available")).toHaveLength(1);
    expect(PAAYH_LANGUAGES.some((l) => l.code === "yo" && l.status === "beta")).toBe(true);
    expect(PAAYH_LANGUAGES.some((l) => l.code === "pcm" && l.status === "beta")).toBe(true);
    expect(PAAYH_LANGUAGES.some((l) => l.code === "de" && l.status === "coming_soon")).toBe(true);
    expect(PAAYH_LANGUAGES.some((l) => l.code === "zh-CN" && l.status === "coming_soon")).toBe(true);
    expect(PAAYH_LANGUAGES.some((l) => l.code === "hi" && l.status === "coming_soon")).toBe(true);
    expect(PAAYH_LANGUAGES.some((l) => l.code === "ar" && l.dir === "rtl")).toBe(true);
  });

  it("includes required suspicious-login security guidance and wires Web menus/routes", () => {
    const noticeLower = SECURITY_NOTICE_COPY.toLowerCase();
    expect(noticeLower).toContain("wallet pin");
    expect(noticeLower).toContain("log out");
    expect(noticeLower).toContain("email password");
    expect(noticeLower).toContain("2fa");

    const navSrc = fs.readFileSync(
      path.join(process.cwd(), "components/DashboardClient/AccountNavLinks.tsx"),
      "utf8"
    );
    expect(navSrc).toContain('labelKey: "nav.sessionHistory"');
    expect(navSrc).toContain('t("nav.language")');
    expect(navSrc).toContain('t("nav.activeDevices")');

    const sidebarSrc = fs.readFileSync(
      path.join(process.cwd(), "components/SidebarToggle/page.tsx"),
      "utf8"
    );
    expect(sidebarSrc).toContain('t("nav.sessionHistory")');
    expect(sidebarSrc).toContain('t("nav.language")');

    const monetizeSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Monetize/page.tsx"),
      "utf8"
    );
    expect(monetizeSrc).toContain("MonetizationCharts");

    const migrationSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261222020000_session_history_and_pin_audit.sql"),
      "utf8"
    );
    expect(migrationSrc).toContain("user_security_events");
    expect(migrationSrc).toContain("increment_user_session_duration_atomic");
    expect(migrationSrc).toContain("ENABLE ROW LEVEL SECURITY");
    expect(migrationSrc).toContain("REVOKE ALL");
  });

  it("computes unmonetized projected values without reporting earnings and monetized earnings accurately", async () => {
    const nowIso = new Date().toISOString();
    vi.doMock("@/lib/analytics/clientMarketAnalytics", () => ({
      getClientMarketAnalytics: vi.fn(async () => ({
        worthPerSecondNgn: 2,
      })),
    }));
    vi.doMock("@/lib/analytics/clientAnalyticsCacheAndDb", () => ({
      applyCaseInsensitiveEmailFilter: (q: any) => q,
      matchesEmail: (a: string, b: string) => String(a || "").toLowerCase() === b.toLowerCase(),
      round2: (n: number) => Math.round(n * 100) / 100,
      withCoalescedCache: (_k1: string, _k2: string, fn: () => Promise<any>) => fn(),
      safeBoundedQuery: vi.fn(async (_db: any, table: string) => {
        if (table === "users") {
          return [{ email: "newbie@paayh.com", monetized: "false", monetization_clicks: 120, has_cancelled_monetization: false }];
        }
        if (table === "ad_impressions") {
          return [{ user_email: "newbie@paayh.com", view_count: 3, total_focus_seconds: 60, total_earned: 0, last_viewed_at: nowIso }];
        }
        if (table === "ad_cta_clicks") {
          return [{ user_email: "newbie@paayh.com", click_count: 2, last_clicked_at: nowIso }];
        }
        if (table === "payments") {
          return [{ user_email: "newbie@paayh.com", amount: 999, status: "success", type: "earning", created_at: nowIso }];
        }
        return [];
      }),
    }));

    const { getMonetizationAnalytics } = await import("@/lib/monetization/monetizationAnalytics");
    const res = await getMonetizationAnalytics("newbie@paayh.com", "7D");
    expect(res.isMonetized).toBe(false);
    expect(res.totals.totalTimeSpentSeconds).toBe(60);
    expect(res.totals.totalClicks).toBe(3);
    expect(res.totals.totalCtaClicks).toBe(2);
    // 60s * 2 NGN/s * 0.492 base share = 59.04 NGN (projected, NOT 999)
    expect(res.basePayoutSharePct).toBe(49.2);
    expect(res.totals.totalAmountNgn).toBe(59.04);
    expect(res.points.every((p) => p.isProjected === true)).toBe(true);
  });

  it("omits earnings for unmonetized accounts in session history and deduplicates PIN events", async () => {
    const nowIso = new Date().toISOString();
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ data: { success: true }, error: null })) },
      supabaseReadOnly: {
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              order: vi.fn(() => ({
                limit: vi.fn(async () => ({
                  data: [
                    {
                      id: "sess-1",
                      device_id: "hash-1",
                      device_name: "Chrome on Windows",
                      os: "Windows",
                      client_type: "web",
                      approx_location: "Lagos, NG",
                      created_at: nowIso,
                      last_active_at: nowIso,
                      revoked_at: null,
                      session_duration_seconds: 185,
                      session_clicks_count: 4,
                    },
                  ],
                  error: null,
                })),
              })),
            })),
          })),
        })),
      },
    }));
    vi.doMock("@/lib/analytics/clientAnalyticsCacheAndDb", () => ({
      withCoalescedCache: vi.fn(async (_l1: string, _redis: string, fn: () => Promise<any>) => fn()),
      safeBoundedQuery: vi.fn(async (_db: any, table: string) => {
        if (table === "users") {
          return [{ email: "user@paayh.com", monetized: false, monetization_clicks: 40, has_cancelled_monetization: false }];
        }
        if (table === "user_security_events") {
          return [{ id: "ev-1", event_type: "pin_changed", device_name: "Chrome on Windows", approx_location: "Lagos, NG", created_at: nowIso }];
        }
        if (table === "notifications") {
          return [{ id: "n-1", title: "Security Alert: Wallet PIN Changed", message: "Changed", created_at: nowIso }];
        }
        if (table === "payments") {
          return [
            { id: "w-1", type: "withdrawal", status: "completed", amount: 500, description: "Bank payout", created_at: nowIso },
            { id: "t-1", type: "transfer_sent", status: "success", amount: 250, description: "Sent money", created_at: nowIso },
          ];
        }
        if (table === "ad_bookmarks") {
          return [{ id: "bm-1", ad_id: "ad-1", created_at: nowIso }];
        }
        if (table === "addsactive") {
          return [{ id: "ad-9", product_name: "Shoes", is_paused: false, created_at: nowIso }];
        }
        return [];
      }),
    }));

    const { getUserSessionHistory } = await import("@/lib/security/sessionHistoryService");
    const res = await getUserSessionHistory("user@paayh.com", "hash-1");
    expect(res.isMonetized).toBe(false);
    expect(res.summary.totalEarningsNgn).toBeNull();
    expect(res.sessions[0].earningsNgn).toBeNull();
    expect(res.sessions[0].isCurrent).toBe(true);
    expect(res.sessions[0].durationSeconds).toBe(185);
    expect(res.sessions[0].withdrawalsCount).toBe(1);
    expect(res.sessions[0].transactionsCount).toBe(1);
    expect(res.sessions[0].bookmarksCount).toBe(1);
    expect(res.sessions[0].adsPostedCount).toBe(1);
    expect(res.pinHistory).toHaveLength(1);
  });
});

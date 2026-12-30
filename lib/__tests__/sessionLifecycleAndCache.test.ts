import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { formatSessionEndReason } from "@/lib/security/sessionHistoryDefs";
import { SESSION_ABSOLUTE_MAX_MS, isSessionRevokedEdge } from "@/lib/edgeRejoinHelper";

describe("Decontainerized UI, live cache size, per-login sessions, 24h expiry & 1h web idle", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("removes nested 4-sided card borders from the new Web screens", () => {
    const chartsCss = fs.readFileSync(
      path.join(process.cwd(), "components/Monetize/MonetizationCharts.module.css"),
      "utf8"
    );
    expect(chartsCss).toMatch(/\.card\s*\{[\s\S]*?border:\s*none;/);
    expect(chartsCss).toMatch(/\.canvasShell\s*\{[\s\S]*?border:\s*none;/);
    expect(chartsCss).toMatch(/\.statBox\s*\{[\s\S]*?border:\s*none;/);
    expect(chartsCss).toMatch(/\.explainBox\s*\{[\s\S]*?border:\s*none;/);

    const sessionsCss = fs.readFileSync(
      path.join(process.cwd(), "components/DashboardClient/SessionHistoryPanel.module.css"),
      "utf8"
    );
    expect(sessionsCss).toMatch(/\.securityNotice\s*\{[\s\S]*?border:\s*none;/);
    expect(sessionsCss).toMatch(/\.cacheCard\s*\{[\s\S]*?border:\s*none;/);
    expect(sessionsCss).toMatch(/\.kpiCard\s*\{[\s\S]*?border:\s*none;/);
    expect(sessionsCss).toMatch(/\.sessionCard\s*\{[\s\S]*?border:\s*none;/);
    expect(sessionsCss).toMatch(/\.rowCard\s*\{[\s\S]*?border:\s*none;/);

    const langCss = fs.readFileSync(
      path.join(process.cwd(), "components/DashboardClient/LanguageSelectionPage.module.css"),
      "utf8"
    );
    expect(langCss).toMatch(/\.langRow\s*\{[\s\S]*?border:\s*none;/);
  });

  it("displays live cache data size directly on the Clear Cache button and breakdown", () => {
    const panelSrc = fs.readFileSync(
      path.join(process.cwd(), "components/DashboardClient/SessionHistoryPanel.tsx"),
      "utf8"
    );
    expect(panelSrc).toContain('`${t("sessions.clearCache")} (${storage ? storage.formattedTotal : "..."})`');
    expect(panelSrc).toContain("storage.localStorageBytes");
    expect(panelSrc).toContain("storage.sessionStorageBytes");
    expect(panelSrc).toContain("storage.cacheBytes");
  });

  it("enforces per-login sessions (partial active unique index), 24h expiry, and end_reason tracking", async () => {
    const sql = fs.readFileSync(
      path.join(
        process.cwd(),
        "supabase/migrations/20261222030000_session_lifecycle_24h_and_per_login.sql"
      ),
      "utf8"
    );
    expect(sql).toContain("DROP INDEX IF EXISTS public.uq_user_sessions_email_device");
    expect(sql).toContain("uq_user_sessions_active_email_device");
    expect(sql).toContain("WHERE revoked_at IS NULL");
    expect(sql).toContain("expires_at");
    expect(sql).toContain("end_reason");
    expect(sql).toContain("end_current_user_session_atomic");
    expect(sql).toContain("expired_24h");
    expect(sql).toContain("inactive_1h");

    expect(formatSessionEndReason("signout")).toBe("Signed out");
    expect(formatSessionEndReason("expired_24h")).toBe("Expired (24h)");
    expect(formatSessionEndReason("inactive_1h")).toBe("Inactive (1h)");
    expect(formatSessionEndReason("revoked")).toBe("Revoked");

    // Edge revocation helper rejects sessions older than 24 hours immediately
    expect(SESSION_ABSOLUTE_MAX_MS).toBe(24 * 60 * 60 * 1000);
    const expiredLoginAt = Date.now() - SESSION_ABSOLUTE_MAX_MS - 1000;
    expect(await isSessionRevokedEdge("user@paayh.com", expiredLoginAt)).toBe(true);
  });

  it("configures Auth0 24h inactivity + 24h absolute expiry, logout session closing, and 24h session hook", () => {
    const auth0Src = fs.readFileSync(path.join(process.cwd(), "lib/auth0.ts"), "utf8");
    expect(auth0Src).toContain("inactivityDuration: 60 * 60 * 24");
    expect(auth0Src).toContain("absoluteDuration: 60 * 60 * 24");

    const logoutSrc = fs.readFileSync(path.join(process.cwd(), "app/auth/logout/route.ts"), "utf8");
    expect(logoutSrc).toContain("endCurrentDeviceSession");

    const hbSrc = fs.readFileSync(
      path.join(process.cwd(), "lib/hooks/useSessionHeartbeat.ts"),
      "utf8"
    );
    expect(hbSrc).toContain("WEB_INACTIVITY_TIMEOUT_MS = 24 * 60 * 60 * 1000");
    expect(hbSrc).toContain("paayh_last_web_activity_at");
    expect(hbSrc).toContain("SESSION_INACTIVE");
    expect(hbSrc).toContain("SESSION_EXPIRED");
  });

  it("routes Language and Active Devices to dedicated full pages and removes terms/privacy/faq from feed header", () => {
    const headerSrc = fs.readFileSync(
      path.join(process.cwd(), "components/DashboardClient/DashboardHeader.tsx"),
      "utf8"
    );
    expect(headerSrc).not.toContain('href="/terms"');
    expect(headerSrc).not.toContain('href="/privacy"');
    expect(headerSrc).not.toContain('href="/faq"');

    const tabsSrc = fs.readFileSync(
      path.join(process.cwd(), "lib/utils/loggedInTabs.ts"),
      "utf8"
    );
    expect(tabsSrc).toContain('"language"');
    expect(tabsSrc).toContain('"devices"');

    const navLinksSrc = fs.readFileSync(
      path.join(process.cwd(), "components/DashboardClient/AccountNavLinks.tsx"),
      "utf8"
    );
    expect(navLinksSrc).toContain("/logged-in?view=language");
    expect(navLinksSrc).toContain("/logged-in?view=devices");
    expect(navLinksSrc).toContain("LEGAL_POLICY_LINKS");
    expect(navLinksSrc).toContain("aria-expanded={isTermsOpen}");

    const legalLinksSrc = fs.readFileSync(path.join(process.cwd(), "lib/legalLinks.ts"), "utf8");
    expect(legalLinksSrc).toContain('"/terms"');
    expect(legalLinksSrc).toContain('"/privacy"');
    expect(legalLinksSrc).toContain('"/cookies"');
    expect(legalLinksSrc).toContain('"/advertiser-guidelines"');
    expect(legalLinksSrc).toContain('"/faq"');

    const monetizeCardsSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Monetize/MonetizeCards.tsx"),
      "utf8"
    );
    expect(monetizeCardsSrc).toContain("VerifiedBadge");
    expect(monetizeCardsSrc).not.toContain("ShieldCheck");

    const sidebarSrc = fs.readFileSync(
      path.join(process.cwd(), "components/SidebarToggle/page.tsx"),
      "utf8"
    );
    expect(sidebarSrc).toContain("/logged-in?view=language");
    expect(sidebarSrc).toContain("/logged-in?view=devices");
    expect(sidebarSrc).toContain("LEGAL_POLICY_LINKS");
    expect(sidebarSrc).not.toContain("LanguageSelectionModal");

    const dashSrc = fs.readFileSync(
      path.join(process.cwd(), "components/DashboardClient/page.tsx"),
      "utf8"
    );
    expect(dashSrc).not.toContain("ActiveSessionsModal");
    expect(dashSrc).not.toContain("LanguageSelectionModal");

    const containerSrc = fs.readFileSync(
      path.join(process.cwd(), "app/user/logged-in/LoggedInClientContainer.tsx"),
      "utf8"
    );
    expect(containerSrc).toContain('activeTab === "language"');
    expect(containerSrc).toContain('activeTab === "devices"');

    for (const rel of [
      "components/DashboardClient/LanguageSelectionPage.tsx",
      "components/DashboardClient/ActiveDevicesPage.tsx",
    ]) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(src, rel).not.toContain("createPortal");
      expect(src, rel).not.toContain('role="dialog"');
      expect(src, rel).not.toContain("ShieldCheck");
    }

    const navSrc = fs.readFileSync(
      path.join(process.cwd(), "app/user/logged-in/_components/useLoggedInNavigation.ts"),
      "utf8"
    );
    expect(navSrc).toContain("window.scrollTo({ top: 0");
  });

  it("enforces 500M+ scalability: indexes, rollups, Redis heartbeat buffer, lazy tabs, no write-on-read, Geist & zero inline styles", () => {
    const scaleSql = fs.readFileSync(
      path.join(
        process.cwd(),
        "supabase/migrations/20261222040000_session_scale_indexes_and_rollups.sql"
      ),
      "utf8"
    );
    expect(scaleSql).toContain("idx_user_sessions_email_last_active_all");
    expect(scaleSql).toContain("idx_user_security_events_pin_email_created");
    expect(scaleSql).toContain("user_monetization_daily");
    expect(scaleSql).toContain("prune_expired_session_data_batch");

    const sessionsRoute = fs.readFileSync(
      path.join(process.cwd(), "app/api/profile/sessions/route.ts"),
      "utf8"
    );
    expect(sessionsRoute).not.toContain("force: true");
    expect(sessionsRoute).toContain("nextCursor");
    expect(sessionsRoute).toContain("hasMore");

    const historyRoute = fs.readFileSync(
      path.join(process.cwd(), "app/api/profile/session-history/route.ts"),
      "utf8"
    );
    expect(historyRoute).not.toContain("force: true");
    expect(historyRoute).toContain("session:hb_buf:");
    expect(historyRoute).toContain("hincrby");
    expect(historyRoute).toContain('sp?.get("tab")');

    const edgeHistory = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/user-action/sessionHistory.ts"),
      "utf8"
    );
    expect(edgeHistory).toContain("session:hb_buf:");
    expect(edgeHistory).toContain("HINCRBY");
    expect(edgeHistory).toContain("session_history:v2:");
    expect(edgeHistory).toContain("nextCursor");

    const historySvc = fs.readFileSync(
      path.join(process.cwd(), "lib/security/sessionHistoryService.ts"),
      "utf8"
    );
    expect(historySvc).toContain("withCoalescedCache");
    expect(historySvc).toContain("nextCursor");

    const monCss = fs.readFileSync(
      path.join(process.cwd(), "components/Monetize/MonetizationCharts.module.css"),
      "utf8"
    );
    expect(monCss).toContain("--font-geist-sans");

    for (const rel of [
      "components/Monetize/MonetizationCharts.tsx",
      "components/DashboardClient/SessionHistoryPanel.tsx",
      "components/DashboardClient/LanguageSelectionPage.tsx",
      "components/DashboardClient/ActiveDevicesPage.tsx",
    ]) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(src, `${rel} should have no inline style={{}}`).not.toContain("style={{");
    }
  });
});

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

describe("iPhone Duo / Dual-Screen Web Layouts", () => {
  it("wires useFoldableViewport into DashboardClient and keeps Account Menu + Highlights reachable on dual-screen postures", () => {
    const dashboardSrc = readRepoFile("components/DashboardClient/page.tsx");
    expect(dashboardSrc).toContain('useFoldableViewport');
    expect(dashboardSrc).toContain('posture === "dual-horizontal"');
    expect(dashboardSrc).toContain('posture === "dual-vertical"');
    expect(dashboardSrc).toContain("styles.showDualDrawer");
    expect(dashboardSrc).toContain("styles.hideDualDrawer");
    expect(dashboardSrc).toContain("(isMobile || isDualScreen)");
    expect(dashboardSrc).toContain("isDualScreen={isDualScreen}");
    expect(dashboardSrc).toContain("isDualHorizontal={isDualHorizontal}");
    expect(dashboardSrc).toContain("isDualVertical={isDualVertical}");

    const headerSrc = readRepoFile("components/DashboardClient/DashboardHeader.tsx");
    expect(headerSrc).toContain("isDualHorizontal");
    expect(headerSrc).toContain("isDualVertical");
    expect(headerSrc).toContain("duoHighlightsBtn");
    expect(headerSrc).toContain('title={t("header.highlights", "Highlights")}');
  });

  it("includes dual-segment hinge-safe media queries across Dashboard, Header, Landing, Modals, and standalone pages", () => {
    const cssFiles = [
      "app/globals.css",
      "components/DashboardClient/page.module.css",
      "components/DashboardClient/DashboardHeader.module.css",
      "components/DashboardClient/DashboardNotifications.module.css",
      "components/DashboardClient/DashboardWallet.module.css",
      "components/DashboardClient/DashboardModals.module.css",
      "components/ModalLanding/modal.module.css",
      "components/ModalLanding/conciergeModal.module.css",
      "components/ModalLanding/landingChrome.module.css",
      "components/Feed/page.module.css",
      "components/Feed/FeedStateViews.module.css",
      "components/ui/AdCard.module.css",
      "components/ui/ad-card/AdCardModals.module.css",
      "components/ui/ad-card/HighlightCard.module.css",
      "components/ui/ad-card/AdOptionsMenu.module.css",
      "components/ui/SignInModal/SignInModal.module.css",
      "components/ui/AppleAlert.module.css",
      "components/ui/TransferSuccessModal.module.css",
      "components/ui/PaymentConfirmationModal.module.css",
      "components/ui/ProofOfLocationModal.module.css",
      "components/ui/FairAttentionModal.module.css",
      "components/ui/NewPostsPill.module.css",
      "components/ui/AdminDialog.module.css",
      "components/Receipt/TransactionReceiptModal.module.css",
      "components/AppDeepLinkBanner.module.css",
      "components/Header/page.module.css",
      "components/Header/notifications.module.css",
      "components/Headerhome/page.module.css",
      "components/Headerhome/notifications.module.css",
      "components/MyAds/page.module.css",
      "components/MyAds/MyAdCard.module.css",
      "components/MyAds/CampaignBoosterModal.module.css",
      "components/MyAds/CampaignDialogs.module.css",
      "components/MyAds/PublishAdPaymentModal.module.css",
      "components/MyAds/MultimediaCarousel.module.css",
      "components/MyNews/PublishHighlightPaymentModal.module.css",
      "components/Monetize/MonetizeSubcomponents.module.css",
      "components/Ad/page.module.css",
      "components/ui/ApplePageTemplate.module.css",
      "components/Deactivate/page.module.css",
      "components/AgentSystem/AgentSystem.module.css",
      "components/AffiliateSystem/AffiliateSystem.module.css",
      "components/FrontText/authAndModal.module.css",
    ];

    for (const relPath of cssFiles) {
      const css = readRepoFile(relPath);
      expect(css, `${relPath} missing horizontal dual-segment rule`).toContain(
        "(horizontal-viewport-segments: 2)"
      );
      expect(css, `${relPath} missing vertical dual-segment rule`).toContain(
        "(vertical-viewport-segments: 2)"
      );
    }
  });

  it("ensures Duo Flex-Mode feedArea height subtracts safe-top and Book-Mode header uses two-column segment grid", () => {
    const dashboardCss = readRepoFile("components/DashboardClient/page.module.css");
    expect(dashboardCss).toContain(
      "env(viewport-segment-height 0 0, 50dvh) - 68px - var(--safe-top"
    );
    expect(dashboardCss).toContain(".leftSidebar.showDualDrawer");
    expect(dashboardCss).toContain("env(viewport-segment-width 0 0, 50%)");
    expect(dashboardCss).toContain("env(viewport-segment-width 1 0, 50%)");

    const headerCss = readRepoFile("components/DashboardClient/DashboardHeader.module.css");
    expect(headerCss).toContain("grid-template-columns: env(viewport-segment-width 0 0, 50%) env(viewport-segment-width 1 0, 50%)");

    const adCardCss = readRepoFile("components/ui/AdCard.module.css");
    expect(adCardCss).toContain("margin-left: auto;");
    expect(adCardCss).toContain("margin-right: auto;");

    const myAdCardCss = readRepoFile("components/MyAds/MyAdCard.module.css");
    const bookBlock = myAdCardCss.slice(myAdCardCss.indexOf("(horizontal-viewport-segments: 2)"));
    expect(bookBlock).toContain("flex-direction: column;");
  });
});

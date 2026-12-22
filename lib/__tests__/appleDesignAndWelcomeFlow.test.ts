import fs from "fs";
import path from "path";
import { describe, it, expect } from "vitest";
import {
  getLocalizedWelcomeMessage,
  getFirstFeedSeenStorageKey,
  WELCOME_NOTIFICATION_TITLE,
} from "../utils/welcomeMessage";

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

describe("Apple Design System & Localized Welcome Flow (Web)", () => {
  it("localizes welcome copy to Naira (₦2,500) for Nigeria and Dollar ($1) outside Nigeria", () => {
    const ng = getLocalizedWelcomeMessage("Nigeria");
    expect(ng.currency).toBe("NGN");
    expect(ng.entryPriceLabel).toBe("₦2,500");
    expect(ng.notificationTitle).toBe(WELCOME_NOTIFICATION_TITLE);
    expect(ng.notificationBody).toContain("₦2,500");
    expect(ng.notificationBody).not.toContain("$1");
    expect(ng.feedBusinessLine).toContain("₦2,500");
    expect(ng.ctaLabel).toBe("Start Campaign");

    const us = getLocalizedWelcomeMessage("United States");
    expect(us.currency).toBe("USD");
    expect(us.entryPriceLabel).toBe("$1");
    expect(us.notificationBody).toContain("$1");
    expect(us.notificationBody).not.toContain("₦2,500");
    expect(us.feedBusinessLine).toContain("$1");
    expect(us.ctaLabel).toBe("Start Campaign");

    const uk = getLocalizedWelcomeMessage("United Kingdom");
    expect(uk.currency).toBe("USD");
    expect(uk.entryPriceLabel).toBe("$1");

    const fallback = getLocalizedWelcomeMessage(null);
    expect(fallback.currency).toBe("NGN");
    expect(fallback.entryPriceLabel).toBe("₦2,500");
  });

  it("contains zero emojis in welcome copy and scopes first-feed-seen storage key per user", () => {
    for (const country of ["Nigeria", "United States", "Ghana", null]) {
      const msg = getLocalizedWelcomeMessage(country);
      expect(EMOJI_RE.test(msg.notificationTitle)).toBe(false);
      expect(EMOJI_RE.test(msg.notificationBody)).toBe(false);
      expect(EMOJI_RE.test(msg.feedBody)).toBe(false);
      expect(EMOJI_RE.test(msg.feedBusinessLine)).toBe(false);
      expect(EMOJI_RE.test(msg.ctaLabel)).toBe(false);
    }

    expect(getFirstFeedSeenStorageKey("User@Example.com")).toBe(
      "paayh_seen_first_feed_item_v1:user@example.com"
    );
    expect(getFirstFeedSeenStorageKey(null)).toBe(
      "paayh_seen_first_feed_item_v1:guest"
    );
  });

  it("renders Highlight total cost outside the Priority Bidding conditional and on Review & Submit", () => {
    const targetingSrc = fs.readFileSync(
      path.join(process.cwd(), "components/News/NewsStepTargeting.tsx"),
      "utf8"
    );
    const biddingBlockStart = targetingSrc.indexOf("{isBiddingEnabled && (");
    const biddingBlockEnd = targetingSrc.indexOf("</AnimatePresence>", biddingBlockStart);
    const costSummaryIdx = targetingSrc.indexOf('data-testid="highlight-cost-summary"');

    expect(biddingBlockStart).toBeGreaterThan(-1);
    expect(biddingBlockEnd).toBeGreaterThan(biddingBlockStart);
    expect(costSummaryIdx).toBeGreaterThan(biddingBlockEnd);

    const previewSrc = fs.readFileSync(
      path.join(process.cwd(), "components/News/NewsStepPreview.tsx"),
      "utf8"
    );
    expect(previewSrc).toContain('data-testid="highlight-review-cost"');
    expect(previewSrc).toContain("Total (Pay on Approval)");
  });

  it("uses brandless feed-native welcome item with only Start Campaign CTA and zero native alert() calls in components", () => {
    const feedStateSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Feed/FeedStateViews.tsx"),
      "utf8"
    );
    expect(feedStateSrc).toContain("FeedWelcomeAdItem");
    expect(feedStateSrc).toContain('data-testid="feed-welcome-item"');
    expect(feedStateSrc).toContain("welcome.ctaLabel");

    const componentsRoot = path.join(process.cwd(), "components");
    const nativeAlertFiles: string[] = [];
    const scanDir = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) scanDir(full);
        else if ((full.endsWith(".ts") || full.endsWith(".tsx")) && !full.endsWith("AppleAlert.tsx")) {
          const content = fs.readFileSync(full, "utf8");
          if (/(?<![.\w])alert\s*\(/.test(content)) {
            nativeAlertFiles.push(path.relative(process.cwd(), full));
          }
        }
      }
    };
    scanDir(componentsRoot);
    expect(nativeAlertFiles).toEqual([]);
  });

  it("redesigns Ad Category card with accessible radio semantics and zero icons or green #10b981/#16a34a", () => {
    const catSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Ad/Step0Category.tsx"),
      "utf8"
    );
    expect(catSrc).toContain('role="radiogroup"');
    expect(catSrc).toContain('role="radio"');
    expect(catSrc).not.toContain("lucide-react");
    expect(catSrc).not.toContain("#10b981");

    const adCss = fs.readFileSync(
      path.join(process.cwd(), "components/Ad/page.module.css"),
      "utf8"
    );
    expect(adCss).not.toContain("#16a34a");
    expect(adCss).not.toContain("#10b981");
  });

  it("resolves welcome notification currency consistently across API route and Edge profileUpdate", () => {
    const apiRouteSrc = fs.readFileSync(
      path.join(process.cwd(), "app/api/update/route.ts"),
      "utf8"
    );
    expect(apiRouteSrc).toContain("updateData.country || existingUser?.country || null");
    expect(apiRouteSrc).toContain("read: false");

    const edgeSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/user-action/profileUpdate.ts"),
      "utf8"
    );
    expect(edgeSrc).toContain("getUserCurrencyEdge");
    expect(edgeSrc).toContain("read: false");
  });

  it("has zero UI emojis in Admin user network actions and zero box-shadow in FeedStateViews", () => {
    const adminActionSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AdminDashboardClient/actions/useAdminUserNetworkActions.ts"),
      "utf8"
    );
    expect(EMOJI_RE.test(adminActionSrc)).toBe(false);

    const feedStateSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Feed/FeedStateViews.tsx"),
      "utf8"
    );
    expect(feedStateSrc).not.toContain("boxShadow");
  });
});

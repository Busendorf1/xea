import { describe, it, expect, vi, beforeEach } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "fs";
import path from "path";

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function mockFramerMotion() {
  vi.doMock("framer-motion", () => ({
    motion: new Proxy(
      {},
      {
        get: (_target, tag) =>
          function MockMotion({
            children,
            ...props
          }: Record<string, unknown> & { children?: React.ReactNode }) {
            const cleanProps = { ...props };
            delete cleanProps.initial;
            delete cleanProps.animate;
            delete cleanProps.exit;
            delete cleanProps.transition;
            delete cleanProps.whileTap;
            delete cleanProps.whileHover;
            return React.createElement(String(tag), cleanProps, children);
          },
      }
    ),
    AnimatePresence: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  }));
}

describe("Web UI: Unmonetized Earn Removal, Poll Styling, Highlight Labels & 15% Value-Created Copy", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  describe("1. Unmonetized Earn Removal & Poll Mode Compliance", () => {
    it("never shows Vote to earn or Earn+ for monetized='false' or has_cancelled_monetization=true, and never gates Seen behind poll voting", async () => {
      const { default: AdInteractionHandler } = await import(
        "../../components/ui/AdInteractionHandler"
      );

      const basePollAd: any = {
        id: "ad-poll-unmon-1",
        user_email: "promoter@brand.io",
        ad_content: "Pick your preferred color",
        ad_type: "brand_awareness",
        cost_per_impression: 50,
        impressions: 100,
        poll_question: "Which color?",
        poll_options: ["Black", "White"],
        user_poll_vote: null,
        display_mutual_button: true,
      };

      const commonProps = {
        ad: basePollAd,
        userEmail: "viewer@paayh.com",
        isPlatformPost: false,
        isMutualTarget: false,
        isAlreadyMutual: false,
        isProcessing: false,
        isSuspended: false,
        successAction: null,
        activeAction: null,
        handleAction: vi.fn(async () => {}),
        onMarkSeen: vi.fn(async () => true),
        onAdEarn: vi.fn(async () => true),
        onAdMutual: vi.fn(async () => true),
        brandName: "BrandCo",
        targetLink: "https://brand.io",
        forceInView: true,
        hasPoll: true,
        hasVotedPoll: false,
      };

      // Case A: String "false" (previously bypassed Boolean("false") === true) in locked countdown stage
      const stringFalseLockedHtml = renderToStaticMarkup(
        React.createElement(AdInteractionHandler, {
          ...commonProps,
          externalStage: "countdown",
          externalSecondsLeft: 10,
          viewerProfile: {
            balance: 0,
            mutual_count: 0,
            mutuals: [],
            monetized: "false",
          },
        })
      );
      expect(stringFalseLockedHtml).not.toContain("Vote to earn");
      expect(stringFalseLockedHtml).toContain("Verify in 10s");

      // Case B: String "false" in unlocked stage -> Seen + Mutual+ visible, no Vote to earn, no Earn+
      const stringFalseUnlockedHtml = renderToStaticMarkup(
        React.createElement(AdInteractionHandler, {
          ...commonProps,
          externalStage: "unlocked",
          viewerProfile: {
            balance: 0,
            mutual_count: 0,
            mutuals: [],
            monetized: "false",
          },
        })
      );
      expect(stringFalseUnlockedHtml).toContain("Seen");
      expect(stringFalseUnlockedHtml).not.toContain("Vote to earn");
      expect(stringFalseUnlockedHtml).not.toContain("Earn+");
      expect(stringFalseUnlockedHtml).toContain("Mutual+");

      // Case C: Cancelled monetization (monetized: true, has_cancelled_monetization: true) -> Seen + Mutual+ visible, no Earn+
      const cancelledUnlockedHtml = renderToStaticMarkup(
        React.createElement(AdInteractionHandler, {
          ...commonProps,
          externalStage: "unlocked",
          viewerProfile: {
            balance: 150,
            mutual_count: 0,
            mutuals: [],
            monetized: true,
            has_cancelled_monetization: true,
          },
        })
      );
      expect(cancelledUnlockedHtml).toContain("Seen");
      expect(cancelledUnlockedHtml).not.toContain("Vote to earn");
      expect(cancelledUnlockedHtml).not.toContain("Earn+");
      expect(cancelledUnlockedHtml).toContain("Mutual+");

      // Case D: Truly monetized user on unvoted poll ad -> sees Vote to earn + Seen, then Earn+ once voted
      const monetizedUnvotedHtml = renderToStaticMarkup(
        React.createElement(AdInteractionHandler, {
          ...commonProps,
          externalStage: "unlocked",
          viewerProfile: {
            balance: 150,
            mutual_count: 0,
            mutuals: [],
            monetized: true,
            has_cancelled_monetization: false,
          },
        })
      );
      expect(monetizedUnvotedHtml).toContain("Seen");
      expect(monetizedUnvotedHtml).toContain("Vote to earn");
      expect(monetizedUnvotedHtml).not.toContain("Earn+");

      const monetizedVotedHtml = renderToStaticMarkup(
        React.createElement(AdInteractionHandler, {
          ...commonProps,
          hasVotedPoll: true,
          externalStage: "unlocked",
          viewerProfile: {
            balance: 150,
            mutual_count: 0,
            mutuals: [],
            monetized: true,
            has_cancelled_monetization: false,
          },
        })
      );
      expect(monetizedVotedHtml).toContain("Seen");
      expect(monetizedVotedHtml).toContain("Earn+");
      expect(monetizedVotedHtml).toContain("Attention timer:");
      expect(monetizedVotedHtml).not.toContain("Vote to earn");
    });

    it("hides Earn+, Vote to earn, and the 16s bonus timer pill for monetized=false, 'false', 'no' (even with 600 clicks), and has_cancelled_monetization=true", async () => {
      const { default: AdInteractionHandler } = await import(
        "../../components/ui/AdInteractionHandler"
      );

      const pollAd: any = {
        id: "ad-gate-check-1",
        user_email: "promoter@brand.io",
        ad_content: "Gate check ad",
        ad_type: "brand_awareness",
        cost_per_impression: 50,
        impressions: 100,
        poll_question: "Choose?",
        poll_options: ["A", "B"],
        user_poll_vote: null,
        display_mutual_button: true,
      };

      const baseProps = {
        ad: pollAd,
        userEmail: "viewer@paayh.com",
        isPlatformPost: false,
        isMutualTarget: false,
        isAlreadyMutual: false,
        isProcessing: false,
        isSuspended: false,
        successAction: null,
        activeAction: null,
        handleAction: vi.fn(async () => {}),
        onMarkSeen: vi.fn(async () => true),
        onAdEarn: vi.fn(async () => true),
        onAdMutual: vi.fn(async () => true),
        brandName: "BrandCo",
        targetLink: "https://brand.io",
        forceInView: true,
        hasPoll: true,
        hasVotedPoll: false,
        externalStage: "unlocked" as const,
      };

      const unmonetizedProfiles = [
        { monetized: false, monetization_clicks: 0, has_cancelled_monetization: false },
        { monetized: "false", monetization_clicks: 250, has_cancelled_monetization: false },
        { monetized: "no", monetization_clicks: 600, has_cancelled_monetization: false },
        { monetized: true, monetization_clicks: 600, has_cancelled_monetization: true },
      ];

      for (const vp of unmonetizedProfiles) {
        const html = renderToStaticMarkup(
          React.createElement(AdInteractionHandler, {
            ...baseProps,
            viewerProfile: {
              balance: 0,
              mutual_count: 0,
              mutuals: [],
              ...vp,
            },
          })
        );
        expect(html).toContain("Seen");
        expect(html).toContain("Mutual+");
        expect(html).not.toContain("Earn+");
        expect(html).not.toContain("Vote to earn");
        expect(html).not.toContain("Attention timer:");
        expect(html).not.toContain("Attention timer completed");
      }
    });

    it("useViewerProfile preserves has_cancelled_monetization, monetized='no', and monetized='false' without flipping to monetized=true on incrementClicks or xea:monetization-status-changed", async () => {
      const listeners = new Map<string, Set<(e: any) => void>>();
      const mockWindow = {
        addEventListener: (type: string, cb: (e: any) => void) => {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(cb);
        },
        removeEventListener: (type: string, cb: (e: any) => void) => {
          listeners.get(type)?.delete(cb);
        },
        dispatchEvent: (evt: { type: string; detail?: any }) => {
          const set = listeners.get(evt.type);
          if (set) {
            for (const cb of Array.from(set)) cb(evt);
          }
          return true;
        },
      };

      const prevWindow = (globalThis as any).window;
      const prevCustomEvent = (globalThis as any).CustomEvent;
      (globalThis as any).window = mockWindow;
      (globalThis as any).CustomEvent = class MockCustomEvent {
        type: string;
        detail: any;
        constructor(type: string, init?: { detail?: any }) {
          this.type = type;
          this.detail = init?.detail;
        }
      };

      vi.doMock("@/lib/supabaseClient", () => ({
        default: {
          channel: () => ({
            on: () => ({ subscribe: () => ({}) }),
          }),
          removeChannel: vi.fn(),
        },
      }));

      try {
        const { useViewerProfile } = await import("../hooks/useViewerProfile");
        const internals = (React as any)
          .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

        function mountViewerHook(initialProfile: any) {
          const slots: any[] = [];
          const pendingEffects: Array<() => void> = [];
          let currentProps = initialProfile;
          let latestResult: any = null;

          const makeDispatcher = () => {
            let idx = 0;
            return {
              useState: (init: any) => {
                const i = idx++;
                if (!(i in slots)) slots[i] = typeof init === "function" ? init() : init;
                return [
                  slots[i],
                  (upd: any) => {
                    slots[i] = typeof upd === "function" ? upd(slots[i]) : upd;
                  },
                ];
              },
              useRef: (init: any) => {
                const i = idx++;
                if (!(i in slots)) slots[i] = { current: init };
                return slots[i];
              },
              useEffect: (fn: () => any, deps?: any[]) => {
                const i = idx++;
                const prev = slots[i];
                const changed =
                  !prev ||
                  !deps ||
                  !prev.deps ||
                  deps.length !== prev.deps.length ||
                  deps.some((d: any, k: number) => !Object.is(d, prev.deps[k]));
                if (changed) {
                  pendingEffects.push(() => {
                    prev?.cleanup?.();
                    const cleanup = fn();
                    slots[i] = {
                      deps,
                      cleanup: typeof cleanup === "function" ? cleanup : undefined,
                    };
                  });
                }
              },
              useCallback: (fn: any, deps?: any[]) => {
                const i = idx++;
                const prev = slots[i];
                const changed =
                  !prev ||
                  !deps ||
                  !prev.deps ||
                  deps.length !== prev.deps.length ||
                  deps.some((d: any, k: number) => !Object.is(d, prev.deps[k]));
                if (changed) slots[i] = { val: fn, deps };
                return slots[i].val;
              },
              useMemo: (fn: () => any, deps?: any[]) => {
                const i = idx++;
                const prev = slots[i];
                const changed =
                  !prev ||
                  !deps ||
                  !prev.deps ||
                  deps.length !== prev.deps.length ||
                  deps.some((d: any, k: number) => !Object.is(d, prev.deps[k]));
                if (changed) slots[i] = { val: fn(), deps };
                return slots[i].val;
              },
            };
          };

          const render = (nextInitialProfile = currentProps) => {
            currentProps = nextInitialProfile;
            const prevH = internals.H;
            internals.H = makeDispatcher();
            try {
              // eslint-disable-next-line react-hooks/rules-of-hooks
              latestResult = useViewerProfile("viewer@paayh.com", currentProps);
            } finally {
              internals.H = prevH;
            }
            while (pendingEffects.length > 0) {
              pendingEffects.shift()!();
            }
            return latestResult;
          };

          const unmount = () => {
            for (const slot of slots) {
              if (slot && typeof slot.cleanup === "function") slot.cleanup();
            }
          };

          return { render, unmount };
        }

        // Case 1: Admin-disabled monetized="no" never flips to monetized=true when clicks pass 500
        const disabledHook = mountViewerHook({
          email: "viewer@paayh.com",
          balance: 100,
          monetized: "no",
          monetization_clicks: 499,
          has_cancelled_monetization: false,
        });
        let state = disabledHook.render();
        expect(state.viewerProfile?.monetized).toBe(false);
        state.incrementClicks(5);
        state = disabledHook.render();
        expect(state.viewerProfile?.monetization_clicks).toBe(504);
        expect(state.viewerProfile?.monetized).toBe(false);
        mockWindow.dispatchEvent(
          new (globalThis as any).CustomEvent("xea:monetization-status-changed", {
            detail: { isMonetized: false, hasCancelled: false, clicksCount: 600 },
          })
        );
        state = disabledHook.render();
        expect(state.viewerProfile?.monetized).toBe(false);
        disabledHook.unmount();

        // Case 2: Unmonetized monetized="false" stays false on incrementClicks (<500) and status-changed
        const unmonHook = mountViewerHook({
          email: "viewer@paayh.com",
          balance: 0,
          monetized: "false",
          monetization_clicks: 10,
          has_cancelled_monetization: false,
        });
        state = unmonHook.render();
        expect(state.viewerProfile?.monetized).toBe(false);
        state.incrementClicks(1);
        state = unmonHook.render();
        expect(state.viewerProfile?.monetization_clicks).toBe(11);
        expect(state.viewerProfile?.monetized).toBe(false);
        mockWindow.dispatchEvent(
          new (globalThis as any).CustomEvent("xea:monetization-status-changed", {
            detail: { isMonetized: false, hasCancelled: false, clicksCount: 0 },
          })
        );
        state = unmonHook.render();
        expect(state.viewerProfile?.monetized).toBe(false);
        expect(state.viewerProfile?.monetization_clicks).toBe(0);
        unmonHook.unmount();

        // Case 3: Cancelled monetization preserves has_cancelled_monetization=true and monetized=false
        const cancelledHook = mountViewerHook({
          email: "viewer@paayh.com",
          balance: 200,
          monetized: true,
          monetization_clicks: 600,
          has_cancelled_monetization: true,
        });
        state = cancelledHook.render();
        expect(state.viewerProfile?.has_cancelled_monetization).toBe(true);
        expect(state.viewerProfile?.monetized).toBe(false);
        state.incrementClicks(1);
        state = cancelledHook.render();
        expect(state.viewerProfile?.monetized).toBe(false);

        // Also test live transition from monetized=true -> cancelled via xea:monetization-status-changed
        const activeHook = mountViewerHook({
          email: "viewer@paayh.com",
          balance: 200,
          monetized: true,
          monetization_clicks: 600,
          has_cancelled_monetization: false,
        });
        state = activeHook.render();
        expect(state.viewerProfile?.monetized).toBe(true);
        mockWindow.dispatchEvent(
          new (globalThis as any).CustomEvent("xea:monetization-status-changed", {
            detail: { isMonetized: false, hasCancelled: true, clicksCount: 0 },
          })
        );
        state = activeHook.render();
        expect(state.viewerProfile?.has_cancelled_monetization).toBe(true);
        expect(state.viewerProfile?.monetized).toBe(false);
        expect(state.viewerProfile?.monetization_clicks).toBe(0);
        cancelledHook.unmount();
        activeHook.unmount();
      } finally {
        (globalThis as any).window = prevWindow;
        (globalThis as any).CustomEvent = prevCustomEvent;
      }
    });

    it("fixes dark mode poll checkmark contrast, softens pollOptionBtn border, and removes legacy Twitter blue tints", () => {
      const css = readRepoFile("components/ui/AdCard.module.css");
      const pollSectionStart = css.indexOf("/* ───── Interactive Social Poll Card");
      expect(pollSectionStart).toBeGreaterThan(-1);
      const pollSection = css.slice(pollSectionStart);

      expect(pollSection).not.toContain("29, 155, 240");
      expect(pollSection).toMatch(/\.pollSelectedCheck[\s\S]*?color:\s*var\(--background\)/);
      expect(pollSection).toMatch(/\.pollOptionBtn[\s\S]*?border:\s*1px solid var\(--card-border\)/);
      expect(pollSection).toMatch(/\.pollOptionBtn:hover:not\(:disabled\)[\s\S]*?border-color:\s*var\(--primary\)/);
    });
  });

  describe("2. Highlight Labels Removed (AI Content Toggle Preserved)", () => {
    it("removes Top Bid / Featured / interest pill from Newsdisplay while keeping publisher info", async () => {
      vi.doMock("@/lib/utils/nextImageSafety", () => ({
        isConfiguredNextImageSrc: () => true,
      }));
      vi.doMock("next/image", () => ({
        default: (props: Record<string, any>) => React.createElement("img", props),
      }));
      vi.doMock("@/lib/highlights/highlightLifecycle", () => import("../highlights/highlightLifecycle"));

      const { default: NewsDisplay } = await import("../../components/Newsdisplay/page");
      const html = renderToStaticMarkup(
        React.createElement(NewsDisplay, {
          userInterest: ["Tech"],
          initialHighlights: [
            {
              id: "hl-top-1",
              user_email: "brand@paayh.com",
              title: "Launch Update",
              content: "Important details",
              image_url: "https://paayh.com/cover.png",
              interest: "Technology",
              is_bidded: true,
              bid_price: 5000,
              is_highest_bidder: true,
              created_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 86400_000).toISOString(),
            },
            {
              id: "hl-feat-2",
              user_email: "brand@paayh.com",
              title: "No Media Update",
              content: "Details without image",
              image_url: "",
              interest: "Business",
              is_bidded: true,
              bid_price: 1500,
              is_highest_bidder: false,
              created_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 86400_000).toISOString(),
            },
          ],
          initialHighlightProfiles: {
            "brand@paayh.com": {
              email: "brand@paayh.com",
              business_name: "Paayh Brand",
              monetized: true,
            } as any,
          },
        })
      );

      expect(html).toContain("Launch Update");
      expect(html).toContain("No Media Update");
      expect(html).not.toContain("Top Bid");
      expect(html).not.toContain("Featured");
      expect(html).not.toContain("Technology");
      expect(html).not.toContain("Business");
    });

    it("removes Top Highlight / Highlight label and lightbox pill from HighlightCard while keeping AiContentTag when is_ai_content is true", async () => {
      vi.doMock("@/lib/adminHelper", () => import("../adminHelper"));
      vi.doMock("@/lib/utils/avatar", () => import("../utils/avatar"));
      vi.doMock("@/components/ui/Avatar", () => import("../../components/ui/Avatar"));
      vi.doMock("@/components/ui/VerifiedBadge", () => import("../../components/ui/VerifiedBadge"));
      vi.doMock("@/lib/utils/mediaCollageLayout", () => import("../utils/mediaCollageLayout"));

      const { default: HighlightCard } = await import("../../components/ui/HighlightCard");

      const aiHtml = renderToStaticMarkup(
        React.createElement(HighlightCard, {
          ad: {
            id: "hl-ai-1",
            user_email: "creator@paayh.com",
            ad_content: "AI Highlight Copy",
            ad_type: "news",
            is_highlight: true,
            is_highest_bidder: true,
            is_ai_content: true,
          } as any,
          formatTimestamp: () => "now",
          advertiserProfiles: {
            "creator@paayh.com": {
              email: "creator@paayh.com",
              business_name: "Creator Studio",
              monetized: true,
            },
          },
        })
      );
      expect(aiHtml).toContain("Creator Studio");
      expect(aiHtml).toContain('aria-label="Content made with AI"');
      expect(aiHtml).not.toContain("Top Highlight");
      expect(aiHtml).not.toContain(">Highlight<");

      const nonAiHtml = renderToStaticMarkup(
        React.createElement(HighlightCard, {
          ad: {
            id: "hl-human-2",
            user_email: "creator@paayh.com",
            ad_content: "Human Highlight Copy",
            ad_type: "news",
            is_highlight: true,
            is_highest_bidder: false,
            is_ai_content: false,
          } as any,
          formatTimestamp: () => "now",
          advertiserProfiles: {
            "creator@paayh.com": {
              email: "creator@paayh.com",
              business_name: "Creator Studio",
              monetized: true,
            },
          },
        })
      );
      expect(nonAiHtml).not.toContain('aria-label="Content made with AI"');
      expect(nonAiHtml).not.toContain("Top Highlight");
      expect(nonAiHtml).not.toContain(">Highlight<");

      const hlSrc = readRepoFile("components/ui/HighlightCard.tsx");
      expect(hlSrc).not.toContain("lightboxSlidePill");
      expect(hlSrc).not.toContain("Top Highlight");
    });

    it("removes previewBadge interest label from NewsStepPreview", async () => {
      mockFramerMotion();
      const { NewsStepPreview } = await import("../../components/News/NewsStepPreview");

      const html = renderToStaticMarkup(
        React.createElement(NewsStepPreview, {
          mediaPreview: "https://paayh.com/preview.png",
          setMediaPreview: vi.fn(),
          interest: "Fintech",
          title: "Preview Title",
          content: "Preview body",
          country: "Nigeria",
          state: "Lagos",
          campaignDays: 3,
          isBiddingEnabled: false,
          bidPrice: 0,
          isAdmin: false,
          isAiContent: false,
          setIsAiContent: vi.fn(),
          agreedToPolicy: true,
          setAgreedToPolicy: vi.fn(),
          isSubmitting: false,
          setStep: vi.fn(),
          handleInitiateSubmit: vi.fn(),
          capitalizeFirst: (s: string) => s,
        })
      );

      expect(html).toContain("Preview Title");
      expect(html).not.toContain("previewBadge");
      expect(html).not.toContain(">Fintech<");
    });
  });

  describe("3. Reframe 18% Fee Copy as Charge on Value Created / Booked For", () => {
    const feePercentFiles = [
      "app/about/page.tsx",
      "components/AdvertiserGuidelines/page.tsx",
      "components/AffiliateSystem/AffiliateCommissionBreakdown.tsx",
      "components/AffiliateSystem/AffiliateYieldCard.tsx",
      "components/AffiliateSystem/AffiliateRoleEditorModal.tsx",
      "components/faqData.ts",
      "components/ui/RoleStarBadges.tsx",
    ];

    it("reframes fee copy as charge on value created / booked for while preserving 18% / 18 percent & 1.8% math", () => {
      for (const relPath of feePercentFiles) {
        const src = readRepoFile(relPath);
        expect(src, `${relPath} should retain 18%`).toContain("18%");
        expect(src.toLowerCase(), `${relPath} should remove 'platform fee'`).not.toContain("platform fee");
        expect(
          /value\s+(?:we\s+)?create|value\s+created|booked\s+for/i.test(src),
          `${relPath} should frame 18% as charge on value created / booked for`
        ).toBe(true);
      }

      const termsSrc = readRepoFile("components/Terms/TermsEligibilityAndEarnSections.tsx");
      expect(termsSrc).toContain("18 percent");
      expect(termsSrc).toContain("promotional value created");
      expect(termsSrc.toLowerCase()).not.toContain("platform fee");

      const policySrc = readRepoFile("components/Policy/page.tsx");
      expect(policySrc.toLowerCase()).not.toContain("platform fee");
      expect(policySrc).toContain('href="/terms"');

      // Verify affiliate 1.8% math copy remains intact in AffiliateSystem components
      expect(readRepoFile("components/AffiliateSystem/AffiliateCommissionBreakdown.tsx")).toContain("1.8%");
      expect(readRepoFile("components/AffiliateSystem/AffiliateYieldCard.tsx")).toContain("1.8%");
      expect(readRepoFile("components/AffiliateSystem/AffiliateRoleEditorModal.tsx")).toContain("1.8%");

      const promoterFlowSrc = readRepoFile("components/ModalLanding/flowPromoterNodes.ts");
      expect(promoterFlowSrc.toLowerCase()).not.toContain("platform fee");
      expect(promoterFlowSrc).not.toContain("18%");
    });

    it("renders RoleStarBadges affiliate title with 18% charge on value created framing", async () => {
      const { default: RoleStarBadges } = await import("../../components/ui/RoleStarBadges");
      const html = renderToStaticMarkup(
        React.createElement(RoleStarBadges, {
          email: "affiliate@paayh.com",
          isAffiliate: true,
          affiliateRole: "Affiliate Partner",
        })
      );
      expect(html).toContain("Affiliate Partner");
      expect(html).toContain("18% charge on value created");
      expect(html).toContain("1.8%");
    });
  });
});

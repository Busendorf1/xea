import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, beforeEach } from "vitest";
import {
  getActiveFocusAdId,
  releaseAdFocus,
  resetAdFocusLock,
  tryAcquireAdFocus,
} from "@/components/ui/ad-card/useFeedFocusLock";
import { ATTEND_TIMER_SECONDS } from "@/components/ui/ad-card/useInteractionChallenges";

const readRepoFile = (relPath: string) =>
  fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

describe("Web Feed: 20s timer, focus lock, audio lock, verification UI, mutual hiding", () => {
  beforeEach(() => {
    resetAdFocusLock();
  });

  it("1. enforces 20s mandatory + optional 20s timer across web ad components", () => {
    expect(ATTEND_TIMER_SECONDS).toBe(20);

    const adCardSrc = readRepoFile("components/ui/AdCard.tsx");
    const handlerSrc = readRepoFile("components/ui/AdInteractionHandler.tsx");
    const stagesSrc = readRepoFile("components/ui/ad-card/AdInteractionStagesView.tsx");
    const challengesSrc = readRepoFile("components/ui/ad-card/useInteractionChallenges.ts");

    expect(adCardSrc).toContain("useState(ATTEND_TIMER_SECONDS)");
    expect(adCardSrc).not.toContain("useState(16)");
    expect(handlerSrc).toContain("useState(ATTEND_TIMER_SECONDS)");
    expect(handlerSrc).toContain("18_200");
    expect(handlerSrc).toContain("18_250");
    expect(handlerSrc).not.toContain("14_200");
    expect(handlerSrc).not.toContain("16 - bonusSecondsLeft");
    expect(handlerSrc).not.toContain("16 + finalBonusSecs");
    expect(stagesSrc).toContain("(ATTEND_TIMER_SECONDS - secondsLeft) / ATTEND_TIMER_SECONDS");
    expect(challengesSrc).toContain("setBonusSecondsLeft(ATTEND_TIMER_SECONDS)");
  });

  it("2. enforces single-active-ad focus lock and releases cleanly on leave/completion", () => {
    expect(getActiveFocusAdId()).toBeNull();
    expect(tryAcquireAdFocus("ad-1")).toBe(true);
    expect(getActiveFocusAdId()).toBe("ad-1");

    // Re-acquiring the same ad is idempotent
    expect(tryAcquireAdFocus("ad-1")).toBe(true);
    // Another ad cannot be unblurred while ad-1 holds the lock
    expect(tryAcquireAdFocus("ad-2")).toBe(false);
    expect(getActiveFocusAdId()).toBe("ad-1");

    // Releasing wrong ad does not unlock ad-1
    releaseAdFocus("ad-2");
    expect(getActiveFocusAdId()).toBe("ad-1");

    // Releasing active ad unlocks other ads
    releaseAdFocus("ad-1");
    expect(getActiveFocusAdId()).toBeNull();
    expect(tryAcquireAdFocus("ad-2")).toBe(true);
    expect(getActiveFocusAdId()).toBe("ad-2");

    const adCardSrc = readRepoFile("components/ui/AdCard.tsx");
    const adCardCss = readRepoFile("components/ui/AdCard.module.css");
    expect(adCardSrc).toContain("tryAcquireAdFocus(ad.id)");
    expect(adCardSrc).toContain("releaseAdFocus(ad.id)");
    expect(adCardSrc).toContain("data-focus-overlay=\"true\"");
    expect(adCardCss).toContain(".focusOverlay");
    expect(adCardCss).toContain("blur(3.5px)");
    expect(adCardCss).not.toMatch(/will-change:\s*opacity,\s*backdrop-filter/);
  });

  it("3. defaults video audio to unmuted and locks mute controls during countdown", () => {
    const adCardSrc = readRepoFile("components/ui/AdCard.tsx");
    const carouselSrc = readRepoFile("components/ui/MediaCarousel.tsx");
    const controlBarSrc = readRepoFile("components/ui/VideoControlBar.tsx");
    const hlsSrc = readRepoFile("components/ui/HlsVideoPlayer.tsx");
    const fsPlayerSrc = readRepoFile("components/MyAds/FullscreenVideoPlayer.tsx");
    const slotsSrc = readRepoFile("components/ui/adCardSlots.tsx");

    expect(adCardSrc).toContain("const [isMuted, setIsMuted] = useState(false);");
    expect(adCardSrc).toContain("isMuteLocked={isAudioLocked}");
    expect(slotsSrc).toContain("isMuted = false");
    expect(hlsSrc).toContain("muted = false");
    expect(hlsSrc).toContain("isMuteLockedRef.current");
    expect(carouselSrc).toContain("disabled={isMuteLocked}");
    expect(carouselSrc).toContain("volumechange");
    expect(controlBarSrc).toContain("disabled={isMuteLocked}");
    expect(fsPlayerSrc).toContain("disabled={isMuteLocked}");
    expect(fsPlayerSrc).toContain("if (!videoRef.current || isMuteLocked) return;");
  });

  it("4. removes Swipe to Verify and verification shield icon while keeping hold & tap", () => {
    const challengesSrc = readRepoFile("components/ui/ad-card/useInteractionChallenges.ts");
    const stagesSrc = readRepoFile("components/ui/ad-card/AdInteractionStagesView.tsx");
    const cssSrc = readRepoFile("components/ui/ad-card/AdCardInteraction.module.css");

    expect(challengesSrc).toContain('export type ChallengeType = "hold" | "tap";');
    expect(challengesSrc).not.toContain('"swipe"');
    expect(stagesSrc).not.toContain("Swipe to Verify");
    expect(stagesSrc).not.toContain("ShieldAlert");
    expect(stagesSrc).toContain("Hold 2s to Verify");
    expect(stagesSrc).toContain("Tap 3x to Verify");
    expect(cssSrc).not.toContain(".swipeTrack");
  });

  it("5. hides Mutual+ button when already mutual across email, profile email, or publisher_key", () => {
    const derivedMeta = readRepoFile("components/ui/ad-card/useAdCardDerivedMeta.ts");
    const stagesView = readRepoFile("components/ui/ad-card/AdInteractionStagesView.tsx");
    const actionBar = readRepoFile("components/ui/AdCardActionBar.tsx");
    const modalBar = readRepoFile("components/ui/ad-card/AdModalBottomBar.tsx");

    expect(derivedMeta).toContain("if (targetEmail && normalizedMutuals.has(targetEmail)) return true;");
    expect(derivedMeta).toContain("if (profileEmail && normalizedMutuals.has(profileEmail)) return true;");
    expect(derivedMeta).toContain("if (pubKey && normalizedMutuals.has(pubKey)) return true;");
    expect(stagesView).toContain("ad.display_mutual_button !== false && !isAlreadyMutual && !isMutualTarget");
    expect(actionBar).toContain("!isAlreadyMutual");
    expect(actionBar).toContain("!isMutualTarget");
    expect(modalBar).toContain("!isAlreadyMutual");
    expect(modalBar).toContain("!isMutualTarget");
  });

  it("6. removes Eye icon from tap-to-reveal overlay while keeping glassmorphic blur and Lock", () => {
    const adCardSrc = readRepoFile("components/ui/AdCard.tsx");
    expect(adCardSrc).not.toMatch(/import\s*\{[^}]*\bEye\b[^}]*\}\s*from\s*"lucide-react"/);
    expect(adCardSrc).not.toContain("<Eye ");
    expect(adCardSrc).toContain('<span>{t("engage.revealAd", "Tap to reveal ad")}</span>');
    expect(adCardSrc).toContain("<Lock size={13}");
  });

  it("7. syncs mutual state across feed events, client cache, optimistic rollback, and profile reducers", () => {
    const derivedMeta = readRepoFile("components/ui/ad-card/useAdCardDerivedMeta.ts");
    const feedEvents = readRepoFile("components/Feed/useFeedEvents.ts");
    const feedCache = readRepoFile("components/Feed/feedClientCache.ts");
    const bookmarksFeed = readRepoFile("components/Feed/BookmarksFeed.tsx");
    const feedActions = readRepoFile("lib/hooks/useFeedActions.ts");
    const reducers = readRepoFile("lib/hooks/viewerProfile/profileStateReducers.ts");
    const viewerHook = readRepoFile("lib/hooks/useViewerProfile.ts");

    expect(derivedMeta).toContain("const eventPubKey = String(d.publisherKey || \"\").toLowerCase().trim();");
    expect(derivedMeta).toContain("const adEmail = String(ad.user_email || advertiserProfile?.email || \"\").toLowerCase().trim();");
    expect(derivedMeta).toContain("if (authorId && normalizedMutuals.has(authorId)) return true;");
    expect(feedCache).toContain("export function updateFeedClientCacheAds(");
    expect(feedEvents).toContain('window.addEventListener("xea:mutual-added", onMutualAdded)');
    expect(feedEvents).toContain("updateFeedClientCacheAds(userEmail, applyMutualState);");
    expect(feedEvents).toContain("is_mutual: true, display_mutual_button: false");
    expect(bookmarksFeed).toContain("is_mutual: true, display_mutual_button: false");
    expect(feedActions).toContain("const optimisticMutualKey = publisherEmail || publisherKey;");
    expect(feedActions).toContain("nextMutuals = current.filter(");
    expect(reducers).toContain("areStringArraysEqual(prev.mutuals || [], nextMutuals || [])");
    expect(reducers).toContain("mutuals: Array.isArray(newRow.mutuals) ? newRow.mutuals : prev.mutuals,");
    expect(viewerHook).toContain("initialProfile?.mutuals,");
  });

  it("8. strictly gates Earn+ on monetized status and resolves live polled profiles by publisher_key", () => {
    const adCardSrc = readRepoFile("components/ui/AdCard.tsx");
    const handlerSrc = readRepoFile("components/ui/AdInteractionHandler.tsx");
    const stagesSrc = readRepoFile("components/ui/ad-card/AdInteractionStagesView.tsx");
    const liveUpdates = readRepoFile("lib/hooks/useLiveFeedUpdates.ts");
    const carouselSrc = readRepoFile("components/ui/MediaCarousel.tsx");

    expect(adCardSrc).toContain("if (!viewerProfile) return false;");
    expect(adCardSrc).toContain("isMonetizedViewer && !isMutualAd");
    expect(adCardSrc).toContain("isMutualAd || !isMonetizedViewer ? \"unlocked\" : interactionStage");
    expect(handlerSrc).toContain("!isMonetizedUser ||");
    expect(stagesSrc).toContain("isMonetizedUser && !isMutualAd");
    expect(liveUpdates).toContain("(pubKey && profiles[pubKey]) ||");
    expect(liveUpdates).toContain("...(pubKey ? { [pubKey]: incomingProfile } : {})");
    expect(carouselSrc).toContain('window.removeEventListener("pointerdown", unlockAudio);');
  });
});

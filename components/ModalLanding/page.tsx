"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { motion } from "framer-motion";
import modalStyles from "./modal.module.css";
import chromeStyles from "./landingChrome.module.css";

const styles = { ...modalStyles, ...chromeStyles };
import { flowNodes, initialNodeId, FlowNode, FlowChoice } from "./flowData";
import { useTheme } from "@/components/ThemeProvider";
import { Sun, Moon, ArrowRight, RotateCcw } from "lucide-react";

const DotMatrixBackground = dynamic(() => import("./backgrounds/DotMatrixBackground"), { ssr: false });
const FloatingBadgesBackground = dynamic(() => import("./backgrounds/FloatingBadgesBackground"), { ssr: false });
const ConciergeModal = dynamic(() => import("./ConciergeModal"), { ssr: false });
import {
  BackgroundVariant,
  DialogueMessage,
  PendingAuth,
  StoredConciergeSession,
  MODAL_STORAGE_KEY,
} from "./conciergeTypes";
import {
  AD_UNAVAILABLE_DISMISS_MS,
  AD_UNAVAILABLE_MESSAGE,
  extractSharedAdIdFromSearchParams,
} from "@/lib/utils/adShare";
import {
  clearPendingSharedAdId,
  writePendingSharedAdId,
} from "@/lib/utils/scopedClientStorage";

export default function ModalLandingPage() {
  const { theme, setTheme } = useTheme();
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
  const [isClosing, setIsClosing] = useState<boolean>(false);
  const [currentNodeId, setCurrentNodeId] = useState<string>(initialNodeId);
  const [history, setHistory] = useState<DialogueMessage[]>([]);
  const [selectedChoiceId, setSelectedChoiceId] = useState<string | null>(null);
  const [isAiThinking, setIsAiThinking] = useState<boolean>(false);
  const [pendingAuth, setPendingAuth] = useState<PendingAuth | null>(null);
  const [termsAgreed, setTermsAgreed] = useState<boolean>(false);
  const [isRedirecting, setIsRedirecting] = useState<boolean>(false);
  const [visitedNodeIds, setVisitedNodeIds] = useState<string[]>([initialNodeId]);
  const [stepCount, setStepCount] = useState<number>(1);
  const [savedSession, setSavedSession] = useState<StoredConciergeSession | null>(null);
  const [bgVariant, setBgVariant] = useState<BackgroundVariant | null>(null);
  const [isMounted, setIsMounted] = useState<boolean>(false);
  const [adNotice, setAdNotice] = useState<string | null>(null);

  const chatScrollRef = useRef<HTMLDivElement>(null);
  const timeoutRef = useRef<number | null>(null);
  const closeTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    let noticeTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const url = new URL(window.location.href);
      let urlDirty = false;
      const sharedId = extractSharedAdIdFromSearchParams(url.searchParams);
      if (sharedId) {
        writePendingSharedAdId(sharedId);
        url.searchParams.delete("sharedAdId");
        url.searchParams.delete("adId");
        url.searchParams.delete("blurb");
        url.searchParams.delete("Earn Ads by Paayh");
        urlDirty = true;
      }

      if (url.searchParams.get("adStatus") === "unavailable") {
        clearPendingSharedAdId();
        url.searchParams.delete("adStatus");
        urlDirty = true;
        setAdNotice(AD_UNAVAILABLE_MESSAGE);
        noticeTimer = setTimeout(() => {
          setAdNotice(null);
        }, AD_UNAVAILABLE_DISMISS_MS);
      }

      if (urlDirty) {
        window.history.replaceState({}, "", url.pathname + url.search + url.hash);
      }
    } catch {}
    return () => {
      if (noticeTimer) clearTimeout(noticeTimer);
    };
  }, []);

  // Prevent authenticated users from reaching the initial login screen via browser Back button / BFCache
  // Note: app/page.tsx (force-dynamic) already redirects authenticated sessions on the server.
  // If ModalLandingPage renders on a fresh document load, the server confirmed there is no active Auth0 session,
  // so clear any stale paayh_active_tab cookie to prevent a / <-> /logged-in reload loop.
  useEffect(() => {
    try {
      const refParam = new URLSearchParams(window.location.search).get("ref")?.trim();
      if (refParam) {
        if (/^[a-zA-Z0-9_.@-]{1,64}$/.test(refParam)) {
          const secureFlag = window.location?.protocol === "https:" ? "; Secure" : "";
          localStorage.setItem("paayh_ref_code", refParam);
          document.cookie = `paayh_ref_code=${encodeURIComponent(refParam)}; path=/; max-age=2592000; SameSite=Lax${secureFlag}`;
        } else {
          const secureFlag = window.location?.protocol === "https:" ? "; Secure" : "";
          localStorage.removeItem("paayh_ref_code");
          document.cookie = `paayh_ref_code=; path=/; max-age=0; SameSite=Lax${secureFlag}`;
        }
      }
    } catch {}
    if (typeof document !== "undefined" && document.cookie.includes("paayh_active_tab=")) {
      document.cookie = "paayh_active_tab=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";
    }

    const handlePageShow = (event: PageTransitionEvent) => {
      if (
        event.persisted &&
        typeof document !== "undefined" &&
        document.cookie.includes("paayh_active_tab=")
      ) {
        document.cookie = "paayh_active_tab=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";
        window.location.replace("/logged-in");
      }
    };

    window.addEventListener("pageshow", handlePageShow);
    return () => {
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, []);

  // Dynamic background aesthetic on page load / refresh / reload
  useEffect(() => {
    setIsMounted(true);
    try {
      // Graceful rotation pool: alternates between Dot Matrix + Crown Badge, Dot Matrix only, and Crown Badge only
      const VARIANTS: BackgroundVariant[] = ["both", "dots", "both", "badges"];
      const lastIndexStr = sessionStorage.getItem("paayh_bg_variant_idx");
      const nextIndex = lastIndexStr
        ? (parseInt(lastIndexStr, 10) + 1) % VARIANTS.length
        : Math.floor(Math.random() * VARIANTS.length);
      sessionStorage.setItem("paayh_bg_variant_idx", nextIndex.toString());
      setBgVariant(VARIANTS[nextIndex]);
    } catch {
      setBgVariant("both");
    }
  }, []);

  // Load saved session on initial mount
  useEffect(() => {
    try {
      const raw = localStorage.getItem(MODAL_STORAGE_KEY);
      if (raw) {
        const parsed: StoredConciergeSession = JSON.parse(raw);
        if (
          parsed &&
          parsed.v === 1 &&
          parsed.currentNodeId &&
          Array.isArray(parsed.history) &&
          parsed.history.length > 0
        ) {
          setSavedSession(parsed);
        }
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  // Save session when history or progression changes
  useEffect(() => {
    if (history.length > 1) {
      try {
        const session: StoredConciergeSession = {
          v: 1,
          currentNodeId,
          history,
          visitedNodeIds,
          stepCount,
          updatedAt: Date.now(),
        };
        localStorage.setItem(MODAL_STORAGE_KEY, JSON.stringify(session));
        setSavedSession(session);
      } catch {
        // ignore storage errors
      }
    }
  }, [currentNodeId, history, visitedNodeIds, stepCount]);

  // Initialize dialogue for a brand new conversation
  const initConversation = (nodeId: string = initialNodeId) => {
    const node = flowNodes[nodeId] || flowNodes[initialNodeId];
    setCurrentNodeId(node.id);
    setSelectedChoiceId(null);
    setIsAiThinking(false);
    setPendingAuth(null);
    setTermsAgreed(false);
    setIsRedirecting(false);
    setVisitedNodeIds([node.id]);
    setStepCount(1);
    setHistory([
      {
        id: "ai_init_" + Date.now(),
        sender: "ai",
        text: node.aiMessage,
        referralLink: node.referralLink,
      },
    ]);
  };

  const handleOpenModal = (startingNodeId: string = initialNodeId, resetFirst: boolean = false) => {
    if (resetFirst) {
      try {
        localStorage.removeItem(MODAL_STORAGE_KEY);
      } catch {}
      setSavedSession(null);
      initConversation(startingNodeId);
    } else {
      initConversation(startingNodeId);
    }
    setIsClosing(false);
    setIsModalOpen(true);
  };

  const handleResumeSession = () => {
    if (!savedSession) return;
    setCurrentNodeId(savedSession.currentNodeId);
    setHistory(savedSession.history);
    setVisitedNodeIds(
      Array.isArray(savedSession.visitedNodeIds) && savedSession.visitedNodeIds.length > 0
        ? savedSession.visitedNodeIds
        : [savedSession.currentNodeId]
    );
    setStepCount(savedSession.stepCount || 1);
    setSelectedChoiceId(null);
    setIsAiThinking(false);
    setPendingAuth(null);
    setTermsAgreed(false);
    setIsRedirecting(false);
    setIsClosing(false);
    setIsModalOpen(true);
  };

  const handleCloseModal = useCallback(() => {
    setIsClosing(true);
    if (closeTimeoutRef.current) {
      window.clearTimeout(closeTimeoutRef.current);
    }
    closeTimeoutRef.current = window.setTimeout(() => {
      setIsModalOpen(false);
      setIsClosing(false);
      setPendingAuth(null);
      setTermsAgreed(false);
      setIsRedirecting(false);
    }, 280);
  }, []);

  const handleResetConversation = () => {
    try {
      localStorage.removeItem(MODAL_STORAGE_KEY);
    } catch {}
    setSavedSession(null);
    initConversation(initialNodeId);
  };

  // Auto scroll chat on history or thinking state changes
  useEffect(() => {
    if (chatScrollRef.current) {
      chatScrollRef.current.scrollTo({
        top: chatScrollRef.current.scrollHeight,
        behavior: "smooth",
      });
    }
  }, [history, isAiThinking]);

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      if (timeoutRef.current) window.clearTimeout(timeoutRef.current);
      if (closeTimeoutRef.current) window.clearTimeout(closeTimeoutRef.current);
    };
  }, []);

  const currentNode: FlowNode = flowNodes[currentNodeId] || flowNodes[initialNodeId];

  // Prioritize unvisited questions so topics take time before recycling
  const currentChoices = React.useMemo(() => {
    const rawChoices: FlowChoice[] = currentNode.choices || [];
    const actions = rawChoices.filter((c) => c.action);
    const navChoices = rawChoices.filter((c) => !c.action);
    const unvisitedNav = navChoices.filter(
      (c) => !c.nextNodeId || !visitedNodeIds.includes(c.nextNodeId)
    );
    const visitedNav = navChoices.filter(
      (c) => c.nextNodeId && visitedNodeIds.includes(c.nextNodeId)
    );
    return [...unvisitedNav, ...visitedNav, ...actions];
  }, [currentNode, visitedNodeIds]);

  const handleSendChoice = (choice: FlowChoice) => {
    if (choice.action === "auth_google") {
      setPendingAuth({
        type: "google",
        href: choice.href || "/auth/login?connection=google-oauth2",
      });
      setTermsAgreed(false);
      return;
    }

    if (choice.action === "auth_apple") {
      setPendingAuth({
        type: "apple",
        href: choice.href || "/auth/login?connection=apple",
      });
      setTermsAgreed(false);
      return;
    }

    if (choice.action === "auth_general") {
      setPendingAuth({
        type: "general",
        href: choice.href || "/auth/login",
      });
      setTermsAgreed(false);
      return;
    }

    if (choice.action === "link" && choice.href) {
      window.location.href = choice.href;
      return;
    }

    if (choice.nextNodeId) {
      const targetNodeId = choice.nextNodeId;
      setVisitedNodeIds((prev) =>
        prev.includes(targetNodeId) ? prev : [...prev, targetNodeId]
      );
      setStepCount((prev) => prev + 1);

      const targetNode = flowNodes[targetNodeId];

      // Add user selection to dialogue history
      const userMessage: DialogueMessage = {
        id: "user_" + Date.now(),
        sender: "user",
        text: choice.text,
      };

      setHistory((prev) => [...prev, userMessage]);
      setSelectedChoiceId(null);
      setIsAiThinking(true);

      // Brief thinking delay for natural conversational cadence
      timeoutRef.current = window.setTimeout(() => {
        if (targetNode) {
          setCurrentNodeId(targetNode.id);
          const aiReply: DialogueMessage = {
            id: "ai_" + Date.now(),
            sender: "ai",
            text: targetNode.aiMessage,
            referralLink: targetNode.referralLink,
          };
          setHistory((prev) => [...prev, aiReply]);
        }
        setIsAiThinking(false);
      }, 350);
    }
  };

  const handleTermsBack = () => {
    if (!isRedirecting) {
      setPendingAuth(null);
      setIsRedirecting(false);
    }
  };

  const handleTermsSubmit = () => {
    if (termsAgreed && pendingAuth?.href && !isRedirecting) {
      setIsRedirecting(true);
      window.location.replace(pendingAuth.href);
    }
  };

  return (
    <div className={styles.root}>
      {/* Dynamic Interactive Backgrounds: Dot Matrix & Floating Badges */}
      {(bgVariant === "dots" || bgVariant === "both") && <DotMatrixBackground />}
      {(bgVariant === "badges" || bgVariant === "both") && <FloatingBadgesBackground />}

      {/* Background Landing Card View */}
      <main className={styles.landingWrap}>
        <div className={styles.landingCard}>
          <h1 className={styles.landingTitle}>Paayh</h1>

          <div className={styles.landingDesc}>
            <p>Monetize Your Attention</p>
          </div>

          {savedSession && savedSession.stepCount >= 1 ? (
            <div className={styles.resumeCard}>
              <div className={styles.resumeHeader}>
                <span className={styles.resumePulseDot} aria-hidden="true" />
                <span className={styles.resumeBadge}>
                  Step {savedSession.stepCount} in progress
                </span>
              </div>
              <div className={styles.resumeBtnGroup}>
                <button
                  type="button"
                  autoFocus
                  onClick={handleResumeSession}
                  className={styles.resumeContinueBtn}
                >
                  <span>Continue journey</span>
                  <ArrowRight size={14} className={styles.resumeBtnIcon} />
                </button>
                <motion.button
                  whileTap={{ scale: 0.97 }}
                  type="button"
                  onClick={() => handleOpenModal(initialNodeId, true)}
                  className={styles.resumeFreshBtn}
                >
                  <RotateCcw size={12} />
                  <span>Start fresh</span>
                </motion.button>
              </div>
            </div>
          ) : (
            <motion.button
              whileTap={{ scale: 0.97 }}
              type="button"
              autoFocus
              onClick={() => handleOpenModal(initialNodeId)}
              className={styles.primaryBtn}
            >
              Let’s go
            </motion.button>
          )}

          <div className={styles.legalLinksRow}>
            <Link href="/terms" className={styles.linkBtn}>
              Terms of Service
            </Link>
            <Link href="/privacy" className={styles.linkBtn}>
              Privacy Policy
            </Link>
            <Link href="/cookies" className={styles.linkBtn}>
              Cookie Policy
            </Link>
            <Link href="/about" className={styles.linkBtn}>
              About
            </Link>
          </div>

          <p className={styles.copyrightNotice}>
            &copy; {new Date().getFullYear()} Paayh by East Sixties Limited. All Rights Reserved.
          </p>
        </div>
      </main>

      {/* Outside quote and theme switcher fixed at the bottom right of the screen */}
      <div className={styles.floatingBottomRight}>
        <button
          type="button"
          onClick={() => setTheme(theme === "white" ? "dark" : "white")}
          className={styles.themeSwitcherBtn}
          title={isMounted ? (theme === "white" ? "Switch to Dark Mode" : "Switch to Light Mode") : "Toggle Theme"}
          aria-label="Toggle Theme"
        >
          {isMounted ? (theme === "white" ? <Sun size={16} /> : <Moon size={16} />) : null}
        </button>
      </div>

      {adNotice && (
        <div role="status" aria-live="polite" className={styles.adNoticeToast}>
          {adNotice}
        </div>
      )}

      {/* Interactive Dialogue Modal */}
      {isModalOpen && (
        <ConciergeModal
          isClosing={isClosing}
          stepCount={stepCount}
          visitedCount={visitedNodeIds.length}
          history={history}
          isAiThinking={isAiThinking}
          pendingAuth={pendingAuth}
          termsAgreed={termsAgreed}
          isRedirecting={isRedirecting}
          currentChoices={currentChoices}
          selectedChoiceId={selectedChoiceId}
          chatScrollRef={chatScrollRef}
          onClose={handleCloseModal}
          onReset={handleResetConversation}
          onSelectChoice={setSelectedChoiceId}
          onSendChoice={handleSendChoice}
          onTermsAgreedChange={setTermsAgreed}
          onTermsBack={handleTermsBack}
          onTermsSubmit={handleTermsSubmit}
        />
      )}
    </div>
  );
}

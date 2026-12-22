"use client";

import React, { useState, useEffect, useRef } from "react";
import styles from "./ubiai.module.css";
import simStyles from "./ubiaiSimulator.module.css";
import {
  initialPage,
  mutations,
  phraseFamilies,
  choices,
  resolutions,
  PageState,
  Choice,
  Resolution,
  PresentationStep,
} from "./gameData";
import AboutTermsModal from "./_components/AboutTermsModal";
import SimulatorPreviewBar from "./_components/SimulatorPreviewBar";
import SimulatorChatFeed from "./_components/SimulatorChatFeed";
import { ChatMessage, StoredGame, STORAGE_KEY } from "./_components/types";

export default function UbiAiPage() {
  const [view, setView] = useState<"start" | "play">("start");
  const [showAbout, setShowAbout] = useState(false);
  const [savedSession, setSavedSession] = useState<StoredGame | null>(null);

  const [currentSceneID, setCurrentSceneID] = useState<string>("saga/open");
  const [pageState, setPageState] = useState<PageState>(initialPage);
  const [previewFlash, setPreviewFlash] = useState<boolean>(false);
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const [turn, setTurn] = useState<number>(1);

  const [isAiThinking, setIsAiThinking] = useState<boolean>(false);
  const [activeTools, setActiveTools] = useState<PresentationStep[]>([]);
  const [activePhrase, setActivePhrase] = useState<string | null>(null);
  const [interimNote, setInterimNote] = useState<string | null>(null);
  const [streamingAiText, setStreamingAiText] = useState<string | null>(null);
  const [selectedChoiceId, setSelectedChoiceId] = useState<string | null>(null);

  const [dismissQuotaWarning, setDismissQuotaWarning] = useState<boolean>(false);
  const [isEndingReached, setIsEndingReached] = useState<boolean>(false);

  const chatScrollRef = useRef<HTMLDivElement>(null);
  const timeoutsRef = useRef<number[]>([]);
  const intervalsRef = useRef<number[]>([]);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.v === 1 && parsed.currentSceneID) {
          setSavedSession(parsed);
        }
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (history.length > 0 && !isEndingReached) {
      try {
        const session: StoredGame = {
          v: 1,
          currentSceneID,
          history,
          pageState,
          turn,
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
        setSavedSession(session);
      } catch {
        // ignore
      }
    }
  }, [currentSceneID, history, pageState, turn, isEndingReached]);

  useEffect(() => {
    if (chatScrollRef.current) {
      chatScrollRef.current.scrollTo({
        top: chatScrollRef.current.scrollHeight,
        behavior: "smooth",
      });
    }
  }, [history, isAiThinking, activeTools, activePhrase, streamingAiText, interimNote]);

  useEffect(() => {
    return () => {
      timeoutsRef.current.forEach((t) => window.clearTimeout(t));
      timeoutsRef.current = [];
      intervalsRef.current.forEach((id) => window.clearInterval(id));
      intervalsRef.current = [];
    };
  }, []);

  const clearTimers = () => {
    timeoutsRef.current.forEach((t) => window.clearTimeout(t));
    timeoutsRef.current = [];
    intervalsRef.current.forEach((id) => window.clearInterval(id));
    intervalsRef.current = [];
  };

  const addTimeout = (fn: () => void, ms: number) => {
    const id = window.setTimeout(fn, ms);
    timeoutsRef.current.push(id);
    return id;
  };

  const handleStartGame = () => {
    clearTimers();
    setCurrentSceneID("saga/open");
    setPageState(initialPage);
    setHistory([]);
    setTurn(1);
    setIsEndingReached(false);
    setDismissQuotaWarning(false);
    setSelectedChoiceId(null);
    setView("play");
  };

  const handleResumeGame = () => {
    if (!savedSession) return;
    clearTimers();
    setCurrentSceneID(savedSession.currentSceneID);
    setPageState(savedSession.pageState);
    setHistory(savedSession.history);
    setTurn(savedSession.turn);
    setIsEndingReached(savedSession.currentSceneID === "ending");
    setSelectedChoiceId(null);
    setView("play");
  };

  const handleResetBaseline = () => {
    clearTimers();
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
    setSavedSession(null);
    setCurrentSceneID("saga/open");
    setPageState(initialPage);
    setHistory([]);
    setTurn(1);
    setIsEndingReached(false);
    setDismissQuotaWarning(false);
    setSelectedChoiceId(null);
    setView("start");
  };

  const availableChoices: Choice[] = isEndingReached
    ? []
    : choices.filter((c) => c.scene === currentSceneID);

  const applyMutation = (mutationId?: string) => {
    if (!mutationId || mutationId === "none") return;
    const mut = mutations.find((m) => m.id === mutationId);
    if (!mut) return;

    setPreviewFlash(true);
    addTimeout(() => setPreviewFlash(false), 500);

    setPageState((prev) => {
      if (mut.reset) {
        return initialPage;
      }
      const nextCart = mut.cart ? { ...prev.cart, ...mut.cart } : prev.cart;
      const nextCancel = mut.cancel ? { ...prev.cancel, ...mut.cancel } : prev.cancel;
      let nextElements = [...prev.elements];

      if (mut.elements) {
        for (const el of mut.elements) {
          if (el.action === "REMOVE") {
            nextElements = nextElements.filter((item) => item.id !== el.id);
          } else if (el.action === "ADD") {
            nextElements = nextElements.filter((item) => item.id !== el.id);
            nextElements.push(el);
          }
        }
      }

      return {
        cart: nextCart,
        cancel: nextCancel,
        elements: nextElements,
      };
    });
  };

  const streamText = (targetText: string, onDone: () => void) => {
    let index = 0;
    const chunkLength = 8;
    const interval = 24;

    const intervalId = window.setInterval(() => {
      index += chunkLength;
      if (index >= targetText.length) {
        window.clearInterval(intervalId);
        intervalsRef.current = intervalsRef.current.filter((id) => id !== intervalId);
        setStreamingAiText(targetText);
        onDone();
      } else {
        setStreamingAiText(targetText.slice(0, index));
      }
    }, interval);
    intervalsRef.current.push(intervalId);
  };

  const finishTurn = (res: Resolution, finalMessageText: string, phrase: string | null) => {
    setIsAiThinking(false);
    setStreamingAiText(null);
    setActiveTools([]);
    setActivePhrase(null);
    setInterimNote(null);

    const aiMsg: ChatMessage = {
      id: `ai-${Date.now()}`,
      kind: "ai",
      text: finalMessageText,
      tools: res.presentation,
      phrase: phrase || undefined,
    };
    setHistory((prev) => [...prev, aiMsg]);
    setTurn((prev) => prev + 1);
    setCurrentSceneID(res.nextScene);

    if (res.ending || res.nextScene === "ending") {
      setIsEndingReached(true);
      try {
        localStorage.removeItem(STORAGE_KEY);
      } catch {
        // ignore
      }
    }
  };

  const handleSelectChoice = (choice: Choice) => {
    if (isAiThinking) return;

    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      kind: "user",
      text: choice.text,
    };
    setHistory((prev) => [...prev, userMsg]);
    setSelectedChoiceId(null);
    setIsAiThinking(true);
    setActiveTools([]);
    setActivePhrase(null);
    setInterimNote(null);
    setStreamingAiText(null);

    let res: Resolution | undefined;
    if (choice.resolutions && choice.resolutions.length > 0) {
      res = resolutions.find((r) => choice.resolutions!.includes(r.id));
    }
    if (!res) {
      res = resolutions.find((r) => r.scene === currentSceneID);
    }
    if (!res) {
      res = resolutions[0];
    }

    const matchedRes = res;
    const template = matchedRes.responseTemplates[0];

    let chosenPhrase: string | null = null;
    let chosenInline = "";
    if (template?.phraseSlots && template.phraseSlots.length > 0) {
      const familyName = template.phraseSlots[0].family;
      const family = phraseFamilies.find((f) => f.id === familyName);
      if (family && family.variants.length > 0) {
        const variant = family.variants[Math.floor(Math.random() * family.variants.length)];
        chosenPhrase = variant.reel;
        chosenInline = variant.lead || variant.inline;
      }
    }

    const toolCount = matchedRes.presentation?.length || 0;
    const thinkingDelay = 800;
    const toolStagger = 600;

    if (matchedRes.presentation) {
      matchedRes.presentation.forEach((toolStep, idx) => {
        addTimeout(() => {
          setActiveTools((prev) => [...prev, toolStep]);
        }, thinkingDelay + idx * toolStagger);
      });
    }

    const phraseDelay = thinkingDelay + toolCount * toolStagger + 400;
    if (chosenPhrase) {
      addTimeout(() => {
        setActivePhrase(chosenPhrase);
      }, phraseDelay);
    }

    let fullText = template?.text || "Done.";
    fullText = fullText.replace(/\{phrase\}/g, chosenInline || "");

    const delayMatch = fullText.match(/\[\[delay:(\d+)\|([^\]]+)\]\]/);
    const startStreamingDelay = phraseDelay + (chosenPhrase ? 600 : 200);

    if (delayMatch) {
      const delayMs = parseInt(delayMatch[1], 10);
      const note = delayMatch[2];
      const parts = fullText.split(/\[\[delay:\d+\|[^\]]+\]\]/);
      const firstPart = parts[0].trim();
      const secondPart = parts[1]?.trim() || "";

      addTimeout(() => {
        streamText(firstPart, () => {
          setInterimNote(note);
          applyMutation(matchedRes.mutation);

          addTimeout(() => {
            setInterimNote(null);
            streamText(firstPart + "\n\n" + secondPart, () => {
              finishTurn(matchedRes, firstPart + "\n\n" + secondPart, chosenPhrase);
            });
          }, delayMs);
        });
      }, startStreamingDelay);
    } else {
      addTimeout(() => {
        applyMutation(matchedRes.mutation);
        streamText(fullText, () => {
          finishTurn(matchedRes, fullText, chosenPhrase);
        });
      }, startStreamingDelay);
    }
  };

  return (
    <div className={styles.root}>
      {view === "start" && (
        <main className={styles.landingWrap}>
          <div className={styles.landingCard}>
            <span className={styles.landingBadge}>Parody Experiment · The Button Saga</span>
            <h1 className={styles.landingTitle}>ubiai</h1>
            <div className={styles.landingDesc}>
              <p>Make the “Add to Cart” button blue.</p>
              <p>Do not let the AI assistant change anything else.</p>
            </div>

            <button
              type="button"
              autoFocus
              onClick={handleStartGame}
              className={styles.primaryBtn}
            >
              Let’s go
            </button>

            <button
              type="button"
              onClick={() => setShowAbout(true)}
              className={styles.linkBtn}
            >
              About &amp; Terms
            </button>

            {savedSession && (
              <button
                type="button"
                onClick={handleResumeGame}
                className={styles.resumeBtn}
              >
                Resume previous conversation (Turn {savedSession.turn})
              </button>
            )}
          </div>
        </main>
      )}

      {view === "play" && (
        <main className={simStyles.simContainer}>
          <SimulatorPreviewBar
            turn={turn}
            pageState={pageState}
            previewFlash={previewFlash}
            onResetBaseline={handleResetBaseline}
            onGoHome={() => {
              clearTimers();
              setIsAiThinking(false);
              setStreamingAiText(null);
              setActiveTools([]);
              setActivePhrase(null);
              setInterimNote(null);
              setView("start");
            }}
          />
          <SimulatorChatFeed
            chatScrollRef={chatScrollRef}
            history={history}
            turn={turn}
            isAiThinking={isAiThinking}
            activeTools={activeTools}
            activePhrase={activePhrase}
            interimNote={interimNote}
            streamingAiText={streamingAiText}
            dismissQuotaWarning={dismissQuotaWarning}
            isEndingReached={isEndingReached}
            availableChoices={availableChoices}
            selectedChoiceId={selectedChoiceId}
            onDismissQuotaWarning={() => setDismissQuotaWarning(true)}
            onResetBaseline={handleResetBaseline}
            onSelectChoiceId={setSelectedChoiceId}
            onSendChoice={handleSelectChoice}
          />
        </main>
      )}

      {showAbout && <AboutTermsModal onClose={() => setShowAbout(false)} />}
    </div>
  );
}

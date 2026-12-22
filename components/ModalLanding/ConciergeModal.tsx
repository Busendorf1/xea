"use client";

import React, { useEffect, useRef } from "react";
import Link from "next/link";
import { motion } from "framer-motion";
import { RotateCcw, X } from "lucide-react";
import modalStyles from "./conciergeModal.module.css";
import dockStyles from "./conciergeDock.module.css";
import type { FlowChoice } from "./flowData";
import type { DialogueMessage, PendingAuth } from "./conciergeTypes";
import TermsAgreementBox from "./TermsAgreementBox";
import MemberCountBadge from "@/components/ui/MemberCountBadge/MemberCountBadge";
import Button from "@/components/ui/Button";

const styles = { ...modalStyles, ...dockStyles };

interface ConciergeModalProps {
  isClosing: boolean;
  stepCount: number;
  visitedCount: number;
  history: DialogueMessage[];
  isAiThinking: boolean;
  pendingAuth: PendingAuth | null;
  termsAgreed: boolean;
  isRedirecting: boolean;
  currentChoices: FlowChoice[];
  selectedChoiceId: string | null;
  chatScrollRef: React.RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onReset: () => void;
  onSelectChoice: (choiceId: string) => void;
  onSendChoice: (choice: FlowChoice) => void;
  onTermsAgreedChange: (agreed: boolean) => void;
  onTermsBack: () => void;
  onTermsSubmit: () => void;
}

export default function ConciergeModal({
  isClosing,
  stepCount,
  visitedCount,
  history,
  isAiThinking,
  pendingAuth,
  termsAgreed,
  isRedirecting,
  currentChoices,
  selectedChoiceId,
  chatScrollRef,
  onClose,
  onReset,
  onSelectChoice,
  onSendChoice,
  onTermsAgreedChange,
  onTermsBack,
  onTermsSubmit,
}: ConciergeModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!isRedirecting) {
          event.preventDefault();
          onClose();
        }
        return;
      }

      if (event.key !== "Tab" || !dialogRef.current) return;
      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => el.offsetParent !== null);
      if (focusable.length === 0) return;

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      if (previouslyFocused && typeof previouslyFocused.focus === "function") {
        previouslyFocused.focus();
      }
    };
  }, [isRedirecting, onClose]);

  return (
    <div
      className={`${styles.modalBackdrop} ${isClosing ? styles.closing : ""}`}
      onClick={() => {
        if (!isRedirecting) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={`${styles.modalDialog} ${isClosing ? styles.closing : ""}`}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="concierge-modal-title"
      >
        {/* Modal Header */}
        <header className={styles.modalHeader}>
          <div className={styles.modalHeaderLeft}>
            <div className={styles.headerTitles}>
              <h2 id="concierge-modal-title" className={styles.modalTitle}>Paayh Concierge</h2>
              <span className={styles.stepBadge}>
                Step {stepCount} · {visitedCount} explored
              </span>
            </div>
          </div>
          <div className={styles.modalHeaderActions}>
            <button
              type="button"
              onClick={onReset}
              className={styles.iconBtn}
              title="Restart conversation"
              aria-label="Restart conversation"
            >
              <RotateCcw size={14} />
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              className={styles.iconBtn}
              title="Close modal"
              aria-label="Close modal"
            >
              <X size={16} />
            </button>
          </div>
        </header>

        {/* Chat Body */}
        <div ref={chatScrollRef} className={styles.chatScroll}>
          {history.map((msg) => (
            <React.Fragment key={msg.id}>
              {msg.sender === "user" ? (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                  className={styles.userMessageWrap}
                >
                  <div className={styles.userBubble}>{msg.text}</div>
                </motion.div>
              ) : (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                  className={styles.aiMessageWrap}
                >
                  <span className={styles.aiSender}>Paayh Guide</span>
                  <div className={styles.aiBubble}>
                    <p>{msg.text}</p>
                    {msg.referralLink && (
                      <Link href={msg.referralLink.url} className={styles.referralCard}>
                        <span>{msg.referralLink.label}</span>
                      </Link>
                    )}
                  </div>
                </motion.div>
              )}
            </React.Fragment>
          ))}

          {isAiThinking && (
            <div className={styles.thinkingIndicator}>
              <div className={styles.dots}>
                <span className={styles.dot} />
                <span className={styles.dot} />
                <span className={styles.dot} />
              </div>
              <span>Checking Paayh handbook...</span>
            </div>
          )}
        </div>

        {/* Modal Choice Dock (50% Split) */}
        <footer className={styles.modalDock}>
          <div style={{ display: "flex", justifyContent: "flex-start" }}>
            <MemberCountBadge active={!isClosing} compact />
          </div>
          {pendingAuth ? (
            <TermsAgreementBox
              pendingAuth={pendingAuth}
              termsAgreed={termsAgreed}
              isRedirecting={isRedirecting}
              onTermsAgreedChange={onTermsAgreedChange}
              onBack={onTermsBack}
              onSubmit={onTermsSubmit}
            />
          ) : (
            <>
              <p className={styles.choicePrompt}>Select your option:</p>

              <div className={styles.choiceList}>
                {currentChoices.map((choice) => {
                  const isSelected = selectedChoiceId === choice.id;
                  return (
                    <motion.button
                      key={choice.id}
                      type="button"
                      whileTap={{ scale: 0.98 }}
                      disabled={isAiThinking}
                      onClick={() => onSelectChoice(choice.id)}
                      onDoubleClick={() => onSendChoice(choice)}
                      className={`${styles.choiceBtn} ${isSelected ? styles.selected : ""}`}
                    >
                      <span>{choice.text}</span>
                      <span className={styles.choiceIndicator}>
                        {isSelected && <span className={styles.choiceIndicatorDot} />}
                      </span>
                    </motion.button>
                  );
                })}
              </div>

              <div className={styles.replyActionRow}>
                <button
                  type="button"
                  onClick={onReset}
                  className={styles.resetTextBtn}
                >
                  Start over
                </button>

                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={!selectedChoiceId || isAiThinking}
                  loading={isAiThinking}
                  onClick={() => {
                    const choice = currentChoices.find((c) => c.id === selectedChoiceId);
                    if (choice) onSendChoice(choice);
                  }}
                  className={styles.sendReplyBtn}
                >
                  Send
                </Button>
              </div>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}

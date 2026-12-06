"use client";

import React from "react";
import { Check, X } from "lucide-react";
import type { Choice, PresentationStep } from "../gameData";
import type { ChatMessage } from "./types";
import styles from "../ubiaiSimulator.module.css";

interface SimulatorChatFeedProps {
  chatScrollRef: React.RefObject<HTMLDivElement | null>;
  history: ChatMessage[];
  turn: number;
  isAiThinking: boolean;
  activeTools: PresentationStep[];
  activePhrase: string | null;
  interimNote: string | null;
  streamingAiText: string | null;
  dismissQuotaWarning: boolean;
  isEndingReached: boolean;
  availableChoices: Choice[];
  selectedChoiceId: string | null;
  onDismissQuotaWarning: () => void;
  onResetBaseline: () => void;
  onSelectChoiceId: (id: string) => void;
  onSendChoice: (choice: Choice) => void;
}

export default function SimulatorChatFeed({
  chatScrollRef,
  history,
  turn,
  isAiThinking,
  activeTools,
  activePhrase,
  interimNote,
  streamingAiText,
  dismissQuotaWarning,
  isEndingReached,
  availableChoices,
  selectedChoiceId,
  onDismissQuotaWarning,
  onResetBaseline,
  onSelectChoiceId,
  onSendChoice,
}: SimulatorChatFeedProps) {
  return (
    <>
      <section
        ref={chatScrollRef}
        className={styles.chatScroll}
        aria-label="Interactive Conversation"
      >
        <div className={styles.chatInner}>
          {history.map((msg) => (
            <React.Fragment key={msg.id}>
              {msg.kind === "user" ? (
                <div className={styles.userMessage}>{msg.text}</div>
              ) : (
                <div className={styles.aiMessageWrap}>
                  <p className={styles.aiSender}>Claude · Assistant</p>

                  {msg.tools && msg.tools.length > 0 && (
                    <div>
                      {msg.tools.map((t, idx) => (
                        <span key={idx} className={styles.toolStepPill}>
                          <span className={styles.toolStepCheck}>
                            <Check size={11} strokeWidth={2.8} />
                          </span>
                          {t.text}
                        </span>
                      ))}
                    </div>
                  )}

                  {msg.phrase && (
                    <div className={styles.phraseBanner}>{msg.phrase}</div>
                  )}

                  <div className={styles.aiBubble}>
                    {msg.text.split("\n\n").map((p, idx) => (
                      <p key={idx}>{p}</p>
                    ))}
                  </div>
                </div>
              )}
            </React.Fragment>
          ))}

          {isAiThinking && (
            <div className={styles.aiMessageWrap}>
              <p className={styles.aiSender}>Claude · Assistant</p>

              {activeTools.length === 0 && !streamingAiText && (
                <div className={styles.thinkingIndicator}>
                  <div className={styles.dots}>
                    <span className={styles.dot} />
                    <span className={styles.dot} />
                    <span className={styles.dot} />
                  </div>
                  <span>Analyzing tokens and stylesheets...</span>
                </div>
              )}

              {activeTools.length > 0 && (
                <div>
                  {activeTools.map((t, idx) => (
                    <span key={idx} className={styles.toolStepPill}>
                      <span className={styles.toolStepCheck}>
                        <Check size={11} strokeWidth={2.8} />
                      </span>
                      {t.text}
                    </span>
                  ))}
                </div>
              )}

              {activePhrase && (
                <div className={styles.phraseBanner}>{activePhrase}</div>
              )}

              {interimNote && (
                <div className={styles.thinkingIndicator}>
                  <div className={styles.dots}>
                    <span className={styles.dot} />
                    <span className={styles.dot} />
                    <span className={styles.dot} />
                  </div>
                  <span>{interimNote}</span>
                </div>
              )}

              {streamingAiText && (
                <div className={styles.aiBubble}>
                  {streamingAiText.split("\n\n").map((p, idx) => (
                    <p key={idx}>{p}</p>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      <footer className={styles.bottomDock}>
        <div className={styles.bottomDockInner}>
          {turn >= 10 && !dismissQuotaWarning && !isEndingReached && (
            <div className={styles.statusBanner}>
              <span>Approaching usage limit for this session</span>
              <button
                type="button"
                onClick={onDismissQuotaWarning}
                className={styles.dismissBtn}
                aria-label="Dismiss"
              >
                <X size={14} />
              </button>
            </div>
          )}

          {isEndingReached && (
            <div className={styles.statusBanner}>
              <div>
                <strong>Usage limit reached</strong> · resets in 6d 2h
              </div>
              <button
                type="button"
                onClick={onResetBaseline}
                className={styles.statusActionBtn}
              >
                Try again
              </button>
            </div>
          )}

          {!isEndingReached && availableChoices.length > 0 && !isAiThinking && (
            <div className={styles.choiceCard}>
              <p className={styles.choicePrompt}>Select your reply:</p>
              <div className={styles.choiceList}>
                {availableChoices.map((choice) => (
                  <button
                    key={choice.id}
                    type="button"
                    onClick={() => onSelectChoiceId(choice.id)}
                    className={`${styles.choiceBtn} ${
                      selectedChoiceId === choice.id ? styles.selected : ""
                    }`}
                  >
                    {choice.text}
                  </button>
                ))}
              </div>
              <div className={styles.replyActionRow}>
                <button
                  type="button"
                  disabled={!selectedChoiceId}
                  onClick={() => {
                    const c = availableChoices.find((x) => x.id === selectedChoiceId);
                    if (c) onSendChoice(c);
                  }}
                  className={styles.sendReplyBtn}
                >
                  {history.length === 0 ? "Send" : "Reply"}
                </button>
              </div>
            </div>
          )}
        </div>
      </footer>
    </>
  );
}

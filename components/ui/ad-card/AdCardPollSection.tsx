"use client";

import React, { useLayoutEffect, useRef } from "react";
import { Check } from "lucide-react";
import styles from "../AdCard.module.css";

interface PollResultBarProps {
  pct: number;
  isSelected: boolean;
}

function PollResultBar({ pct, isSelected }: PollResultBarProps) {
  const fillRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (fillRef.current) {
      fillRef.current.style.setProperty("--poll-pct", `${pct}%`);
    }
  }, [pct]);

  return (
    <div
      ref={fillRef}
      className={`${styles.pollResultFill} ${isSelected ? styles.pollResultFillSelected : ""}`}
    />
  );
}

interface AdCardPollSectionProps {
  adId: string;
  pollQuestion?: string | null;
  pollOptions: string[];
  hasVotedPoll: boolean;
  isOwner: boolean;
  isVotingPoll: boolean;
  localPollCounts: number[];
  localPollTotal: number;
  localUserVote: number | null;
  onVote: (idx: number, event?: React.MouseEvent<HTMLButtonElement>) => void;
}

export function AdCardPollSection({
  adId,
  pollQuestion,
  pollOptions,
  hasVotedPoll,
  isOwner,
  isVotingPoll,
  localPollCounts,
  localPollTotal,
  localUserVote,
  onVote,
}: AdCardPollSectionProps) {
  const showResults = hasVotedPoll || isOwner;

  return (
    <div className={styles.pollCard} role="group" aria-label={pollQuestion || "Interactive poll"}>
      {pollQuestion && <p className={styles.pollQuestion}>{pollQuestion}</p>}
      <div className={styles.pollOptionsList}>
        {pollOptions.map((optionLabel, idx) => {
          if (!showResults) {
            return (
              <button
                key={`poll-opt-${adId}-${idx}`}
                type="button"
                className={styles.pollOptionBtn}
                disabled={isVotingPoll}
                onClick={(e) => {
                  e.stopPropagation();
                  onVote(idx, e);
                }}
              >
                <span>{optionLabel}</span>
              </button>
            );
          }

          const voteCount = localPollCounts[idx] || 0;
          const pct = localPollTotal > 0 ? Math.round((voteCount / localPollTotal) * 100) : 0;
          const isSelected = localUserVote === idx;

          return (
            <div
              key={`poll-res-${adId}-${idx}`}
              className={`${styles.pollResultRow} ${
                isSelected ? styles.pollResultRowSelected : ""
              }`}
            >
              <PollResultBar pct={pct} isSelected={isSelected} />
              <div className={styles.pollResultContent}>
                <div className={styles.pollOptionLabelGroup}>
                  <span
                    className={`${styles.pollOptionLabelText} ${
                      isSelected ? styles.pollOptionLabelTextSelected : ""
                    }`}
                  >
                    {optionLabel}
                  </span>
                  {isSelected && (
                    <span className={styles.pollSelectedCheck} title="Your vote">
                      <Check size={10} strokeWidth={3} />
                    </span>
                  )}
                </div>
                <span className={styles.pollPercentText}>{pct}%</span>
              </div>
            </div>
          );
        })}
      </div>
      <div className={styles.pollFooterMeta}>
        <span>
          {localPollTotal.toLocaleString()} {localPollTotal === 1 ? "vote" : "votes"}
        </span>
        <span>
          {hasVotedPoll
            ? "Vote recorded"
            : isOwner
            ? "Live poll results"
            : "Tap an option to vote"}
        </span>
      </div>
    </div>
  );
}
